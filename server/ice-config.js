import crypto from 'node:crypto';
import { lanIPv4 } from './make-cert.js';
import { localTurnServers } from './local-turn.js';

/**
 * ICE 服务器清单。
 *
 * 这些 STUN 服务器是实测可用的（2026-10）。注意 stun.stunprotocol.org:3478
 * 已失效（DNS 解析不了），不要加回来。
 *
 * 但 STUN 只能打洞，**无法穿透对称 NAT / 运营商级 NAT（CGNAT）**——
 * 跨网场景（手机流量、校园网）恰恰经常是这类网络，所以 TURN 是必需项而非可选项。
 * TURN 通过环境变量注入，没配就走纯 STUN，此时连接失败率会明显偏高。
 */
const PUBLIC_STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
  'stun:stun.nextcloud.com:443',
];

/** 自建 STUN 的端口（server/stun.js 监听在全部网卡上，含虚拟网卡）。 */
export const LOCAL_STUN_PORT = Number(process.env.STUN_PORT || 3478);

/**
 * 自建 STUN 的地址清单 —— 每个本机 IPv4 一个，其中包含虚拟组网的虚拟 IP。
 *
 * 这是跨网场景的**关键一环**：Chrome 会把 host candidate 混淆成 xxxx.local，
 * 而屏幕采集授权不关闭这个混淆（只有麦克风/摄像头会），于是两端在虚拟网里
 * 谁都拿不出一个对方能发出的真实地址。STUN 返回的 srflx 不混淆，
 * 两端因此各拿到自己的虚拟 IP，连接就能建立。
 *
 * 够不到的地址（比如对端在流量下、够不到局域网 IP）会自然超时，不影响其他候选。
 */
function localStunServers() {
  return lanIPv4().map((ip) => ({ urls: `stun:${ip}:${LOCAL_STUN_PORT}` }));
}

/** 时限凭证有效期（秒）。coturn 会拒绝过期凭证，签短一点更安全。 */
const TURN_TTL_SECONDS = 6 * 3600;

/**
 * 用 coturn 的 `use-auth-secret` 模式签发时限凭证。
 *
 * 比在配置里写死账号密码安全：凭证会过期，且 TURN 服务器不用存密码。
 * 算法即 coturn 文档里的 REST API 方式：
 *   username   = "<过期时间戳>:<用户标识>"
 *   credential = base64(HMAC-SHA1(secret, username))
 */
function makeTurnCredential(secret, userId) {
  const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS}:${userId}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

function turnServers() {
  const urls = (process.env.TURN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!urls.length) return [];

  // 模式一（推荐）：共享密钥 + 时限凭证
  const secret = process.env.TURN_STATIC_SECRET;
  if (secret) {
    const { username, credential } = makeTurnCredential(secret, 'screenshare');
    return [{ urls, username, credential }];
  }

  // 模式二：静态账号密码
  if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    return [
      {
        urls,
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      },
    ];
  }

  console.warn('[ice] 检测到 TURN_URLS 但未提供凭证，TURN 将被忽略');
  return [];
}

let cloudflareTurnCache = null;
let cloudflareTurnExpiresAt = 0;

async function cloudflareTurnServers() {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID;
  const apiToken = process.env.CLOUDFLARE_TURN_KEY_API_TOKEN;
  if (!keyId || !apiToken) return [];
  if (cloudflareTurnCache && cloudflareTurnExpiresAt > Date.now()) {
    return cloudflareTurnCache;
  }

  const ttl = 3600;
  const response = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl }),
    }
  );
  if (!response.ok) {
    throw new Error(`Cloudflare TURN credential error: HTTP ${response.status}`);
  }
  const data = await response.json();
  cloudflareTurnCache = Array.isArray(data.iceServers) ? data.iceServers : [];
  cloudflareTurnExpiresAt = Date.now() + (ttl - 120) * 1000;
  return cloudflareTurnCache;
}

/**
 * 返回给浏览器的 RTCConfiguration。
 * 每次调用都重新签发（时限凭证会过期），所以调用方不要缓存太久。
 */
export async function iceConfig() {
  const localTurn = localTurnServers();
  const turn = [...localTurn, ...turnServers(), ...(await cloudflareTurnServers())];
  if (!turn.length) {
    console.warn('[ice] 未配置 TURN —— 对称 NAT / 校园网环境下可能连不上');
  }
  return {
    iceServers: [...localStunServers(), ...PUBLIC_STUN.map((urls) => ({ urls })), ...turn],
    // 提前收集候选，缩短建连首帧时间
    iceCandidatePoolSize: 4,
  };
}

/** 供自检页显示用：不泄露凭证，只说清配置了什么。 */
export function iceSummary() {
  const turn = turnServers();
  const cloudflareConfigured = !!(
    process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_KEY_API_TOKEN
  );
  return {
    stunCount: PUBLIC_STUN.length,
    localStunUrls: localStunServers().map((s) => s.urls),
    localTurnConfigured: localTurnServers().length > 0,
    turnConfigured: turn.length > 0 || cloudflareConfigured,
    turnUrls: turn.flatMap((t) => t.urls),
    cloudflareTurnConfigured: cloudflareConfigured,
  };
}
