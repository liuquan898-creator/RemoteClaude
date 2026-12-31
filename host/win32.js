'use strict';
/**
 * Win32 封装：枚举目标窗口、把窗口切到前台、注入鼠标键盘输入。
 *
 * 安全约束都放在这一层，上层绕不过去：
 *   - 只承认可执行文件名在白名单里的进程的窗口（默认只有 claude.exe）
 *   - 注入输入前必须确认前台窗口属于目标进程，否则丢弃
 *   - 鼠标事件只有落点确实在目标进程的窗口上才注入
 */
const path = require('path');
const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');
const dwmapi = koffi.load('dwmapi.dll');
const advapi32 = koffi.load('advapi32.dll');

// ---------------------------------------------------------------- 类型

const RECT = koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
const POINT = koffi.struct('POINT', { x: 'long', y: 'long' });

const MOUSEINPUT = koffi.struct('MOUSEINPUT', {
  dx: 'long',
  dy: 'long',
  mouseData: 'uint32_t',
  dwFlags: 'uint32_t',
  time: 'uint32_t',
  dwExtraInfo: 'uintptr_t',
});
const KEYBDINPUT = koffi.struct('KEYBDINPUT', {
  wVk: 'uint16_t',
  wScan: 'uint16_t',
  dwFlags: 'uint32_t',
  time: 'uint32_t',
  dwExtraInfo: 'uintptr_t',
});
const HARDWAREINPUT = koffi.struct('HARDWAREINPUT', { uMsg: 'uint32_t', wParamL: 'uint16_t', wParamH: 'uint16_t' });
const INPUT_UNION = koffi.union('INPUT_UNION', { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT });
const INPUT = koffi.struct('INPUT', { type: 'uint32_t', u: INPUT_UNION });
const INPUT_SIZE = koffi.sizeof(INPUT);

const WINDOWPLACEMENT = koffi.struct('WINDOWPLACEMENT', {
  length: 'uint32_t',
  flags: 'uint32_t',
  showCmd: 'uint32_t',
  ptMinPosition: POINT,
  ptMaxPosition: POINT,
  rcNormalPosition: RECT,
});

const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(uintptr_t hwnd, intptr_t lParam)');

// ---------------------------------------------------------------- 函数

const EnumWindows = user32.func('bool __stdcall EnumWindows(EnumWindowsProc *cb, intptr_t lParam)');
const IsWindow = user32.func('bool __stdcall IsWindow(uintptr_t hWnd)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(uintptr_t hWnd)');
const IsIconic = user32.func('bool __stdcall IsIconic(uintptr_t hWnd)');
const IsZoomed = user32.func('bool __stdcall IsZoomed(uintptr_t hWnd)');
const IsHungAppWindow = user32.func('bool __stdcall IsHungAppWindow(uintptr_t hWnd)');
const GetWindowTextLengthW = user32.func('int __stdcall GetWindowTextLengthW(uintptr_t hWnd)');
const GetWindowTextW = user32.func('int __stdcall GetWindowTextW(uintptr_t hWnd, _Out_ uint16_t *buf, int max)');
const GetClassNameW = user32.func('int __stdcall GetClassNameW(uintptr_t hWnd, _Out_ uint16_t *buf, int max)');
const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *pid)');
const SetPropW = user32.func('bool __stdcall SetPropW(uintptr_t hWnd, str16 name, uintptr_t data)');
const GetPropW = user32.func('uintptr_t __stdcall GetPropW(uintptr_t hWnd, str16 name)');
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(uintptr_t hWnd, _Out_ RECT *rect)');
const GetWindowPlacement = user32.func('bool __stdcall GetWindowPlacement(uintptr_t hWnd, _Inout_ WINDOWPLACEMENT *wp)');
const SetWindowPlacement = user32.func('bool __stdcall SetWindowPlacement(uintptr_t hWnd, const WINDOWPLACEMENT *wp)');
const DISPLAY_DEVICEW = koffi.struct('DISPLAY_DEVICEW', {
  cb: 'uint32_t',
  DeviceName: koffi.array('char16_t', 32, 'String'),
  DeviceString: koffi.array('char16_t', 128, 'String'),
  StateFlags: 'uint32_t',
  DeviceID: koffi.array('char16_t', 128, 'String'),
  DeviceKey: koffi.array('char16_t', 128, 'String'),
});
const EnumDisplayDevicesW = user32.func('bool __stdcall EnumDisplayDevicesW(str16 device, uint32_t index, _Inout_ DISPLAY_DEVICEW *dd, uint32_t flags)');
// 显示器用的 DEVMODEW（打印机那一半的字段这里用不上，按显示器的布局写）
const DEVMODEW = koffi.struct('DEVMODEW', {
  dmDeviceName: koffi.array('char16_t', 32, 'String'),
  dmSpecVersion: 'uint16_t',
  dmDriverVersion: 'uint16_t',
  dmSize: 'uint16_t',
  dmDriverExtra: 'uint16_t',
  dmFields: 'uint32_t',
  dmPositionX: 'int32_t',
  dmPositionY: 'int32_t',
  dmDisplayOrientation: 'uint32_t',
  dmDisplayFixedOutput: 'uint32_t',
  dmColor: 'int16_t',
  dmDuplex: 'int16_t',
  dmYResolution: 'int16_t',
  dmTTOption: 'int16_t',
  dmCollate: 'int16_t',
  dmFormName: koffi.array('char16_t', 32, 'String'),
  dmLogPixels: 'uint16_t',
  dmBitsPerPel: 'uint32_t',
  dmPelsWidth: 'uint32_t',
  dmPelsHeight: 'uint32_t',
  dmDisplayFlags: 'uint32_t',
  dmDisplayFrequency: 'uint32_t',
  dmICMMethod: 'uint32_t',
  dmICMIntent: 'uint32_t',
  dmMediaType: 'uint32_t',
  dmDitherType: 'uint32_t',
  dmReserved1: 'uint32_t',
  dmReserved2: 'uint32_t',
  dmPanningWidth: 'uint32_t',
  dmPanningHeight: 'uint32_t',
});
const EnumDisplaySettingsW = user32.func('bool __stdcall EnumDisplaySettingsW(str16 device, int mode, _Inout_ DEVMODEW *dm)');
const ChangeDisplaySettingsExW = user32.func(
  'int __stdcall ChangeDisplaySettingsExW(str16 device, DEVMODEW *dm, uintptr_t hwnd, uint32_t flags, uintptr_t param)'
);
const GetForegroundWindow = user32.func('uintptr_t __stdcall GetForegroundWindow()');
const SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(uintptr_t hWnd)');
const BringWindowToTop = user32.func('bool __stdcall BringWindowToTop(uintptr_t hWnd)');
const ShowWindow = user32.func('bool __stdcall ShowWindow(uintptr_t hWnd, int cmd)');
const AttachThreadInput = user32.func('bool __stdcall AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, bool attach)');
const WindowFromPoint = user32.func('uintptr_t __stdcall WindowFromPoint(POINT pt)');
const GetAncestor = user32.func('uintptr_t __stdcall GetAncestor(uintptr_t hWnd, uint32_t flags)');
const GetWindow = user32.func('uintptr_t __stdcall GetWindow(uintptr_t hWnd, uint32_t cmd)');
const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)');
const MapVirtualKeyW = user32.func('uint32_t __stdcall MapVirtualKeyW(uint32_t code, uint32_t mapType)');
const SendInput = user32.func('uint32_t __stdcall SendInput(uint32_t count, INPUT *inputs, int size)');

