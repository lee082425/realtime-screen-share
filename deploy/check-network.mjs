#!/usr/bin/env node
/**
 * 宽带网络自检 —— 判定该走哪条部署路线。
 *
 * 原理：向多个 STUN 服务器发真实的绑定请求，拿回它们观测到的"我们的公网地址"，
 * 然后对比。这比看路由器的 WAN 口 IP 更可靠，因为它走的是真实的数据通路。
 *
 * 用法：node deploy/check-network.mjs
 */
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import os from 'node:os';

const MAGIC_COOKIE = 0x2112a442;
const TIMEOUT_MS = 3000;

// 用两台不同的 STUN 服务器，才能测出 NAT 的映射行为（锥形 vs 对称）
const STUN_SERVERS = [
  { host: 'stun.l.google.com', port: 19302, label: 'Google #1' },
  { host: 'stun.cloudflare.com', port: 3478, label: 'Cloudflare' },
];

/** 构造 STUN Binding Request（RFC 5389 头 + 12 字节事务 ID） */
function buildRequest() {
  const txId = crypto.randomBytes(12);
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(0x0001, 0);        // Binding Request
  buf.writeUInt16BE(0, 2);             // 属性长度
  buf.writeUInt32BE(MAGIC_COOKIE, 4);
  txId.copy(buf, 8);
  return { buf, txId };
}

/** 解析响应，取出 XOR-MAPPED-ADDRESS（0x0020）或 MAPPED-ADDRESS（0x0001） */
function parseResponse(buf) {
  if (buf.length < 20) return null;
  if (buf.readUInt16BE(0) !== 0x0101) return null;   // 非成功响应

  const attrLen = buf.readUInt16BE(2);
  let off = 20;
  const end = Math.min(20 + attrLen, buf.length);

  while (off + 4 <= end) {
    const type = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    const val = buf.subarray(off + 4, off + 4 + len);

    if (type === 0x0020 && val.length >= 8) {
      // XOR-MAPPED-ADDRESS：端口和地址都要跟 magic cookie 异或
      const port = val.readUInt16BE(2) ^ (MAGIC_COOKIE >>> 16);
      const ip = [0, 1, 2, 3]
        .map((i) => val[4 + i] ^ ((MAGIC_COOKIE >>> (24 - i * 8)) & 0xff))
        .join('.');
      return { ip, port, xor: true };
    }
    if (type === 0x0001 && val.length >= 8) {
      return { ip: `${val[4]}.${val[5]}.${val[6]}.${val[7]}`, port: val.readUInt16BE(2), xor: false };
    }
    // 属性按 4 字节对齐
    off += 4 + len + ((4 - (len % 4)) % 4);
  }
  return null;
}

/** 从一个固定的本地端口向指定 STUN 服务器发请求。固定本地端口是关键：
 *  只有从同一个本地端口出去，才能比较不同目标看到的映射是否一致。 */
function queryStun(server, localPort) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let done = false;

    const finish = (result) => {
      if (done) return;
      done = true;
      try { sock.close(); } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => finish({ ok: false, error: '超时无响应' }), TIMEOUT_MS);

    sock.on('error', (err) => { clearTimeout(timer); finish({ ok: false, error: err.message }); });
    sock.on('message', (msg) => {
      const mapped = parseResponse(msg);
      clearTimeout(timer);
      if (mapped) finish({ ok: true, ...mapped });
      else finish({ ok: false, error: '响应无法解析' });
    });

    sock.bind(localPort, () => {
      const { buf } = buildRequest();
      sock.send(buf, server.port, server.host, (err) => {
        if (err) { clearTimeout(timer); finish({ ok: false, error: err.message }); }
      });
    });
  });
}

const isPrivate = (ip) => {
  const [a, b] = ip.split('.').map(Number);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  return false;
};

/** 100.64.0.0/10 是运营商级 NAT（CGNAT）的保留段 —— 出现它基本就告别端口映射了 */
const isCgnat = (ip) => {
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
};

function localAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.internal || a.family === 'IPv4') out.push({ name, ...a });
    }
  }
  return out;
}

function hasIPv6() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv6' && !a.internal && !a.address.startsWith('fe80')) return true;
    }
  }
  return false;
}

// ══════════════════════════ 主流程 ══════════════════════════

console.log('\n宽带网络自检');
console.log('═══════════════════════════════════════════════');

const locals = localAddresses();
console.log('\n本机地址：');
for (const a of locals) console.log(`  ${a.address.padEnd(16)} ${a.name}`);
const hasV6 = hasIPv6();
console.log(`  IPv6: ${hasV6 ? '有全局地址' : '未检测到全局 IPv6 地址'}`);

if (!locals.length) {
  console.log('\n没有可用的 IPv4 地址，无法继续检测。');
  process.exit(1);
}

console.log('\n向 STUN 服务器发起真实请求…');

// 关键：两次查询都用同一个本地端口
const LOCAL_PORT = 54321;
const results = [];
for (const srv of STUN_SERVERS) {
  const r = await queryStun(srv, LOCAL_PORT);
  results.push({ srv, r });
  console.log(`  ${srv.label.padEnd(12)} ${r.ok ? `${r.ip}:${r.port}` : `失败（${r.error}）`}`);
}

