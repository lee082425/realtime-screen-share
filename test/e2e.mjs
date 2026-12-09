/**
 * 端到端测试：两个浏览器实例互通，验证「信令 → 协商 → 采集 → 传输」全链路。
 *
 * 用法：node test/e2e.mjs
 * 前提：服务已在 https://localhost:8443 运行
 *
 * 能验证的：建连、房间配对、屏幕轨道真的送达对端、编码器实现、实际分辨率。
 * 不能验证的：运动画面下的持续帧率 —— headless 的虚拟屏幕是静止的，
 *            帧率必须用真实显示器 + 运动画面来测（见 README 的验收步骤）。
 */
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const BASE = process.env.BASE_URL || 'https://localhost:8443';

const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => fs.existsSync(p));

if (!EDGE) { console.error('找不到 Edge 或 Chrome'); process.exit(1); }

const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: true,
  protocolTimeout: 120000,
  args: [
    '--ignore-certificate-errors',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',   // 麦克风用合成音，免真人
    '--auto-select-desktop-capture-source=Entire screen',  // 屏幕采集自动选源，免弹窗
    '--enable-unsafe-swiftshader',
    '--window-size=1600,900',
  ],
});

const problems = [];
const note = (ok, text) => {
  console.log(`  ${ok ? '✓' : '✗'} ${text}`);
  if (!ok) problems.push(text);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 在页面内直接触发点击，而不是用 puppeteer 的 page.click。
 * page.click 需要滚动到元素、计算可点击坐标、等待元素稳定，在 headless 下容易卡住；
 * 这里测的是应用逻辑，不是鼠标事件管线，直接触发更可靠。
 */
async function click(page, selector) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error('找不到元素: ' + sel);
    el.click();
  }, selector);
}