const ShowWindowAsync = user32.func('bool __stdcall ShowWindowAsync(uintptr_t hWnd, int cmd)');
const SetWindowPos = user32.func(
  'bool __stdcall SetWindowPos(uintptr_t hWnd, uintptr_t insertAfter, int x, int y, int cx, int cy, uint32_t flags)'
);
const GetCurrentThreadId = kernel32.func('uint32_t __stdcall GetCurrentThreadId()');
const GetCurrentProcess = kernel32.func('uintptr_t __stdcall GetCurrentProcess()');
const OpenProcessToken = advapi32.func('bool __stdcall OpenProcessToken(uintptr_t process, uint32_t access, _Out_ uintptr_t *token)');
const GetTokenInformation = advapi32.func(
  'bool __stdcall GetTokenInformation(uintptr_t token, int cls, void *buf, uint32_t len, _Out_ uint32_t *ret)'
);
const GetSidSubAuthorityCount = advapi32.func('void * __stdcall GetSidSubAuthorityCount(void *sid)');
const GetSidSubAuthority = advapi32.func('void * __stdcall GetSidSubAuthority(void *sid, uint32_t n)');
const OpenProcess = kernel32.func('uintptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)');
const GetProcessTimes = kernel32.func(
  'bool __stdcall GetProcessTimes(uintptr_t handle, _Out_ uint64_t *created, _Out_ uint64_t *exited, _Out_ uint64_t *kernel, _Out_ uint64_t *user)'
);
const GetPackageFamilyName = kernel32.func('long __stdcall GetPackageFamilyName(uintptr_t h, _Inout_ uint32_t *size, _Out_ uint16_t *name)');
const CloseHandle = kernel32.func('bool __stdcall CloseHandle(uintptr_t handle)');
const QueryFullProcessImageNameW = kernel32.func(
  'bool __stdcall QueryFullProcessImageNameW(uintptr_t handle, uint32_t flags, _Out_ uint16_t *buf, _Inout_ uint32_t *size)'
);

const DwmGetWindowAttribute = dwmapi.func(
  'long __stdcall DwmGetWindowAttribute(uintptr_t hWnd, uint32_t attr, _Out_ RECT *value, uint32_t size)'
);

// ---------------------------------------------------------------- 常量

const SW_SHOWNORMAL = 1;
const SW_SHOWMINIMIZED = 2;
const SW_SHOWMAXIMIZED = 3;
const SW_SHOWNOACTIVATE = 4;
const SW_SHOWMINNOACTIVE = 7;
const SW_RESTORE = 9;
const GA_ROOT = 2;
const GW_OWNER = 4;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_INTEGRITY_LEVEL = 25; // TOKEN_INFORMATION_CLASS 的 TokenIntegrityLevel
const SECURITY_MANDATORY_MEDIUM_RID = 0x2000;

const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;

const INPUT_MOUSE = 0;
const INPUT_KEYBOARD = 1;

const MOUSEEVENTF_MOVE = 0x0001;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;
const MOUSEEVENTF_HWHEEL = 0x1000;
const MOUSEEVENTF_VIRTUALDESK = 0x4000;
const MOUSEEVENTF_ABSOLUTE = 0x8000;

const KEYEVENTF_EXTENDEDKEY = 0x0001;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;

const VK = {
  Backspace: 0x08, Tab: 0x09, Enter: 0x0d, Escape: 0x1b, Space: 0x20,
  PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  Insert: 0x2d, Delete: 0x2e,
  F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73, F5: 0x74, F6: 0x75,
  F7: 0x76, F8: 0x77, F9: 0x78, F10: 0x79, F11: 0x7a, F12: 0x7b,
  // 0.9.35 起（看整个桌面时用，协议文档 4.3）：单独敲一下 Win 键打开开始菜单，菜单键等于右键菜单
  Meta: 0x5b, ContextMenu: 0x5d,
};
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LWIN = 0x5b;
// 这些键必须带"扩展键"标志，否则会被当成小键盘上的同名键（Win 键、菜单键本来就是扩展键）
const EXTENDED = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e, 0x5b, 0x5d]);

const MOD_CTRL = 1;
const MOD_SHIFT = 2;
const MOD_ALT = 4;
/** Win 键（0.9.35 起，协议文档 4.3），比如 Win+D 回桌面、Win+E 开资源管理器 */
const MOD_WIN = 8;

// 符号键：KeyboardEvent.key -> 美式键盘上的虚拟键码（只在组合键里用到，如 Ctrl+/）
const OEM = {
  ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0,
  '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
};

// ---------------------------------------------------------------- 工具

const num = (v) => (typeof v === 'bigint' ? Number(v) : v);

/** 注入的键盘鼠标都在 dwExtraInfo 里带上这个标记（"RCLD"）：隐私屏的黑幕程序只放行带它的输入，挡掉电脑前的人（docs/11 第 4.4 节） */
const INJECT_MARK = 0x52434c44;

function readWide(fn, hwnd, cap) {
  const buf = new Uint16Array(cap);
  const len = fn(hwnd, buf, cap);
  return len > 0 ? String.fromCharCode(...buf.subarray(0, len)) : '';
}

function windowTitle(hwnd) {
  const len = GetWindowTextLengthW(hwnd);
  return len > 0 ? readWide(GetWindowTextW, hwnd, len + 1) : '';
}

function windowPid(hwnd) {
  const out = [0];
  GetWindowThreadProcessId(hwnd, out);
  return out[0] >>> 0;
}

function windowThread(hwnd) {
  return GetWindowThreadProcessId(hwnd, [0]) >>> 0;
}

const exeCache = new Map(); // pid -> { name, at }

/** 进程的可执行文件名（小写），取不到时返回空串 */
function processExeName(pid) {
  if (!pid) return '';
  const hit = exeCache.get(pid);
  const now = Date.now();
  if (hit && now - hit.at < 5000) return hit.name;
  let name = '';
  const h = num(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid));
  if (h) {
    try {
      const buf = new Uint16Array(1024);
      const size = [buf.length];
      if (QueryFullProcessImageNameW(h, 0, buf, size)) {
        name = path.win32.basename(String.fromCharCode(...buf.subarray(0, size[0]))).toLowerCase();
      }
    } finally {
      CloseHandle(h);
    }
  }
  exeCache.set(pid, { name, at: now });
  if (exeCache.size > 512) exeCache.clear();
  return name;
}

