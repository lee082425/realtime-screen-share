/**
 * 2K@60 验收测试：在真实显示器上测「运动画面下的持续帧率」。
 *
 * 为什么必须单独测：
 *   e2e.mjs 跑在 headless 下，虚拟屏幕是静止画面，屏幕内容编码器会跳过重复帧，
 *   帧率指标毫无意义。而「每一档分辨率稳定 60 帧」恰恰是这台机器的核心验收标准，
 *   必须用真实显示器 + 每帧全屏都在变的运动画面来压。
 *
 * 做法：
 *   1. 单独开一个「运动测试图」窗口（应用模式，铺满屏幕）—— 每帧全屏像素都在变
 *   2. 另一个浏览器跑应用：host 以 2K/60 共享那个窗口，guest 接收
 *   3. 按秒采样 guest 的接收统计，跑够时长后给出逐项达标判定
 *
 * 用法：
 *   node test/acceptance.mjs           # 默认 3 分钟
 *   node test/acceptance.mjs 5         # 跑 5 分钟
 *   前提：服务已在运行（npm start）
 *
 * 注意：
 *   - 测试期间会占用整个屏幕，且为了帧率准确，**别去动鼠标键盘**，也别切窗口。
 *   - 如果自动选源没生效（弹出了屏幕选择框），手动选「运动测试图 — 屏幕共享验收」即可。
 */
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'https://localhost:8443';
const DURATION_MIN = Number(process.argv[2] || 3);
const WARMUP_S = 15;                      // 前 15 秒算预热（编码器爬码率、ICE 收敛），不计入判定
const TARGET_W = 2560, TARGET_H = 1440;
const FPS_FLOOR = 55;                     // README 的达标线

const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => fs.existsSync(p));
if (!EDGE) { console.error('找不到 Edge 或 Chrome'); process.exit(1); }

/** 反节流开关：被遮挡/后台的窗口默认会被 Chromium 降频，运动窗口一降频整个测试就失真了。 */
const ANTI_THROTTLE = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-features=CalculateNativeWinOcclusion',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 截一张真实桌面（不是页面），存成证据文件。
 * 预检失败时最需要知道的就是「屏幕上当时到底显示的什么」—— 光看统计数字猜不出来。
 * 拿不到就算了（非 Windows 或权限问题），不能因此让测试挂掉。
 */
function desktopShot(file) {
  try {
    const ps = 'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; '
      + '$b = New-Object System.Drawing.Bitmap([System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width,'
      + '[System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height); '
      + '$g = [System.Drawing.Graphics]::FromImage($b); '
      + '$g.CopyFromScreen(0,0,0,0,$b.Size); $b.Save(' + JSON.stringify(file) + '); ';
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { timeout: 20000 });
    return r.status === 0 && fs.existsSync(file) ? file : null;
  } catch { return null; }
}

const problems = [];
const note = (ok, text) => { console.log(`  ${ok ? '✓' : '✗'} ${text}`); if (!ok) problems.push(text); };

async function click(page, selector) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error('找不到元素: ' + sel);
    el.click();
  }, selector);
}