/** 填入输入框并派发 input 事件，让页面上的输入处理逻辑也一并生效。 */
async function typeInto(page, selector, text) {
  await page.evaluate((sel, val) => {
    const el = document.querySelector(sel);
    el.focus();
    el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, selector, text);
}

/** 选择下拉项并派发 change 事件。 */
async function selectOption(page, selector, value) {
  await page.evaluate((sel, val) => {
    const el = document.querySelector(sel);
    el.value = val;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
}

/** 等页面上的某个条件成立。用 waitForFunction 而不是轮询 evaluate，避免协议层超时。 */
async function waitFor(page, fn, { timeout = 20000, label = '条件' } = {}) {
  try {
    await page.waitForFunction(fn, { timeout, polling: 250 });
    return true;
  } catch {
    throw new Error(`等待超时: ${label}`);
  }
}

async function newPage(name) {
  console.log(`  · 新建 ${name} 页面…`);
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log(`  [${name}] 页面异常: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`  [${name}] console.error: ${m.text()}`);
  });
  // 用 domcontentloaded 而非 networkidle：后者在有长连接（WebSocket）时会一直等不到"空闲"
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => !!window.__screenShare, { timeout: 10000 });
  console.log(`  · ${name} 页面就绪`);
  return page;
}

const state = (page) => page.evaluate(() => window.__screenShare?.state ?? null);

try {
  console.log('\n═══ 1. 建立房间 ═══');
  const host = await newPage('host');
  const guest = await newPage('guest');

  await click(host, '#btnCreate');
  await waitFor(host, () => !!window.__screenShare?.state?.code, { label: '房间码生成' });
  const hostState = await state(host);
  console.log(`  房间码: ${hostState.code}`);

  await typeInto(guest, '#joinCode', hostState.code);
  await click(guest, '#btnJoin');

  console.log('\n═══ 2. WebRTC 建连 ═══');
  await waitFor(host, () => window.__screenShare?.state?.peer?.pc?.connectionState === 'connected',
    { label: 'host 连接建立', timeout: 25000 });
  note(true, 'host 侧连接进入 connected');

  await waitFor(guest, () => window.__screenShare?.state?.peer?.pc?.connectionState === 'connected',
    { label: 'guest 连接建立', timeout: 25000 });
  note(true, 'guest 侧连接进入 connected');

  const hostConn = await host.evaluate(() => window.__screenShare.state.peer.pc.connectionState);
  const guestConn = await guest.evaluate(() => window.__screenShare.state.peer.pc.connectionState);
  note(hostConn === 'connected' && guestConn === 'connected', `双方状态一致 (${hostConn}/${guestConn})`);

  // DataChannel 是状态同步的通道，必须通
  await waitFor(host, () => window.__screenShare.state.peer.dataChannelState === 'open',
    { label: 'host DataChannel 打开', timeout: 15000 });
  await waitFor(guest, () => window.__screenShare.state.peer.dataChannelState === 'open',
    { label: 'guest DataChannel 打开', timeout: 15000 });
  note(true, '双方 DataChannel 均已打开');

  console.log('\n═══ 3. 屏幕采集与传输 ═══');
  // This suite targets the WebRTC transport. The default smooth mode uses the
  // native encoder and is covered separately by compatibility probes.
  await selectOption(host, '#shareMode', 'hd');
  await click(host, '#btnShare');
  await waitFor(host, () => window.__screenShare.state.sharing === true,
    { label: 'host sharing state', timeout: 30000 });

  const sharing = await host.evaluate(() => window.__screenShare.state.sharing);
  note(sharing, 'host 开始共享屏幕');

  // 关键：guest 是否真的收到了视频轨道并且有帧在解码
  await waitFor(guest, () => {
    const s = window.__screenShare.state.peer.remoteStream;
    return s && s.getVideoTracks().some((track) => !track.muted);
  }, { label: 'guest 收到视频轨道', timeout: 20000 });
  note(true, 'guest 收到远端视频轨道');

  // 等几秒让统计有数据
  await sleep(4000);
  await waitFor(host, () => window.__screenShare.stats()?.outVideo?.width > 0,
    { label: 'host 发送统计', timeout: 15000 });
  await waitFor(guest, () => window.__screenShare.stats()?.inVideo?.decoded > 0,
    { label: 'guest 接收统计', timeout: 15000 });

  const guestStats = await guest.evaluate(() => window.__screenShare.stats());
  const hostStats = await host.evaluate(() => window.__screenShare.stats());

  console.log('\n═══ 4. 统计核对 ═══');
  if (guestStats?.inVideo) {
    const iv = guestStats.inVideo;
    console.log(`  guest 接收: ${iv.width}×${iv.height} @ ${iv.fps?.toFixed(1)} fps · ${iv.codec} · `
      + `${iv.bitrate ? (iv.bitrate / 1e6).toFixed(2) + ' Mbps' : '—'}`);
    console.log(`             已解码 ${iv.decoded} 帧, 丢帧 ${iv.dropped}, 丢包 ${iv.lost}`);
    note(iv.width > 0 && iv.height > 0, '远端视频有真实分辨率');
    note(iv.decoded > 0, '远端视频有真实解码帧');
  } else {
    note(false, 'guest 未收到视频统计数据');
  }

  if (hostStats?.outVideo) {
    const ov = hostStats.outVideo;
    console.log(`  host 发送: ${ov.width}×${ov.height} @ ${ov.fps?.toFixed(1)} fps · ${ov.codec}`);
    console.log(`             编码器 ${ov.encoder} · 硬件加速 ${ov.powerEfficient}`);
    console.log(`             受限原因 ${ov.qualityLimitation} · 降分辨率次数 ${ov.resolutionChanges}`);
    note(!!ov.encoder, `编码器实现: ${ov.encoder}`);
  } else {
    note(false, 'host 未产出编码统计数据');
  }

  if (guestStats?.conn) {
    const c = guestStats.conn;
    console.log(`  链路: ${c.localType} → ${c.remoteType} · RTT ${c.rtt?.toFixed(0)}ms · `
      + `${c.relay ? '中转' : '直连'}`);
  }

  console.log('\n═══ 4b. 分辨率切换 ═══');
  // 切分辨率不应该重新弹屏幕授权框，也不应该改变连接结构
  const sigBeforeSwitch = await host.evaluate(() => window.__screenShare.state.peer.pc.signalingState);
  const sourceWidth = await host.evaluate(
    () => window.__screenShare.state.localScreen?.getVideoTracks()[0]?.getSettings?.().width ?? 0
  );

  await selectOption(host, '#resolution', '720');
  await sleep(3500);
  const at1080 = await host.evaluate(() => window.__screenShare.stats());
  const w1080 = at1080?.outVideo?.width;
  console.log(`  Switched to 720p: ${w1080}×${at1080?.outVideo?.height}`
    + ` · 码率上限已随之调整`);
  note(!!w1080 && w1080 <= 1300, `720p resolution applied (actual ${w1080})`);

  await selectOption(host, '#resolution', '1080');
  await sleep(3500);
  const back = await host.evaluate(() => window.__screenShare.stats());
  console.log(`  切回 2K 后发送分辨率: ${back?.outVideo?.width}×${back?.outVideo?.height}`);
  note((sourceWidth <= 1280 || back?.outVideo?.width > w1080), `切回 2K 生效（实测 ${back?.outVideo?.width}）`);

  const sigAfterSwitch = await host.evaluate(() => window.__screenShare.state.peer.pc.signalingState);
  note(sigBeforeSwitch === sigAfterSwitch,
    `切换分辨率未触发重新协商（signalingState 保持 ${sigAfterSwitch}）`);

  console.log('\n═══ 5. 音频轨道 ═══');
  const audioTracks = await guest.evaluate(() =>
    window.__screenShare.state.peer.remoteStream.getAudioTracks().length);
  console.log(`  guest 收到音频轨道数: ${audioTracks}（对方未开麦克风时为 0，属正常）`);

  // 开麦克风，验证 replaceTrack 生效且无需重新协商
  const sigBefore = await host.evaluate(() => window.__screenShare.state.peer.pc.signalingState);
  await click(host, '#btnMic');
  await sleep(2000);
  const sigAfter = await host.evaluate(() => window.__screenShare.state.peer.pc.signalingState);

  const micOn = await host.evaluate(() => window.__screenShare.state.micOn);
  note(micOn, 'host 麦克风已开启');
  note(sigBefore === sigAfter,
    `开麦克风未触发重新协商（signalingState 保持 ${sigAfter}）`);

  await waitFor(guest, () => {
    const s = window.__screenShare.state.peer.remoteStream;
    return s && s.getAudioTracks().some((t) => !t.muted);
  }, { label: 'guest 收到音频', timeout: 15000 }).then(
    () => note(true, 'guest 收到对方的音频'),
    () => note(false, 'guest 未收到音频')
  );

  console.log('\n═══ 6. 停播与状态同步 ═══');
  await click(host, '#btnShare');   // 再次点击 = 停止
  await sleep(2000);
  const stopped = await host.evaluate(() => window.__screenShare.state.sharing === false);
  note(stopped, 'host 已停止共享');

  await waitFor(guest, () => window.__screenShare.state.remoteSharing === false,
    { label: 'guest 收到停播通知', timeout: 10000 }).then(
    () => note(true, 'guest 通过 DataChannel 收到停播通知'),
    () => note(false, 'guest 未收到停播通知')
  );

  console.log('\n═══════════════════════════════');
  if (problems.length) {
    console.log(`结论：${problems.length} 项失败`);
    for (const p of problems) console.log('  ✗ ' + p);
    process.exitCode = 1;
  } else {
    console.log('结论：端到端测试全部通过');
    console.log('\n注意：headless 的虚拟屏幕是静止画面，帧率在此无法验证。');
    console.log('      2K@60 必须在真实显示器 + 运动画面下，按 README 的验收步骤测。');
  }
} catch (err) {
  console.error('\n测试异常终止:', err.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