/** 进程可执行文件的完整路径，取不到时返回空串 */
function processExePath(pid) {
  if (!pid) return '';
  const h = num(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid));
  if (!h) return '';
  try {
    const buf = new Uint16Array(1024);
    const size = [buf.length];
    return QueryFullProcessImageNameW(h, 0, buf, size) ? String.fromCharCode(...buf.subarray(0, size[0])) : '';
  } finally {
    CloseHandle(h);
  }
}

// ---------------------------------------------------------------- 完整性级别（管理员窗口挡输入，docs/02 坑 13）

let tokenBuf = null; // GetTokenInformation 的输出：TOKEN_MANDATORY_LABEL 和它指着的 SID，几十个字节；只在主进程里同步用，一直留着

/** 令牌的完整性级别（0x2000 普通、0x3000 管理员、0x4000 系统），读不出来 -1 */
function tokenIntegrity(token) {
  if (!tokenBuf) tokenBuf = koffi.alloc('uint8_t', 128);
  if (!GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, tokenBuf, 128, [0])) return -1;
  const sid = koffi.decode(tokenBuf, 'void *');
  if (!sid) return -1;
  const count = koffi.decode.uint8(GetSidSubAuthorityCount(sid));
  if (!count) return -1;
  return koffi.decode.uint32(GetSidSubAuthority(sid, count - 1)) >>> 0;
}

const integrityCache = new Map(); // pid -> { il, at }

/** 进程的完整性级别；打不开进程或令牌（系统进程、受保护进程）时 -1 */
function processIntegrity(pid) {
  if (!pid) return -1;
  const hit = integrityCache.get(pid);
  const now = Date.now();
  if (hit && now - hit.at < 3000) return hit.il;
  let il = -1;
  const h = num(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid));
  if (h) {
    try {
      const tok = [0];
      if (OpenProcessToken(h, TOKEN_QUERY, tok)) {
        try {
          il = tokenIntegrity(num(tok[0]));
        } finally {
          CloseHandle(num(tok[0]));
        }
      }
    } finally {
      CloseHandle(h);
    }
  }
  integrityCache.set(pid, { il, at: now });
  if (integrityCache.size > 512) integrityCache.clear();
  return il;
}

let ownIntegrity = null;

/** 被控端自己的完整性级别；读不出来按普通权限算 */
function selfIntegrity() {
  if (ownIntegrity == null) {
    const tok = [0];
    let il = -1;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, tok)) {
      try {
        il = tokenIntegrity(num(tok[0]));
      } finally {
        CloseHandle(num(tok[0]));
      }
    }
    ownIntegrity = il > 0 ? il : SECURITY_MANDATORY_MEDIUM_RID;
  }
  return ownIntegrity;
}

/**
 * 窗口属于权限比被控端高的进程（以管理员身份运行的任务管理器、安装程序，系统进程）：
 * 系统（UIPI）不让被控端往它注入键鼠，它在前台时连发给别的窗口的也一起丢掉。读不出级别的也算
 */
function isAboveUs(hwnd) {
  if (!hwnd) return false;
  const il = processIntegrity(windowPid(hwnd));
  return il < 0 || il > selfIntegrity();
}

const DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x1;
const DISPLAY_DEVICE_MIRRORING_DRIVER = 0x8;

/**
 * 现在接在桌面上的显示输出（EnumDisplayDevicesW），每个 { adapter: '\\.\DISPLAY1', adapterName: 显卡名, monitor: 显示器的设备 ID }。
 * monitor 形如 MONITOR\AOC2790\{...}；虚拟屏驱动的是 MONITOR\MTT1337\...（vdisplay.js 据此分出真显示器）。取不到时是空串。
 * 一块屏都没有（没接显示器、DP 显示器断了电）时返回空数组
 */
function activeDisplays() {
  const out = [];
  for (let i = 0; i < 64; i++) {
    const adapter = { cb: koffi.sizeof(DISPLAY_DEVICEW) };
    if (!EnumDisplayDevicesW(null, i, adapter, 0)) break;
    if (!(adapter.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) || adapter.StateFlags & DISPLAY_DEVICE_MIRRORING_DRIVER) continue;
    const monitor = { cb: koffi.sizeof(DISPLAY_DEVICEW) };
    const found = EnumDisplayDevicesW(adapter.DeviceName, 0, monitor, 0);
    out.push({ adapter: adapter.DeviceName, adapterName: adapter.DeviceString, monitor: found ? monitor.DeviceID : '' });
  }
  return out;
}

const ENUM_CURRENT_SETTINGS = -1;
const DM_PELSWIDTH = 0x80000;
const DM_PELSHEIGHT = 0x100000;
const DM_DISPLAYFREQUENCY = 0x400000;
const CDS_UPDATEREGISTRY = 0x1;

/**
 * 显示输出现在用的分辨率，和它支持的分辨率里面积最大的一档（同样大小取刷新率高的）：{ current, best }，
 * 每个是 { width, height, frequency }。取不到返回 null
 */
function displayModes(adapter) {
  const mode = (dm) => ({ width: dm.dmPelsWidth, height: dm.dmPelsHeight, frequency: dm.dmDisplayFrequency });
  const cur = { dmSize: koffi.sizeof(DEVMODEW) };
  if (!EnumDisplaySettingsW(adapter, ENUM_CURRENT_SETTINGS, cur)) return null;
  let best = null;
  for (let i = 0; i < 1000; i++) {
    const dm = { dmSize: koffi.sizeof(DEVMODEW) };
    if (!EnumDisplaySettingsW(adapter, i, dm)) break;
    const m = mode(dm);
    const area = m.width * m.height;
    const bestArea = best ? best.width * best.height : -1;
    if (area > bestArea || (area === bestArea && m.frequency > best.frequency)) best = m;
  }
  return best ? { current: mode(cur), best } : null;
}

/** 把显示输出切到这个分辨率，并记进系统设置（下次接上时也用它）。返回 ChangeDisplaySettingsExW 的结果，0 是成功 */
function setDisplayMode(adapter, { width, height, frequency }) {
  const dm = {
    dmSize: koffi.sizeof(DEVMODEW),
    dmFields: DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY,
    dmPelsWidth: width,
    dmPelsHeight: height,
    dmDisplayFrequency: frequency,
  };
  return ChangeDisplaySettingsExW(adapter, dm, 0, CDS_UPDATEREGISTRY, 0);
}

const LockWorkStation = user32.func('bool __stdcall LockWorkStation()');
const FindWindowW = user32.func('uintptr_t __stdcall FindWindowW(str16 cls, str16 title)');
const PostMessageW = user32.func('bool __stdcall PostMessageW(uintptr_t hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)');
const WM_CLOSE = 0x0010;
const OpenInputDesktop = user32.func('uintptr_t __stdcall OpenInputDesktop(uint32_t flags, bool inherit, uint32_t access)');
const CloseDesktop = user32.func('bool __stdcall CloseDesktop(uintptr_t hDesktop)');
const DESKTOP_READOBJECTS = 0x0001;

