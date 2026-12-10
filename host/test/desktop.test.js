'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const desktop = require('../desktop');

// 用户电脑上实测的三块屏（2026-11-30）：左边屏 3（主屏，125%）、中间屏 1（4K，150%，比别的高出 234 像素）、右边屏 2（125%）。
// Electron 的显示器坐标是缩放过的，dipToScreenRect 换回物理像素后差一两个像素
const MONITORS = [
  { device: '\\\\.\\DISPLAY1', rect: [2560, -234, 6400, 1926], primary: false },
  { device: '\\\\.\\DISPLAY2', rect: [6400, 0, 8960, 1440], primary: false },
  { device: '\\\\.\\DISPLAY3', rect: [0, 0, 2560, 1440], primary: true },
];
const DISPLAYS = [
  { id: 2672620898, label: 'U2790B', phys: { x: 2560, y: -234 } },
  { id: 1602070409, label: 'Q2490W1', phys: { x: 6400, y: 0 } },
  { id: 3705228250, label: 'Q2490W1', phys: { x: 0, y: 0 } },
];
const SOURCES = [
  { id: 'screen:2:0', display_id: '3705228250' },
  { id: 'screen:0:0', display_id: '2672620898' },
  { id: 'screen:1:0', display_id: '1602070409' },
];

test('显示器编号从设备名里取', () => {
  assert.equal(desktop.displayNumber('\\\\.\\DISPLAY3'), 3);
  assert.equal(desktop.displayNumber('\\\\.\\DISPLAY12'), 12);
  assert.equal(desktop.displayNumber('something'), 0);
  assert.equal(desktop.displayNumber(undefined), 0);
});

test('三块屏对上采集源，按从左到右排', () => {
  const list = desktop.matchScreens(MONITORS, DISPLAYS, SOURCES);
  assert.deepEqual(
    list.map((s) => [s.screen, s.sourceId, s.name, s.primary, s.width, s.height]),
    [
      [3, 'screen:2:0', 'Q2490W1', true, 2560, 1440],
      [1, 'screen:0:0', 'U2790B', false, 3840, 2160],
      [2, 'screen:1:0', 'Q2490W1', false, 2560, 1440],
    ]
  );
  assert.equal(desktop.screenTitle(list[1]), '屏幕 1');
});

test('Electron 换算出来的左上角差一两个像素也对得上', () => {
  const displays = [{ id: 7, label: 'A', phys: { x: 2562, y: -233 } }];
  const list = desktop.matchScreens([MONITORS[0]], displays, [{ id: 'screen:0:0', display_id: '7' }]);
  assert.equal(list[0].sourceId, 'screen:0:0');
});

test('对不上的显示器照样列出来，sourceId 为 null', () => {
  const list = desktop.matchScreens(MONITORS, [DISPLAYS[0]], SOURCES);
  assert.deepEqual(
    list.map((s) => [s.screen, s.sourceId]),
    [
      [3, null],
      [1, 'screen:0:0'],
      [2, null],
    ]
  );
});

test('不要采集源时（只列屏幕）sourceId 都是 null，名字照样有', () => {
  const list = desktop.matchScreens(MONITORS, DISPLAYS);
  assert.ok(list.every((s) => s.sourceId === null));
  assert.equal(list[1].name, 'U2790B');
});

test('一个 Electron 显示器只配给一块屏', () => {
  // 两块屏左上角一样（复制模式）时，第二块不会再用同一个显示器
  const mons = [
    { device: '\\\\.\\DISPLAY1', rect: [0, 0, 1920, 1080], primary: true },
    { device: '\\\\.\\DISPLAY2', rect: [0, 0, 1920, 1080], primary: false },
  ];
  const list = desktop.matchScreens(mons, [{ id: 1, phys: { x: 0, y: 0 } }], [{ id: 'screen:0:0', display_id: '1' }]);
  assert.deepEqual(
    list.map((s) => s.sourceId),
    ['screen:0:0', null]
  );
});

test('坐标换算：屏幕内的相对位置到物理像素，超出的贴边', () => {
  const rect = MONITORS[0].rect; // 3840x2160，左上角 (2560, -234)
  assert.deepEqual(desktop.toScreenPoint(rect, 0, 0), { x: 2560, y: -234 });
  assert.deepEqual(desktop.toScreenPoint(rect, 1, 1), { x: 6399, y: 1925 });
  assert.deepEqual(desktop.toScreenPoint(rect, 0.5, 0.5), { x: 2560 + 1920, y: -234 + 1080 });
  assert.deepEqual(desktop.toScreenPoint(rect, -3, 7), { x: 2560, y: 1925 });
});

