import crypto from 'node:crypto';
import Turn from 'node-turn';
import { lanIPv4 } from './make-cert.js';

const TURN_PORT = Number(process.env.LOCAL_TURN_PORT || 3479);
let server = null;
let credentials = null;

export function startLocalTurn() {
  if (server) return credentials;

  const tailscaleIp = lanIPv4().find((ip) => ip.startsWith('100.'));
  credentials = {
    username: `screenshare-${crypto.randomBytes(6).toString('hex')}`,
    credential: crypto.randomBytes(24).toString('base64url'),
  };

  server = new Turn({
    listeningPort: TURN_PORT,
    relayIps: ['0.0.0.0'],
    externalIps: tailscaleIp || null,
    minPort: 50000,
    maxPort: 51999,
    authMech: 'long-term',
    credentials: { [credentials.username]: credentials.credential },
    realm: 'screen-share.local',
    debugLevel: 'WARN',
  });
  server.start();
  return credentials;
}

export function localTurnServers() {
  if (!credentials) return [];
  return [{
    urls: lanIPv4().map((ip) => `turn:${ip}:${TURN_PORT}?transport=udp`),
    username: credentials.username,
    credential: credentials.credential,
  }];
}
