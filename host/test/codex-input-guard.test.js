'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pasteTextFor } = require('../files');

// 只取主进程的输入和粘贴函数。窗口、剪贴板和所有输入设备都在内存中模拟，不启动 Electron。
const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function section(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `main.js 中找不到 ${start} 到 ${end}`);
  return source.slice(a, b);
}
const script = new vm.Script([
  "'use strict';",
  section('async function startPan(', 'function releaseHeld('),
  section('async function pasteFilePath(', "ipcMain.handle('rc:file-begin'"),
  '({ handleInput, pasteImage, pasteFilePath })',
].join('\n'));
const hwnd = 42;
const binding = { id: 'codex:12345678-1234-4321-abcd-123456789abc', pid: 123 };

function setup(matches, { switchAfterWrite = false, navigating = false, preview = false } = {}) {
  const writes = [], errors = [], held = new Map();
  let verified = false, now = 0;
  const noop = () => {};
  const send = (inputs) => { writes.push(...inputs); return inputs.length; };
  const api = script.runInNewContext({
    Uint8Array, Buffer, Blob, ClipboardItem: class {}, MAX_TEXT: 20000, held,
    Date: { now: () => now }, sleep: (ms) => { if (!navigating) now += ms; },
    console: { log: noop }, fontKey: () => false,
    desktop: { parseScreenTarget: () => null }, platform: { name: 'win32', pasteNewline: '\r\n' },
    allowedWindow: (h) => h === hwnd, ensureFront: async (h) => h === hwnd,
    hitPoint: { resolve: async (h, x, y) => ({ pt: { x, y } }) },
    reportError: (viewer, code) => { errors.push([viewer, code]); },
    codex: {
      navigating: () => navigating && writes.length > 0,
      async verify(h, target, requireFront, allowPreview) {
        assert.equal(h, hwnd);
        assert.deepEqual(target, binding);
        if (!verified) assert.equal(writes.length, 0, '首次核对必须在写入前');
        if (switchAfterWrite && writes.length) assert.notEqual(allowPreview, true, '粘贴前复查不能按预览放行');
        verified = true;
        // 图片预览挡住页头时，只有明确允许预览且要求核对前台的操作才能通过。
        if (preview) {
          if (allowPreview === true) assert.equal(requireFront, true);
          return allowPreview === true;
        }
        return matches && !(switchAfterWrite && writes.length);
      },
    },
    native: {
      isFront: (h) => h === hwnd, keyToVk: (key) => key, MOD_CTRL: 1, MOD_SHIFT: 2,
      BUTTON_DOWN: ['down', 'middle', 'right'], BUTTON_UP: ['up', 'middle-up', 'right-up'], toScreen: () => ({}),
      tapInputs: (key, mods) => ['key:' + key + ':' + mods],
      textInputs: (text) => ['text:' + text],
      mouseInput: (pt, flag) => flag || 'move', sendInputs: send,
    },
    inject: send,
    touchPan: { settled: noop, tap: async () => { writes.push('tap'); return true; } },
    nativeImage: { createFromBuffer: (bytes) => ({ isEmpty: () => false, toPNG: () => bytes, getSize: () => ({ width: 1, height: 1 }) }) },
    files: { pasteTextFor }, clipWatch: { ownWrite: (fn) => fn() },
    clipboard: { write: () => writes.push('image'), writeText: (text) => writes.push('clipboard:' + text) },
  });
  return { api, errors, held, writes, verified: () => verified };
}

