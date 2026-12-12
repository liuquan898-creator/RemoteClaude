'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../streamstats');

/** 拼一份 getStats 的结果（Map，和 RTCStatsReport 一样有 values()） */
function report({ at, enc, sent, bytes, packets, encTime, sendDelay, nack = 0, pli = 0, rtx = 0, key = 1, local = 'host', remote = 'srflx', rtt = 0.012, ssrc = 1 }) {
  const list = [
    {
      id: 'OT1',
      type: 'outbound-rtp',
      kind: 'video',
      timestamp: at,
      ssrc,
      codecId: 'C1',
      frameWidth: 1280,
      frameHeight: 720,
      framesEncoded: enc,
      framesSent: sent,
      keyFramesEncoded: key,
      bytesSent: bytes,
      packetsSent: packets,
      totalEncodeTime: encTime,
      totalPacketSendDelay: sendDelay,
      nackCount: nack,
      pliCount: pli,
      retransmittedPacketsSent: rtx,
      targetBitrate: 4000000,
      qualityLimitationReason: 'none',
      encoderImplementation: 'libvpx',
    },
    { id: 'C1', type: 'codec', mimeType: 'video/VP9' },
    { id: 'T1', type: 'transport', selectedCandidatePairId: 'CP1' },
    { id: 'CP1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', currentRoundTripTime: rtt, availableOutgoingBitrate: 8000000, nominated: true, state: 'succeeded' },
    { id: 'L1', type: 'local-candidate', candidateType: local },
    { id: 'R1', type: 'remote-candidate', candidateType: remote },
  ];
  return new Map(list.map((r) => [r.id, r]));
}

test('发送端快照：挑出要的数、候选类型、往返时间', () => {
  const s = S.senderSnapshot(report({ at: 1000, enc: 10, sent: 10, bytes: 1000, packets: 10, encTime: 0.05, sendDelay: 0.01 }));
  assert.equal(s.codec, 'VP9');
  assert.equal(s.localType, 'host');
  assert.equal(s.remoteType, 'srflx');
  assert.equal(s.rtt, 12);
  assert.equal(s.out.encoderImplementation, 'libvpx');
  assert.equal(S.routeText(s), '直连(host-srflx)');
  assert.equal(S.routeText({ localType: 'relay', remoteType: 'host' }), '中继');
  assert.equal(S.routeText({ localType: '' }), '');
});

test('没有视频发送统计时快照是 null', () => {
  assert.equal(S.senderSnapshot(new Map()), null);
  assert.equal(S.senderSnapshot(null), null);
});

test('5 秒一行：帧率、码率、平均编码、排队、nack/pli/重传的增量', () => {
  const a = S.senderSnapshot(report({ at: 10000, enc: 100, sent: 100, bytes: 1_000_000, packets: 1000, encTime: 1.0, sendDelay: 2.0, nack: 3, pli: 1, rtx: 5 }));
  const b = S.senderSnapshot(
    report({ at: 15000, enc: 250, sent: 248, bytes: 3_000_000, packets: 2600, encTime: 1.9, sendDelay: 2.8, nack: 7, pli: 2, rtx: 9, key: 2 })
  );
  const line = S.senderLine(a, b, { viewer: 'v1' });
  assert.equal(
    line,
    '发送 控制端 v1 1280x720 29.6帧/秒 3200kbps VP9 编码器 libvpx 编码 6.0ms/帧 关键帧 1 受限 none 目标 4000kbps 可用 8000kbps 往返 12ms 排队 0.5ms/包 nack 4 pli 1 重传 4包 直连(host-srflx)'
  );
  assert.match(S.senderLine(a, b, { viewer: 'v1', paused: true }), / 暂停中$/);
  assert.match(S.senderLine(a, b, { viewer: 'v1', pausedDuring: true }), / 这段时间暂停过$/);
});

test('这 5 秒一帧都没编码、没有上一次、换了一条流时不写', () => {
  const a = S.senderSnapshot(report({ at: 10000, enc: 100, sent: 100, bytes: 1000, packets: 10, encTime: 1, sendDelay: 1 }));
  const same = S.senderSnapshot(report({ at: 15000, enc: 100, sent: 100, bytes: 1200, packets: 12, encTime: 1, sendDelay: 1 }));
  assert.equal(S.senderLine(a, same, {}), null);
  assert.equal(S.senderLine(null, a, {}), null);
  const other = S.senderSnapshot(report({ at: 15000, enc: 300, sent: 300, bytes: 5000, packets: 50, encTime: 2, sendDelay: 2, ssrc: 2 }));
  assert.equal(S.senderLine(a, other, {}), null);
});

