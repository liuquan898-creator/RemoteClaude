'use strict';
/**
 * macOS 的按键：协议里的键名（协议文档 4.3，沿用网页 KeyboardEvent.key）→ Mac 的虚拟键码（Carbon 的 kVK_*），
 * 修饰键位掩码 → CGEvent 的修饰键标志。纯计算，不调系统接口，测试里直接 require。
 *
 * 修饰键的对应（docs/12 第 4 节）：
 *   1 = Ctrl  → Command。手机和网页控制端的"全选、复制、粘贴、撤销"、Ctrl+= 放大字体，发的都是 Ctrl，
 *               在 Mac 上要按 Command 才是同一个意思；网页控制端在 Mac 浏览器里按 Command 发的也是这一位。
 *   2 = Shift → Shift
 *   4 = Alt   → Option
 *   8 = Win   → Control。Mac 没有 Win 键，借这一位发真正的 Control（比如 Control+Tab）。
 * 字母、数字、符号用美式键盘的位置（kVK_ANSI_*），只用在组合键里；打字走文字事件（Unicode），不受键盘布局影响。
 */

const MOD_CTRL = 1;
const MOD_SHIFT = 2;
const MOD_ALT = 4;
const MOD_WIN = 8;

// CGEventFlags
const FLAG_SHIFT = 0x20000;
const FLAG_CONTROL = 0x40000;
const FLAG_OPTION = 0x80000;
const FLAG_COMMAND = 0x100000;
const FLAG_NUMPAD = 0x200000;
const FLAG_FN = 0x800000;

/** 命名键（协议文档 4.3 的表） */
const NAMED = {
  Enter: 0x24,
  Tab: 0x30,
  ' ': 0x31,
  Space: 0x31,
  Backspace: 0x33, // Mac 键盘上的 delete（往左删）
  Escape: 0x35,
  Delete: 0x75, // 往右删（forward delete）
  Insert: 0x72, // Mac 没有 Insert，用同一位置的 Help 键
  Home: 0x73,
  End: 0x77,
  PageUp: 0x74,
  PageDown: 0x79,
  ArrowLeft: 0x7b,
  ArrowRight: 0x7c,
  ArrowDown: 0x7d,
  ArrowUp: 0x7e,
  F1: 0x7a,
  F2: 0x78,
  F3: 0x63,
  F4: 0x76,
  F5: 0x60,
  F6: 0x61,
  F7: 0x62,
  F8: 0x64,
  F9: 0x65,
  F10: 0x6d,
  F11: 0x67,
  F12: 0x6f,
};

/** 美式键盘上字母、数字、符号的位置 */
const ANSI = {
  a: 0x00, s: 0x01, d: 0x02, f: 0x03, h: 0x04, g: 0x05, z: 0x06, x: 0x07, c: 0x08, v: 0x09,
  b: 0x0b, q: 0x0c, w: 0x0d, e: 0x0e, r: 0x0f, y: 0x10, t: 0x11,
  1: 0x12, 2: 0x13, 3: 0x14, 4: 0x15, 6: 0x16, 5: 0x17, '=': 0x18, 9: 0x19, 7: 0x1a, '-': 0x1b, 8: 0x1c, 0: 0x1d,
  ']': 0x1e, o: 0x1f, u: 0x20, '[': 0x21, i: 0x22, p: 0x23, l: 0x25, j: 0x26, "'": 0x27, k: 0x28, ';': 0x29,
  '\\': 0x2a, ',': 0x2b, '/': 0x2c, n: 0x2d, m: 0x2e, '.': 0x2f, '`': 0x32,
};

/** 真键盘上这些键按下时系统会带上"小键盘"或 fn 标志，照着带上，Chromium 才认得和真键盘一样 */
const ARROWS = new Set([0x7b, 0x7c, 0x7d, 0x7e]);
const FN_KEYS = new Set([0x72, 0x73, 0x74, 0x75, 0x77, 0x79, 0x7a, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6d, 0x67, 0x6f]);

/**
 * 键名 → 虚拟键码，不认识的返回 -1（键码 0 是字母 a，所以不能用 0 表示"没有"）。
 * Meta（单独敲 Win 键）、ContextMenu（菜单键）在 Mac 上没有对应，也返回 -1
 */
function keyCode(key) {
  if (typeof key !== 'string' || !key) return -1;
  if (Object.prototype.hasOwnProperty.call(NAMED, key)) return NAMED[key];
  if (key.length === 1) {
    const k = key.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ANSI, k)) return ANSI[k];
  }
  return -1;
}

/** 美式键盘上要按住 Shift 才打得出的符号 → 不按 Shift 时那个键上的字 */
const SHIFTED = {
  '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};

/**
 * 一个字在美式键盘上是哪个键、要不要按住 Shift：{ code, shift }，键盘上打不出来的（中文、表情……）返回 null。
 * 只给从手机解锁时往锁屏密码框里输密码用（platform/darwin/unlock.js）：事件里同时带上这个字本身（Unicode），
 * 键码、Shift 是为了让锁屏收到的和真键盘敲的一样
 */
function charKey(ch) {
  if (typeof ch !== 'string' || ch.length !== 1) return null;
  if (ch === ' ') return { code: NAMED[' '], shift: false };
  if (Object.prototype.hasOwnProperty.call(ANSI, ch)) return { code: ANSI[ch], shift: false };
  if (/^[A-Z]$/.test(ch)) return { code: ANSI[ch.toLowerCase()], shift: true };
  if (Object.prototype.hasOwnProperty.call(SHIFTED, ch)) return { code: ANSI[SHIFTED[ch]], shift: true };
  return null;
}

/** 协议的修饰键位掩码 → CGEventFlags（见文件开头的对应） */
function modFlags(mods) {
  const m = mods | 0;
  let f = 0;
  if (m & MOD_CTRL) f |= FLAG_COMMAND;
  if (m & MOD_SHIFT) f |= FLAG_SHIFT;
  if (m & MOD_ALT) f |= FLAG_OPTION;
  if (m & MOD_WIN) f |= FLAG_CONTROL;
  return f;
}

/** 这个键本身要带的标志（方向键带小键盘和 fn，功能键、Home/End 这些带 fn） */
function keyFlags(code) {
  if (ARROWS.has(code)) return FLAG_NUMPAD | FLAG_FN;
  if (FN_KEYS.has(code)) return FLAG_FN;
  return 0;
}

module.exports = {
  MOD_CTRL,
  MOD_SHIFT,
  MOD_ALT,
  MOD_WIN,
  FLAG_SHIFT,
  FLAG_CONTROL,
  FLAG_OPTION,
  FLAG_COMMAND,
  keyCode,
  charKey,
  modFlags,
  keyFlags,
};
