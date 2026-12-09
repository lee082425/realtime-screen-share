#!/usr/bin/env node
/**
 * 网络监听 —— 连续采样，捕捉"一闪而过"的网络状态。
 *
 * 为什么需要它：Windows 发现某个网络没有互联网时，会在几秒内自动切回有网的那个，
 * 导致单次快照脚本永远抓不到问题网络的真实现场。这个脚本持续采样，
 * 只要状态发生变化就立刻记录，哪怕那个网络只存在 2 秒也跑不掉。
 *
 * 用法：node tools/net-watch.mjs [秒数，默认 90]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DURATION_S = Number(process.argv[2] || 90);
// 1 秒一次。快是关键 —— 采样太慢的话，短暂出现的网络会整个溜掉。
const INTERVAL_MS = 1000;

/** 直接调 netsh + 正确处理编码（PowerShell 会把中文 SSID 转成乱码） */
function netsh(args) {
  try {
    const buf = execFileSync('netsh', args, { timeout: 5000 });
    const utf8 = new TextDecoder('utf-8').decode(buf);
    if (!utf8.includes('�')) return utf8;
    try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
  } catch { return ''; }
}

/**
 * 读本机 IPv4 地址。
 * 走 Node 内置的 os.networkInterfaces()，毫秒级返回；
 * 之前用 PowerShell 查要花 3 秒，慢到会漏掉一闪而过的网络。
 */
function localIPv4() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      out.push({ iface: name, ip: a.address, apipa: a.address.startsWith('169.254.') });
    }
  }
  return out;
}

/** 取一份当前网络快照 */
function snapshot() {
  const wifi = netsh(['wlan', 'show', 'interfaces']);
  const ssid = (/^\s*SSID\s*:\s*(.+)$/m.exec(wifi)?.[1] ?? '(未连接)').trim();
  const state = (/^\s*(?:状态|State)\s*:\s*(.+)$/m.exec(wifi)?.[1] ?? '').trim();

  // WLAN 上的地址才是活动连接的；闲置网卡挂的是 169.254 陈旧地址，不算数
  const all = localIPv4();
  const wlan = all.find((a) => /wlan|无线/i.test(a.iface) && !a.apipa);
  const ip = wlan?.ip ?? '';

  return { ssid, state, ip, apipaOnly: !wlan && all.some((a) => a.apipa) };
}

const key = (s) => `${s.ssid}|${s.ip}`;

console.log();
console.log('网络监听中 —— 请现在就去切换网络');
console.log('═══════════════════════════════════════════════');
console.log(`采样 ${DURATION_S} 秒，每 ${INTERVAL_MS / 1000} 秒一次，网络有变化就记录`);
console.log();

const timeline = [];
const startedAt = Date.now();
let last = null;

const tick = () => {
  const s = snapshot();
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0);
  if (!last || key(s) !== key(last)) {
    timeline.push({ at: Number(elapsed), ...s });
    const ipNote = s.ip || (s.apipaOnly ? '169.254.x.x (自动私有地址)' : '(无)');
    console.log(`  [+${String(elapsed).padStart(3)}s] ${s.ssid.padEnd(24)} IP=${ipNote}  ${s.state}`);
    last = s;
  }
};

tick();
const timer = setInterval(() => {
  if ((Date.now() - startedAt) / 1000 >= DURATION_S) {
    clearInterval(timer);
    finish();
    return;
  }
  tick();
}, INTERVAL_MS);

function finish() {
  console.log();
  console.log('═══════════════════════════════════════════════');
  console.log('时间线');
  console.log('═══════════════════════════════════════════════');

  for (const e of timeline) {
    const ipNote = e.ip || (e.apipaOnly ? '169.254.x.x' : '(无)');
    console.log(`  +${String(e.at).padStart(3)}s  ${e.ssid.padEnd(24)} IP=${ipNote}`);
  }

  console.log();
  console.log('判读');
  console.log('─────────────────────────────────────────────');

  const target = timeline.find((e) => e.ssid && e.ssid !== 'lee' && e.ssid !== '(未连接)');
  if (!target) {
    console.log('  没有捕捉到除 lee 以外的网络。');
    console.log('  可能切换没成功，或者那个网络根本没连上过。');
    console.log('  再试一次，双击后立刻去连，不要等。');
  } else if (!target.ip) {
    console.log(`  抓到「${target.ssid}」：${target.apipaOnly
      ? '只拿到 169.254.x.x 自动私有地址' : '没拿到 IP 地址'}。`);
    console.log('  → DHCP 没成功。地址都没分到，自然上不了网。');
    console.log('  对策：忘记这个网络后重连；或关掉「随机硬件地址」再连。');
  } else {
    console.log(`  抓到「${target.ssid}」：拿到了有效 IP（${target.ip}）。`);
    console.log('  → DHCP 是成功的，地址正常分到了。');
    console.log('    那么问题不在你电脑这边，而在上游 ——');
    console.log('    这个热点/路由器自己没连上互联网（比如那台手机没流量、没信号，');
    console.log('    或者需要网页认证还没登录）。换一个网络最省事。');
  }

  const text = timeline.map((e) =>
    `+${e.at}s  ${e.ssid}  IP=${e.ip || (e.apipaOnly ? '169.254.x.x' : '(无)')}`).join('\r\n');
  const outFile = path.join(__dirname, '..', '网络监听结果.txt');
  fs.writeFileSync(outFile, text, 'utf8');
  console.log();
  console.log(`结果已保存到: ${outFile}`);
}

process.on('SIGINT', () => { clearInterval(timer); finish(); process.exit(0); });
