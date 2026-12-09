/**
 * 冒烟测试：用本机已装的 Edge 加载页面，捕获 JS 报错，并检查自检页的判定结果。
 *
 * 用法：node test/smoke.mjs
 * 前提：服务已在 https://localhost:8443 运行
 */
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const BASE = process.env.BASE_URL || 'https://localhost:8443';

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

const executablePath = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!executablePath) {
  console.error('找不到 Edge 或 Chrome，无法运行测试');
  process.exit(1);
}

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: [
    '--ignore-certificate-errors',      // 自签证书
    '--use-fake-ui-for-media-stream',   // 自动同意麦克风授权
    '--use-fake-device-for-media-stream',
    '--use-gl=angle',
    '--enable-unsafe-swiftshader',
  ],
});

const problems = [];

async function checkPage(path, name) {
  const page = await browser.newPage();
  const errors = [];

  page.on('pageerror', (err) => errors.push('未捕获异常: ' + err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push('console.error: ' + msg.text());
  });
  page.on('requestfailed', (req) => {
    errors.push(`请求失败: ${req.url()} — ${req.failure()?.errorText}`);
  });
  // 404 不会触发 requestfailed，只会打一条 console.error，必须单独抓才看得到是哪个 URL
  page.on('response', (res) => {
    if (res.status() >= 400) errors.push(`HTTP ${res.status()}: ${res.url()}`);
  });

  await page.goto(BASE + path, { waitUntil: 'networkidle2', timeout: 20000 });
  // 给模块初始化和异步 API 探测留出时间
  await new Promise((r) => setTimeout(r, 1200));

  const info = await page.evaluate(() => ({
    title: document.title,
    hasMediaDevices: !!navigator.mediaDevices,
    secureContext: window.isSecureContext,
    gdm: typeof navigator.mediaDevices?.getDisplayMedia === 'function',
    verdict: document.getElementById('verdict')?.textContent?.trim() ?? null,
    status: document.getElementById('status')?.textContent?.trim() ?? null,
    createBtn: !!document.getElementById('btnCreate'),
  }));

  console.log(`\n── ${name} (${path}) ──`);
  console.log('  标题        :', info.title);
  console.log('  安全上下文  :', info.secureContext ? '✓' : '✗ 关键前提未满足');
  console.log('  mediaDevices:', info.hasMediaDevices ? '✓' : '✗');
  console.log('  getDisplayMedia:', info.gdm ? '✓ 支持' : '✗ 不支持');
  if (info.verdict) console.log('  自检判定    :', info.verdict);
  if (info.status) console.log('  状态栏      :', info.status);
  if (info.createBtn) console.log('  大厅渲染    : ✓');

  if (!info.secureContext) problems.push(`${name}: 不是安全上下文`);
  if (!info.hasMediaDevices) problems.push(`${name}: navigator.mediaDevices 不可用`);
  if (errors.length) {
    console.log('  ⚠ 报错:');
    for (const e of errors) console.log('    -', e);
    problems.push(`${name}: ${errors.length} 个报错`);
  } else {
    console.log('  报错        : 无');
  }

  await page.close();
  return info;
}

try {
  const home = await checkPage('/', '主界面');
  const diag = await checkPage('/diag', '设备自检');

  if (!home.createBtn) problems.push('主界面未渲染出创建按钮');

  console.log('\n════════════════════════════');
  if (problems.length) {
    console.log('结论：有问题\n');
    for (const p of problems) console.log('  ✗ ' + p);
    process.exitCode = 1;
  } else {
    console.log('结论：冒烟测试通过');
    console.log(diag.gdm
      ? '  本机支持屏幕采集 —— 可以做完整的双端测试'
      : '  本机不支持屏幕采集（headless 环境常见，不代表真实浏览器）');
  }
} catch (err) {
  console.error('\n测试异常终止:', err.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