/**
 * 电脑是否锁屏。锁屏时系统不让任何程序切换前台窗口、注入键鼠、读写剪贴板，远程操作都会失败。
 * Windows 10/11 的锁屏画面是 LockApp.exe 的窗口；输入密码时切到安全桌面，那时连输入桌面都打不开。
 */
function isLocked() {
  const fg = num(GetForegroundWindow());
  if (fg && processExeName(windowPid(fg)) === 'lockapp.exe') return true;
  const desk = num(OpenInputDesktop(0, false, DESKTOP_READOBJECTS));
  if (!desk) return true;
  CloseDesktop(desk);
  return false;
}

// ---------------------------------------------------------------- 开机锁屏要用的：登录时刻、自动登录（host/bootlock.js）

const wtsapi32 = koffi.load('wtsapi32.dll');
const WTSINFOW = koffi.struct('WTSINFOW', {
  State: 'int',
  SessionId: 'uint32_t',
  IncomingBytes: 'uint32_t',
  OutgoingBytes: 'uint32_t',
  IncomingFrames: 'uint32_t',
  OutgoingFrames: 'uint32_t',
  IncomingCompressedBytes: 'uint32_t',
  OutgoingCompressedBytes: 'uint32_t',
  WinStationName: koffi.array('char16_t', 32, 'String'),
  Domain: koffi.array('char16_t', 17, 'String'),
  UserName: koffi.array('char16_t', 21, 'String'),
  ConnectTime: 'int64_t',
  DisconnectTime: 'int64_t',
  LastInputTime: 'int64_t',
  LogonTime: 'int64_t',
  CurrentTime: 'int64_t',
});
const WTSQuerySessionInformationW = wtsapi32.func(
  'bool __stdcall WTSQuerySessionInformationW(uintptr_t server, uint32_t session, int cls, _Out_ void **buf, _Out_ uint32_t *bytes)'
);
const WTSFreeMemory = wtsapi32.func('void __stdcall WTSFreeMemory(void *p)');
const WTS_CURRENT_SERVER_HANDLE = 0;
const WTS_CURRENT_SESSION = 0xffffffff;
const WTS_SESSION_INFO = 24; // WTS_INFO_CLASS 的 WTSSessionInfo
/** FILETIME（1601 年起的 100 纳秒数）和 Unix 毫秒差这么多毫秒 */
const FILETIME_UNIX_DIFF_MS = 11644473600000n;

const validPid = (pid) => Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff;

/** 进程创建时间，UTC Unix 毫秒。不能只凭 PID 复用旧进程的窗口记录。 */
function processStartedAt(pid) {
  if (!validPid(pid)) return 0;
  try {
    const h = num(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid));
    if (!h) return 0;
    try {
      const created = [0];
      if (!GetProcessTimes(h, created, [0], [0], [0])) return 0;
      return Math.max(0, Number(BigInt(created[0]) / 10000n - FILETIME_UNIX_DIFF_MS));
    } finally {
      CloseHandle(h);
    }
  } catch { return 0; }
}

/**
 * 当前登录会话（被控端所在的会话）的登录时刻，Unix 毫秒；取不到返回 null。
 * 不用 os.uptime()：开着"快速启动"时关机再开机，开机时长不清零
 */
function sessionLogonTime() {
  try {
    const out = [null];
    const bytes = [0];
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSION_INFO, out, bytes) || !out[0]) return null;
    try {
      if (bytes[0] < koffi.sizeof(WTSINFOW)) return null;
      const ft = BigInt(koffi.decode(out[0], WTSINFOW).LogonTime);
      if (ft <= 0n) return null;
      return Number(ft / 10000n - FILETIME_UNIX_DIFF_MS);
    } finally {
      WTSFreeMemory(out[0]);
    }
  } catch {
    return null;
  }
}

const RegGetValueW = advapi32.func(
  'long __stdcall RegGetValueW(intptr_t hkey, str16 subKey, str16 value, uint32_t flags, _Out_ uint32_t *type, _Out_ uint16_t *data, _Inout_ uint32_t *size)'
);
const HKEY_LOCAL_MACHINE = -2147483646; // (HKEY)(LONG)0x80000002，64 位下要按有符号数扩展
const RRF_RT_REG_SZ = 0x2;
const RRF_SUBKEY_WOW6464KEY = 0x10000;

/** HKLM 下的一个字符串值；没有这个值、读不出来时返回 null */
function readMachineString(subKey, name) {
  try {
    const buf = new Uint16Array(512);
    const size = [buf.byteLength];
    if (RegGetValueW(HKEY_LOCAL_MACHINE, subKey, name, RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, [0], buf, size) !== 0) return null;
    const chars = buf.subarray(0, Math.floor(size[0] / 2));
    const end = chars.indexOf(0);
    return String.fromCharCode(...(end >= 0 ? chars.subarray(0, end) : chars));
  } catch {
    return null;
  }
}

/**
 * Windows 开机自动登录的开关：Winlogon 下的 AutoAdminLogon（字符串，netplwiz、Sysinternals Autologon 打开时都写成 "1"）。
 * 原样返回字符串，没有这个值、读不出来时 null。普通用户读得到
 */
function autoAdminLogon() {
  return readMachineString('SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon', 'AutoAdminLogon');
}

function isTargetProcess(pid, targets) {
  const name = processExeName(pid);
  return !!name && targets.includes(name);
}

// 新版 Codex 桌面窗口属于 ChatGPT.exe。只认商店包里的桌面程序，不把同名程序、CLI、子窗口或对话框加入白名单。
function isCodexWindow(hwnd) {
  if (!IsWindowVisible(hwnd) || num(GetAncestor(hwnd, GA_ROOT)) !== hwnd || GetWindow(hwnd, GW_OWNER)) return false;
  if (readWide(GetClassNameW, hwnd, 256) !== 'Chrome_WidgetWin_1') return false;
  const h = num(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, windowPid(hwnd)));
  if (!h) return false;
  try {
    const buf = new Uint16Array(1024);
    const size = [buf.length];
    if (GetPackageFamilyName(h, size, buf) !== 0 || String.fromCharCode(...buf.subarray(0, size[0] - 1)) !== 'OpenAI.Codex_2p2nqsd0c76g0') return false;
    size[0] = buf.length;
    return !!QueryFullProcessImageNameW(h, 0, buf, size) && /\\app\\(Codex|ChatGPT)\.exe$/i.test(String.fromCharCode(...buf.subarray(0, size[0])));
  } finally {
    CloseHandle(h);
  }
}

// 窗口属性随窗口销毁，独立于被控端的生命周期。仅用于辨认子窗，不能单凭标记授权输入或关窗。
const CODEX_TILED_PROP = 'RemoteClaude.Codex.Tiled.v1';

function sameCodexWindow(hwnd, pid) {
  return Number.isSafeInteger(hwnd) && hwnd > 0 && validPid(pid) && isCodexWindow(hwnd) && windowPid(hwnd) === pid;
}

