/**
 * 房间注册表：把两个 WebSocket 配成一对。
 *
 * 设计要点：连接不在这里做任何转发判断，只负责"配对 + 生命周期"。
 * 一旦配对成功，两个 socket 之间的消息由 server.js 原样互转 —— 信令层
 * 不需要理解 offer/answer/ICE 的语义，将来加新的消息类型也不用改这里。
 */

// 房间码字符集：去掉了 0/O、1/I/L 这类容易读错抄错的字符
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 6;
const ROOM_TTL_MS = 12 * 3600 * 1000; // 12 小时后回收，防止僵尸房间堆积

export function createRoomRegistry() {
  /** @type {Map<string, {code: string, peers: import('ws').WebSocket[], createdAt: number}>} */
  const rooms = new Map();
  /** @type {WeakMap<import('ws').WebSocket, string>} */
  const socketRoom = new WeakMap();

  function makeCode() {
    for (let attempt = 0; attempt < 50; attempt++) {
      let code = '';
      for (let i = 0; i < CODE_LEN; i++) {
        code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
      }
      if (!rooms.has(code)) return code;
    }
    // 概率极低（32^6 ≈ 10 亿），但真撞上就明确报错而不是死循环
    throw new Error('无法生成唯一房间码，请重试');
  }

  function sweep() {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (now - room.createdAt > ROOM_TTL_MS) {
        for (const p of room.peers) p.close(4001, '房间已过期');
        rooms.delete(code);
      }
    }
  }
  const sweeper = setInterval(sweep, 30 * 60 * 1000);
  sweeper.unref?.();

  /** 建房。返回房间码。 */
  function create(ws) {
    const code = makeCode();
    rooms.set(code, { code, peers: [ws], createdAt: Date.now() });
    socketRoom.set(ws, code);
    return code;
  }

  /**
   * 加入房间。
   * @returns {{ok: true, peer: import('ws').WebSocket} | {ok: false, reason: string}}
   */
  function join(code, ws) {
    const room = rooms.get(code);
    if (!room) return { ok: false, reason: '房间不存在或已过期' };
    if (room.peers.length >= 2) {
      const oldGuest = room.peers[1];
      room.peers = [room.peers[0]];
      oldGuest.close(4002, 'Replaced by a new device');
    }
    if (room.peers.includes(ws)) return { ok: false, reason: '已在房间中' };

    room.peers.push(ws);
    socketRoom.set(ws, code);
    return { ok: true, peer: room.peers[0] };
  }

  /**
   * 断开处理。返回同房间的另一方（若有），供调用方通知对方"对端已离开"。
   */
  function leave(ws) {
    const code = socketRoom.get(ws);
    if (!code) return null;
    socketRoom.delete(ws);

    const room = rooms.get(code);
    if (!room) return null;

    room.peers = room.peers.filter((p) => p !== ws);
    if (room.peers.length === 0) {
      rooms.delete(code);
      return null;
    }
    return room.peers[0];
  }

  /** 取某 socket 的对端。 */
  function peerOf(ws) {
    const code = socketRoom.get(ws);
    if (!code) return null;
    const room = rooms.get(code);
    if (!room) return null;
    return room.peers.find((p) => p !== ws) ?? null;
  }

  return { create, join, leave, peerOf, _rooms: rooms };
}
