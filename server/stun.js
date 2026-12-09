/**
 * 迷你 STUN 服务器（只实现 Binding 请求，RFC 5389）。
 *
 * ── 为什么需要它 ──
 *
 * Chrome 会把 host candidate 里的内网 IP 换成随机的 `xxxx.local`（mDNS 混淆），
 * 而且**屏幕采集授权不会关闭它** —— 源码里 `FilteringNetworkManager::CheckPermission()`
 * 只查询麦克风/摄像头两种权限，权限枚举里根本没有"屏幕采集"这一项。
 *
 * 后果：虚拟组网场景下，两端各自的 host candidate 都是 .local，而 mDNS 组播跨不过
 * overlay 链路，于是**双方都没有一个对方能发出的地址**，ICE 检查一个包都发不出去。
 *
 * ── 这个服务器的解法 ──
 *
 * STUN 返回的 srflx candidate 永远用真实 IP、**不做混淆**（libwebrtc 的
 * `Port::MaybeObfuscateAddress()` 对非 host 候选直接返回 false）。
 * 所以只要这个服务器能被虚拟网卡上的地址访问到，两端得到的就是各自的虚拟 IP ——
 * 必定可达、不依赖任何权限、也不依赖 mDNS 解析。
 *
 * 安全性：只应答 Binding 请求，回包 ≈ 请求大小（无放大效应），不存任何状态。
 */
import dgram from 'node:dgram';
import zlib from 'node:zlib';

const MAGIC_COOKIE = 0x2112a442;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const ATTR_FINGERPRINT = 0x8028;
const FINGERPRINT_XOR = 0x5354554e;

/** 按 TLV 遍历属性，返回 { type, value } 列表（长度按 4 字节对齐，RFC 5389 §15）。 */
function parseAttributes(buf, start) {
  const out = [];
  let i = start;
  while (i + 4 <= buf.length) {
    const type = buf.readUInt16BE(i);
    const len = buf.readUInt16BE(i + 2);
    const valueStart = i + 4;
    if (valueStart + len > buf.length) break;
    out.push({ type, value: buf.subarray(valueStart, valueStart + len) });
    i = valueStart + len + ((4 - (len % 4)) % 4);   // 补齐到 4 字节边界
  }
  return out;
}

/** 组装 XOR-MAPPED-ADDRESS：把看到的来源地址按 RFC 5389 §15.2 异或后回给客户端。 */
function xorMappedAddress(ip, port) {
  const attr = Buffer.alloc(12);
  attr.writeUInt16BE(ATTR_XOR_MAPPED_ADDRESS, 0);
  attr.writeUInt16BE(8, 2);                       // 属性长度
  attr.writeUInt8(0, 4);                          // reserved
  attr.writeUInt8(0x01, 5);                       // family = IPv4
  attr.writeUInt16BE(port ^ (MAGIC_COOKIE >>> 16), 6);
  const octets = ip.split('.').map(Number);
  const cookie = [
    (MAGIC_COOKIE >>> 24) & 0xff, (MAGIC_COOKIE >>> 16) & 0xff,
    (MAGIC_COOKIE >>> 8) & 0xff, MAGIC_COOKIE & 0xff,
  ];
  for (let i = 0; i < 4; i++) attr.writeUInt8(octets[i] ^ cookie[i], 8 + i);
  return attr;
}

/** FINGERPRINT：CRC32(消息到此为止) ^ 0x5354554E，必须放在最后一个属性。 */
function fingerprintAttribute(message) {
  const attr = Buffer.alloc(8);
  attr.writeUInt16BE(ATTR_FINGERPRINT, 0);
  attr.writeUInt16BE(4, 2);
  attr.writeUInt32BE((zlib.crc32(message) ^ FINGERPRINT_XOR) >>> 0, 4);
  return attr;
}

function buildResponse(transactionId, ip, port, { withFingerprint }) {
  const body = xorMappedAddress(ip, port);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(BINDING_SUCCESS, 0);
  // 长度字段要包含 FINGERPRINT（如果加），所以先把总长度算出来
  header.writeUInt16BE(body.length + (withFingerprint ? 8 : 0), 2);
  header.writeUInt32BE(MAGIC_COOKIE, 4);
  transactionId.copy(header, 8);

  let msg = Buffer.concat([header, body]);
  if (withFingerprint) msg = Buffer.concat([msg, fingerprintAttribute(msg)]);
  return msg;
}

/**
 * 启动 STUN 服务器。
 * @returns {{ port: number, close: () => void, stats: { requests: number } }}
 */
export function startStunServer({ port = 3478, host = '0.0.0.0', log = () => {} } = {}) {
  const socket = dgram.createSocket('udp4');
  const stats = { requests: 0, responses: 0, malformed: 0 };

  socket.on('message', (msg, rinfo) => {
    // 最小合法请求 = 20 字节头
    if (msg.length < 20 || msg.readUInt16BE(0) !== BINDING_REQUEST
        || msg.readUInt32BE(4) !== MAGIC_COOKIE) {
      stats.malformed++;
      return;
    }
    const transactionId = msg.subarray(8, 20);
    stats.requests++;
    // 请求带 FINGERPRINT 时，回包也带一个（RFC 5389 §15.5 建议；libwebrtc 会校验）
    const withFingerprint = parseAttributes(msg, 20).some((a) => a.type === ATTR_FINGERPRINT);
    try {
      socket.send(buildResponse(transactionId, rinfo.address, rinfo.port, { withFingerprint }),
        rinfo.port, rinfo.address);
      stats.responses++;
    } catch { /* 客户端已经走了，忽略 */ }
  });

  socket.on('error', (err) => log(`[stun] 出错（已忽略）: ${err.message}`));
  socket.bind(port, host, () => log(`[stun] 监听 ${host}:${port}`));

  return { port, stats, close: () => { try { socket.close(); } catch {} } };
}

// 允许直接运行做自检：node server/stun.js
if (process.argv[1] && process.argv[1].endsWith('stun.js')) {
  const s = startStunServer({ log: console.log });
  console.log('STUN 服务器已启动，Ctrl+C 退出');
  setInterval(() => {
    if (s.stats.requests) console.log(`  已应答 ${s.stats.responses} / ${s.stats.requests} 个请求`);
  }, 5000);
}