function isCodexTiled(hwnd, pid) {
  try {
    return sameCodexWindow(hwnd, pid) && num(GetPropW(hwnd, CODEX_TILED_PROP)) === pid;
  } catch { return false; }
}

function markCodexTiled(hwnd, pid) {
  try {
    return sameCodexWindow(hwnd, pid) && !!SetPropW(hwnd, CODEX_TILED_PROP, pid) && isCodexTiled(hwnd, pid);
  } catch { return false; }
}

/** 窗口的可见边界（物理像素，不含不可见的缩放边框和阴影），与采集到的画面范围一致 */
function frameBounds(hwnd) {
  const r = {};
  if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, r, koffi.sizeof(RECT)) !== 0) {
    if (!GetWindowRect(hwnd, r)) return null;
  }
  const width = r.right - r.left;
  const height = r.bottom - r.top;
  if (width <= 0 || height <= 0) return null;
  return { left: r.left, top: r.top, width, height };
}

/** 保留原生工作区坐标和显示状态，只交给 SetWindowPlacement 还原。 */
function getWindowPlacement(hwnd) {
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0 || !IsWindow(hwnd)) return null;
  const wp = { length: koffi.sizeof(WINDOWPLACEMENT) };
  return GetWindowPlacement(hwnd, wp) ? wp : null;
}

/**
 * 最小化的窗口还原后会回到的位置 [left, top, right, bottom]；取不到时返回 null。
 * 最小化时窗口的实际坐标是 (-32000, -32000)，不能拿来排先后。
 * 这个位置按"工作区坐标"算、还带着看不见的缩放边框，和屏幕坐标可能差出一条任务栏的宽度，只用来排先后够了。
 */
function restoreRect(hwnd) {
  const wp = getWindowPlacement(hwnd);
  if (!wp) return null;
  const r = wp.rcNormalPosition;
  return r.right > r.left && r.bottom > r.top ? [r.left, r.top, r.right, r.bottom] : null;
}

// ---------------------------------------------------------------- 枚举

/**
 * 列出白名单进程的可见顶层窗口，顺序是系统给的前后顺序（最近操作过的在最前）。
 * 给控制端的列表要另外按屏幕位置排（winorder.js），每一项的 rect 就是排序用的位置。
 * @param {string[]} targets 小写的可执行文件名，如 ['claude.exe']
 */
function enumTargetWindows(targets, codexOnly = false) {
  const list = [];
  EnumWindows((h) => {
    const hwnd = num(h);
    if (!IsWindowVisible(hwnd)) return true;
    const pid = windowPid(hwnd);
    if (codexOnly ? !isCodexWindow(hwnd) : !isTargetProcess(pid, targets)) return true;
    const title = windowTitle(hwnd);
    if (!title) return true;
    const minimized = IsIconic(hwnd);
    // 最小化的窗口取不到正常尺寸，先放行，选中时再还原
    const b = frameBounds(hwnd);
    if (!minimized && (!b || b.width < 120 || b.height < 120)) return true; // 跳过托盘气泡之类的小窗
    list.push({
      hwnd,
      pid,
      title,
      minimized,
      className: readWide(GetClassNameW, hwnd, 256),
      width: b ? b.width : 0,
      height: b ? b.height : 0,
      // 在屏幕上的位置 [left, top, right, bottom]；最小化的取还原后会回到的位置，这样最小化不改变它在列表里的先后
      rect: minimized ? restoreRect(hwnd) : [b.left, b.top, b.left + b.width, b.top + b.height],
    });
    return true;
  }, 0);
  return list;
}

/** 该窗口现在是否仍然存在且属于白名单进程 */
function isTargetWindow(hwnd, targets) {
  return IsWindow(hwnd) && IsWindowVisible(hwnd) && isTargetProcess(windowPid(hwnd), targets);
}

/** 最小化的窗口无法采集，先还原（不抢焦点）。返回是否做了还原。 */
function restoreIfMinimized(hwnd) {
  if (!IsIconic(hwnd)) return false;
  ShowWindow(hwnd, SW_SHOWNOACTIVATE);
  return true;
}

// ---------------------------------------------------------------- 前台

/** w 就是 hwnd 本身，或是 hwnd 弹出的附属窗口（菜单、对话框） */
function isSameOrOwned(w, hwnd) {
  if (!w) return false;
  if (w === hwnd) return true;
  return num(GetWindow(w, GW_OWNER)) === hwnd;
}

/** 目标窗口（或它弹出的附属窗口）当前是否在前台。同一进程的其它会话窗口不算。 */
function isFront(hwnd) {
  return isSameOrOwned(num(GetForegroundWindow()), hwnd);
}

function keyInput(vk, flags) {
  const scan = vk ? MapVirtualKeyW(vk, 0) & 0xffff : 0;
  const ext = EXTENDED.has(vk) ? KEYEVENTF_EXTENDEDKEY : 0;
  return { type: INPUT_KEYBOARD, u: { ki: { wVk: vk, wScan: scan, dwFlags: flags | ext, time: 0, dwExtraInfo: INJECT_MARK } } };
}

function sendInputs(inputs) {
  if (!inputs.length) return 0;
  return SendInput(inputs.length, inputs, INPUT_SIZE);
}

/**
 * 把窗口切到前台。Windows 限制后台进程抢前台，所以依次尝试几种办法。
 * 返回最终是否成功。
 */
function bringToFront(hwnd, allowAlt = true) {
  if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
  if (num(GetForegroundWindow()) === hwnd) return true;

  SetForegroundWindow(hwnd);
  if (num(GetForegroundWindow()) === hwnd) return true;

  // 办法二：临时挂接到当前前台线程的输入队列，借用它的"前台权限"
  const fg = num(GetForegroundWindow());
  const fgThread = fg ? windowThread(fg) : 0;
  const self = GetCurrentThreadId();
  const attached = fgThread && fgThread !== self && AttachThreadInput(self, fgThread, true);
  BringWindowToTop(hwnd);
  SetForegroundWindow(hwnd);
  if (attached) AttachThreadInput(self, fgThread, false);
  if (num(GetForegroundWindow()) === hwnd) return true;

  // 办法三：按住 Alt 时系统会放行 SetForegroundWindow
  if (!allowAlt) return false;
  sendInputs([keyInput(VK_MENU, 0)]);
  SetForegroundWindow(hwnd);
  sendInputs([keyInput(VK_MENU, KEYEVENTF_KEYUP)]);
  return num(GetForegroundWindow()) === hwnd;
}

// ---------------------------------------------------------------- 注入

/** 把窗口内的归一化坐标 (0~1) 换算成屏幕物理像素 */
function toScreen(hwnd, nx, ny) {
  const b = frameBounds(hwnd);
  if (!b) return null;
  const cx = Math.min(Math.max(nx, 0), 1);
  const cy = Math.min(Math.max(ny, 0), 1);
  return {
    x: b.left + Math.min(b.width - 1, Math.round(cx * (b.width - 1))),
    y: b.top + Math.min(b.height - 1, Math.round(cy * (b.height - 1))),
  };
}

