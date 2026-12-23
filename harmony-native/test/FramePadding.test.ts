// @ohos/webrtc 1.0.5 把 VP9 软解缓冲区右边的边距也画了出来（右侧绿条），按 libvpx 的算法算出它画了多宽
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FramePadding } from '../entry/src/main/ets/logic/FramePadding';

test('VP9：1280 宽的画面实际画了 1344 宽（2026-12-22 真机截图：有内容的部分占 0.9527，1280/1344 是 0.9524）', () => {
  assert.equal(FramePadding.drawnWidth('vp9', 1280), 1344);
  assert.ok(Math.abs(1280 / FramePadding.drawnWidth('vp9', 1280) - 867 / 910) < 1 / 910);
});

test('VP9：库的主干源码注释里写的例子，320 宽的行宽是 384', () => {
  assert.equal(FramePadding.drawnWidth('vp9', 320), 384);
});

test('VP9：宽先凑成 8 的倍数，加两边各 32，再凑成 32 的倍数', () => {
  assert.equal(FramePadding.drawnWidth('vp9', 2784), 2848);
  assert.equal(FramePadding.drawnWidth('vp9', 854), 928);
  assert.equal(FramePadding.drawnWidth('vp9', 1281), 1376);
});

test('别的编码、还不知道是什么编码时不加宽', () => {
  for (const codec of ['h264', 'vp8', 'av1', '']) {
    assert.equal(FramePadding.drawnWidth(codec, 1280), 1280);
  }
});

test('还不知道画面多大时是 0', () => {
  assert.equal(FramePadding.drawnWidth('vp9', 0), 0);
});
