'use strict';
/** 手机打开的会话窗口调成竖的（platform/darwin/phonewindow.js）：配置、该不该调、调到哪 */
const test = require('node:test');
const assert = require('node:assert/strict');
const pw = require('../platform/darwin/phonewindow');

const AREA = { x: 0, y: 25, width: 2560, height: 1415 };

test('配置：不写用默认，false 关掉，太小的抬到下限，写错的用默认', () => {
  assert.deepEqual(pw.sizeOf(undefined), pw.DEFAULT_SIZE);
  assert.deepEqual(pw.sizeOf(true), pw.DEFAULT_SIZE);
  assert.equal(pw.sizeOf(false), null);
  assert.deepEqual(pw.sizeOf({ width: 520, height: 1000 }), { width: 520, height: 1000 });
  assert.deepEqual(pw.sizeOf({ width: 100, height: 100 }), { width: pw.MIN_WIDTH, height: pw.MIN_HEIGHT });
  assert.deepEqual(pw.sizeOf({ width: 'x', height: -1 }), pw.DEFAULT_SIZE);
});

test('刚开出来的都调；本来就开着的只调还是 Claude 默认大小的', () => {
  assert.equal(pw.shouldFit({ left: 0, top: 0, width: 1200, height: 800 }, true), true);
  assert.equal(pw.shouldFit({ left: 0, top: 0, width: 900, height: 700 }, false), true);
  assert.equal(pw.shouldFit({ left: 0, top: 0, width: 1200, height: 800 }, false), false);
  assert.equal(pw.shouldFit(null, true), false);
});

test('位置：水平中心不动，收进可用范围，屏幕小时缩小', () => {
  assert.deepEqual(pw.targetFrame({ left: 830, top: 383, width: 900, height: 700 }, AREA, pw.DEFAULT_SIZE), { left: 1040, top: 383, width: 480, height: 900 });
  // 靠右下角：往左上收
  assert.deepEqual(pw.targetFrame({ left: 2400, top: 1200, width: 900, height: 700 }, AREA, pw.DEFAULT_SIZE), { left: 2080, top: 540, width: 480, height: 900 });
  // 副屏在左边（负坐标）
  assert.deepEqual(pw.targetFrame({ left: -2600, top: 0, width: 900, height: 700 }, { x: -2560, y: 25, width: 2560, height: 1415 }, pw.DEFAULT_SIZE), { left: -2390, top: 25, width: 480, height: 900 });
  // 笔记本矮屏
  assert.deepEqual(pw.targetFrame({ left: 100, top: 100, width: 900, height: 700 }, { x: 0, y: 25, width: 1440, height: 800 }, pw.DEFAULT_SIZE), { left: 310, top: 25, width: 480, height: 800 });
});