const HWND_TOP = 0;
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_NOOWNERZORDER = 0x0200;
const SWP_ASYNCWINDOWPOS = 0x4000;

const isLong = (n) => Number.isInteger(n) && n >= -0x80000000 && n <= 0x7fffffff;

// 调用方先核对目标应用和 PID。只处理仍可见的顶层窗口，用户主动最小化后不再调整。
function canPlaceWindow(hwnd) {
  return Number.isSafeInteger(hwnd) && hwnd > 0 && IsWindow(hwnd) && IsWindowVisible(hwnd) &&
    num(GetAncestor(hwnd, GA_ROOT)) === hwnd && !IsIconic(hwnd) && !IsHungAppWindow(hwnd);
}

function restoreWindowPlacement(hwnd, wp) {
  if (!wp || wp.length !== koffi.sizeof(WINDOWPLACEMENT) || !canPlaceWindow(hwnd)) return false;
  const { ptMinPosition: min, ptMaxPosition: max, rcNormalPosition: r } = wp;
  if (![min?.x, min?.y, max?.x, max?.y, r?.left, r?.top, r?.right, r?.bottom].every(isLong) ||
      r.right <= r.left || r.bottom <= r.top) return false;
  // Windows 最大化时会激活窗口。已经切走的窗口留给调用方在重新回到前台后再还原。
  let showCmd = wp.showCmd;
  if (showCmd === SW_SHOWNORMAL) showCmd = SW_SHOWNOACTIVATE;
  else if (showCmd === SW_SHOWMINIMIZED) showCmd = SW_SHOWMINNOACTIVE;
  else if (showCmd !== SW_SHOWMAXIMIZED || num(GetForegroundWindow()) !== hwnd) return false;
  return !!SetWindowPlacement(hwnd, { ...wp, showCmd });
}

/** 用屏幕物理像素设置单个普通窗口的可见区域。实际尺寸受应用最小宽度和跨屏 DPI 变化影响。 */
function setNormalFrame(hwnd, target) {
  if (!target || !canPlaceWindow(hwnd)) return false;
  const { left, top, width, height } = target;
  if (![left, top, width, height].every(isLong) || width <= 0 || height <= 0 ||
      !isLong(left + width) || !isLong(top + height)) return false;
  if (IsZoomed(hwnd)) {
    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    if (!canPlaceWindow(hwnd) || IsZoomed(hwnd)) return false;
  }
  const wr = {};
  const frame = frameBounds(hwnd);
  if (!frame || !GetWindowRect(hwnd, wr)) return false;
  // SetWindowPos 包含隐形缩放边框。刚还原时 DWM 可能还在报告上一帧，忽略明显过时的边距。
  const margin = (n) => n >= 0 && n <= 128 ? n : 0;
  const l = margin(frame.left - wr.left), t = margin(frame.top - wr.top);
  const r = margin(wr.right - frame.left - frame.width), b = margin(wr.bottom - frame.top - frame.height);
  const x = left - l, y = top - t, w = width + l + r, h = height + t + b;
  if (![x, y, w, h, x + w, y + h].every(isLong)) return false;
  return !!SetWindowPos(hwnd, 0, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
}

/**
 * 把窗口提到最上面，不激活、不动位置。给"已经在前台、却被别的普通窗口盖着"的目标窗口用（hitpoint.js）：
 * 它是前台窗口，提它系统不拦；置顶的窗口还是压在它上面。异步：对方卡住也不会把主进程拖住，
 * 所以只表示命令发出去了，提没提上来要过一会儿再核对
 */
function raiseToTop(hwnd) {
  return !!SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
}

/** 屏幕上这一点最上层的顶层窗口，没有时 0 */
function rootWindowAt(pt) {
  const w = num(WindowFromPoint(pt));
  if (!w) return 0;
  return num(GetAncestor(w, GA_ROOT)) || w;
}

/** 屏幕上这一点最上层的窗口是否就是目标窗口（防止点到盖在上面的别的程序或别的会话） */
function pointHitsWindow(pt, hwnd) {
  return isSameOrOwned(rootWindowAt(pt), hwnd);
}

/** 显示着、没最小化的顶层窗口，按前后顺序（最前面的在第一个） */
function shownTopWindows() {
  const list = [];
  EnumWindows((h) => {
    const hwnd = num(h);
    if (IsWindowVisible(hwnd) && !IsIconic(hwnd)) list.push(hwnd);
    return true;
  }, 0);
  return list;
}

const WM_COMMAND = 0x0111;
/** 任务栏窗口认的命令：和 Win+D 一样"显示桌面"（Windows XP 起一直是这个号，没有公开文档） */
const TRAY_TOGGLE_DESKTOP = 407;

/**
 * 让资源管理器"显示桌面"，把所有窗口最小化。被控端自己最小化不了以管理员身份运行的窗口（系统不让），
 * 资源管理器能。只表示命令发出去了（找不到任务栏时 false）
 */
function showDesktop() {
  const tray = num(FindWindowW('Shell_TrayWnd', null));
  return !!tray && !!PostMessageW(tray, WM_COMMAND, TRAY_TOGGLE_DESKTOP, 0);
}

/** 只松开/按下按键、不移动指针（目标窗口已不在前台时用来安全地松开按键） */
function buttonOnlyInput(flags) {
  return { type: INPUT_MOUSE, u: { mi: { dx: 0, dy: 0, mouseData: 0, dwFlags: flags, time: 0, dwExtraInfo: INJECT_MARK } } };
}

function mouseInput(pt, flags, data) {
  const vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
  const vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
  const vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  const vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  // 绝对坐标以整个虚拟桌面为 0~65535
  const dx = Math.round(((pt.x - vx) * 65535) / Math.max(1, vw - 1));
  const dy = Math.round(((pt.y - vy) * 65535) / Math.max(1, vh - 1));
  return {
    type: INPUT_MOUSE,
    u: {
      mi: {
        dx,
        dy,
        mouseData: (data || 0) >>> 0,
        dwFlags: flags | MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        time: 0,
        dwExtraInfo: INJECT_MARK,
      },
    },
  };
}

/**
 * 叫醒显示器：注入一次鼠标微动（右移 1 像素再移回来），和有人碰了一下鼠标一样，指针最后还在原地。
 * 显示器因为没人操作关掉以后，Claude（Chromium）认为所有窗口都被挡住、不再刷新画面；这时把藏着的窗口
 * 重新显示出来，它也一直不画（docs/07 第 6 节）。防息屏（powerSaveBlocker）只能拦着不关，叫不醒已经关掉的显示器。
 * 返回注入成功的事件数；锁屏时注入不了，返回 0。
 */
function wakeDisplay() {
  const move = (dx) => ({ type: INPUT_MOUSE, u: { mi: { dx, dy: 0, mouseData: 0, dwFlags: MOUSEEVENTF_MOVE, time: 0, dwExtraInfo: INJECT_MARK } } });
  return sendInputs([move(1), move(-1)]);
}

const BUTTON_DOWN = [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_RIGHTDOWN];
const BUTTON_UP = [MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTUP];

function keyToVk(key) {
  if (typeof key !== 'string' || !key) return 0;
  if (VK[key]) return VK[key];
  if (key === ' ') return VK.Space;
  if (key.length === 1) {
    const c = key.toUpperCase().charCodeAt(0);
    if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a)) return c; // 0-9 A-Z 的虚拟键码就是字符码
    if (OEM[key]) return OEM[key];
  }
  return 0;
}