const pastes = [
  ['多行文本', { t: 't', s: '甲\n乙' }, ['clipboard:甲\r\n乙', 'key:v:1']],
  ['图片', (api) => api.pasteImage(hwnd, Uint8Array.of(1), binding), ['image', 'key:v:1']],
  ['文件路径', (api) => api.pasteFilePath(hwnd, 'a b.txt', binding), ['clipboard:"a b.txt" ', 'key:v:1']],
];
const previewActions = [
  ['轻点', { t: 'pt', x: 0.2, y: 0.3 }, ['tap']],
  ['鼠标左键', { t: 'd', x: 0.2, y: 0.3, b: 0 }, ['move', 'down']],
  ['Esc（省略修饰键）', { t: 'k', k: 'Escape' }, ['key:Escape:0']],
  ['Esc（修饰键为零）', { t: 'k', k: 'Escape', m: 0 }, ['key:Escape:0']],
];
const chatActions = [
  ['短文本', { t: 't', s: '甲乙' }, ['text:甲', 'text:乙']],
  ['回车', { t: 'k', k: 'Enter' }, ['key:Enter:0']],
  ['Ctrl+Esc', { t: 'k', k: 'Escape', m: 1 }, ['key:Escape:1']],
  ['Ctrl+V', { t: 'k', k: 'v', m: 1 }, ['key:v:1']],
  ['鼠标中键', { t: 'd', x: 0.2, y: 0.3, b: 1 }, ['move', 'middle']],
  ['鼠标右键', { t: 'd', x: 0.2, y: 0.3, b: 2 }, ['move', 'right']],
  ...pastes,
];

test('仅成功注入的发送按键、轻点和按下后抬起的左键触发新会话检查', async () => {
  const { api } = setup(true);
  const input = (ev) => api.handleInput('viewer', hwnd, ev, null);
  assert.equal(await input({ t: 'k', k: 'Enter' }), true);
  assert.notEqual(await input({ t: 'k', k: 'Enter', m: 2 }), true);
  assert.notEqual(await input({ t: 'k', k: 'Escape' }), true);
  assert.equal(await input({ t: 'pt', x: .3, y: .5 }), true);
  const up = { t: 'u', x: .3, y: .5, b: 0 };
  assert.notEqual(await input(up), true);
  assert.notEqual(await input({ ...up, t: 'd' }), true);
  assert.equal(await input(up), true);
  assert.notEqual(await setup(false).api.handleInput('viewer', hwnd, { t: 'k', k: 'Enter' }, binding), true);
});

async function run(f, action, ok) {
  if (typeof action === 'function') {
    assert.equal(await action(f.api), ok ? null : 'codex-changed');
    assert.deepEqual(f.errors, []);
  } else {
    await f.api.handleInput('viewer', hwnd, action, binding);
    assert.deepEqual(f.errors, ok ? [] : [['viewer', 'codex-changed']]);
  }
  assert.ok(f.verified());
}

for (const [name, action, expected] of [...previewActions, ...chatActions]) {
  test('Codex ' + name + '只对当前绑定的会话生效', async () => {
    for (const matches of [false, true]) {
      const f = setup(matches);
      await run(f, action, matches);
      assert.deepEqual(f.writes, matches ? expected : []);
      assert.equal(f.held.has('viewer'), matches && action.t === 'd');
    }
  });
}

for (const [name, action, expected] of previewActions) {
  test('Codex 图片预览允许' + name, async () => {
    const f = setup(false, { preview: true });
    await run(f, action, true);
    assert.deepEqual(f.writes, expected);
    assert.equal(f.held.has('viewer'), action.t === 'd');
  });
}

for (const [name, action] of chatActions) {
  test('Codex 图片预览拒绝' + name, async () => {
    const f = setup(false, { preview: true });
    await run(f, action, false);
    assert.deepEqual(f.writes, []);
    assert.equal(f.held.has('viewer'), false);
  });
}

for (const [name, action, expected] of pastes) {
  test('Codex ' + name + '写入剪贴板后切换会话，不再按 Ctrl+V', async () => {
    const f = setup(true, { switchAfterWrite: true });
    await run(f, action, false);
    assert.deepEqual(f.writes, expected.slice(0, 1));
  });
}

test('短文本中途切换会话，导航一开始或首字符等待结束后就停止输入', async () => {
  // 导航时冻结模拟时钟，确认不用等到下次定时核对就能停止。
  for (const navigating of [true, false]) {
    const f = setup(true, { switchAfterWrite: true, navigating });
    await run(f, { t: 't', s: '甲乙丙' }, false);
    assert.deepEqual(f.writes, ['text:甲']);
  }
});

test('文件传输中切走会话，目标已失效时不写剪贴板', async () => {
  const f = setup(true);
  assert.equal(await f.api.pasteFilePath(null, 'old.txt', binding), 'codex-changed');
  assert.deepEqual(f.writes, []);
});
