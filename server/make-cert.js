import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import selfsigned from 'selfsigned';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const certDir = path.join(__dirname, '..', 'certs');
export const keyPath = path.join(certDir, 'key.pem');
export const certPath = path.join(certDir, 'cert.pem');

/** 收集本机所有非回环 IPv4 地址。手机要通过这些地址之一访问，必须进 SAN。 */
export function lanIPv4() {
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

/** 已有证书的 SAN 是否覆盖了全部当前 IP。 */
export function certCoversAll(certPem, ips) {
  try {
    const san = new crypto.X509Certificate(certPem).subjectAltName ?? '';
    // 只取 IPv4 点分四段，避免把 IPv6 的 ::1 截成 "0" 塞进覆盖集合
    const covered = new Set([...san.matchAll(/IP Address:(\d{1,3}(?:\.\d{1,3}){3})/g)].map((m) => m[1]));
    return ips.every((ip) => covered.has(ip));
  } catch {
    return false;
  }
}

/** 带网卡名的局域网地址清单。启动信息用它标注哪一行是虚拟网卡的地址。 */
export function lanIPv4Detailed() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, ip: a.address });
    }
  }
  return out;
}

/**
 * 生成自签证书。已存在且覆盖当前全部 IP 则复用，否则自动重签（除非 force 则总是重签）。
 *
 * SAN 里同时写入 localhost / 127.0.0.1 / ::1 和全部局域网 IP —— 缺了局域网 IP 的话，
 * 手机用 https://192.168.x.x 访问时 Chrome 会报 ERR_CERT_COMMON_NAME_INVALID，
 * 这个错误在安卓上比 ERR_CERT_AUTHORITY_INVALID 更难绕过。
 *
 * 自动重签是给虚拟组网准备的：装好 Tailscale/ZeroTier 后会多出一张虚拟网卡及其 IP，
 * 证书 SAN 里没有它，手机上访问就会报证书错误。旧证书直接复用会漏掉这一步。
 */
export async function ensureCert({ force = false } = {}) {
  const existing = !force && fs.existsSync(keyPath) && fs.existsSync(certPath);
  if (existing && certCoversAll(fs.readFileSync(certPath, 'utf8'), lanIPv4())) {
    return { created: false, ips: lanIPv4() };
  }

  fs.mkdirSync(certDir, { recursive: true });
  const ips = lanIPv4();

  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'screen-share.local' }],
    {
      // EC P-256 而非 RSA：生成瞬时完成（纯 JS 的 RSA 2048 要等好几秒），
      // 且 Chrome / 安卓 / Edge 对 ECDSA 的支持早已完整。
      keyType: 'ec',
      curve: 'P-256',
      algorithm: 'sha256',
      notAfterDate: new Date(Date.now() + 3650 * 24 * 3600 * 1000),
      extensions: [
        { name: 'basicConstraints', cA: false },
        // EC 密钥的用途是 digitalSignature，不是 keyEncipherment（那是 RSA 的）
        { name: 'keyUsage', digitalSignature: true },
        { name: 'extKeyUsage', serverAuth: true },
        {
          name: 'subjectAltName',
          altNames: [
            { type: 2, value: 'localhost' },
            { type: 7, ip: '127.0.0.1' },
            { type: 7, ip: '::1' },
            ...ips.map((ip) => ({ type: 7, ip })),
          ],
        },
      ],
    }
  );

  fs.writeFileSync(keyPath, pems.private, { mode: 0o600 });
  fs.writeFileSync(certPath, pems.cert);
  return { created: true, ips };
}

// 作为脚本直接运行时（npm run cert）
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const force = process.argv.includes('--force');
  const { created, ips } = await ensureCert({ force });
  console.log(created ? '已生成自签证书（覆盖当前全部 IP）：' : '证书已存在且覆盖当前全部 IP，复用：');
  console.log('  ' + certPath);
  console.log('  ' + keyPath);
  console.log('证书覆盖的局域网地址：');
  for (const ip of ips) console.log('  https://' + ip + ':8443');
  if (!ips.length) console.log('  (未检测到局域网 IPv4 地址，手机可能无法直接访问)');
}
