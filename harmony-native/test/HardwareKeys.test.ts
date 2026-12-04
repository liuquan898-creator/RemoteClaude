// 对照 android/app/src/test/.../input/HardwareKeysTest.kt（鼠标那两条在 MouseInput.test.ts）。
// 和安卓端不同：Ctrl+V 当普通组合键发给电脑；死键在鸿蒙上表现为 unicode 是 0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HardwareKeys, KeyCodes } from '../entry/src/main/ets/logic/HardwareKeys';
import type { KeyAction } from '../entry/src/main/ets/logic/HardwareKeys';
import { MOD_ALT, MOD_CTRL, MOD_SHIFT, MOD_WIN } from '../entry/src/main/ets/protocol/Protocol';

interface Mods {
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
}

/** typed 是 KeyEvent.unicode 给的字符，不传表示 0 */
function map(keyCode: number, typed: string | null = null, m: Mods = {}): KeyAction | null {
  const unicode = typed === null ? 0 : (typed.codePointAt(0) ?? 0);
  return HardwareKeys.map(keyCode, m.ctrl ?? false, m.shift ?? false, m.alt ?? false, m.meta ?? false, unicode);
}

function key(k: string, mods: number): KeyAction {
  return { key: k, mods, text: '' };
}

function text(s: string): KeyAction {
  return { key: '', mods: 0, text: s };
}

test('特殊键发按键事件，带上按着的修饰键（同网页端 SPECIAL_KEYS）', () => {
  assert.deepEqual(map(KeyCodes.ENTER), key('Enter', 0));
  assert.deepEqual(map(KeyCodes.ENTER, null, { shift: true }), key('Enter', MOD_SHIFT));
  assert.deepEqual(map(KeyCodes.NUMPAD_ENTER), key('Enter', 0));
  assert.deepEqual(map(KeyCodes.DEL), key('Backspace', 0));
  assert.deepEqual(map(KeyCodes.FORWARD_DEL), key('Delete', 0));
  assert.deepEqual(map(KeyCodes.TAB, null, { shift: true }), key('Tab', MOD_SHIFT));
  assert.deepEqual(map(KeyCodes.ESCAPE), key('Escape', 0));
  assert.deepEqual(map(KeyCodes.DPAD_LEFT, null, { ctrl: true, shift: true }), key('ArrowLeft', MOD_CTRL | MOD_SHIFT));
  assert.deepEqual(map(KeyCodes.MOVE_HOME), key('Home', 0));
  assert.deepEqual(map(KeyCodes.PAGE_DOWN), key('PageDown', 0));
  assert.deepEqual(map(KeyCodes.F5), key('F5', 0));
  assert.deepEqual(map(KeyCodes.F12, null, { alt: true }), key('F12', MOD_ALT));
  assert.deepEqual(map(KeyCodes.MENU), key('ContextMenu', 0));
});

test('普通字符发文字事件，大小写、Shift 出的符号照打出来的发', () => {
  assert.deepEqual(map(KeyCodes.A, 'a'), text('a'));
  assert.deepEqual(map(KeyCodes.A, 'A', { shift: true }), text('A'));
  assert.deepEqual(map(KeyCodes.DIGIT_1, '!', { shift: true }), text('!'));
  // 系统不给空格的 unicode，按键码算
  assert.deepEqual(map(KeyCodes.SPACE), text(' '));
});

test('按着 Ctrl、Alt、Win 的是快捷键：键名用不带修饰键的字符、小写，Shift 算在修饰键里', () => {
  assert.deepEqual(map(KeyCodes.A, 'a', { ctrl: true }), key('a', MOD_CTRL));
  assert.deepEqual(map(KeyCodes.Z, 'Z', { ctrl: true, shift: true }), key('z', MOD_CTRL | MOD_SHIFT));
  assert.deepEqual(map(KeyCodes.EQUALS, '+', { ctrl: true, shift: true }), key('=', MOD_CTRL | MOD_SHIFT));
  assert.deepEqual(map(KeyCodes.F, 'f', { alt: true }), key('f', MOD_ALT));
  assert.deepEqual(map(KeyCodes.E, 'e', { meta: true }), key('e', MOD_WIN));
  assert.deepEqual(map(KeyCodes.SPACE, null, { ctrl: true }), key(' ', MOD_CTRL));
});

test('Ctrl+Alt 同按是 AltGr，打出来的字照样当文字', () => {
  assert.deepEqual(map(KeyCodes.E, '€', { ctrl: true, alt: true }), text('€'));
  assert.equal(map(KeyCodes.E, null, { ctrl: true, alt: true }), null);
});

test('Ctrl+V（带不带 Shift）当组合键发给电脑，粘贴电脑自己的剪贴板；Win+V 也是组合键', () => {
  assert.deepEqual(map(KeyCodes.V, 'v', { ctrl: true }), key('v', MOD_CTRL));
  assert.deepEqual(map(KeyCodes.V, 'V', { ctrl: true, shift: true }), key('v', MOD_CTRL | MOD_SHIFT));
  assert.deepEqual(map(KeyCodes.V, 'v', { meta: true }), key('v', MOD_WIN));
  assert.deepEqual(map(KeyCodes.V, 'v'), text('v'));
});

test('单按修饰键、打不出字的键、死键都交给系统', () => {
  assert.equal(map(KeyCodes.CTRL_LEFT, null, { ctrl: true }), null);
  assert.equal(map(KeyCodes.SHIFT_LEFT, null, { shift: true }), null);
  assert.equal(map(KeyCodes.VOLUME_UP), null);
  assert.equal(map(KeyCodes.BACK), null);
  // 死键（欧洲布局的重音符）：系统给不出字符，unicode 是 0
  assert.equal(map(KeyCodes.GRAVE), null);
  assert.equal(map(KeyCodes.A, '\u0001'), null);
});

test('键码和 SDK 的 KeyCode 一致：A～Z、0～9、F1～F12 连续', () => {
  assert.equal(KeyCodes.Z - KeyCodes.A, 25);
  assert.deepEqual(map(KeyCodes.A + 25, null, { ctrl: true }), key('z', MOD_CTRL));
  assert.deepEqual(map(KeyCodes.DIGIT_0 + 9, null, { ctrl: true }), key('9', MOD_CTRL));
  assert.deepEqual(map(KeyCodes.F1 + 11), key('F12', 0));
  assert.equal(KeyCodes.F1 + 11, KeyCodes.F12);
});
