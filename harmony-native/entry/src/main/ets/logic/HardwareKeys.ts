import { MOD_ALT, MOD_CTRL, MOD_SHIFT, MOD_WIN } from '../protocol/Protocol';

/**
 * 实体键盘上按的一个键要做的事，见 HardwareKeys.map：key 不是空串时发按键事件（协议文档 4.3：特殊键、组合键），
 * 带上 mods；否则发文字事件（协议文档 4.4），text 是打出来的字符。
 * 字段都在、不用联合类型：ArkTS 不认联合类型的收窄（docs/10 第 8 节）
 */
export interface KeyAction {
  key: string;
  mods: number;
  text: string;
}

/**
 * 鸿蒙的键码（KeyEvent.keyCode），逐个对照 SDK 的 api/@ohos.multimodalInput.keyCode.d.ts 写成常量：
 * 纯逻辑和单元测试里用不了 @kit.InputKit 的 KeyCode
 */
export class KeyCodes {
  static readonly BACK = 2;
  static readonly VOLUME_UP = 16;
  /** 0～9 是 2000～2009 */
  static readonly DIGIT_0 = 2000;
  static readonly DIGIT_1 = 2001;
  static readonly DPAD_UP = 2012;
  static readonly DPAD_DOWN = 2013;
  static readonly DPAD_LEFT = 2014;
  static readonly DPAD_RIGHT = 2015;
  /** A～Z 是 2017～2042 */
  static readonly A = 2017;
  static readonly E = 2021;
  static readonly F = 2022;
  static readonly V = 2038;
  static readonly Z = 2042;
  static readonly COMMA = 2043;
  static readonly PERIOD = 2044;
  static readonly SHIFT_LEFT = 2047;
  static readonly TAB = 2049;
  static readonly SPACE = 2050;
  static readonly ENTER = 2054;
  static readonly DEL = 2055;
  static readonly GRAVE = 2056;
  static readonly MINUS = 2057;
  static readonly EQUALS = 2058;
  static readonly LEFT_BRACKET = 2059;
  static readonly RIGHT_BRACKET = 2060;
  static readonly BACKSLASH = 2061;
  static readonly SEMICOLON = 2062;
  static readonly APOSTROPHE = 2063;
  static readonly SLASH = 2064;
  static readonly MENU = 2067;
  static readonly PAGE_UP = 2068;
  static readonly PAGE_DOWN = 2069;
  static readonly ESCAPE = 2070;
  static readonly FORWARD_DEL = 2071;
  static readonly CTRL_LEFT = 2072;
  static readonly MOVE_HOME = 2081;
  static readonly MOVE_END = 2082;
  static readonly INSERT = 2083;
  /** F1～F12 是 2090～2101 */
  static readonly F1 = 2090;
  static readonly F5 = 2094;
  static readonly F12 = 2101;
  static readonly NUMPAD_ENTER = 2119;
}

/** 鸿蒙键码 -> 协议里的键名（协议文档 4.3 的表） */
function specialKeys(): Map<number, string> {
  const m = new Map<number, string>([
    [KeyCodes.ENTER, 'Enter'],
    [KeyCodes.NUMPAD_ENTER, 'Enter'],
    [KeyCodes.DEL, 'Backspace'],
    [KeyCodes.FORWARD_DEL, 'Delete'],
    [KeyCodes.TAB, 'Tab'],
    [KeyCodes.ESCAPE, 'Escape'],
    [KeyCodes.INSERT, 'Insert'],
    [KeyCodes.DPAD_UP, 'ArrowUp'],
    [KeyCodes.DPAD_DOWN, 'ArrowDown'],
    [KeyCodes.DPAD_LEFT, 'ArrowLeft'],
    [KeyCodes.DPAD_RIGHT, 'ArrowRight'],
    [KeyCodes.MOVE_HOME, 'Home'],
    [KeyCodes.MOVE_END, 'End'],
    [KeyCodes.PAGE_UP, 'PageUp'],
    [KeyCodes.PAGE_DOWN, 'PageDown'],
    // 电脑键盘上的菜单键，等于右键菜单（被控端 0.9.35 起认）
    [KeyCodes.MENU, 'ContextMenu']
  ]);
  for (let i = 0; i < 12; i++) {
    m.set(KeyCodes.F1 + i, `F${i + 1}`);
  }
  return m;
}

