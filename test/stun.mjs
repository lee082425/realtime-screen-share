/**
 * 自建 STUN 服务器自检：用真实浏览器验证它能让本机拿到「真实地址」的 srflx 候选。
 *
 * 为什么必须用浏览器当裁判：
 *   STUN 报文的细节（XOR 编码、FINGERPRINT 校验）如果写错，自己写的客户端很可能
 *   跟着一起错。Chrome/Edge 会严格校验 FINGERPRINT，格式不对就直接丢弃响应 ——
 *   表现就是「一个候选都拿不到」，正好能当判据。
 *
 * 这一步验证的是跨网的关键链条：
 *   浏览器对 host 候选做 mDNS 混淆（屏幕采集授权也不解除）→ 只能靠 srflx 给出真实 IP
 *   → 所以这个 STUN 必须真的能应答。
 *
 * 用法：node test/stun.mjs（服务需已启动）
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

const problems = [];
const note = (ok, text) => { console.log(`  ${ok ? '✓' : '✗'} ${text}`); if (!ok) problems.push(text); };

const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--ignore-certificate-errors', '--no-first-run'],
});

try {
  const page = await browser.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });

  console.log('\n═══ 服务声明的自建 STUN 地址 ═══');
  const summary = await page.evaluate(async () => (await fetch('/api/ice-summary')).json());
  const urls = summary.localStunUrls ?? [];
  for (const u of urls) console.log('  ' + u);
  note(urls.length > 0, '服务给出了自建 STUN 地址清单');

  /** 在页面里用给定 STUN 收集候选，返回原始候选字符串。 */
  const gather = (stunUrl) => page.evaluate(async (url) => {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: url }] });
    pc.createDataChannel('probe');
    const lines = [];
    pc.onicecandidate = (e) => { if (e.candidate) lines.push(e.candidate.candidate); };
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const timer = setTimeout(resolve, 8000);        // STUN 不通时别卡死
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
      };
    });
    pc.close();
    return lines;
  }, stunUrl);

  console.log('\n═══ 逐个验证 ═══');
  for (const url of urls) {
    const expectIp = /stun:([\d.]+):/.exec(url)?.[1] ?? null;
    const lines = await gather(url);
    const srflx = lines
      .map((l) => l.split(' '))
      .filter((p) => p[7] === 'srflx')                 // candidate: foundation comp proto prio addr port typ
      .map((p) => ({ addr: p[4], port: p[5] }));

    if (!srflx.length) {
      note(false, `${url} 没有拿到 srflx 候选（STUN 无响应或回包格式不被浏览器接受）`);
      continue;
    }
    const match = srflx.find((c) => c.addr === expectIp);
    note(!!match, `${url} → srflx ${srflx.map((c) => c.addr + ':' + c.port).join(', ')}`
      + (match ? '（地址与网卡一致 ✓）' : `（期望 ${expectIp}，地址对不上！）`));
  }

  // 顺带确认 host 候选确实是被混淆的 —— 这是"必须自建 STUN"的根据
  console.log('\n═══ 对照：host 候选是不是被 mDNS 混淆了 ═══');
  const hostLines = (await gather(urls[0])).filter((l) => l.split(' ')[7] === 'host');
  const obscured = hostLines.filter((l) => /\.local/.test(l));
  console.log(`  host 候选 ${hostLines.length} 个，其中 .local 混淆 ${obscured.length} 个`);
  if (hostLines.length) {
    console.log('  示例: ' + hostLines[0].split(' ').slice(4, 8).join(' '));
  }
  console.log(obscured.length
    ? '  → 确认混淆存在，srflx 是唯一能给出真实地址的途径'
    : '  → 本机未出现混淆（headless 环境常见），结论以 srflx 为准');
} catch (err) {
  console.error('\n测试异常终止:', err.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}

console.log('\n═══════════════════════════════');
if (problems.length) {
  console.log(`结论：${problems.length} 项失败`);
  for (const p of problems) console.log('  ✗ ' + p);
  process.exitCode = 1;
} else {
  console.log('结论：自建 STUN 工作正常，srflx 给出了真实地址');
}
