'use strict';
/**
 * 弹窗提醒（popups/index.js，docs/09 第 11 节）用到的 Windows 接口：找出电脑上别的程序弹出的确认框，
 * 读上面的经典控件（按钮、文字、输入框），替用户按经典按钮。只在 Windows 上 require（一加载就打开 user32.dll）。
 *
 * 认三种顶层窗口：
 *   #32770                        标准对话框：消息框、任务对话框、"是否运行此文件"、安装程序的询问……
 *   Shell_SystemDialog            系统的确认框，比如防火墙的"是否允许访问网络"（pickerhost.exe）。它在比普通窗口高的一层，
 *                                 EnumWindows 列不出来，要用 FindWindowEx 一个个找；出现时整个屏幕变暗，别的窗口切不到前台
 *   Credential Dialog Xaml Host   要输账号密码的框（只提醒，不代填）
 *
 * 读控件上的字用 GetWindowText：对别的进程的窗口它不发消息、直接读系统里存的那份，对方卡死了也不会把被控端拖住。
 */
const koffi = require('koffi');
const win32 = require('../win32');

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');
const dwmapi = koffi.load('dwmapi.dll');

const LASTINPUTINFO = koffi.struct('RC_LASTINPUTINFO', { cbSize: 'uint32_t', dwTime: 'uint32_t' });

const FindWindowExW = user32.func('uintptr_t __stdcall FindWindowExW(uintptr_t parent, uintptr_t after, str16 cls, str16 title)');
const IsWindow = user32.func('bool __stdcall IsWindow(uintptr_t hWnd)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(uintptr_t hWnd)');
const IsWindowEnabled = user32.func('bool __stdcall IsWindowEnabled(uintptr_t hWnd)');
const IsIconic = user32.func('bool __stdcall IsIconic(uintptr_t hWnd)');
const GetClassNameW = user32.func('int __stdcall GetClassNameW(uintptr_t hWnd, _Out_ uint16_t *buf, int max)');
const GetWindowLongW = user32.func('long __stdcall GetWindowLongW(uintptr_t hWnd, int index)');
const GetWindow = user32.func('uintptr_t __stdcall GetWindow(uintptr_t hWnd, uint32_t cmd)');
const GetParent = user32.func('uintptr_t __stdcall GetParent(uintptr_t hWnd)');
const GetDlgCtrlID = user32.func('int __stdcall GetDlgCtrlID(uintptr_t hWnd)');
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(uintptr_t hWnd, _Out_ RECT *rect)');
const PostMessageW = user32.func('bool __stdcall PostMessageW(uintptr_t hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)');
const GetLastInputInfo = user32.func('bool __stdcall GetLastInputInfo(_Inout_ RC_LASTINPUTINFO *info)');
const GetTickCount = kernel32.func('uint32_t __stdcall GetTickCount()');
const DwmGetWindowAttributeU32 = dwmapi.func('long __stdcall DwmGetWindowAttribute(uintptr_t hWnd, uint32_t attr, _Out_ uint32_t *value, uint32_t size)');

const GW_OWNER = 4;
const GWL_STYLE = -16;
const DWMWA_CLOAKED = 14;
const WM_COMMAND = 0x0111;

const CLASSES = ['#32770', 'Shell_SystemDialog', 'Credential Dialog Xaml Host'];
/** 一个弹窗最多看这么多个控件、这么多层（再多的不是确认框） */
const MAX_CHILDREN = 200;
const MAX_DEPTH = 8;
const MAX_TEXT = 2000;
/** 比这还小的窗口不是给人看的 */
const MIN_WIDTH = 60;
const MIN_HEIGHT = 40;

const num = (v) => (typeof v === 'bigint' ? Number(v) : v);

function className(hwnd) {
  const buf = new Uint16Array(256);
  const len = GetClassNameW(hwnd, buf, buf.length);
  return len > 0 ? String.fromCharCode(...buf.subarray(0, len)) : '';
}

function rectOf(hwnd) {
  const r = {};
  if (!GetWindowRect(hwnd, r)) return null;
  return { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top };
}

function cloaked(hwnd) {
  const out = [0];
  return DwmGetWindowAttributeU32(hwnd, DWMWA_CLOAKED, out, 4) === 0 && out[0] !== 0;
}

