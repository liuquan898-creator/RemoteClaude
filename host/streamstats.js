'use strict';
/**
 * 画面日志 stream.log 的内容（docs/05 的 2.71、协议文档 4.12）：从 WebRTC 的 getStats 里挑出要的数、算这 5 秒的增量，
 * 清洗控制端发来的 vstats、vtiming，拼成一行行文字。页面把拼好的行交给主进程写文件。
 *
 * 这里只有纯函数，不碰 Electron、不碰页面：被控端页面用 <script> 直接加载（挂到 window.RcStreamStats），测试里用 require。
 */
(function (root) {
  /** 控制端统计里字符串字段最长取多少个字符（协议文档 4.12） */
  const MAX_STR = 64;

  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

  /** 去掉换行等控制字符，免得一条统计在日志里拆成几行 */
  function cleanStr(v, max = MAX_STR) {
    if (typeof v !== 'string') return undefined;
    // eslint-disable-next-line no-control-regex
    return v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
  }

  function reportValues(report) {
    if (!report) return [];
    if (typeof report.values === 'function') return [...report.values()];
    return Array.isArray(report) ? report : Object.values(report);
  }

  /**
   * 从发送端 pc.getStats() 的结果里挑出要的数。没有视频发送统计时返回 null。
   * @returns {null | { at: number, out: object, codec: string, pair: object|null, localType: string, remoteType: string, rtt?: number }}
   */
  function senderSnapshot(report) {
    const list = reportValues(report);
    const byId = new Map(list.map((r) => [r.id, r]));
    const out = list.find((r) => r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video'));
    if (!out) return null;
    // 选中的候选对：优先按 transport 上记的，没有就找提名过、连通了的
    let pair = null;
    const transport = list.find((r) => r.type === 'transport' && r.selectedCandidatePairId);
    if (transport) pair = byId.get(transport.selectedCandidatePairId) || null;
    if (!pair) pair = list.find((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') || null;
    const local = pair ? byId.get(pair.localCandidateId) : null;
    const remote = pair ? byId.get(pair.remoteCandidateId) : null;
    const codec = out.codecId ? byId.get(out.codecId) : null;
    const remoteIn = list.find((r) => r.type === 'remote-inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video'));
    let rtt = pair && num(pair.currentRoundTripTime) !== undefined ? pair.currentRoundTripTime * 1000 : undefined;
    if (rtt === undefined && remoteIn && num(remoteIn.roundTripTime) !== undefined) rtt = remoteIn.roundTripTime * 1000;
    return {
      at: num(out.timestamp) || 0,
      out: {
        ssrc: out.ssrc,
        frameWidth: num(out.frameWidth),
        frameHeight: num(out.frameHeight),
        framesEncoded: num(out.framesEncoded) || 0,
        framesSent: num(out.framesSent) || 0,
        keyFramesEncoded: num(out.keyFramesEncoded) || 0,
        bytesSent: num(out.bytesSent) || 0,
        packetsSent: num(out.packetsSent) || 0,
        totalEncodeTime: num(out.totalEncodeTime) || 0,
        totalPacketSendDelay: num(out.totalPacketSendDelay) || 0,
        nackCount: num(out.nackCount) || 0,
        pliCount: num(out.pliCount) || 0,
        retransmittedPacketsSent: num(out.retransmittedPacketsSent) || 0,
        targetBitrate: num(out.targetBitrate),
        qualityLimitationReason: cleanStr(out.qualityLimitationReason),
        encoderImplementation: cleanStr(out.encoderImplementation),
      },
      codec: codec && typeof codec.mimeType === 'string' ? codec.mimeType.replace(/^video\//i, '') : '',
      pair: pair ? { availableOutgoingBitrate: num(pair.availableOutgoingBitrate) } : null,
      localType: (local && local.candidateType) || '',
      remoteType: (remote && remote.candidateType) || '',
      rtt,
    };
  }

  /** 直连还是中继：两头任何一头是中继候选就算中继；还没选出候选对时是空串 */
  function routeText(snap) {
    if (!snap || !snap.localType) return '';
    if (snap.localType === 'relay' || snap.remoteType === 'relay') return '中继';
    return `直连(${snap.localType}-${snap.remoteType || '?'})`;
  }

  const fix = (v, d = 0) => (d ? (Math.round(v * 10 ** d) / 10 ** d).toFixed(d) : String(Math.round(v)));

  /**
   * 这 5 秒的发送端统计，拼成一行。这段时间一帧都没编码（暂停着、画面没出来）、或者计数对不上（换了一条流）时返回 null，不写。
   * @param {ReturnType<typeof senderSnapshot>} prev 上一次的快照
   * @param {ReturnType<typeof senderSnapshot>} cur 这一次的
   * @param {{ viewer?: string, paused?: boolean, pausedDuring?: boolean }} [extra]
   */
  function senderLine(prev, cur, extra = {}) {
    if (!prev || !cur || prev.out.ssrc !== cur.out.ssrc) return null;
    const a = prev.out;
    const b = cur.out;
    const dEnc = b.framesEncoded - a.framesEncoded;
    if (!(dEnc > 0)) return null;
    const dt = cur.at - prev.at; // 毫秒
    if (!(dt > 0)) return null;
    const dSent = b.framesSent - a.framesSent;
    const dBytes = b.bytesSent - a.bytesSent;
    const dPackets = b.packetsSent - a.packetsSent;
    if (dSent < 0 || dBytes < 0 || dPackets < 0) return null;
    const parts = ['发送', `控制端 ${extra.viewer || '?'}`];
    if (b.frameWidth && b.frameHeight) parts.push(`${b.frameWidth}x${b.frameHeight}`);
    parts.push(`${fix((dSent * 1000) / dt, 1)}帧/秒`, `${fix((dBytes * 8) / dt)}kbps`);
    if (cur.codec) parts.push(cur.codec);
    if (b.encoderImplementation) parts.push(`编码器 ${b.encoderImplementation}`);
    parts.push(`编码 ${fix(((b.totalEncodeTime - a.totalEncodeTime) * 1000) / dEnc, 1)}ms/帧`);
    const dKey = b.keyFramesEncoded - a.keyFramesEncoded;
    if (dKey > 0) parts.push(`关键帧 ${dKey}`);
    if (b.qualityLimitationReason) parts.push(`受限 ${b.qualityLimitationReason}`);
    if (b.targetBitrate !== undefined) parts.push(`目标 ${fix(b.targetBitrate / 1000)}kbps`);
    if (cur.pair && cur.pair.availableOutgoingBitrate !== undefined) parts.push(`可用 ${fix(cur.pair.availableOutgoingBitrate / 1000)}kbps`);
    if (cur.rtt !== undefined) parts.push(`往返 ${fix(cur.rtt)}ms`);
    if (dPackets > 0) parts.push(`排队 ${fix(((b.totalPacketSendDelay - a.totalPacketSendDelay) * 1000) / dPackets, 1)}ms/包`);
    parts.push(
      `nack ${Math.max(0, b.nackCount - a.nackCount)}`,
      `pli ${Math.max(0, b.pliCount - a.pliCount)}`,
      `重传 ${Math.max(0, b.retransmittedPacketsSent - a.retransmittedPacketsSent)}包`
    );
    const route = routeText(cur);
    if (route) parts.push(route);
    if (extra.paused) parts.push('暂停中');
    else if (extra.pausedDuring) parts.push('这段时间暂停过');
    return parts.join(' ');
  }

  /** 建连各阶段的顺序和名字。时间线里记的是从收到 select（或 video）起的毫秒数 */
  const STAGES = [
    ['prepare', '准备'],
    ['capture', '采集'],
    ['offer', '发offer'],
    ['answer', '收answer'],
    ['connected', '连通'],
    ['replaced', '换轨道'],
    ['resumed', '恢复发送'],
    ['frame', '首帧'],
  ];

  /**
   * 一次建连（或换画面、恢复画面）的时间线，拼成一行。
   * @param {{ kind: string, viewer?: string, what?: string, marks: Record<string, number>, note?: string, snap?: object }} t
   *   kind：建连、换画面、恢复；what：看窗口、看屏 2；marks：各阶段距起点的毫秒数；note：比如"首帧 10 秒没出"；
   *   snap：连通后的 senderSnapshot，取候选类型和往返时间
   */
  function timelineLine(t) {
    const parts = [t.kind, `控制端 ${t.viewer || '?'}`];
    if (t.what) parts.push(t.what);
    const marks = t.marks || {};
    const stages = STAGES.filter(([k]) => num(marks[k]) !== undefined).map(([k, name]) => `${name} ${fix(marks[k])}`);
    if (stages.length) parts.push(stages.join(' ') + ' ms');
    if (t.note) parts.push(t.note);
    if (t.snap) {
      const route = routeText(t.snap);
      if (route) parts.push(route);
      if (t.snap.rtt !== undefined) parts.push(`往返 ${fix(t.snap.rtt)}ms`);
    }
    return parts.join(' ');
  }

  /** vstats 认识的字段：数值、布尔、字符串（协议文档 4.12） */
  const VSTATS_NUM = ['w', 'h', 'fps', 'kbps', 'rtt', 'jb', 'dec', 'drop', 'lost', 'freeze'];
  const VSTATS_BOOL = ['relay', 'hw'];
  const VSTATS_STR = ['codec', 'impl'];
  const VTIMING_NUM = ['offer', 'connected', 'frame'];

  function pick(ev, nums, bools, strs) {
    const out = {};
    for (const k of nums) if (num(ev[k]) !== undefined) out[k] = ev[k];
    for (const k of bools) if (typeof ev[k] === 'boolean') out[k] = ev[k];
    for (const k of strs) {
      const s = cleanStr(ev[k]);
      if (s) out[k] = s;
    }
    return out;
  }

  /** 控制端发来的 vstats：只留认识的字段；一个都没有时返回 null */
  function cleanVstats(ev) {
    if (!ev || typeof ev !== 'object') return null;
    const out = pick(ev, VSTATS_NUM, VSTATS_BOOL, VSTATS_STR);
    return Object.keys(out).length ? out : null;
  }

  /** 控制端发来的 vtiming：只留认识的字段；一个都没有时返回 null */
  function cleanVtiming(ev) {
    if (!ev || typeof ev !== 'object') return null;
    const out = pick(ev, VTIMING_NUM, [], ['why']);
    return Object.keys(out).length ? out : null;
  }

  /** 小数保留一位，整数原样 */
  const show = (v) => (Number.isInteger(v) ? String(v) : fix(v, 1));

  function vstatsLine(viewer, s) {
    const parts = ['控制端统计', `控制端 ${viewer || '?'}`];
    if (s.w !== undefined && s.h !== undefined) parts.push(`${show(s.w)}x${show(s.h)}`);
    if (s.fps !== undefined) parts.push(`${show(s.fps)}帧/秒`);
    if (s.kbps !== undefined) parts.push(`${show(s.kbps)}kbps`);
    if (s.codec) parts.push(s.codec);
    if (s.jb !== undefined) parts.push(`缓冲 ${show(s.jb)}ms/帧`);
    if (s.dec !== undefined) parts.push(`解码 ${show(s.dec)}ms/帧`);
    if (s.impl) parts.push(`解码器 ${s.impl}`);
    if (s.hw !== undefined) parts.push(s.hw ? '硬解' : '软解');
    if (s.drop !== undefined) parts.push(`丢帧 ${show(s.drop)}`);
    if (s.lost !== undefined) parts.push(`丢包 ${show(s.lost)}`);
    if (s.freeze !== undefined) parts.push(`卡住 ${show(s.freeze)}`);
    if (s.rtt !== undefined) parts.push(`往返 ${show(s.rtt)}ms`);
    if (s.relay !== undefined) parts.push(s.relay ? '中继' : '直连');
    return parts.join(' ');
  }

  const WHY = { tap: '点的窗口', auto: '自动选', resume: '恢复画面' };

  function vtimingLine(viewer, t) {
    const parts = ['控制端用时', `控制端 ${viewer || '?'}`];
    if (t.why) parts.push(WHY[t.why] ? `${t.why}(${WHY[t.why]})` : t.why);
    const stages = [
      ['offer', '收到offer'],
      ['connected', '连通'],
      ['frame', '出画面'],
    ]
      .filter(([k]) => t[k] !== undefined)
      .map(([k, name]) => `${name} ${show(t[k])}`);
    if (stages.length) parts.push(stages.join(' ') + ' ms');
    return parts.join(' ');
  }

  /**
   * 每个 key（控制端）在 windowMs 里最多放过 max 条，多的丢掉（协议文档 4.12：每个控制端每秒最多收 2 条）。
   * @param {{ max?: number, windowMs?: number, now?: () => number }} [opts]
   */
  function createRateLimit({ max = 2, windowMs = 1000, now = () => Date.now() } = {}) {
    const hits = new Map();
    return {
      allow(key) {
        const t = now();
        const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
        if (list.length >= max) {
          hits.set(key, list);
          return false;
        }
        list.push(t);
        hits.set(key, list);
        return true;
      },
      forget(key) {
        hits.delete(key);
      },
    };
  }

  /**
   * 新建的连接连通以后"催"第一帧（docs/05 的 2.71 之后的实测）：窗口画面静止时采集端不出新帧，连通前采到的那帧
   * 编码器用不上，要等 WebRTC 自己补一帧，连通到首帧 200～540ms、偶尔 1 秒多。把发送参数的 active 关一下再开，
   * 编码器重新配置、马上要一帧新画面，多数 50ms 左右就发出去了。
   * NVIDIA 的 H.264 硬件编码（有 N 卡时的默认）下催不催都要约 350～600ms，五次都催完也没有变慢、没有退回软编
   * （窗口静止、本机对连的实测）。
   * 连通时马上催一次（done 为 0），之后每 everyMs 毫秒第一帧还没发出就再催一次，最多 max 次。
   * @param {number} elapsedMs 连通了多久
   * @param {number} done 已经催了几次
   * @returns {boolean} 现在该不该催
   */
  function shouldNudge(elapsedMs, done, { everyMs = 100, max = 5 } = {}) {
    if (!(done >= 0) || done >= max) return false;
    return elapsedMs >= done * everyMs;
  }

  const api = {
    MAX_STR,
    shouldNudge,
    senderSnapshot,
    senderLine,
    timelineLine,
    routeText,
    cleanVstats,
    cleanVtiming,
    vstatsLine,
    vtimingLine,
    createRateLimit,
  };
  root.RcStreamStats = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