function tapInputs(vk, mods) {
  const downs = [];
  const ups = [];
  if (mods & MOD_CTRL) { downs.push(keyInput(VK_CONTROL, 0)); ups.unshift(keyInput(VK_CONTROL, KEYEVENTF_KEYUP)); }
  if (mods & MOD_SHIFT) { downs.push(keyInput(VK_SHIFT, 0)); ups.unshift(keyInput(VK_SHIFT, KEYEVENTF_KEYUP)); }
  if (mods & MOD_ALT) { downs.push(keyInput(VK_MENU, 0)); ups.unshift(keyInput(VK_MENU, KEYEVENTF_KEYUP)); }
  if (mods & MOD_WIN) { downs.push(keyInput(VK_LWIN, 0)); ups.unshift(keyInput(VK_LWIN, KEYEVENTF_KEYUP)); }
  return [...downs, keyInput(vk, 0), keyInput(vk, KEYEVENTF_KEYUP), ...ups];
}

/** 按 Unicode 码元直接注入文字，不经过被控端的输入法 */
function textInputs(text) {
  const inputs = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    inputs.push({ type: INPUT_KEYBOARD, u: { ki: { wVk: 0, wScan: unit, dwFlags: KEYEVENTF_UNICODE, time: 0, dwExtraInfo: INJECT_MARK } } });
    inputs.push({ type: INPUT_KEYBOARD, u: { ki: { wVk: 0, wScan: unit, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time: 0, dwExtraInfo: INJECT_MARK } } });
  }
  return inputs;
}

// ---------------------------------------------------------------- 剪贴板（协议文档 4.9）

const GetClipboardSequenceNumber = user32.func('uint32_t __stdcall GetClipboardSequenceNumber()');
const IsClipboardFormatAvailable = user32.func('bool __stdcall IsClipboardFormatAvailable(uint32_t format)');
const RegisterClipboardFormatW = user32.func('uint32_t __stdcall RegisterClipboardFormatW(str16 name)');
const CF_UNICODETEXT = 13;

/**
 * 密码管理器这类程序往剪贴板放内容时会带上这两个格式，意思是"监视剪贴板的程序不要处理"。
 * 第一个是 Windows 自己的约定（剪贴板历史、云剪贴板都认），第二个是更早的民间约定。
 */
const EXCLUDE_FORMAT_NAMES = ['ExcludeClipboardContentFromMonitorProcessing', 'Clipboard Viewer Ignore'];
let excludeFormats = null;

/** 剪贴板序号：内容每变一次就加。只读一个数，不打开剪贴板，可以频繁调 */
function clipboardSeq() {
  return GetClipboardSequenceNumber() >>> 0;
}

/** 剪贴板里有没有文字（不打开剪贴板） */
function clipboardHasText() {
  return !!IsClipboardFormatAvailable(CF_UNICODETEXT);
}

/** 剪贴板里的内容是不是标了"不要让监视剪贴板的程序处理" */
function clipboardExcluded() {
  if (!excludeFormats) excludeFormats = EXCLUDE_FORMAT_NAMES.map((n) => RegisterClipboardFormatW(n) >>> 0).filter(Boolean);
  return excludeFormats.some((f) => !!IsClipboardFormatAvailable(f));
}

// ---------------------------------------------------------------- 磁盘（手机上新建环境时浏览文件夹，docs/07 第 9 节）

const GetLogicalDrives = kernel32.func('uint32_t __stdcall GetLogicalDrives()');
const GetDriveTypeW = kernel32.func('uint32_t __stdcall GetDriveTypeW(str16 root)');
const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;
const DRIVE_RAMDISK = 6;

/**
 * 本机的磁盘盘符（'C'、'D'……）：只要本地硬盘、U 盘、内存盘。不要网络盘和光驱：
 * 断开的网络盘去读要等很久（几秒到几十秒），会卡住主进程
 */
function localDrives() {
  const mask = GetLogicalDrives() >>> 0;
  const out = [];
  for (let i = 0; i < 26; i++) {
    if (!(mask & (1 << i))) continue;
    const letter = String.fromCharCode(65 + i);
    const t = GetDriveTypeW(letter + ':\\') >>> 0;
    if (t === DRIVE_FIXED || t === DRIVE_REMOVABLE || t === DRIVE_RAMDISK) out.push(letter);
  }
  return out;
}

// ---------------------------------------------------------------- 触摸注入（协议文档 4.11）

const POINTER_INFO = koffi.struct('POINTER_INFO', {
  pointerType: 'uint32_t',
  pointerId: 'uint32_t',
  frameId: 'uint32_t',
  pointerFlags: 'uint32_t',
  sourceDevice: 'uintptr_t',
  hwndTarget: 'uintptr_t',
  ptPixelLocation: POINT,
  ptHimetricLocation: POINT,
  ptPixelLocationRaw: POINT,
  ptHimetricLocationRaw: POINT,
  dwTime: 'uint32_t',
  historyCount: 'uint32_t',
  InputData: 'int32_t',
  dwKeyStates: 'uint32_t',
  PerformanceCount: 'uint64_t',
  ButtonChangeType: 'int32_t',
});
koffi.struct('POINTER_TOUCH_INFO', {
  pointerInfo: POINTER_INFO,
  touchFlags: 'uint32_t',
  touchMask: 'uint32_t',
  rcContact: RECT,
  rcContactRaw: RECT,
  orientation: 'uint32_t',
  pressure: 'uint32_t',
});

// Windows 8 起才有触摸注入，10 1607 起才有 GetDpiForWindow：取不到就当没有，不让被控端因此起不来
function optionalFunc(lib, decl) {
  try {
    return lib.func(decl);
  } catch {
    return null;
  }
}
const InitializeTouchInjection = optionalFunc(user32, 'int __stdcall InitializeTouchInjection(uint32_t maxCount, uint32_t dwMode)');
const InjectTouchInput = optionalFunc(user32, 'int __stdcall InjectTouchInput(uint32_t count, POINTER_TOUCH_INFO *contacts)');
const GetDpiForWindow = optionalFunc(user32, 'uint32_t __stdcall GetDpiForWindow(uintptr_t hwnd)');
const GetLastError = kernel32.func('uint32_t __stdcall GetLastError()');
let winmm = null;
try {
  winmm = koffi.load('winmm.dll');
} catch {
  /* 没有就用默认的定时器精度 */
}
const timeBeginPeriod = winmm && optionalFunc(winmm, 'uint32_t __stdcall timeBeginPeriod(uint32_t period)');
const timeEndPeriod = winmm && optionalFunc(winmm, 'uint32_t __stdcall timeEndPeriod(uint32_t period)');