/** 弹窗里的控件，一层层往下：{ hwnd, parent, cls, text, id, style, visible, enabled, x, y, w, h } */
function childWindows(root) {
  const out = [];
  const walk = (parent, depth) => {
    let h = 0;
    for (let i = 0; i < MAX_CHILDREN && out.length < MAX_CHILDREN; i++) {
      h = num(FindWindowExW(parent, h, null, null));
      if (!h) break;
      const r = rectOf(h) || { x: 0, y: 0, w: 0, h: 0 };
      out.push({
        hwnd: h,
        parent,
        cls: className(h),
        text: win32.windowTitle(h).slice(0, MAX_TEXT),
        id: GetDlgCtrlID(h),
        style: GetWindowLongW(h, GWL_STYLE) >>> 0,
        // 上面哪一层藏着，它就算看不见
        visible: !!IsWindowVisible(h),
        enabled: !!IsWindowEnabled(h),
        ...r,
      });
      if (depth < MAX_DEPTH) walk(h, depth + 1);
    }
  };
  walk(root, 1);
  return out;
}

/**
 * 现在屏幕上显示着的弹窗（上面三种顶层窗口，不含被控端自己的）：
 * { hwnd, cls, title, pid, exe, elevated, enabled, owner, ownerEnabled, children }
 * elevated：是权限比被控端高的程序弹的（读得到经典控件上的字，按不了）；enabled 为 false 是它自己又弹了一个框、正等着那个框
 */
function popupWindows() {
  const self = process.pid;
  const out = [];
  for (const cls of CLASSES) {
    let h = 0;
    for (let i = 0; i < 300; i++) {
      h = num(FindWindowExW(0, h, cls, null));
      if (!h) break;
      if (!IsWindowVisible(h) || IsIconic(h) || cloaked(h)) continue;
      const pid = win32.windowPid(h);
      if (!pid || pid === self) continue;
      const r = rectOf(h);
      if (!r || r.w < MIN_WIDTH || r.h < MIN_HEIGHT) continue;
      const owner = num(GetWindow(h, GW_OWNER));
      out.push({
        hwnd: h,
        cls,
        title: win32.windowTitle(h).slice(0, 200),
        pid,
        exe: win32.windowExeName(h),
        elevated: win32.isAboveUs(h),
        enabled: !!IsWindowEnabled(h),
        owner,
        ownerEnabled: owner ? !!IsWindowEnabled(owner) : false,
        children: childWindows(h),
      });
    }
  }
  return out;
}

/**
 * 按弹窗上的一个经典按钮：给按钮的上一层发"这个按钮被点了"（WM_COMMAND），和用鼠标点它的效果一样，不动鼠标键盘、
 * 不用把弹窗切到前台。按之前核对：弹窗和按钮都还在、按钮确实在这个弹窗里、是按钮、上面的字和编号没变、显示着、能点。
 * 返回 'ok'（只表示发出去了）| 'gone' | 'changed' | 'disabled' | 'failed'（多半是对方权限比被控端高）
 * @param {number} dialog
 * @param {number} button
 * @param {{ text: string, id: number }} expect 读的时候按钮上的字（原样，带 &）和控件编号
 */
function pressButton(dialog, button, expect) {
  if (!IsWindow(dialog) || !IsWindow(button)) return 'gone';
  let inside = false;
  let p = button;
  for (let i = 0; i < MAX_DEPTH + 2; i++) {
    p = num(GetParent(p));
    if (!p) break;
    if (p === dialog) {
      inside = true;
      break;
    }
  }
  if (!inside) return 'gone';
  if (className(button).toLowerCase() !== 'button') return 'changed';
  const id = GetDlgCtrlID(button);
  if (win32.windowTitle(button).slice(0, MAX_TEXT) !== expect.text || id !== expect.id) return 'changed';
  if (!IsWindowVisible(button) || !IsWindowEnabled(button) || !IsWindowEnabled(dialog)) return 'disabled';
  // wParam：低 16 位是控件编号，高 16 位是通知码 BN_CLICKED（0）；lParam 是按钮的句柄
  return PostMessageW(num(GetParent(button)), WM_COMMAND, id & 0xffff, button) ? 'ok' : 'failed';
}

/** 电脑上最后一次键盘鼠标输入（不管是人按的还是程序注入的）是多少毫秒之前；取不到时 Infinity */
function lastInputAgo() {
  const info = { cbSize: koffi.sizeof(LASTINPUTINFO), dwTime: 0 };
  if (!GetLastInputInfo(info)) return Infinity;
  return (GetTickCount() - info.dwTime) >>> 0;
}

module.exports = { popupWindows, pressButton, lastInputAgo, CLASSES };