const good = results.filter((x) => x.r.ok);

console.log('\n═══════════════════════════════════════════════');
console.log('判定');
console.log('═══════════════════════════════════════════════');

if (!good.length) {
  console.log('\n✗ 所有 STUN 服务器都不可达。');
  console.log('  最可能的原因：当前网络完全封禁了 UDP 出站。');
  console.log('  影响：WebRTC 只能靠 TURN over TCP/TLS 才能工作，延迟会明显上升。');
  process.exitCode = 1;
} else {
  const mapped = good[0].r;
  const localIp = locals.find((a) => a.name.toLowerCase().includes('wlan'))?.address
    ?? locals[0].address;

  console.log(`\n公网侧看到的地址: ${mapped.ip}:${mapped.port}`);
  console.log(`本机局域网地址  : ${localIp}`);

  // ── 判定 1：本机是否有公网 IP ──
  //
  // 注意区分两件不同的事：
  //   A. STUN 看到的出口地址是公网地址（几乎所有家庭宽带都满足）
  //   B. 这台机器自己就持有公网 IP，或它所在的那层 NAT 由自己控制
  // 只有 B 才意味着能做端口映射。只看 A 会得出"我有公网 IP，去映射端口吧"的错误结论，
  // 结果在校园网/公司网/运营商大内网里白忙一场。
  console.log('');
  const localIsPrivate = isPrivate(localIp);

  if (!localIsPrivate && mapped.ip === localIp) {
    console.log('✓ 本机直接持有公网 IP —— 无需任何 NAT 穿透，直接监听端口即可。');
  } else if (localIsPrivate) {
    console.log(`● 你在 NAT 之后：本机 ${localIp} 是私有地址，出口被映射为 ${mapped.ip}。`);

    if (isCgnat(mapped.ip)) {
      console.log('  出口地址落在 100.64.0.0/10 —— 运营商级 NAT（CGNAT）。');
      console.log('  ✗ 端口映射必然无效，因为你和许多用户共用这个公网 IP。');
      console.log('  应对：致电运营商申请「动态公网 IP」，或走内网穿透方案。');
    } else {
      console.log(`  出口地址 ${mapped.ip} 是公网地址。`);
      console.log('');
      console.log('  ⚠ 但"出口是公网地址"【不代表】你能做端口映射 ——');
      console.log('    关键在于出口的这一层 NAT 是不是你自己控制的：');
      console.log('      · 家里/宿舍自己拉的路由器   → 能，登录路由器做端口映射');
      console.log('      · 校园网 / 公司网 / 运营商大内网 → 不能，那层设备不归你管');
      console.log('');
      console.log('  若不确定，看一眼你本机 IP 的网段：像 10.x / 172.16-31.x / 192.168.x');
      console.log('  这类地址，如果是路由器自动分配的，通常可以做映射；');
      console.log('  如果是学校或公司统一分配的，就不行。');
    }
  } else {
    console.log(`● 出口地址 ${mapped.ip} 与本机地址 ${localIp} 不一致，存在 NAT 转换。`);
  }

  // ── 判定 2：NAT 映射行为（决定打洞成功率）──
  if (good.length === 2) {
    const a = good[0].r, b = good[1].r;
    console.log('');
    if (a.port === b.port) {
      console.log(`✓ NAT 映射一致（对两个目标都是端口 ${a.port}）—— 锥形 NAT。`);
      console.log('  打洞成功率高，多数情况下能直连，画质有保障。');
    } else {
      console.log(`✗ NAT 映射不一致（${a.port} vs ${b.port}）—— 对称 NAT。`);
      console.log('  打洞基本不会成功，流量将被迫全程走 TURN 中转。');
      console.log('  这正是不建议用云主机做 TURN 的原因：便宜云主机带宽只有 3–5 Mbps，');
      console.log('  扛不住 2K@60 所需的约 40 Mbps（进出各 20）。家宽上行反而是更优解。');
    }
  }
}

console.log('\n── 后续提示 ──');
if (isPrivate(locals[0].address) || locals[0].address.startsWith('10.')) {
  console.log('· 你当前在局域网内。上面的判定反映的是【当前所处网络】的情况，');
  console.log('  家里的宽带需要在【家里的电脑】上重跑本脚本才能得到准确结论。');
}
console.log('· 若该层 NAT 你能控制：路由器加端口映射 → 3478(TCP+UDP)、5349、49152-49200(UDP)。');
console.log('· 只要服务器一侧有公网入口（公网 IP 或穿透隧道），对方的对称 NAT 并不构成障碍 ——');
console.log('  对称 NAT 只影响"双方都在 NAT 后"的打洞，不影响主动连向公网地址。');
console.log('· 注意运营商普遍封禁 80/443，但对本项目无影响 ——');
console.log('  安全上下文只要求 https，用 https://域名:8443 同样满足，且证书走 DNS-01 验证不需要 80 端口。');
console.log('');