test('时间线：按阶段顺序列出，没经过的不列，带上候选类型和往返', () => {
  const snap = S.senderSnapshot(report({ at: 1, enc: 1, sent: 1, bytes: 1, packets: 1, encTime: 0, sendDelay: 0, local: 'relay', rtt: 0.231 }));
  const line = S.timelineLine({
    kind: '建连',
    viewer: 'v1',
    what: '看窗口',
    marks: { frame: 1980.4, prepare: 120.2, capture: 210, offer: 240, answer: 700, connected: 1500 },
    snap,
  });
  assert.equal(line, '建连 控制端 v1 看窗口 准备 120 采集 210 发offer 240 收answer 700 连通 1500 首帧 1980 ms 中继 往返 231ms');
  assert.equal(S.timelineLine({ kind: '恢复', viewer: 'v2', what: '看窗口', marks: { resumed: 2, frame: 54 } }), '恢复 控制端 v2 看窗口 恢复发送 2 首帧 54 ms');
  assert.equal(S.timelineLine({ kind: '建连', viewer: 'v3', marks: {}, note: '没成：采集失败' }), '建连 控制端 v3 没成：采集失败');
});

test('vstats：只取认识的字段，数值必须是有限数字，字符串截到 64 个字符、去掉换行', () => {
  const s = S.cleanVstats({
    t: 'vstats',
    w: 640,
    h: 1032,
    fps: 28.5,
    kbps: 3200,
    rtt: 'x',
    relay: false,
    codec: 'VP9',
    jb: 35,
    dec: Infinity,
    impl: 'c2.qti.vp9.decoder\n' + 'x'.repeat(100),
    hw: 'yes',
    drop: 0,
    lost: NaN,
    freeze: 1,
    evil: 'drop me',
  });
  assert.deepEqual(Object.keys(s).sort(), ['codec', 'drop', 'fps', 'freeze', 'h', 'impl', 'jb', 'kbps', 'relay', 'w'].sort());
  assert.equal(s.impl.length, 64);
  assert.ok(!s.impl.includes('\n'));
  assert.equal(S.cleanVstats({ t: 'vstats', foo: 1 }), null);
  assert.equal(S.cleanVstats(null), null);
});

test('vstats、vtiming 拼成一行', () => {
  const v = S.cleanVstats({ w: 640, h: 1032, fps: 28.5, kbps: 3200, rtt: 12, relay: false, codec: 'VP9', jb: 35, dec: 6, impl: 'c2.qti.vp9.decoder', hw: true, drop: 0, lost: 0, freeze: 0 });
  assert.equal(
    S.vstatsLine('v1', v),
    '控制端统计 控制端 v1 640x1032 28.5帧/秒 3200kbps VP9 缓冲 35ms/帧 解码 6ms/帧 解码器 c2.qti.vp9.decoder 硬解 丢帧 0 丢包 0 卡住 0 往返 12ms 直连'
  );
  const t = S.cleanVtiming({ t: 'vtiming', why: 'tap', offer: 850, connected: 1400, frame: 1900, bogus: 1 });
  assert.deepEqual(t, { why: 'tap', offer: 850, connected: 1400, frame: 1900 });
  assert.equal(S.vtimingLine('v1', t), '控制端用时 控制端 v1 tap(点的窗口) 收到offer 850 连通 1400 出画面 1900 ms');
  assert.equal(S.vtimingLine('v1', S.cleanVtiming({ why: 'resume', frame: 120 })), '控制端用时 控制端 v1 resume(恢复画面) 出画面 120 ms');
  assert.equal(S.cleanVtiming({ why: 5 }), null);
});

test('限流：每个控制端每秒最多 2 条，各算各的，过了 1 秒又能收', () => {
  let now = 0;
  const lim = S.createRateLimit({ max: 2, windowMs: 1000, now: () => now });
  assert.equal(lim.allow('a'), true);
  assert.equal(lim.allow('a'), true);
  assert.equal(lim.allow('a'), false);
  assert.equal(lim.allow('b'), true);
  now = 999;
  assert.equal(lim.allow('a'), false);
  now = 1000;
  assert.equal(lim.allow('a'), true);
  lim.forget('a');
  assert.equal(lim.allow('a'), true);
});

test('催第一帧：连通时马上催，之后每 100ms 还没出帧再催，最多 5 次', () => {
  assert.equal(S.shouldNudge(0, 0), true);
  assert.equal(S.shouldNudge(30, 1), false);
  assert.equal(S.shouldNudge(99, 1), false);
  assert.equal(S.shouldNudge(100, 1), true);
  assert.equal(S.shouldNudge(150, 2), false);
  assert.equal(S.shouldNudge(400, 4), true);
  assert.equal(S.shouldNudge(5000, 5), false);
  assert.equal(S.shouldNudge(500, 2, { everyMs: 300, max: 3 }), false);
  assert.equal(S.shouldNudge(600, 2, { everyMs: 300, max: 3 }), true);
  assert.equal(S.shouldNudge(10, NaN), false);
});