const PT_TOUCH = 2;
const TOUCH_FEEDBACK_NONE = 3; // 不在屏幕上画触摸的圈
const POINTER_FLAG_INRANGE = 0x2;
const POINTER_FLAG_INCONTACT = 0x4;
const POINTER_FLAG_DOWN = 0x10000;
const POINTER_FLAG_UPDATE = 0x20000;
const POINTER_FLAG_UP = 0x40000;
const TOUCH_MASK_ALL = 0x7; // 接触面积、方向、压力
const TOUCH_FLAGS = {
  down: POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT,
  move: POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT,
  up: POINTER_FLAG_UP,
};

let touchReady = null;

/** 触摸注入能不能用（第一次调用时初始化，只有一根手指）。初始化是整个进程的 */
function touchAvailable() {
  if (touchReady === null) {
    touchReady = false;
    try {
      touchReady = !!(InitializeTouchInjection && InjectTouchInput && InitializeTouchInjection(1, TOUCH_FEEDBACK_NONE));
    } catch {
      touchReady = false;
    }
  }
  return touchReady;
}

/**
 * 注入一根手指（编号 0）的按下、移动、抬起。pt 是屏幕物理像素。成功返回 0，失败返回系统错误码（拿不到时 -1）。
 * 抬起的位置必须和最后一次移动的一样，否则系统报参数错（87）、触点抬不起来；触点不到 1 秒不报告会被系统取消（1460）
 */
function touchInput(kind, pt) {
  const flags = TOUCH_FLAGS[kind];
  if (!flags || !touchAvailable()) return -1;
  const x = Math.round(pt.x);
  const y = Math.round(pt.y);
  const ok = InjectTouchInput(1, {
    pointerInfo: {
      pointerType: PT_TOUCH,
      pointerId: 0,
      frameId: 0,
      pointerFlags: flags,
      sourceDevice: 0,
      hwndTarget: 0,
      ptPixelLocation: { x, y },
      ptHimetricLocation: { x: 0, y: 0 },
      ptPixelLocationRaw: { x: 0, y: 0 },
      ptHimetricLocationRaw: { x: 0, y: 0 },
      dwTime: 0, // 时间戳由系统填：自己填的 Claude 不认（docs/05 的 2.57）
      historyCount: 0,
      InputData: 0,
      dwKeyStates: 0,
      PerformanceCount: 0,
      ButtonChangeType: 0,
    },
    touchFlags: 0,
    touchMask: TOUCH_MASK_ALL,
    rcContact: { left: x - 2, top: y - 2, right: x + 2, bottom: y + 2 },
    rcContactRaw: { left: 0, top: 0, right: 0, bottom: 0 },
    orientation: 90,
    pressure: 32000,
  });
  return ok ? 0 : GetLastError() || -1;
}

/** 整个虚拟桌面（所有显示器拼起来）的范围，物理像素，right、bottom 含在内 */
function virtualScreen() {
  const left = GetSystemMetrics(SM_XVIRTUALSCREEN);
  const top = GetSystemMetrics(SM_YVIRTUALSCREEN);
  return {
    left,
    top,
    right: left + Math.max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN)) - 1,
    bottom: top + Math.max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN)) - 1,
  };
}

/** 窗口的 DPI（100% 缩放是 96），取不到时 96 */
function windowDpi(hwnd) {
  try {
    return (GetDpiForWindow && GetDpiForWindow(hwnd)) || 96;
  } catch {
    return 96;
  }
}

let highResCount = 0;

/**
 * 把本进程的定时器精度临时调到 1 毫秒（on 为真）或还原。成对调用，可以叠加。
 * 默认精度下 16 毫秒的定时器实际 30 毫秒才走一次，触摸滚动的节拍就乱了（docs/05 的 2.57）
 */
function highResTimer(on) {
  if (!timeBeginPeriod || !timeEndPeriod) return;
  if (on) {
    if (highResCount++ === 0) timeBeginPeriod(1);
  } else if (highResCount > 0 && --highResCount === 0) {
    timeEndPeriod(1);
  }
}

module.exports = {
  localDrives,
  MOD_CTRL,
  MOD_SHIFT,
  MOD_ALT,
  MOD_WIN,
  VK,
  clipboardSeq,
  clipboardHasText,
  clipboardExcluded,
  enumTargetWindows,
  enumCodexWindows: () => enumTargetWindows([], true),
  isCodexWindow,
  markCodexTiled,
  isCodexTiled,
  isTargetWindow,
  restoreIfMinimized,
  windowPid,
  processStartedAt,
  processExePath,
  windowTitle,
  frameBounds,
  getWindowPlacement,
  restoreWindowPlacement,
  setNormalFrame,
  isFront,
  isLocked,
  sessionLogonTime,
  autoAdminLogon,
  activeDisplays,
  displayModes,
  setDisplayMode,
  lockWorkStation: () => !!LockWorkStation(),
  /** 让窗口自己关闭，效果和点窗口的 × 一样（发 WM_CLOSE，不动鼠标键盘）。只表示消息发出去了 */
  postClose: (hwnd) => !!PostMessageW(hwnd, WM_CLOSE, 0, 0),
  /** 有没有这个类名的顶层窗口（用来发现别的程序是否在运行） */
  hasWindowClass: (cls) => !!num(FindWindowW(cls, null)),
  bringToFront,
  // 答题前在用的程序可能已关闭。只恢复仍在的原进程，不注入按键，不还原最小化窗口。
  restoreForeground: (hwnd, pid) => !!pid && IsWindow(hwnd) && IsWindowVisible(hwnd) &&
    !IsIconic(hwnd) && windowPid(hwnd) === pid && !!SetForegroundWindow(hwnd),
  raiseToTop,
  /** 电脑上当前的前台窗口句柄，没有时 0（看整个桌面时按键、粘贴都交给它） */
  foreground: () => num(GetForegroundWindow()),
  /** 窗口所属进程的可执行文件名（小写），取不到时空串 */
  windowExeName: (hwnd) => processExeName(windowPid(hwnd)),
  isIconic: (hwnd) => !!IsIconic(hwnd),
  /** 还原最小化的窗口，不激活、不抢前台。异步：对方卡住也不会把主进程拖住 */
  restoreNoActivate: (hwnd) => !!ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE),
  isAboveUs,
  rootWindowAt,
  shownTopWindows,
  showDesktop,
  toScreen,
  pointHitsWindow,
  mouseInput,
  buttonOnlyInput,
  keyToVk,
  tapInputs,
  textInputs,
  sendInputs,
  touchAvailable,
  touchInput,
  virtualScreen,
  windowDpi,
  highResTimer,
  wakeDisplay,
  BUTTON_DOWN,
  BUTTON_UP,
  MOUSEEVENTF_WHEEL,
  MOUSEEVENTF_HWHEEL,
};
