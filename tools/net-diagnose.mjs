#!/usr/bin/env node
/**
 * 网络诊断 —— 排查"WiFi 连上了但没有网络"。
 *
 * 为什么不直接用 PowerShell 写：
 *   Windows PowerShell 5.1 用系统 ANSI 代码页读取 .ps1 脚本，中文字面量会被读坏，
 *   而且某些汉字的字节里恰好含引号字符，会直接破坏语法。
 *   所以这里让 PowerShell 只输出纯 ASCII 的 JSON，中文全部在 Node 这边处理。
 *
 * 用法：node tools/net-diagnose.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const probe = path.join(__dirname, 'net-probe.ps1');
const tmpJson = path.join(os.tmpdir(), `net-probe-${Date.now()}.json`);

const lines = [];
const out = (s = '') => { lines.push(s); console.log(s); };
const section = (t) => { out(); out(`═══ ${t} ═══`); };

function run() {
  try {
    execFileSync('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', probe, tmpJson,
    ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 });
  } catch (err) {
    console.error('采集失败:', err.message);
    process.exit(1);
  }
  if (!fs.existsSync(tmpJson)) {
    console.error('采集脚本没有产出结果文件');
    process.exit(1);
  }
  // PowerShell 的 [Text.Encoding]::UTF8 会写入 BOM，JSON.parse 不认，先剥掉
  const text = fs.readFileSync(tmpJson, 'utf8').replace(/^﻿/, '');
  return JSON.parse(text);
}

const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const isApipa = (ip) => ip.startsWith('169.254.');

/**
 * 直接调用 netsh 并用正确的编码解码。
 *
 * 为什么不走 PowerShell：PowerShell 会把原生命令的输出重新编码一遍，
 * 中文 SSID 必然变成乱码（试过设 OutputEncoding，无效）。
 * 这里拿原始字节自己解码就没这个问题。
 *
 * 编码判定：先按 UTF-8 解，出现替换字符 U+FFFD 说明原始字节不是 UTF-8，
 * 再退回 GBK。这样无论调用方是 UTF-8 控制台还是 GBK 控制台都能正确显示。
 */