async function selectOption(page, selector, value) {
  await page.evaluate((sel, val) => {
    const el = document.querySelector(sel);
    el.value = val;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
}

async function waitFor(page, fn, { timeout = 20000, label = '条件' } = {}) {
  try {
    await page.waitForFunction(fn, { timeout, polling: 250 });
  } catch {
    throw new Error(`等待超时: ${label}`);
  }
}

const DONE = (n) => n === 'none' || n == null;

let motionBrowser = null, driverBrowser = null;

try {
  // ─── 0. 先起驱动浏览器，用它读真实屏幕尺寸 ───
  console.log('\n═══ 0. 环境检查 ═══');
  driverBrowser = await puppeteer.launch({
    executablePath: EDGE,
    headless: false,
    defaultViewport: null,
    protocolTimeout: 180000,
    args: [
      '--ignore-certificate-errors',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--auto-select-desktop-capture-source=Entire screen',
      '--no-first-run', '--no-default-browser-check',
      '--window-position=20,20', '--window-size=1100,820',
      `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'ss-driver-'))}`,
      ...ANTI_THROTTLE,
    ],
  });

  const probe = (await driverBrowser.pages())[0] ?? (await driverBrowser.newPage());
  await probe.goto('about:blank');
  const screen = await probe.evaluate(() => ({
    cssW: screen.width, cssH: screen.height, dpr: devicePixelRatio,
  }));
  const screenW = Math.round(screen.cssW * screen.dpr);
  const screenH = Math.round(screen.cssH * screen.dpr);
  console.log(`  桌面分辨率: ${screenW}×${screenH}（CSS ${screen.cssW}×${screen.cssH} @${screen.dpr}x）`);
  if (screenW < TARGET_W || screenH < TARGET_H) {
    console.log(`  ⚠ 桌面小于 ${TARGET_W}×${TARGET_H}，2K 档只能是放大而非真实采集（README 已知限制 2）`);
    console.log('    要真实 2K 采集，请先把显示器分辨率调成 2560×1440 再重跑。');
  }

  // ─── 1. 运动测试图窗口 ───
  // 覆盖整个屏幕 + 捕获「整个屏幕」，而不是按窗口标题去选源：
  // 按标题选源在实测里不可靠（浏览器会退化成整屏采集，而整屏上压着应用自己的
  // 静态窗口，帧率会被拉低到 ~20fps，测出来的数字完全失真）。
  // 整屏 + 全屏运动窗口是确定性的：屏幕上只有运动画面，采到的就是纯运动内容。
  console.log('\n═══ 1. 打开运动测试图 ═══');
  console.log('  （测试期间屏幕会被运动画面占满，请不要动鼠标键盘）');
  motionBrowser = await puppeteer.launch({
    executablePath: EDGE,
    headless: false,
    defaultViewport: null,
    args: [
      `--app=${BASE}/motion`,
      '--start-fullscreen',
      '--ignore-certificate-errors',
      `--window-size=${screenW},${screenH}`,
      '--window-position=0,0',
      '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'ss-motion-'))}`,
      ...ANTI_THROTTLE,
    ],
  });
  // --app= 与 puppeteer 自带的启动参数可能互相覆盖，这里兜底：找不到运动页就自己打开
  let motion = (await motionBrowser.pages()).find((p) => p.url().includes('/motion'));
  if (!motion) {
    motion = (await motionBrowser.pages())[0] ?? (await motionBrowser.newPage());
    await motion.goto(BASE + '/motion', { waitUntil: 'domcontentloaded', timeout: 20000 });
  }
  await motion.waitForSelector('#srcFps', { timeout: 15000 });
  await sleep(4000);

  const srcFps = Number(await motion.evaluate(() => document.getElementById('srcFps').textContent)) || 0;
  console.log(`  运动图源渲染帧率: ${srcFps.toFixed(1)} fps`);
  note(srcFps >= 58, `源渲染帧率 ≥ 60（实测 ${srcFps.toFixed(1)}）`);

  // ─── 2. 建房并开播 ───
  console.log('\n═══ 2. 建房与共享 ═══');
  const host = await driverBrowser.newPage();
  const guest = await driverBrowser.newPage();
  for (const [name, p] of [['host', host], ['guest', guest]]) {
    p.on('pageerror', (e) => console.log(`  [${name}] 页面异常: ${e.message}`));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await p.waitForFunction(() => !!window.__screenShare, { timeout: 15000 });
  }

  await click(host, '#btnCreate');
  await waitFor(host, () => !!window.__screenShare?.state?.code, { label: '房间码生成' });
  const code = await host.evaluate(() => window.__screenShare.state.code);
  console.log(`  房间码: ${code}`);

  await guest.evaluate((c) => {
    const el = document.getElementById('joinCode');
    el.value = c;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, code);
  await click(guest, '#btnJoin');
  await waitFor(guest, () => window.__screenShare?.state?.peer?.pc?.connectionState === 'connected',
    { label: 'guest 连接建立', timeout: 30000 });
  console.log('  连接已建立');

  await selectOption(host, '#resolution', '1440');
  await selectOption(host, '#fps', '60');

  // 把运动窗口重新提到最前：上面新建/跳转页面可能已经把驱动窗口抬起来盖住它了，
  // 而采集的是「整个屏幕」—— 盖上去的那部分会被一起采进去，污染数据。
  await motion.bringToFront();
  await sleep(800);

  await click(host, '#btnShare');
  console.log('  已点共享');

  // 自动选源失败时浏览器会弹出选择框，这时需要人点一下 —— 等足 2 分钟并给出提示
  const t0 = Date.now();
  let hinted = false;
  for (;;) {
    const sharing = await host.evaluate(() => window.__screenShare?.state?.sharing === true).catch(() => false);
    if (sharing) break;
    if (!hinted && Date.now() - t0 > 8000) {
      console.log('');
      console.log('  ⏳ 还没有开始采集 —— 屏幕上应该弹出了屏幕选择框，');
      console.log('     请在里面选「整个屏幕 / Entire screen」（不要选窗口）。');
      console.log('');
      hinted = true;
    }
    if (Date.now() - t0 > 120000) throw new Error('共享未启动（屏幕选择框一直没选？）');
    await sleep(500);
  }

  await waitFor(guest, () => {
    const s = window.__screenShare.state.peer.remoteStream;
    return s && s.getVideoTracks().length > 0;
  }, { label: 'guest 收到视频轨道', timeout: 60000 });

  // 采集源的真实参数 + label（label 就是浏览器实际选中的那个源的名字）——
  // 「2K 是真实采集还是放大」「有没有选错窗口」只有这里能回答
  const cap = await host.evaluate(() => {
    const t = window.__screenShare.state.localScreen?.getVideoTracks?.()[0];
    return t ? { ...t.getSettings(), label: t.label } : null;
  });
  if (cap) {
    console.log(`  采集源: ${cap.label}`);
    console.log(`  采集参数: ${cap.width}×${cap.height} @ ${cap.frameRate} fps`);
    // 必须是整屏/屏幕源：按窗口标题选源一旦失败会退化成采集别的源，帧率数据就废了
    const isScreen = /screen|screen:|整个屏幕|Entire screen/i.test(cap.label);
    note(isScreen, `选中的源是整个屏幕（实际: ${cap.label}）`);
    if (cap.width < TARGET_W || cap.height < TARGET_H) {
      console.log(`  ⚠ 实际采集 ${cap.width}×${cap.height} —— 2K 档位在放大，不是真实像素（README 已知限制 2）`);
    }
  }

  await guest.bringToFront();
  await guest.evaluate(() => window.__screenShare.start());   // 启动统计面板的采样循环

  // ── 有效性预检 ──
  // 采集的是「整个屏幕」，所以屏幕上必须只有运动画面。只要屏幕上还压着别的窗口
  // （比如浏览器、播放器），采到的就是那些静态内容，帧率和码率会低得离谱，
  // 而「受限原因」还会显示「无」—— 一路误导人。宁可提前失败，也不要产出假数据。
  console.log('\n  预检 15 秒：确认采到的确实是运动画面…');
  await sleep(15000);
  const pre = await host.evaluate(() => window.__screenShare.stats()?.outVideo);
  const preFps = pre?.fps ?? 0;
  const preBitrate = pre?.bitrate ?? 0;
  const preOk = preFps >= 35 && preBitrate >= 2e6;
  console.log(`  预检结果: 发送 ${preFps.toFixed(1)} fps · ${(preBitrate / 1e6).toFixed(2)} Mbps`);
  if (!preOk) {
    const shot = desktopShot(path.join(__dirname, '..', '验收预检截图.png'));
    console.log('');
    console.log('  ✗ 预检不通过：采到的画面不像全屏运动内容（帧率或码率过低）。');
    console.log('    最常见的原因：屏幕上还有别的窗口（浏览器、播放器、聊天软件…）盖在运动窗口上面，');
    console.log('    被一起采进去了。请关掉其他窗口后重跑，或加 --force 强制继续（结果不可信）。');
    if (shot) console.log(`    已截图存证: ${shot}（可以看到当时屏幕上是什么）`);
    console.log('');
    if (!process.argv.includes('--force')) {
      throw new Error('预检未通过：屏幕上可能有其他窗口遮挡，测出来的数字不可信');
    }
    console.log('  （--force 已指定，继续，但结论仅供参照）');
    problems.push('预检未通过：可能采到了运动画面以外的内容');
  }

  // ─── 3. 采样 ───
  // 两边都要采：分辨率/帧率/丢帧在接收端，编码器/受限原因在发送端（接收端没有 outVideo）。
  const totalS = Math.round(DURATION_MIN * 60);
  console.log(`\n═══ 3. 采样 ${DURATION_MIN} 分钟（前 ${WARMUP_S} 秒预热不计入判定）═══`);
  const samples = [];
  let lastT = 0;
  for (let i = 0; i < totalS; i++) {
    const [g, h] = await Promise.all([
      guest.evaluate(() => window.__screenShare.stats()),
      host.evaluate(() => window.__screenShare.stats()),
    ]);
    if (g && g.t !== lastT) {
      lastT = g.t;
      samples.push({
        at: i + 1,
        // —— 接收端 ——
        fps: g.inVideo?.fps ?? null,
        width: g.inVideo?.width ?? null,
        height: g.inVideo?.height ?? null,
        bitrate: g.inVideo?.bitrate ?? null,
        decoded: g.inVideo?._frames ?? 0,
        dropped: g.inVideo?.dropped ?? 0,
        lost: g.inVideo?.lost ?? 0,
        received: g.inVideo?.received ?? 0,
        freezes: g.inVideo?.freezeCount ?? 0,
        // —— 发送端 ——
        outFps: h.outVideo?.fps ?? null,
        outBitrate: h.outVideo?.bitrate ?? null,
        limitation: h.outVideo?.qualityLimitation ?? null,
        encoder: h.outVideo?.encoder ?? null,
        powerEfficient: h.outVideo?.powerEfficient ?? null,
        resChanges: h.outVideo?.resolutionChanges ?? 0,
        // —— 链路 ——
        relay: g.conn?.relay ?? null,
        localType: g.conn?.localType ?? null,
        remoteType: g.conn?.remoteType ?? null,
        rtt: g.conn?.rtt ?? null,
      });
    }
    if ((i + 1) % 15 === 0) {
      const last = samples[samples.length - 1];
      process.stdout.write(`  [${String(i + 1).padStart(4)}s] 发送 ${last?.outFps?.toFixed(0) ?? '—'} fps · `
        + `接收 ${last?.fps?.toFixed(0) ?? '—'} fps · `
        + `${(last?.bitrate / 1e6)?.toFixed(1) ?? '—'} Mbps · 丢帧 ${last?.dropped ?? 0} · 丢包 ${last?.lost ?? 0}\n`);
    }
    await sleep(1000);
  }

  // ─── 4. 判定 ───
  console.log('\n═══ 4. 判定 ═══');
  const steady = samples.filter((s) => s.at > WARMUP_S && s.fps != null);
  if (!steady.length) throw new Error('没有采到有效样本，guest 可能根本没在解码');

  const fpsArr = steady.map((s) => s.fps).sort((a, b) => a - b);
  const avg = fpsArr.reduce((a, b) => a + b, 0) / fpsArr.length;
  const p5 = fpsArr[Math.floor(fpsArr.length * 0.05)];
  const min = fpsArr[0];
  const below = steady.filter((s) => s.fps < FPS_FLOOR).length;

  const first = steady[0], last = steady[steady.length - 1];
  const dDecoded = last.decoded - first.decoded;
  const dDropped = last.dropped - first.dropped;
  const dLost = last.lost - first.lost;
  const dReceived = last.received - first.received;
  const dropPct = dDecoded > 0 ? (dDropped / dDecoded) * 100 : 0;
  const lossPct = (dReceived + dLost) > 0 ? (dLost / (dReceived + dLost)) * 100 : 0;

  const w = last.width, h = last.height;
  const encoder = last.encoder || '（读取不到，接收端无编码统计）';
  const hw = last.powerEfficient === true;
  const steadyLimits = new Set(steady.map((s) => s.limitation).filter((x) => x != null));
  const relay = last.relay;
  const outFpsAvg = steady.reduce((a, s) => a + (s.outFps || 0), 0) / steady.length;

  console.log(`  接收分辨率: ${w}×${h}`);
  console.log(`  接收帧率:   平均 ${avg.toFixed(1)} · p5 ${p5.toFixed(1)} · 最低 ${min.toFixed(1)} fps`
    + `（${steady.length} 个样本，低于 ${FPS_FLOOR} 的 ${below} 个）`);
  console.log(`  发送帧率:   平均 ${outFpsAvg.toFixed(1)} fps`);
  console.log(`  码率:       平均 ${(steady.reduce((a, s) => a + (s.bitrate || 0), 0) / steady.length / 1e6).toFixed(1)} Mbps`);
  console.log(`  丢帧率:     ${dropPct.toFixed(2)}%  （解码 ${dDecoded} 帧，丢 ${dDropped}）`);
  console.log(`  丢包率:     ${lossPct.toFixed(2)}%  （收 ${dReceived} 包，丢 ${dLost}）`);
  console.log(`  编码器:     ${encoder} · 硬件加速 ${hw}`);
  console.log(`  受限原因:   ${steadyLimits.size ? [...steadyLimits].join('/') : '（读取不到）'}`);
  console.log(`  链路:       ${last.localType} → ${last.remoteType} · RTT ${last.rtt?.toFixed(0) ?? '—'}ms · `
    + `${relay ? '中转' : '直连'}`);
  console.log(`  累计冻结:   ${last.freezes} 次`);
  console.log('');

  note(w === TARGET_W && h === TARGET_H,
    `接收分辨率 == ${TARGET_W}×${TARGET_H}（实测 ${w}×${h}）`);
  note(avg >= FPS_FLOOR && p5 >= FPS_FLOOR,
    `帧率持续 ≥ ${FPS_FLOOR}（平均 ${avg.toFixed(1)}，p5 ${p5.toFixed(1)}）`);
  note(dropPct < 1, `丢帧率 < 1%（实测 ${dropPct.toFixed(2)}%）`);
  note(lossPct < 1, `丢包率 < 1%（实测 ${lossPct.toFixed(2)}%）`);
  note(hw, `走硬件编码（${encoder}）`);
  const limitText = steadyLimits.size ? [...steadyLimits].join('/') : '（读取不到）';
  note(steadyLimits.size === 1 && DONE([...steadyLimits][0]),
    `编码受限原因是「无」（实测 ${limitText}）`);
  note(relay === false, `链路是直连而非中转（${last.localType} → ${last.remoteType}）`);
  if (cap) note(cap.width >= TARGET_W && cap.height >= TARGET_H,
    `真实采集到 ${TARGET_W}×${TARGET_H} 像素（实测采集源 ${cap.width}×${cap.height}，不足即为放大）`);

  // ─── 5. 存档 ───
  const lines = [];
  lines.push('2K@60 验收结果');
  lines.push('='.repeat(46));
  lines.push(`时间: ${new Date().toLocaleString('zh-CN')}`);
  lines.push(`桌面分辨率: ${screenW}×${screenH}`);
  lines.push(`源渲染帧率: ${srcFps.toFixed(1)} fps`);
  if (cap) lines.push(`采集源实际参数: ${cap.width}×${cap.height} @ ${cap.frameRate} fps`);
  lines.push(`接收分辨率: ${w}×${h}`);
  lines.push(`接收帧率: 平均 ${avg.toFixed(1)} / p5 ${p5.toFixed(1)} / 最低 ${min.toFixed(1)} fps`
    + `（低于 ${FPS_FLOOR} 的有 ${below}/${steady.length}）`);
  lines.push(`发送帧率: 平均 ${outFpsAvg.toFixed(1)} fps`);
  lines.push(`丢帧率 ${dropPct.toFixed(2)}% · 丢包率 ${lossPct.toFixed(2)}%`);
  lines.push(`编码器 ${encoder} · 硬件加速 ${hw} · 受限原因 ${limitText}`);
  lines.push(`链路 ${last.localType} → ${last.remoteType} · RTT ${last.rtt?.toFixed(0) ?? '—'}ms · ${relay ? '中转' : '直连'}`);
  lines.push('');
  lines.push(problems.length ? `结论：${problems.length} 项未达标` : '结论：全部达标');
  for (const p of problems) lines.push('  ✗ ' + p);
  const outFile = path.join(__dirname, '..', '验收结果.txt');
  fs.writeFileSync(outFile, lines.join('\r\n'), 'utf8');

  console.log('\n═══════════════════════════════');
  if (problems.length) {
    console.log(`结论：${problems.length} 项未达标`);
    process.exitCode = 1;
  } else {
    console.log('结论：2K@60 全部达标 ✅');
  }
  console.log(`结果已保存到: ${outFile}`);
} catch (err) {
  console.error('\n验收测试异常终止:', err.message);
  process.exitCode = 1;
} finally {
  if (motionBrowser) await motionBrowser.close().catch(() => {});
  if (driverBrowser) await driverBrowser.close().catch(() => {});
}