/**
 * 不带修饰键时这个键打出的字符（美式键盘布局），快捷键用它当键名。
 * KeyEvent.unicode 在按着 Ctrl、Alt 时给的是什么不好说，所以按键码查表
 */
function baseChars(): Map<number, string> {
  const m = new Map<number, string>([
    [KeyCodes.SPACE, ' '],
    [KeyCodes.COMMA, ','],
    [KeyCodes.PERIOD, '.'],
    [KeyCodes.GRAVE, '`'],
    [KeyCodes.MINUS, '-'],
    [KeyCodes.EQUALS, '='],
    [KeyCodes.LEFT_BRACKET, '['],
    [KeyCodes.RIGHT_BRACKET, ']'],
    [KeyCodes.BACKSLASH, '\\'],
    [KeyCodes.SEMICOLON, ';'],
    [KeyCodes.APOSTROPHE, '\''],
    [KeyCodes.SLASH, '/']
  ]);
  for (let i = 0; i < 26; i++) {
    m.set(KeyCodes.A + i, String.fromCharCode(0x61 + i));
  }
  for (let i = 0; i < 10; i++) {
    m.set(KeyCodes.DIGIT_0 + i, String.fromCharCode(0x30 + i));
  }
  return m;
}

const SPECIAL: Map<number, string> = specialKeys();
const BASE: Map<number, string> = baseChars();

/** 能打出来的一个字符；0、控制字符、不是合法码位的返回 null */
function printable(c: number): string | null {
  if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) {
    return null;
  }
  return String.fromCodePoint(c);
}

/**
 * 实体键盘（蓝牙、USB 键盘）的按键直接发给电脑，和网页控制端在电脑浏览器里的做法一样（web/app.js 的 keydown），
 * 对照安卓端 input/HardwareKeys.kt：
 * 特殊键（回车、退格、方向键、F1～F12 等）发按键事件；按着 Ctrl、Alt 或 Win 的是快捷键，也发按键事件；
 * 其它打出来的字符发文字事件；Ctrl+Alt 同按是 AltGr，打出来的字符也当文字。
 *
 * 和安卓端不同：Ctrl+V 不读手机剪贴板（读要权限或用户点系统的粘贴按钮），当普通组合键发给电脑，
 * 粘贴的是电脑自己的剪贴板（docs/10 第 4 节）。
 *
 * 只是纯换算，参数都是数字和布尔值，方便单元测试。
 */
export class HardwareKeys {
  /**
   * 换算一个按下的键；不该转发的（单按修饰键、音量键、不认识的键、打不出字符的键）返回 null，交给系统处理。
   *
   * @param unicode 打出来的字符（KeyEvent.unicode，带上了 Shift、大写锁定；系统只给 0x21～0x7E，没有时是 0），打字用它。
   *   空格系统不给，按键码算
   */
  static map(keyCode: number, ctrl: boolean, shift: boolean, alt: boolean, meta: boolean,
    unicode: number): KeyAction | null {
    const mods = (ctrl ? MOD_CTRL : 0) | (shift ? MOD_SHIFT : 0) | (alt ? MOD_ALT : 0) | (meta ? MOD_WIN : 0);
    const special = SPECIAL.get(keyCode);
    if (special !== undefined) {
      return { key: special, mods: mods, text: '' };
    }
    const altGr = ctrl && alt;
    if ((ctrl || alt || meta) && !altGr) {
      const c = BASE.get(keyCode);
      return c === undefined ? null : { key: c, mods: mods, text: '' };
    }
    const typed = keyCode === KeyCodes.SPACE ? ' ' : printable(unicode);
    return typed === null ? null : { key: '', mods: 0, text: typed };
  }
}