function netsh(args) {
  let buf;
  try {
    buf = execFileSync('netsh', args, { timeout: 20000 });
  } catch {
    return '';
  }
  const utf8 = new TextDecoder('utf-8').decode(buf);
  if (!utf8.includes('�')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
}

const wlanProfiles = () => {
  const txt = netsh(['wlan', 'show', 'profiles']);
  return txt.split(/\r?\n/)
    .map((l) => (l.match(/:\s*(.+?)\s*$/)?.[1] ?? '').trim())
    .filter((s) => s && !/Policy|策略/.test(s));
};

let d;
try {
  d = run();
} finally {
  try { fs.unlinkSync(tmpJson); } catch {}
}

out();
out('网络诊断');
out('═══════════════════════════════════════════════');

// ── 1. 当前网络 ──
section('1. 当前网络');
const profiles = d.profiles ?? [];
if (profiles.length) {
  for (const p of profiles) out(`  网络名称: ${p.name}   (Windows 判定: ${p.connectivity})`);
} else {
  out('  没有活动连接');
}

const wifiText = netsh(['wlan', 'show', 'interfaces']);
const wifiSsid = /^\s*SSID\s*:\s*(.+)$/m.exec(wifiText);
if (wifiSsid) out(`  WiFi SSID: ${wifiSsid[1].trim()}`);
const signal = /^\s*(?:信号|Signal)\s*:\s*(.+)$/m.exec(wifiText);
if (signal) out(`  信号强度: ${signal[1].trim()}`);
const rxRate = /^\s*(?:接收速率|Receive rate)\s*:\s*(.+)$/m.exec(wifiText);
if (rxRate) out(`  接收速率: ${rxRate[1].trim()}`);

// ── 2. IP 配置 ──
// 只关心【有默认路由那块网卡】的地址。闲置网卡（没插网线的以太网等）会一直挂着
// 169.254.x.x 的陈旧地址，把它们算进来会得出完全错误的结论 —— 明明活动连接是好的。
const routes = d.routes ?? [];
const activeIface = routes[0]?.iface ?? null;
const allAddrs = (d.addresses ?? []).filter((a) => a.ip !== '127.0.0.1');
const addrs = activeIface ? allAddrs.filter((a) => a.iface === activeIface) : allAddrs;
const idleAddrs = allAddrs.filter((a) => !addrs.includes(a));

section('2. IP 配置');
if (!addrs.length) out('  ✗ 活动连接没有拿到任何 IPv4 地址');
for (const a of addrs) {
  let note = '';
  if (isApipa(a.ip)) note = '   ← 自动私有地址(APIPA)，DHCP 没成功';
  else if (isPrivate(a.ip)) note = '   (内网地址)';
  out(`  ${a.ip}/${a.prefixLength}  网卡=${a.iface}  来源=${a.origin}${note}`);
}
for (const s of d.dns ?? []) {
  if (!activeIface || s.iface === activeIface) {
    out(`  DNS 服务器: ${s.servers.join(', ')}   (网卡=${s.iface})`);
  }
}
if (idleAddrs.length) {
  out(`  （另有 ${idleAddrs.length} 个闲置网卡的地址已忽略：`
    + idleAddrs.map((a) => a.iface).filter((v, i, s) => s.indexOf(v) === i).join('、') + '）');
}

// ── 3. 默认路由 ──
section('3. 默认路由');
if (!routes.length) out('  ✗ 没有默认路由');
else for (const r of routes) out(`  经 ${r.nextHop}  网卡=${r.iface}  度量=${r.metric}`);

// ── 4. 连通性 ──
section('4. 连通性测试');
const p = d.ping ?? {};
if (p.gatewayAddr) {
  out(`  ping 网关 ${p.gatewayAddr} : ${p.gateway ? '✓ 通' : '✗ 不通'}`);
} else {
  out('  没有网关，跳过网关测试');
}
out(`  ping 公网IP 223.5.5.5 : ${p.publicIp ? '✓ 通' : '✗ 不通'}   (纯 IP，不依赖 DNS)`);

section('5. DNS 解析');
const dr = d.dnsResolve ?? {};
if (dr.ok) out(`  www.baidu.com → ${dr.ip}   ✓ DNS 正常`);
else out(`  ✗ DNS 解析失败: ${dr.error || '未知原因'}`);

// ── 6. 诊断结论 ──
section('结论');
const diag = [];
const apipa = addrs.some((a) => isApipa(a.ip));

if (!addrs.length) {
  diag.push('✗ 完全没拿到 IP 地址 —— DHCP 失败。热点可能已满、或做了 MAC 限制。');
  diag.push('  试试：忘记网络后重连；或关闭"随机硬件地址"再连。');
} else if (apipa) {
  diag.push('✗ 只拿到 169.254.x.x 自动私有地址 —— 这是 DHPC 没成功的标志。');
  diag.push('  地址是 Windows 自己编的，出不了网。');
  diag.push('  试试：忘记网络后重连；或关闭"随机硬件地址"再连。');
} else if (!routes.length) {
  diag.push('✗ 有 IP 但没有默认路由 —— 流量不知道该往哪走，所以出不去。');
  diag.push('  通常是 DHCP 只发了地址没发网关，或 AP 配置有问题。');
} else if (p.gateway === false) {
  diag.push('✗ 连网关都 ping 不通 —— 二层链路就不通。');
  diag.push('  可能是信号太差、被 AP 拉黑、或 MAC 被限制。');
  diag.push('  试试关闭"随机硬件地址"后重连。');
} else if (p.publicIp === false) {
  diag.push('✗ 网关通，但出不了外网 —— 问题在上游，不在你这台电脑。');
  diag.push('  这个热点/路由器本身没有连上互联网（比如那台手机没流量了、');
  diag.push('  或者需要网页认证而你还没登录）。');
  diag.push('  → 这种情况换一个网络最省事，修不了别人的路由器。');
} else if (!dr.ok) {
  diag.push('✗ 能出外网，只是 DNS 解析不了 —— 问题最轻，改 DNS 即可。');
  diag.push('  把网卡 DNS 改成 223.5.5.5 和 119.29.29.29 试试。');
} else {
  diag.push('✓ 一切正常，这个网络可以上网。');
  diag.push('  如果刚才连不上，可能是浏览器或代理设置的问题，不是网络问题。');
}
for (const line of diag) out('  ' + line);

// ── 7. 已保存的网络 ──
const saved = wlanProfiles().filter((s) => s && !/^(SSID|状态|State)/.test(s));
if (saved.length) {
  section('本机保存过的网络');
  out('  ' + saved.join('、'));
  out('');
  out('  提示：从这列表里挑一个「平时能上网」的网络做跨网测试更省事。');
}

// ── 保存 ──
const resultPath = path.join(__dirname, '..', '网络诊断结果.txt');
fs.writeFileSync(resultPath, lines.join('\r\n'), 'utf8');
out();
out(`结果已保存到: ${resultPath}`);
