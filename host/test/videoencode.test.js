'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeConfig, gpuVendorIdsOf, pickCodec, encodeSwitches, encodeLogLine } = require('../videoencode');

test('什么都没写：编码等显卡信息再定，硬件编码开，不加开关', () => {
  const enc = encodeConfig({});
  assert.deepEqual(enc, { codec: null, hardwareEncode: true });
  assert.deepEqual(encodeSwitches(enc), []);
});

test('hardwareEncode 只有写成 false 才关，关了加 disable-accelerated-video-encode', () => {
  const enc = encodeConfig({ hardwareEncode: false });
  assert.equal(enc.hardwareEncode, false);
  assert.deepEqual(encodeSwitches(enc), [['disable-accelerated-video-encode']]);
  for (const v of [true, 'false', 0, null, undefined]) assert.equal(encodeConfig({ hardwareEncode: v }).hardwareEncode, true);
});

test('codec 写了就照用（去掉空白），空的、不是字符串的当没写', () => {
  assert.equal(encodeConfig({ codec: ' VP8 ' }).codec, 'VP8');
  assert.equal(encodeConfig({ codec: 'auto' }).codec, 'auto');
  assert.equal(encodeConfig({ codec: '' }).codec, null);
  assert.equal(encodeConfig({ codec: '  ' }).codec, null);
  assert.equal(encodeConfig({ codec: 9 }).codec, null);
  assert.equal(encodeConfig(null).codec, null);
});

test('选编码：写了的照用；没写一律 VP9，有 NVIDIA 显卡也不自动选 H264（0.9.52 选了，真机上落到 OpenH264）', () => {
  assert.equal(pickCodec({ configured: 'VP9', gpuVendorIds: [0x10de] }).codec, 'VP9');
  assert.equal(pickCodec({ configured: 'AV1', gpuVendorIds: null }).codec, 'AV1');
  assert.equal(pickCodec({ configured: 'H264', gpuVendorIds: [0x10de] }).codec, 'H264');
  assert.equal(pickCodec({ configured: null, gpuVendorIds: [0x8086, 0x10de] }).codec, 'VP9');
  assert.equal(pickCodec({ configured: null, gpuVendorIds: [0x8086] }).codec, 'VP9');
  assert.equal(pickCodec({ configured: null, gpuVendorIds: [0x1002] }).codec, 'VP9');
  assert.equal(pickCodec({ configured: null, gpuVendorIds: [] }).codec, 'VP9');
  assert.equal(pickCodec({ configured: null, gpuVendorIds: null }).codec, 'VP9');
});

test('硬件编码关着时日志里写明，配置里明确写了的照用', () => {
  const off = pickCodec({ configured: null, gpuVendorIds: [0x10de], hardwareEncode: false });
  assert.equal(off.codec, 'VP9');
  assert.match(off.why, /硬件编码关着/);
  assert.equal(pickCodec({ configured: 'H264', gpuVendorIds: [0x10de], hardwareEncode: false }).codec, 'H264');
  assert.equal(pickCodec({ configured: null, gpuVendorIds: [0x10de], hardwareEncode: true }).codec, 'VP9');
});

test('getGPUInfo 的结果取厂商号，缺的、坏的跳过', () => {
  assert.deepEqual(gpuVendorIdsOf({ gpuDevice: [{ vendorId: 32902, deviceId: 1 }, { vendorId: 4318 }] }), [0x8086, 0x10de]);
  assert.deepEqual(gpuVendorIdsOf({ gpuDevice: [{}, null, { vendorId: 0 }] }), []);
  assert.deepEqual(gpuVendorIdsOf(null), []);
  assert.deepEqual(gpuVendorIdsOf({}), []);
});

test('启动日志写明选了什么、为什么，硬件编码开没开', () => {
  const nv = pickCodec({ configured: null, gpuVendorIds: [0x10de] });
  assert.equal(encodeLogLine(encodeConfig({}), nv), '视频编码：有 NVIDIA 显卡，优先 VP9；硬件编码：开');
  const enc = encodeConfig({ codec: 'VP9', hardwareEncode: false });
  assert.equal(encodeLogLine(enc, pickCodec({ configured: enc.codec, gpuVendorIds: null })), '视频编码：配置里写了 VP9；硬件编码：关（配置 hardwareEncode 是 false）');
  assert.match(encodeLogLine(encodeConfig({}), pickCodec({ configured: null, gpuVendorIds: null })), /没拿到显卡信息，优先 VP9/);
});
