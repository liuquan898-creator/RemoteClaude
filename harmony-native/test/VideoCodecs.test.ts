// 接收视频时不要 H.265（@ohos/webrtc 1.0.5 一协商到 H.265 就崩），留下的按被控端 offer 的先后排（见 VideoCodecs.ts）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VideoCodecs } from '../entry/src/main/ets/logic/VideoCodecs';
import type { MimeTyped } from '../entry/src/main/ets/logic/VideoCodecs';

interface Codec extends MimeTyped {
  clockRate: number;
  sdpFmtpLine?: string;
}

// 这个库 RTCRtpReceiver.getCapabilities('video').codecs 的先后（2026-12-17 真机应答里的顺序：H264 打头），rtx 跟在各自后面
const CAPS: Codec[] = [
  { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' },
  { mimeType: 'video/rtx', clockRate: 90000, sdpFmtpLine: 'apt=108' },
  { mimeType: 'video/H265', clockRate: 90000 },
  { mimeType: 'video/rtx', clockRate: 90000, sdpFmtpLine: 'apt=49' },
  { mimeType: 'video/VP8', clockRate: 90000 },
  { mimeType: 'video/rtx', clockRate: 90000, sdpFmtpLine: 'apt=96' },
  { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' },
  { mimeType: 'video/rtx', clockRate: 90000, sdpFmtpLine: 'apt=98' },
  { mimeType: 'video/AV1', clockRate: 90000 },
  { mimeType: 'video/red', clockRate: 90000 },
  { mimeType: 'video/ulpfec', clockRate: 90000 }
];

/** 被控端（Chromium）offer 的样子：m=video 段按被控端的偏好列编码，后面是数据通道 */
function offer(videoRtpmaps: string[]): string {
  return [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0 1',
    'm=video 9 UDP/TLS/RTP/SAVPF 49 50 98 99 96 97 108 109 45 122 124',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
    'a=sendonly',
    ...videoRtpmaps,
    'a=fmtp:98 profile-id=0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'a=mid:1',
    'a=rtpmap:5000 webrtc-datachannel/0',
    ''
  ].join('\r\n');
}

// 被控端配置写了 "codec": "H265"：H265 第一、VP9 第二（host/sdp.js 的 orderCodecs）
const OFFER_H265_FIRST = offer([
  'a=rtpmap:49 H265/90000', 'a=rtpmap:50 rtx/90000', 'a=rtpmap:98 VP9/90000', 'a=rtpmap:99 rtx/90000',
  'a=rtpmap:96 VP8/90000', 'a=rtpmap:97 rtx/90000', 'a=rtpmap:108 H264/90000', 'a=rtpmap:109 rtx/90000',
  'a=rtpmap:45 AV1/90000', 'a=rtpmap:122 red/90000', 'a=rtpmap:124 ulpfec/90000'
]);

// 被控端默认：VP9 第一
const OFFER_VP9_FIRST = offer([
  'a=rtpmap:98 VP9/90000', 'a=rtpmap:99 rtx/90000', 'a=rtpmap:96 VP8/90000', 'a=rtpmap:97 rtx/90000',
  'a=rtpmap:108 H264/90000', 'a=rtpmap:109 rtx/90000', 'a=rtpmap:49 H265/90000', 'a=rtpmap:50 rtx/90000',
  'a=rtpmap:45 AV1/90000', 'a=rtpmap:122 red/90000', 'a=rtpmap:124 ulpfec/90000'
]);

function names(codecs: Codec[]): string[] {
  return codecs.map((c: Codec): string => c.mimeType.replace('video/', '') + (c.sdpFmtpLine?.startsWith('apt=') ? `(${c.sdpFmtpLine})` : ''));
}

test('offerOrder：只看 m=video 段的 a=rtpmap，按先后、去重、小写', () => {
  assert.deepEqual(VideoCodecs.offerOrder(OFFER_H265_FIRST), ['h265', 'rtx', 'vp9', 'vp8', 'h264', 'av1', 'red', 'ulpfec']);
  assert.deepEqual(VideoCodecs.offerOrder(OFFER_VP9_FIRST).slice(0, 3), ['vp9', 'rtx', 'vp8']);
});

test('offerOrder：没有视频段、空字符串时是空列表；LF 换行也认', () => {
  assert.deepEqual(VideoCodecs.offerOrder(''), []);
  assert.deepEqual(VideoCodecs.offerOrder('v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=rtpmap:5000 webrtc-datachannel/0'), []);
  assert.deepEqual(VideoCodecs.offerOrder(OFFER_H265_FIRST.split('\r\n').join('\n')).slice(0, 3), ['h265', 'rtx', 'vp9']);
});

test('被控端优先 H.265：H.265 连同它的 rtx 去掉，VP9 排第一（真机上闪退的那种情况）', () => {
  assert.deepEqual(names(VideoCodecs.receivable(CAPS, OFFER_H265_FIRST)), [
    'VP9', 'rtx(apt=98)', 'VP8', 'rtx(apt=96)', 'H264', 'rtx(apt=108)', 'AV1', 'red', 'ulpfec'
  ]);
});

test('被控端默认优先 VP9：还是 VP9 排第一，不会被能力列表的 H264 打头带走', () => {
  assert.deepEqual(names(VideoCodecs.receivable(CAPS, OFFER_VP9_FIRST)), [
    'VP9', 'rtx(apt=98)', 'VP8', 'rtx(apt=96)', 'H264', 'rtx(apt=108)', 'AV1', 'red', 'ulpfec'
  ]);
});

test('被控端优先 H.264（配置写了 H264）：H264 排第一，跟着被控端走', () => {
  const h264First = offer(['a=rtpmap:108 H264/90000', 'a=rtpmap:109 rtx/90000', 'a=rtpmap:98 VP9/90000', 'a=rtpmap:96 VP8/90000']);
  assert.deepEqual(names(VideoCodecs.receivable(CAPS, h264First)).slice(0, 4), ['H264', 'rtx(apt=108)', 'VP9', 'rtx(apt=98)']);
});

test('offer 里没有的编码排最后；offer 解析不出编码时只去掉 H.265、顺序不动', () => {
  const vp9Only = offer(['a=rtpmap:98 VP9/90000']);
  assert.deepEqual(names(VideoCodecs.receivable(CAPS, vp9Only)), [
    'VP9', 'rtx(apt=98)', 'H264', 'rtx(apt=108)', 'VP8', 'rtx(apt=96)', 'AV1', 'red', 'ulpfec'
  ]);
  assert.deepEqual(names(VideoCodecs.receivable(CAPS, '')), [
    'H264', 'rtx(apt=108)', 'VP8', 'rtx(apt=96)', 'VP9', 'rtx(apt=98)', 'AV1', 'red', 'ulpfec'
  ]);
});

test('打头就是 rtx（前面没有编码可跟）时自成一组，不丢', () => {
  const caps: Codec[] = [{ mimeType: 'video/rtx', clockRate: 90000, sdpFmtpLine: 'apt=1' }, { mimeType: 'video/VP9', clockRate: 90000 }];
  assert.deepEqual(names(VideoCodecs.receivable(caps, OFFER_VP9_FIRST)), ['VP9', 'rtx(apt=1)']);
});

test('mimeType 大小写不同也认得出 H.265；留下的是原来的对象；不改传进来的数组', () => {
  const caps: Codec[] = [
    { mimeType: 'video/h265', clockRate: 90000 },
    { mimeType: 'VIDEO/H265', clockRate: 90000 },
    { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' }
  ];
  const before = caps.map((c: Codec): string => c.mimeType);
  const out = VideoCodecs.receivable(caps, OFFER_H265_FIRST);
  assert.deepEqual(out.map((c: Codec): string => c.mimeType), ['video/VP9']);
  assert.equal(out[0], caps[2]);
  assert.deepEqual(caps.map((c: Codec): string => c.mimeType), before);
});

test('negotiated：应答里排第一的编码就是被控端会发的那种；没有视频段时是空字符串', () => {
  assert.equal(VideoCodecs.negotiated(OFFER_VP9_FIRST), 'vp9');
  assert.equal(VideoCodecs.negotiated(offer(['a=rtpmap:108 H264/90000', 'a=rtpmap:98 VP9/90000'])), 'h264');
  assert.equal(VideoCodecs.negotiated(''), '');
});
