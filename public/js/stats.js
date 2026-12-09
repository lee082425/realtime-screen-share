/**
 * 统计面板 —— 验证"2K@60 是否达标"的唯一手段。
 *
 * 这个模块先于功能完成是刻意的：没有它，"帧率稳不稳"只能靠肉眼感觉，
 * 而肉眼分不清是网络掉帧、编码器跟不上，还是采集端被系统节流。
 *
 * 最关键的三个字段：
 *   qualityLimitationReason —— 直接回答"帧率上不去是谁的问题"
 *   powerEfficientEncoder   —— 直接回答"到底走没走硬件编码"
 *   candidateType           —— 直接回答"是直连还是中转"
 */

const RELAY_TYPES = new Set(['relay']);

/** 从 getStats() 的结果里抽出一个结构化的快照。注意 getStats() 是异步的。 */
export async function collectStats(pc, prev) {
  const now = performance.now();
  const byId = new Map();
  const report = await pc.getStats();
  for (const [id, s] of report) byId.set(id, s);

  const out = { video: null, audio: null };
  const inbound = { video: null, audio: null };

  for (const s of byId.values()) {
    if (s.type === 'outbound-rtp' && !s.isRemote) {
      if (s.kind === 'video' || s.mediaType === 'video') out.video ??= s;
      if (s.kind === 'audio' || s.mediaType === 'audio') out.audio ??= s;
    }
    if (s.type === 'inbound-rtp' && !s.isRemote) {
      if (s.kind === 'video' || s.mediaType === 'video') inbound.video ??= s;
      if (s.kind === 'audio' || s.mediaType === 'audio') inbound.audio ??= s;
    }
  }

  const codecOf = (rtp) => {
    const c = rtp?.codecId ? byId.get(rtp.codecId) : null;
    return c ? (c.mimeType || '').replace(/^(video|audio)\//i, '') : null;
  };

  // 差分算实时码率：getStats 给的是累计字节数
  const rate = (cur, prevEntry, key) => {
    if (!cur || !prevEntry) return null;
    const db = (cur[key] ?? 0) - (prevEntry[key] ?? 0);
    const dt = (now - prevEntry.__t) / 1000;
    return dt > 0 ? Math.max(0, (db * 8) / dt) : null;
  };

  const p = prev ?? {};
  const bitsPerSec = rate(out.video, p.outVideo, 'bytesSent');
  const inBitsPerSec = rate(inbound.video, p.inVideo, 'bytesReceived');

  // 同理由差分算编码帧率：作为 framesPerSecond 缺失时的兜底
  const fpsFromDelta = (cur, prevEntry, key) => {
    if (!cur || !prevEntry) return null;
    const dt = (now - prevEntry.__t) / 1000;
    if (dt <= 0) return null;
    return ((cur[key] ?? 0) - (prevEntry[key] ?? 0)) / dt;
  };

  // 选中/被提名的候选对
  let pair = null;
  for (const s of byId.values()) {
    if (s.type !== 'candidate-pair') continue;
    if (s.selected || s.nominated && s.state === 'succeeded') { pair = s; break; }
  }
  if (!pair) {
    const transport = [...byId.values()].find((s) => s.type === 'transport' && s.selectedCandidatePairId);
    if (transport) pair = byId.get(transport.selectedCandidatePairId) ?? null;
  }

  const cand = (id) => (id ? byId.get(id) : null);
  const localCand = cand(pair?.localCandidateId);
  const remoteCand = cand(pair?.remoteCandidateId);
  const relay = RELAY_TYPES.has(localCand?.candidateType) || RELAY_TYPES.has(remoteCand?.candidateType);

  const transport = [...byId.values()].find((s) => s.type === 'transport');

  return {
    t: Date.now(),
    outVideo: out.video ? {
      width: out.video.frameWidth,
      height: out.video.frameHeight,
      fps: out.video.framesPerSecond ?? fpsFromDelta(out.video, p.outVideo, 'framesEncoded'),
      bitrate: bitsPerSec,
      encoded: out.video.framesEncoded,
      qualityLimitation: out.video.qualityLimitationReason,
      resolutionChanges: out.video.qualityLimitationResolutionChanges,
      encoder: out.video.encoderImplementation,
      powerEfficient: out.video.powerEfficientEncoder,
      codec: codecOf(out.video),
      // 累计值，由调用方做差分
      _frames: out.video.framesEncoded,
      _bytes: out.video.bytesSent,
    } : null,
    inVideo: inbound.video ? {
      width: inbound.video.frameWidth,
      height: inbound.video.frameHeight,
      fps: inbound.video.framesPerSecond ?? fpsFromDelta(inbound.video, p.inVideo, 'framesDecoded'),
      bitrate: inBitsPerSec,
      decoded: inbound.video.framesDecoded,
      dropped: inbound.video.framesDropped,
      lost: inbound.video.packetsLost,
      received: inbound.video.packetsReceived,
      jitter: inbound.video.jitter,
      freezeCount: inbound.video.freezeCount,
      totalFreezesDuration: inbound.video.totalFreezesDuration,
      codec: codecOf(inbound.video),
      _frames: inbound.video.framesDecoded,
      _bytes: inbound.video.bytesReceived,
    } : null,
    outAudio: out.audio ? {
      bitrate: rate(out.audio, p.outAudio, 'bytesSent'),
      _bytes: out.audio.bytesSent,
    } : null,
    inAudio: inbound.audio ? {
      bitrate: rate(inbound.audio, p.inAudio, 'bytesReceived'),
      lost: inbound.audio.packetsLost,
      received: inbound.audio.packetsReceived,
      _bytes: inbound.audio.bytesReceived,
    } : null,
    conn: {
      rtt: pair?.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null,
      availableOutgoing: pair?.availableOutgoingBitrate ?? null,
      localType: localCand?.candidateType ?? null,
      remoteType: remoteCand?.candidateType ?? null,
      protocol: localCand?.protocol ?? null,
      relay,
      dtlsState: transport?.dtlsState ?? null,
    },
    // 保存原始统计供下一轮差分
    _prev: {
      outVideo: out.video ? { ...out.video, __t: now } : null,
      inVideo: inbound.video ? { ...inbound.video, __t: now } : null,
      outAudio: out.audio ? { ...out.audio, __t: now } : null,
      inAudio: inbound.audio ? { ...inbound.audio, __t: now } : null,
    },
  };
}

function fmtMbps(bps) {
  if (bps == null) return '—';
  return (bps / 1e6).toFixed(2) + ' Mbps';
}

function fmtFps(fps) {
  if (fps == null) return '—';
  return fps.toFixed(1);
}

/** 按验收标准判断各项是否达标。 */
export function judge(s) {
  const out = [];
  const v = s.inVideo ?? s.outVideo;
  if (!v) return out;

  if (v.width && v.height) {
    const target = v.width >= 2560 && v.height >= 1440;
    out.push({ label: '分辨率', value: `${v.width}×${v.height}`, ok: target, note: target ? '' : '未达 2K' });
  }
  if (v.fps != null) {
    const ok = v.fps >= 55;
    out.push({ label: '帧率', value: fmtFps(v.fps) + ' fps', ok, warn: !ok && v.fps >= 45 });
  }
  if (s.conn.rtt != null) {
    out.push({ label: '往返延迟', value: s.conn.rtt.toFixed(0) + ' ms', ok: s.conn.rtt < 150 });
  }
  return out;
}

/**
 * 创建面板控制器。
 * @param {{ getPc: () => RTCPeerConnection|null, el: HTMLElement }} opts
 */
export function createStatsPanel({ getPc, el }) {
  let timer = null;
  let prev = null;
  let latest = null;

  async function tick() {
    const pc = getPc();
    if (!pc || pc.connectionState === 'closed') {
      el.innerHTML = '<div class="stat-empty">尚未建立连接</div>';
      return;
    }
    try {
      latest = await collectStats(pc, prev?._prev);
      prev = latest;
      el.innerHTML = render(latest);
    } catch (err) {
      el.innerHTML = `<div class="stat-empty">统计读取失败: ${err.message}</div>`;
    }
  }

  return {
    start(intervalMs = 1000) {
      this.stop();
      tick();
      timer = setInterval(tick, intervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    get latest() { return latest; },
  };
}

function row(label, value, cls = '') {
  return `<div class="stat-row"><span class="stat-k">${label}</span><span class="stat-v ${cls}">${value}</span></div>`;
}

function section(title, bodyHtml) {
  if (!bodyHtml) return '';
  return `<div class="stat-section"><div class="stat-title">${title}</div>${bodyHtml}</div>`;
}

function render(s) {
  let html = '';

  // ---- 链路 ----
  const conn = s.conn;
  const linkLabel = conn.relay
    ? '<span class="bad">中转（TURN）</span>'
    : conn.localType
      ? '<span class="ok">直连</span>'
      : '—';
  html += section('链路', [
    row('类型', linkLabel),
    row('候选', `${conn.localType ?? '—'} → ${conn.remoteType ?? '—'}${conn.protocol ? ' / ' + conn.protocol : ''}`),
    row('往返延迟', conn.rtt != null ? conn.rtt.toFixed(0) + ' ms' : '—'),
    conn.availableOutgoing ? row('可用上行带宽', fmtMbps(conn.availableOutgoing)) : '',
    row('DTLS', conn.dtlsState ?? '—'),
  ].join(''));

  // ---- 发送 ----
  if (s.outVideo) {
    const o = s.outVideo;
    // powerEfficientEncoder 是判断"真硬件编码"最直接的字段；
    // 有些版本不报告该字段，此时退回看编码器名称。
    const hwNote = o.powerEfficient === true
      ? '<span class="ok">硬件</span>'
      : o.powerEfficient === false
        ? '<span class="bad">软件</span>'
        : (o.encoder ?? '—');

    html += section('发送（本地屏幕）', [
      row('分辨率', o.width ? `${o.width}×${o.height}` : '—'),
      row('帧率', fmtFps(o.fps) + ' fps'),
      row('码率', fmtMbps(o.bitrate)),
      row('编码器', `${o.encoder ?? '—'} ${hwNote}`),
      row('编码格式', o.codec ?? '—'),
      row('受限原因', limitationText(o.qualityLimitation)),
      row('降分辨率次数', o.resolutionChanges ?? 0,
        (o.resolutionChanges ?? 0) > 0 ? 'warn' : ''),
    ].join(''));
  }

  // ---- 接收 ----
  if (s.inVideo) {
    const i = s.inVideo;
    const lossRate = i.received ? (i.lost / (i.lost + i.received)) * 100 : null;
    const dropRate = i.decoded ? (i.dropped / (i.dropped + i.decoded)) * 100 : null;

    html += section('接收（对方屏幕）', [
      row('分辨率', i.width ? `${i.width}×${i.height}` : '—'),
      row('帧率', fmtFps(i.fps) + ' fps'),
      row('码率', fmtMbps(i.bitrate)),
      row('解码格式', i.codec ?? '—'),
      row('丢包', lossRate != null ? lossRate.toFixed(2) + '%' : '—',
        lossRate != null && lossRate >= 1 ? 'bad' : ''),
      row('丢帧', dropRate != null ? dropRate.toFixed(2) + '%' : '—',
        dropRate != null && dropRate >= 1 ? 'bad' : ''),
      row('抖动', i.jitter != null ? (i.jitter * 1000).toFixed(1) + ' ms' : '—'),
      i.freezeCount ? row('画面冻结', `${i.freezeCount} 次 / ${(i.totalFreezesDuration ?? 0).toFixed(1)}s`,
        i.freezeCount > 0 ? 'warn' : '') : '',
    ].join(''));
  }

  // ---- 音频 ----
  const audioBits = [
    s.outAudio ? row('发送', fmtMbps(s.outAudio.bitrate)) : '',
    s.inAudio ? row('接收', fmtMbps(s.inAudio.bitrate)) : '',
  ].join('');
  if (audioBits) html += section('音频', audioBits);

  return html || '<div class="stat-empty">等待数据…</div>';
}

/**
 * 把 qualityLimitationReason 翻译成人话。
 * 这是排查"帧率为什么上不去"时第一个该看的字段：
 *   bandwidth -> 网络问题      cpu    -> 编码器跟不上
 *   none      -> 不是编码/带宽问题，那就该怀疑采集端被系统节流了
 */
function limitationText(reason) {
  switch (reason) {
    case 'bandwidth': return '<span class="warn">带宽受限</span>';
    case 'cpu':       return '<span class="bad">CPU 受限</span>';
    case 'other':     return '<span class="warn">其他原因</span>';
    case 'none':      return '<span class="ok">无</span>';
    default:          return reason ?? '—';
  }
}