test('发送缩放：长边不超过上限，0 表示不缩', () => {
  assert.equal(desktop.sendScale(3840, 2160, 2560), 1.5);
  assert.equal(desktop.sendScale(2560, 1440, 2560), 1);
  assert.equal(desktop.sendScale(1920, 1080, 2560), 1);
  assert.equal(desktop.sendScale(1440, 2560, 1280), 2);
  assert.equal(desktop.sendScale(3840, 2160, 0), 1);
});

// macOS：Electron 的显示器坐标就是全局点坐标。内建 Retina 屏（2 倍）是主屏，右边一块 1 倍的外接屏，
// 左边一块 2 倍的外接屏比主屏高出 300 点
const MAC_DISPLAYS = [
  { id: 1, label: 'Built-in Retina Display', bounds: { x: 0, y: 0, width: 1512, height: 982 }, scaleFactor: 2 },
  { id: 4, label: 'DELL U2720Q', bounds: { x: 1512, y: 0, width: 2560, height: 1440 }, scaleFactor: 1 },
  { id: 3, label: 'LG UltraFine', bounds: { x: -1920, y: -300, width: 1920, height: 1080 }, scaleFactor: 2 },
];

test('macOS：显示器从左到右编号，位置是点坐标，画面是点 × 缩放的像素', () => {
  const mons = desktop.macMonitors(MAC_DISPLAYS, 1);
  assert.deepEqual(
    mons.map((m) => [m.device, m.rect, m.primary, m.scale]),
    [
      ['DISPLAY1', [-1920, -300, 0, 780], false, 2],
      ['DISPLAY2', [0, 0, 1512, 982], true, 2],
      ['DISPLAY3', [1512, 0, 4072, 1440], false, 1],
    ]
  );
  const displays = MAC_DISPLAYS.map((d) => ({ id: d.id, label: d.label, phys: { x: d.bounds.x, y: d.bounds.y } }));
  const sources = [
    { id: 'screen:1:0', display_id: '1' },
    { id: 'screen:3:0', display_id: '3' },
    { id: 'screen:4:0', display_id: '4' },
  ];
  const list = desktop.matchScreens(mons, displays, sources);
  assert.deepEqual(
    list.map((s) => [s.screen, s.sourceId, s.name, s.primary, s.width, s.height, s.rect[0], s.rect[1]]),
    [
      [1, 'screen:3:0', 'LG UltraFine', false, 3840, 2160, -1920, -300],
      [2, 'screen:1:0', 'Built-in Retina Display', true, 3024, 1964, 0, 0],
      [3, 'screen:4:0', 'DELL U2720Q', false, 2560, 1440, 1512, 0],
    ]
  );
  // 输入按点坐标落在屏上：主屏正中是 (756, 491) 附近
  assert.deepEqual(desktop.toScreenPoint(list[1].rect, 0.5, 0.5), { x: 756, y: 491 });
  // 发送时按像素算缩放：4K 的 Retina 外接屏缩到 2560
  assert.equal(desktop.sendScale(list[0].width, list[0].height, 2560), 1.5);
});

test('macOS：没有缩放倍数时当 1 倍，空的、坏的显示器不列', () => {
  const mons = desktop.macMonitors([{ id: 9, bounds: { x: 0, y: 0, width: 1440, height: 900 } }, { id: 8, bounds: { x: 0, y: 0, width: 0, height: 0 } }, null], 9);
  assert.deepEqual(mons, [{ device: 'DISPLAY1', rect: [0, 0, 1440, 900], primary: true, scale: 1 }]);
  assert.deepEqual(desktop.macMonitors(undefined, 0), []);
});

test('输入目标：屏幕写成 screen:<编号>，句柄不是屏幕', () => {
  assert.equal(desktop.screenTarget(2), 'screen:2');
  assert.equal(desktop.parseScreenTarget('screen:2'), 2);
  assert.equal(desktop.parseScreenTarget(40571112), 0);
  assert.equal(desktop.parseScreenTarget('40571112'), 0);
  assert.equal(desktop.parseScreenTarget('screen:x'), 0);
  assert.equal(desktop.parseScreenTarget(null), 0);
});
