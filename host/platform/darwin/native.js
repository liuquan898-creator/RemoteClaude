'use strict';
/**
 * macOS 的系统接口（koffi 调 CoreGraphics、辅助功能 API、objc）：枚举目标窗口、切前台、注入鼠标键盘、
 * 剪贴板序号、锁屏状态。导出的函数名、参数和 host/win32.js 一样，main.js 的输入流程两边共用（见 platform/index.js）。
 *
 * 安全约束和 win32.js 一样放在这一层，上层绕不过去：
 *   - 只承认目标进程的窗口：按 bundle id（默认只有 Claude 桌面端 com.anthropic.claudefordesktop）核对进程，
 *     只要普通窗口层（layer 0）
 *   - 注入输入前必须确认前台窗口就是目标窗口（isFront），否则丢弃
 *   - 鼠标事件只有落点最上层确实是目标窗口（或它弹出的菜单）才注入（pointHitsWindow）
 *
 * 要两项系统权限（docs/12 第 2 节）：屏幕录制（采集画面、读窗口标题）、辅助功能（注入输入、切前台、按窗口的关闭按钮）。
 * 坐标一律是全局"点"坐标（左上角为原点，和 CGEvent 一样），给控制端的窗口尺寸换算成像素。
 *
 * 也会在 utilityProcess 子进程里加载（会话的界面自动化，sessions/mac-ui.js），所以不依赖 Electron。
 */
const fs = require('fs');
const path = require('path');
const koffi = require('koffi');
const keys = require('./keys');

const CF = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
const CG = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
const AX = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
const IOKIT = koffi.load('/System/Library/Frameworks/IOKit.framework/IOKit');
const OBJC = koffi.load('/usr/lib/libobjc.A.dylib');
const LIBC = koffi.load('/usr/lib/libSystem.B.dylib');
// NSPasteboard、NSRunningApplication、NSWorkspace 在 AppKit 里。Electron 主进程已经加载了；子进程里要自己加载
koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');

// ---------------------------------------------------------------- 类型

const CGPoint = koffi.struct('RcCGPoint', { x: 'double', y: 'double' });
const CGSize = koffi.struct('RcCGSize', { width: 'double', height: 'double' });
const CGRect = koffi.struct('RcCGRect', { origin: CGPoint, size: CGSize });

// ---------------------------------------------------------------- CoreFoundation

const CFRelease = CF.func('void CFRelease(void *cf)');
const CFRetain = CF.func('void *CFRetain(void *cf)');
const CFGetTypeID = CF.func('unsigned long CFGetTypeID(void *cf)');
const CFStringGetTypeID = CF.func('unsigned long CFStringGetTypeID()');
const CFNumberGetTypeID = CF.func('unsigned long CFNumberGetTypeID()');
const CFBooleanGetTypeID = CF.func('unsigned long CFBooleanGetTypeID()');
const CFArrayGetTypeID = CF.func('unsigned long CFArrayGetTypeID()');
const CFArrayGetCount = CF.func('long CFArrayGetCount(void *arr)');
const CFArrayGetValueAtIndex = CF.func('void *CFArrayGetValueAtIndex(void *arr, long idx)');
const CFDictionaryGetValue = CF.func('void *CFDictionaryGetValue(void *dict, void *key)');
const CFStringCreateWithCString = CF.func('void *CFStringCreateWithCString(void *alloc, const char *s, uint32_t enc)');
const CFStringGetLength = CF.func('long CFStringGetLength(void *s)');
const CFStringGetMaximumSizeForEncoding = CF.func('long CFStringGetMaximumSizeForEncoding(long len, uint32_t enc)');
const CFStringGetCString = CF.func('bool CFStringGetCString(void *s, _Out_ uint8_t *buf, long size, uint32_t enc)');
const CFNumberGetValueI64 = CF.func('CFNumberGetValue', 'bool', ['void *', 'int', koffi.out(koffi.pointer('int64_t'))]);
const CFNumberGetValueF64 = CF.func('CFNumberGetValue', 'bool', ['void *', 'int', koffi.out(koffi.pointer('double'))]);
const CFBooleanGetValue = CF.func('bool CFBooleanGetValue(void *b)');
const UTF8 = 0x08000100;
const kCFNumberSInt64Type = 4;
const kCFNumberFloat64Type = 6;

const TYPE = {
  string: CFStringGetTypeID(),
  number: CFNumberGetTypeID(),
  boolean: CFBooleanGetTypeID(),
  array: CFArrayGetTypeID(),
};

/** CoreFoundation 的 kCFBooleanTrue / kCFBooleanFalse（全局变量，里面放的是 CFBooleanRef） */
const kCFBooleanTrue = koffi.decode(CF.symbol('kCFBooleanTrue', 'void *'), 'void *');
const kCFBooleanFalse = koffi.decode(CF.symbol('kCFBooleanFalse', 'void *'), 'void *');

const isNull = (p) => p === null || p === undefined || p === 0 || p === 0n;

/** 常量 CFString：建一次一直留着，不释放 */
const cfConst = new Map();
function cfs(text) {
  let s = cfConst.get(text);
  if (!s) {
    s = CFStringCreateWithCString(null, text, UTF8);
    cfConst.set(text, s);
  }
  return s;
}

function cfString(ref) {
  if (isNull(ref) || CFGetTypeID(ref) !== TYPE.string) return '';
  const len = CFStringGetLength(ref);
  if (!len) return '';
  const size = Number(CFStringGetMaximumSizeForEncoding(len, UTF8)) + 1;
  const buf = Buffer.alloc(size);
  if (!CFStringGetCString(ref, buf, size, UTF8)) return '';
  const end = buf.indexOf(0);
  return buf.toString('utf8', 0, end < 0 ? size : end);
}

function cfInt(ref) {
  if (isNull(ref) || CFGetTypeID(ref) !== TYPE.number) return null;
  const out = [0];
  return CFNumberGetValueI64(ref, kCFNumberSInt64Type, out) ? Number(out[0]) : null;
}

function cfDouble(ref) {
  if (isNull(ref) || CFGetTypeID(ref) !== TYPE.number) return null;
  const out = [0];
  return CFNumberGetValueF64(ref, kCFNumberFloat64Type, out) ? out[0] : null;
}

function cfBool(ref) {
  if (isNull(ref) || CFGetTypeID(ref) !== TYPE.boolean) return false;
  return !!CFBooleanGetValue(ref);
}

function cfArray(ref) {
  if (isNull(ref) || CFGetTypeID(ref) !== TYPE.array) return [];
  const n = Number(CFArrayGetCount(ref));
  const out = [];
  for (let i = 0; i < n; i++) out.push(CFArrayGetValueAtIndex(ref, i));
  return out;
}

// ---------------------------------------------------------------- CoreGraphics

const CGWindowListCopyWindowInfo = CG.func('void *CGWindowListCopyWindowInfo(uint32_t option, uint32_t relativeToWindow)');
const CGRectMakeWithDictionaryRepresentation = CG.func('bool CGRectMakeWithDictionaryRepresentation(void *dict, _Out_ RcCGRect *rect)');
const CGEventSourceCreate = CG.func('void *CGEventSourceCreate(int32_t state)');
const CGEventCreate = CG.func('void *CGEventCreate(void *source)');
const CGEventGetLocation = CG.func('RcCGPoint CGEventGetLocation(void *ev)');
const CGEventCreateMouseEvent = CG.func('void *CGEventCreateMouseEvent(void *source, uint32_t type, RcCGPoint pos, uint32_t button)');
const CGEventCreateKeyboardEvent = CG.func('void *CGEventCreateKeyboardEvent(void *source, uint16_t key, bool down)');
const CGEventCreateScrollWheelEvent2 = CG.func(
  'void *CGEventCreateScrollWheelEvent2(void *source, uint32_t units, uint32_t count, int32_t w1, int32_t w2, int32_t w3)'
);
const CGEventSetFlags = CG.func('void CGEventSetFlags(void *ev, uint64_t flags)');
const CGEventSetLocation = CG.func('void CGEventSetLocation(void *ev, RcCGPoint pos)');
const CGEventSetIntegerValueField = CG.func('void CGEventSetIntegerValueField(void *ev, uint32_t field, int64_t value)');
const CGEventKeyboardSetUnicodeString = CG.func('void CGEventKeyboardSetUnicodeString(void *ev, unsigned long len, const uint16_t *str)');
const CGEventPost = CG.func('void CGEventPost(uint32_t tap, void *ev)');
const CGSessionCopyCurrentDictionary = CG.func('void *CGSessionCopyCurrentDictionary()');
const CGPreflightScreenCaptureAccess = CG.func('bool CGPreflightScreenCaptureAccess()');
const CGGetDisplaysWithPoint = CG.func('int32_t CGGetDisplaysWithPoint(RcCGPoint pt, uint32_t max, _Out_ uint32_t *displays, _Out_ uint32_t *count)');
const CGDisplayCopyDisplayMode = CG.func('void *CGDisplayCopyDisplayMode(uint32_t display)');
const CGDisplayModeGetWidth = CG.func('size_t CGDisplayModeGetWidth(void *mode)');
const CGDisplayModeGetPixelWidth = CG.func('size_t CGDisplayModeGetPixelWidth(void *mode)');
const CGDisplayModeRelease = CG.func('void CGDisplayModeRelease(void *mode)');

const kCGWindowListOptionAll = 0;
const kCGWindowListOptionOnScreenOnly = 1;
const kCGWindowListOptionIncludingWindow = 8;
const kCGWindowListExcludeDesktopElements = 16;

const kCGHIDEventTap = 0;
const kCGEventSourceStatePrivate = -1;
const kCGEventSourceUserData = 42;
const kCGMouseEventClickState = 1;
const kCGScrollEventUnitPixel = 0;

const EV = {
  leftDown: 1, leftUp: 2, rightDown: 3, rightUp: 4, moved: 5, leftDragged: 6, rightDragged: 7,
  otherDown: 25, otherUp: 26, otherDragged: 27,
};
/** CGMouseButton：0 左、1 右、2 中 */
const CG_LEFT = 0;
const CG_RIGHT = 1;
const CG_CENTER = 2;

/** 注入的事件都带上这个标记（"RCLD"，和 win32.js 的 INJECT_MARK 一样），出了问题好认 */
const INJECT_MARK = 0x52434c44;

// ---------------------------------------------------------------- 辅助功能（AX）

const AXIsProcessTrusted = AX.func('bool AXIsProcessTrusted()');
const AXUIElementCreateApplication = AX.func('void *AXUIElementCreateApplication(int pid)');
const AXUIElementCreateSystemWide = AX.func('void *AXUIElementCreateSystemWide()');
const AXUIElementCopyElementAtPosition = AX.func('int AXUIElementCopyElementAtPosition(void *el, float x, float y, _Out_ void **out)');
const AXUIElementGetPid = AX.func('int AXUIElementGetPid(void *el, _Out_ int *pid)');
const AXUIElementCopyAttributeValue = AX.func('int AXUIElementCopyAttributeValue(void *el, void *attr, _Out_ void **value)');
const AXUIElementSetAttributeValue = AX.func('int AXUIElementSetAttributeValue(void *el, void *attr, void *value)');
const AXUIElementPerformAction = AX.func('int AXUIElementPerformAction(void *el, void *action)');
const AXUIElementSetMessagingTimeout = AX.func('int AXUIElementSetMessagingTimeout(void *el, float seconds)');
const AXUIElementCopyMultipleAttributeValues = AX.func(
  'int AXUIElementCopyMultipleAttributeValues(void *el, void *attrs, uint32_t options, _Out_ void **values)'
);
const AXValueGetTypeID = AX.func('unsigned long AXValueGetTypeID()');
const AXValueGetType = AX.func('int AXValueGetType(void *v)');
const AXValueGetPoint = AX.func('AXValueGetValue', 'bool', ['void *', 'int', koffi.out(koffi.pointer(CGPoint))]);
const AXValueGetSize = AX.func('AXValueGetValue', 'bool', ['void *', 'int', koffi.out(koffi.pointer(CGSize))]);
const AXValueCreatePoint = AX.func('AXValueCreate', 'void *', ['int', koffi.pointer(CGPoint)]);
const AXValueCreateSize = AX.func('AXValueCreate', 'void *', ['int', koffi.pointer(CGSize)]);
const kAXValueCGPointType = 1;
const kAXValueCGSizeType = 2;
const CFArrayCreate = CF.func('void *CFArrayCreate(void *alloc, void **values, long n, void *callbacks)');
/** CFArrayCreate 要的 kCFTypeArrayCallBacks：取这个全局变量的地址 */
const kCFTypeArrayCallBacks = CF.symbol('kCFTypeArrayCallBacks', koffi.struct('RcCFArrayCallBacks', { version: 'long', a: 'void *', b: 'void *', c: 'void *', d: 'void *' }));
/** 私有但稳定的接口：AX 窗口 → CGWindowID（Hammerspoon、Rectangle 等都在用） */
const _AXUIElementGetWindow = AX.func('int _AXUIElementGetWindow(void *el, _Out_ uint32_t *wid)');
/** AX 调用最多等目标程序多久：Claude 卡住时不能把被控端主进程也拖住 */
const AX_TIMEOUT_S = 0.5;

// ---------------------------------------------------------------- objc（剪贴板、进程信息、前台程序）

const objc_getClass = OBJC.func('void *objc_getClass(const char *name)');
const sel_registerName = OBJC.func('void *sel_registerName(const char *name)');
const msgPtr = OBJC.func('objc_msgSend', 'void *', ['void *', 'void *']);
const msgPtrInt = OBJC.func('objc_msgSend', 'void *', ['void *', 'void *', 'int']);
const msgLong = OBJC.func('objc_msgSend', 'long', ['void *', 'void *']);
const msgInt = OBJC.func('objc_msgSend', 'int', ['void *', 'void *']);
const msgBoolPtr = OBJC.func('objc_msgSend', 'bool', ['void *', 'void *', 'void *']);
const msgBoolULong = OBJC.func('objc_msgSend', 'bool', ['void *', 'void *', 'unsigned long']);
const msgCStr = OBJC.func('objc_msgSend', 'const char *', ['void *', 'void *']);
const selCache = new Map();
function sel(name) {
  let s = selCache.get(name);
  if (!s) selCache.set(name, (s = sel_registerName(name)));
  return s;
}

// ---------------------------------------------------------------- 其它

const proc_pidpath = LIBC.func('int proc_pidpath(int pid, _Out_ uint8_t *buf, uint32_t size)');
const IOPMAssertionDeclareUserActivity = IOKIT.func('int IOPMAssertionDeclareUserActivity(void *name, int type, _Out_ uint32_t *id)');
const IOPMAssertionRelease = IOKIT.func('int IOPMAssertionRelease(uint32_t id)');

let eventSource = null;
function source() {
  if (!eventSource) eventSource = CGEventSourceCreate(kCGEventSourceStatePrivate);
  return eventSource;
}

// ---------------------------------------------------------------- 进程

/** 进程的可执行文件完整路径，取不到时返回空串 */
function processExePath(pid) {
  if (!pid) return '';
  const buf = Buffer.alloc(4096);
  const n = proc_pidpath(pid, buf, buf.length);
  return n > 0 ? buf.toString('utf8', 0, n) : '';
}

/** 可执行文件所在的 .app 包里 Info.plist 写的 bundle id，读不到返回空串 */
function bundleIdOfExe(exe) {
  const m = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(exe);
  if (!m) return '';
  try {
    const plist = fs.readFileSync(path.join(m[1], 'Contents', 'Info.plist'), 'utf8');
    const id = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    return id ? id[1].trim() : '';
  } catch {
    return '';
  }
}

const procCache = new Map(); // pid -> { names: string[], at }

/**
 * 认进程用的名字（小写）：bundle id 和可执行文件名。核对白名单时两个里有一个对上就算。
 * 进程号会被重用，所以缓存 5 秒（和 win32.js 一样）
 */
function processNames(pid) {
  if (!pid) return [];
  const now = Date.now();
  const hit = procCache.get(pid);
  if (hit && now - hit.at < 5000) return hit.names;
  const exe = processExePath(pid);
  const names = [];
  if (exe) {
    const id = bundleIdOfExe(exe);
    if (id) names.push(id.toLowerCase());
    names.push(path.basename(exe).toLowerCase());
  }
  procCache.set(pid, { names, at: now });
  if (procCache.size > 512) procCache.clear();
  return names;
}

function isTargetProcess(pid, targets) {
  return processNames(pid).some((n) => targets.includes(n));
}

const CODEX_IDS = ['com.openai.codex', '2dc432gll2.com.openai.codex'];
function isCodexWindow(hwnd) {
  if (!isTargetWindow(hwnd, CODEX_IDS)) return false;
  const exe = processExePath(windowPid(hwnd));
  return /\/Contents\/MacOS\/(Codex|ChatGPT)$/.test(exe) && CODEX_IDS.includes(bundleIdOfExe(exe).toLowerCase());
}

/** 现在在前台的程序的进程号，取不到返回 0 */
function frontPid() {
  const ws = msgPtr(objc_getClass('NSWorkspace'), sel('sharedWorkspace'));
  if (isNull(ws)) return 0;
  const app = msgPtr(ws, sel('frontmostApplication'));
  return isNull(app) ? 0 : msgInt(app, sel('processIdentifier'));
}

// ---------------------------------------------------------------- 窗口信息（CGWindowList）

const K = {
  number: 'kCGWindowNumber',
  pid: 'kCGWindowOwnerPID',
  layer: 'kCGWindowLayer',
  bounds: 'kCGWindowBounds',
  name: 'kCGWindowName',
  owner: 'kCGWindowOwnerName',
  alpha: 'kCGWindowAlpha',
  onscreen: 'kCGWindowIsOnscreen',
};

function infoOf(dict) {
  const r = {};
  const b = CGRectMakeWithDictionaryRepresentation(CFDictionaryGetValue(dict, cfs(K.bounds)), r) ? r : null;
  const alpha = cfDouble(CFDictionaryGetValue(dict, cfs(K.alpha)));
  return {
    id: cfInt(CFDictionaryGetValue(dict, cfs(K.number))) || 0,
    pid: cfInt(CFDictionaryGetValue(dict, cfs(K.pid))) || 0,
    layer: cfInt(CFDictionaryGetValue(dict, cfs(K.layer))) || 0,
    alpha: alpha == null ? 1 : alpha,
    onscreen: cfBool(CFDictionaryGetValue(dict, cfs(K.onscreen))),
    title: cfString(CFDictionaryGetValue(dict, cfs(K.name))),
    owner: cfString(CFDictionaryGetValue(dict, cfs(K.owner))),
    bounds: b ? { left: b.origin.x, top: b.origin.y, width: b.size.width, height: b.size.height } : null,
  };
}

/** CGWindowListCopyWindowInfo 的结果整理成数组，顺序是系统给的前后顺序（最前的在前） */
function windowList(option, relativeTo = 0) {
  const arr = CGWindowListCopyWindowInfo(option, relativeTo);
  if (isNull(arr)) return [];
  try {
    return cfArray(arr).map(infoOf);
  } finally {
    CFRelease(arr);
  }
}

/** 一个窗口的信息，没有这个窗口返回 null */
function windowInfo(id) {
  if (!Number.isInteger(id) || id <= 0 || id > 0xffffffff) return null;
  const list = windowList(kCGWindowListOptionIncludingWindow, id);
  return list.find((w) => w.id === id) || null;
}

// ---------------------------------------------------------------- 辅助功能里的窗口

function axCopy(el, attr) {
  const out = [null];
  const err = AXUIElementCopyAttributeValue(el, cfs(attr), out);
  return err === 0 && !isNull(out[0]) ? out[0] : null;
}

/** 读一个属性，转成 JS 值后释放；kind 是 'bool'、'string' */
function axRead(el, attr, kind) {
  const v = axCopy(el, attr);
  if (!v) return kind === 'bool' ? false : '';
  try {
    return kind === 'bool' ? cfBool(v) : cfString(v);
  } finally {
    CFRelease(v);
  }
}

/** AX 的值转成 JS：字符串、布尔、数字、坐标 {x, y}、尺寸 {width, height}、元素数组（元素要 CFRetain 才能留着用）；别的是 null */
function axValueToJs(v) {
  if (isNull(v)) return null;
  const t = CFGetTypeID(v);
  if (t === TYPE.string) return cfString(v);
  if (t === TYPE.boolean) return cfBool(v);
  if (t === TYPE.number) return cfDouble(v);
  if (t === TYPE.array) return cfArray(v);
  if (t === AXValueGetTypeID()) {
    const kind = AXValueGetType(v);
    if (kind === kAXValueCGPointType) {
      const p = {};
      return AXValueGetPoint(v, kind, p) ? { x: p.x, y: p.y } : null;
    }
    if (kind === kAXValueCGSizeType) {
      const sz = {};
      return AXValueGetSize(v, kind, sz) ? { width: sz.width, height: sz.height } : null;
    }
  }
  return null;
}

/**
 * 一次取一个元素的好几个属性（只跟目标程序来回一次，逐个取要来回好几次），返回 { 属性名: JS 值 }。
 * 数组里的元素（比如 AXChildren）已经 CFRetain 过，用完要 CFRelease
 */
function axReadMany(el, attrs) {
  const keys = attrs.map(cfs);
  const arr = CFArrayCreate(null, keys, keys.length, kCFTypeArrayCallBacks);
  const out = [null];
  const result = {};
  try {
    if (AXUIElementCopyMultipleAttributeValues(el, arr, 0, out) !== 0 || isNull(out[0])) return result;
    const values = cfArray(out[0]);
    attrs.forEach((a, i) => {
      let v = axValueToJs(values[i]);
      if (Array.isArray(v)) v = v.map((x) => CFRetain(x));
      result[a] = v;
    });
    CFRelease(out[0]);
    return result;
  } finally {
    CFRelease(arr);
  }
}

function axApp(pid) {
  const app = AXUIElementCreateApplication(pid);
  if (isNull(app)) return null;
  AXUIElementSetMessagingTimeout(app, AX_TIMEOUT_S);
  return app;
}

function axWindowId(el) {
  const out = [0];
  return _AXUIElementGetWindow(el, out) === 0 ? out[0] >>> 0 : 0;
}

/**
 * 进程在辅助功能里列出来的窗口（当前桌面空间上的普通窗口和最小化的窗口；被藏起来的窗口不在里面）。
 * 每项 { id, el, minimized, title, subrole }；el 用完要交给 releaseAxWindows。没有辅助功能权限时返回 null
 */
function axWindows(pid) {
  if (!AXIsProcessTrusted()) return null;
  const app = axApp(pid);
  if (!app) return [];
  try {
    const arr = axCopy(app, 'AXWindows');
    if (!arr) return [];
    try {
      return cfArray(arr).map((el) => {
        CFRetain(el);
        return {
          id: axWindowId(el),
          el,
          minimized: axRead(el, 'AXMinimized', 'bool'),
          title: axRead(el, 'AXTitle', 'string'),
          subrole: axRead(el, 'AXSubrole', 'string'),
        };
      });
    } finally {
      CFRelease(arr);
    }
  } finally {
    CFRelease(app);
  }
}

function releaseAxWindows(list) {
  for (const w of list || []) CFRelease(w.el);
}

/** 在 pid 的辅助功能窗口里找编号 id 的那个，交给 fn(窗口, 程序元素)；找不到时 fn(null, app)。返回 fn 的结果 */
function withAxWindow(pid, id, fn) {
  const list = axWindows(pid);
  if (list === null) return fn(null, null);
  const app = axApp(pid);
  try {
    return fn(list.find((w) => w.id === id) || null, app);
  } finally {
    releaseAxWindows(list);
    if (app) CFRelease(app);
  }
}

// ---------------------------------------------------------------- 显示器缩放

/** 屏幕上这一点所在显示器的缩放倍数（Retina 是 2），取不到时 1 */
function scaleAt(x, y) {
  const ids = new Uint32Array(4);
  const count = [0];
  if (CGGetDisplaysWithPoint({ x, y }, 4, ids, count) !== 0 || !count[0]) return 1;
  const mode = CGDisplayCopyDisplayMode(ids[0]);
  if (isNull(mode)) return 1;
  try {
    const w = Number(CGDisplayModeGetWidth(mode));
    const pw = Number(CGDisplayModeGetPixelWidth(mode));
    return w > 0 && pw > 0 ? pw / w : 1;
  } finally {
    CGDisplayModeRelease(mode);
  }
}

// ---------------------------------------------------------------- 枚举

/**
 * 列出白名单进程的普通窗口，顺序是系统给的前后顺序（最近操作过的在最前）。
 * 给控制端的列表另外按屏幕位置排（winorder.js），每一项的 rect（点坐标）就是排序用的位置。
 *
 * 要的是"看得见的"窗口：在屏幕上的，或者最小化了的、程序被隐藏（Command+H）了的。
 * Claude 关掉会话窗口后只是把它藏起来留着复用（docs/07），这种窗口不在辅助功能的窗口列表里，不列。
 * 没有辅助功能权限时只能列出在屏幕上的窗口。
 * @param {string[]} targets 小写的 bundle id 或可执行文件名，如 ['com.anthropic.claudefordesktop']
 */
function enumTargetWindows(targets) {
  const all = windowList(kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements);
  const pids = [...new Set(all.filter((w) => w.layer === 0 && isTargetProcess(w.pid, targets)).map((w) => w.pid))];
  const ax = new Map(); // pid -> Map(id -> ax 窗口) 或 null（没有权限）
  const hidden = new Map();
  for (const pid of pids) {
    const list = axWindows(pid);
    ax.set(pid, list ? new Map(list.map((w) => [w.id, w])) : null);
    releaseAxWindows(list);
    if (list) {
      const app = axApp(pid);
      hidden.set(pid, app ? axRead(app, 'AXHidden', 'bool') : false);
      if (app) CFRelease(app);
    }
  }
  const out = [];
  for (const w of all) {
    if (w.layer !== 0 || !pids.includes(w.pid) || !w.bounds) continue;
    const axw = ax.get(w.pid);
    let minimized = false;
    if (axw) {
      const a = axw.get(w.id);
      if (!a) continue; // 被藏起来的窗口、别的桌面空间上的窗口
      minimized = a.minimized;
      if (!w.onscreen && !minimized && !hidden.get(w.pid)) continue;
      if (!w.title) w.title = a.title;
    } else if (!w.onscreen) {
      continue;
    }
    if (!w.title) continue;
    if (!minimized && (w.bounds.width < 120 || w.bounds.height < 120)) continue; // 跳过小提示窗之类
    const b = w.bounds;
    const scale = scaleAt(b.left + b.width / 2, b.top + b.height / 2);
    out.push({
      hwnd: w.id,
      pid: w.pid,
      title: w.title,
      minimized,
      // 会话代码按它认 Claude 的普通窗口（Windows 上是 Chromium 的窗口类名 Chrome_WidgetWin_1）
      className: 'AXStandardWindow',
      // 给控制端的是像素（协议文档 2.4：和采集到的画面一样大）
      width: Math.round(b.width * scale),
      height: Math.round(b.height * scale),
      // 在屏幕上的位置 [left, top, right, bottom]（点）；最小化的也是还原后的位置，不改变它在列表里的先后
      rect: [b.left, b.top, b.left + b.width, b.top + b.height],
    });
  }
  return out;
}

/**
 * 该窗口现在是否仍然存在、看得见（在屏幕上、最小化了、或者程序被隐藏了）、属于白名单进程的普通窗口层
 */
function isTargetWindow(hwnd, targets) {
  const w = windowInfo(hwnd);
  if (!w || w.layer !== 0 || !isTargetProcess(w.pid, targets)) return false;
  if (w.onscreen) return true;
  return withAxWindow(w.pid, hwnd, (a, app) => !!a && (a.minimized || (!!app && axRead(app, 'AXHidden', 'bool'))));
}

/** 窗口的标题（屏幕录制权限下 CGWindowList 有；没有时用辅助功能里的） */
function windowTitle(hwnd) {
  const w = windowInfo(hwnd);
  if (!w) return '';
  if (w.title) return w.title;
  return withAxWindow(w.pid, hwnd, (a) => (a ? a.title : ''));
}

function windowPid(hwnd) {
  const w = windowInfo(hwnd);
  return w ? w.pid : 0;
}

/** 窗口在屏幕上的范围（点坐标），与采集到的画面范围一致 */
function frameBounds(hwnd) {
  const w = windowInfo(hwnd);
  if (!w || !w.bounds || w.bounds.width <= 0 || w.bounds.height <= 0) return null;
  return { ...w.bounds };
}

/**
 * 改窗口的位置和大小（点坐标，左上角是原点）。先挪再改大小：窗口下边超出屏幕时系统会把高度截短。
 * 只发出请求，程序可以不照做（比如有最小宽度），实际多大由调用方再用 frameBounds 看。没找到窗口、没有权限时返回 false
 */
function setFrame(hwnd, f) {
  const w = windowInfo(hwnd);
  if (!w) return false;
  return withAxWindow(w.pid, hwnd, (a) => {
    if (!a) return false;
    const set = (attr, v) => {
      if (isNull(v)) return false;
      try {
        return AXUIElementSetAttributeValue(a.el, cfs(attr), v) === 0;
      } finally {
        CFRelease(v);
      }
    };
    const moved = set('AXPosition', AXValueCreatePoint(kAXValueCGPointType, { x: f.left, y: f.top }));
    const sized = set('AXSize', AXValueCreateSize(kAXValueCGSizeType, { width: f.width, height: f.height }));
    return moved && sized;
  });
}

/** 最小化的窗口无法采集，先还原；程序被隐藏了先取消隐藏。返回是否做了还原 */
function restoreIfMinimized(hwnd) {
  const w = windowInfo(hwnd);
  if (!w || w.onscreen) return false;
  return withAxWindow(w.pid, hwnd, (a, app) => {
    let did = false;
    if (app && axRead(app, 'AXHidden', 'bool')) did = AXUIElementSetAttributeValue(app, cfs('AXHidden'), kCFBooleanFalse) === 0 || did;
    if (a && a.minimized) did = AXUIElementSetAttributeValue(a.el, cfs('AXMinimized'), kCFBooleanFalse) === 0 || did;
    return did;
  });
}

// ---------------------------------------------------------------- 前台

/**
 * 程序现在的焦点窗口（AXFocusedWindow，接收键盘输入的那个）的编号，取不到时 0。
 * 不能按屏幕上的前后顺序找"这个进程最前面的普通窗口"：Claude 在会话窗口的角上还盖着几十像素大小的小窗口（2026-12-04 实测），
 * 最前面的是它，会话窗口明明在前台也被当成不在
 */
function focusedWindowOf(pid) {
  const app = axApp(pid);
  if (!app) return 0;
  try {
    const w = axCopy(app, 'AXFocusedWindow');
    if (!w) return 0;
    try {
      return axWindowId(w);
    } finally {
      CFRelease(w);
    }
  } finally {
    CFRelease(app);
  }
}

/**
 * 目标窗口当前是否在前台：前台程序就是它的进程，而且这个进程的焦点窗口就是它。
 * 同一进程的其它会话窗口不算（docs/02 踩过的坑第 9 条）。没有辅助功能权限时总是 false（反正也注入不了）
 */
function isFront(hwnd) {
  const pid = frontPid();
  if (!pid || !AXIsProcessTrusted()) return false;
  const w = windowInfo(hwnd);
  if (!w || w.pid !== pid) return false;
  return focusedWindowOf(pid) === hwnd;
}

/** 电脑上当前在前台的窗口编号，没有时 0 */
function foreground() {
  const pid = frontPid();
  return pid && AXIsProcessTrusted() ? focusedWindowOf(pid) : 0;
}

/**
 * 把窗口切到前台：取消隐藏、还原最小化、提到本程序最前（AXRaise），再让程序到前台。
 * macOS 切前台是异步的，这里只发出请求，发出去了就返回 true；切好没有由调用方等一会儿再用 isFront 看（FRONT_WAIT_MS）
 */
function bringToFront(hwnd) {
  const w = windowInfo(hwnd);
  if (!w) return false;
  const ok = withAxWindow(w.pid, hwnd, (a, app) => {
    if (!a || !app) return false;
    if (axRead(app, 'AXHidden', 'bool')) AXUIElementSetAttributeValue(app, cfs('AXHidden'), kCFBooleanFalse);
    if (a.minimized) AXUIElementSetAttributeValue(a.el, cfs('AXMinimized'), kCFBooleanFalse);
    AXUIElementSetAttributeValue(a.el, cfs('AXMain'), kCFBooleanTrue);
    const raised = AXUIElementPerformAction(a.el, cfs('AXRaise')) === 0;
    const front = AXUIElementSetAttributeValue(app, cfs('AXFrontmost'), kCFBooleanTrue) === 0;
    return raised || front;
  });
  if (frontPid() !== w.pid) {
    // 辅助功能没让它到前台（或者没有权限）：再请系统激活一次
    const app = msgPtrInt(objc_getClass('NSRunningApplication'), sel('runningApplicationWithProcessIdentifier:'), w.pid);
    if (!isNull(app)) msgBoolULong(app, sel('activateWithOptions:'), 2 /* NSApplicationActivateIgnoringOtherApps */);
  }
  return ok;
}

/** 切前台后最多等多久看它切好没有（main.js 的 ensureFront）。Windows 上 SetForegroundWindow 是同步的，不用等 */
const FRONT_WAIT_MS = 500;

/**
 * 按窗口自己的关闭按钮（和点窗口左上角的红色按钮一样，不动鼠标键盘）。只表示按下去了
 */
function postClose(hwnd) {
  const w = windowInfo(hwnd);
  if (!w) return false;
  return withAxWindow(w.pid, hwnd, (a) => {
    if (!a) return false;
    const btn = axCopy(a.el, 'AXCloseButton');
    if (!btn) return false;
    try {
      return AXUIElementPerformAction(btn, cfs('AXPress')) === 0;
    } finally {
      CFRelease(btn);
    }
  });
}

// ---------------------------------------------------------------- 注入

/** 把窗口内的归一化坐标 (0~1) 换算成屏幕上的点坐标 */
function toScreen(hwnd, nx, ny) {
  const b = frameBounds(hwnd);
  if (!b) return null;
  const cx = Math.min(Math.max(nx, 0), 1);
  const cy = Math.min(Math.max(ny, 0), 1);
  return { x: b.left + Math.min(b.width - 0.5, cx * b.width), y: b.top + Math.min(b.height - 0.5, cy * b.height) };
}

const contains = (b, pt) => !!b && pt.x >= b.left && pt.x < b.left + b.width && pt.y >= b.top && pt.y < b.top + b.height;

let systemWide = null;

/**
 * 屏幕上这一点最上层的是不是目标窗口（防止点到盖在上面的别的程序或别的会话），和 Windows 的 WindowFromPoint 一样问系统：
 * 辅助功能的命中测试（AXUIElementCopyElementAtPosition）。不能按窗口列表的前后顺序自己算：程序坞在整个屏幕上盖着一个
 * 透明、点得穿的窗口（2026-12-04 实测），按列表算哪里都"被挡住"。
 * 同一进程弹出的菜单、下拉框（右键菜单这类不属于哪个窗口的，或者不在普通窗口层的）也算，和 Windows 上"附属窗口"一样；
 * 同一进程的别的普通窗口（别的会话）不算
 */
function pointHitsWindow(pt, hwnd) {
  const target = windowInfo(hwnd);
  if (!target || !contains(target.bounds, pt) || !AXIsProcessTrusted()) return false;
  if (!systemWide) {
    systemWide = AXUIElementCreateSystemWide();
    AXUIElementSetMessagingTimeout(systemWide, AX_TIMEOUT_S);
  }
  const out = [null];
  if (AXUIElementCopyElementAtPosition(systemWide, pt.x, pt.y, out) !== 0 || isNull(out[0])) return false;
  const el = out[0];
  try {
    const pid = [0];
    if (AXUIElementGetPid(el, pid) !== 0 || pid[0] !== target.pid) return false;
    const role = axRead(el, 'AXRole', 'string');
    const win = role === 'AXWindow' ? CFRetain(el) : axCopy(el, 'AXWindow');
    if (!win) return role.startsWith('AXMenu'); // 右键菜单、原生下拉：不属于哪个窗口
    try {
      const id = axWindowId(win);
      if (id === hwnd) return true;
      const info = id ? windowInfo(id) : null;
      return !!info && info.pid === target.pid && info.layer !== 0;
    } finally {
      CFRelease(win);
    }
  } finally {
    CFRelease(el);
  }
}

/** 协议的鼠标键（0 左、1 中、2 右）按下、松开；交给 mouseInput / buttonOnlyInput 的 flags */
const BUTTON_DOWN = [{ down: CG_LEFT }, { down: CG_CENTER }, { down: CG_RIGHT }];
const BUTTON_UP = [{ up: CG_LEFT }, { up: CG_CENTER }, { up: CG_RIGHT }];
const MOUSEEVENTF_WHEEL = 'wheel';
const MOUSEEVENTF_HWHEEL = 'hwheel';

/** 一个鼠标事件（交给 sendInputs）：flags 是 0（移动）、BUTTON_DOWN/UP 里的一项、滚轮；data 是滚轮量（Windows 的 120 一格） */
function mouseInput(pt, flags, data) {
  return { kind: 'mouse', pt: { x: pt.x, y: pt.y }, flags: flags || 0, data: Number(data) || 0 };
}

/** 只松开按键、不移动指针（在指针现在的位置松开） */
function buttonOnlyInput(flags) {
  return { kind: 'mouse', pt: null, flags };
}

/** 键名 → 按键（交给 tapInputs）；不认识的返回 0。Mac 的键码 0 是字母 a，所以包一层，免得被当成"没有" */
function keyToVk(key) {
  const code = keys.keyCode(key);
  return code < 0 ? 0 : { code };
}

/** 按一下键（带修饰键）。修饰键只用事件标志带上，不单独按下松开：中途出错也不会把修饰键卡住 */
function tapInputs(vk, mods) {
  if (!vk || typeof vk !== 'object') return [];
  const flags = keys.modFlags(mods) | keys.keyFlags(vk.code);
  return [
    { kind: 'key', code: vk.code, down: true, flags },
    { kind: 'key', code: vk.code, down: false, flags },
  ];
}

/** 按 Unicode 直接注入文字（一次一个字：main.js 逐字调用） */
function textInputs(text) {
  return [{ kind: 'text', text: String(text) }];
}

/** 现在按住的鼠标键（CGMouseButton），移动时据此发"拖动"事件 */
const held = new Set();
/** 连击：同一个键在系统的双击间隔里、差不多同一位置再按，点击次数加一（双击选词、三击选段） */
let lastClick = { button: -1, at: 0, x: 0, y: 0, count: 0 };
const DOUBLE_CLICK_MS = 500;
const DOUBLE_CLICK_PT = 4;

function post(ev) {
  if (isNull(ev)) return 0;
  try {
    CGEventSetIntegerValueField(ev, kCGEventSourceUserData, INJECT_MARK);
    CGEventPost(kCGHIDEventTap, ev);
    return 1;
  } finally {
    CFRelease(ev);
  }
}

function cursorPos() {
  const ev = CGEventCreate(null);
  if (isNull(ev)) return { x: 0, y: 0 };
  try {
    return CGEventGetLocation(ev);
  } finally {
    CFRelease(ev);
  }
}

function downType(b) {
  return b === CG_LEFT ? EV.leftDown : b === CG_RIGHT ? EV.rightDown : EV.otherDown;
}
function upType(b) {
  return b === CG_LEFT ? EV.leftUp : b === CG_RIGHT ? EV.rightUp : EV.otherUp;
}
function moveType() {
  if (held.has(CG_LEFT)) return [EV.leftDragged, CG_LEFT];
  if (held.has(CG_RIGHT)) return [EV.rightDragged, CG_RIGHT];
  if (held.has(CG_CENTER)) return [EV.otherDragged, CG_CENTER];
  return [EV.moved, CG_LEFT];
}

function postMouse(input) {
  const { flags } = input;
  const pt = input.pt || cursorPos();
  if (flags === MOUSEEVENTF_WHEEL || flags === MOUSEEVENTF_HWHEEL) {
    // Windows 的一格（120）在 Chromium 里滚 100 像素左右，换算成像素滚动。往上、往右为正，和 Windows 一样
    const px = Math.round((input.data * 100) / 120);
    if (!px) return 0;
    const ev = flags === MOUSEEVENTF_WHEEL
      ? CGEventCreateScrollWheelEvent2(source(), kCGScrollEventUnitPixel, 1, px, 0, 0)
      : CGEventCreateScrollWheelEvent2(source(), kCGScrollEventUnitPixel, 2, 0, -px, 0);
    if (isNull(ev)) return 0;
    CGEventSetLocation(ev, pt);
    return post(ev);
  }
  if (flags && typeof flags === 'object' && Number.isInteger(flags.down)) {
    const b = flags.down;
    const now = Date.now();
    const near = Math.abs(pt.x - lastClick.x) <= DOUBLE_CLICK_PT && Math.abs(pt.y - lastClick.y) <= DOUBLE_CLICK_PT;
    const count = lastClick.button === b && now - lastClick.at <= DOUBLE_CLICK_MS && near ? Math.min(lastClick.count + 1, 3) : 1;
    lastClick = { button: b, at: now, x: pt.x, y: pt.y, count };
    const ev = CGEventCreateMouseEvent(source(), downType(b), pt, b);
    if (isNull(ev)) return 0;
    CGEventSetIntegerValueField(ev, kCGMouseEventClickState, count);
    held.add(b);
    return post(ev);
  }
  if (flags && typeof flags === 'object' && Number.isInteger(flags.up)) {
    const b = flags.up;
    held.delete(b);
    const ev = CGEventCreateMouseEvent(source(), upType(b), pt, b);
    if (isNull(ev)) return 0;
    CGEventSetIntegerValueField(ev, kCGMouseEventClickState, lastClick.button === b ? lastClick.count : 1);
    return post(ev);
  }
  if (!input.pt) return 0;
  const [type, b] = moveType();
  return post(CGEventCreateMouseEvent(source(), type, pt, b));
}

function postKey(input) {
  const ev = CGEventCreateKeyboardEvent(source(), input.code, input.down);
  if (isNull(ev)) return 0;
  CGEventSetFlags(ev, input.flags || 0);
  return post(ev);
}

function postText(input) {
  // 一个事件最多带 20 个 UTF-16 码元；main.js 一次只给一个字（表情是两个码元，不会拆开）
  let n = 0;
  const units = [];
  for (let i = 0; i < input.text.length; i++) units.push(input.text.charCodeAt(i));
  for (let i = 0; i < units.length; i += 20) {
    const chunk = Uint16Array.from(units.slice(i, i + 20));
    for (const down of [true, false]) {
      const ev = CGEventCreateKeyboardEvent(source(), 0, down);
      if (isNull(ev)) continue;
      CGEventSetFlags(ev, 0);
      CGEventKeyboardSetUnicodeString(ev, chunk.length, chunk);
      n += post(ev);
    }
  }
  return n;
}

/** 一个字：美式键盘上的键码和 Shift（打不出来的用键码 0），事件里同时带上这个字本身 */
function postChar(input) {
  const ev = CGEventCreateKeyboardEvent(source(), input.code, input.down);
  if (isNull(ev)) return 0;
  CGEventSetFlags(ev, input.flags || 0);
  const units = Uint16Array.from(Array.from(input.text, (_, i) => input.text.charCodeAt(i)));
  CGEventKeyboardSetUnicodeString(ev, units.length, units);
  return post(ev);
}

/**
 * 像在真键盘上敲一个字那样（按下、松开），从手机解锁时往锁屏密码框里输密码用（unlock.js）。
 * 和 textInputs 不同：带上美式键盘上的键码和 Shift，锁屏收到的和真键盘敲的一样
 */
function charInputs(ch) {
  const text = String(ch);
  const k = keys.charKey(text);
  const code = k ? k.code : 0;
  const flags = k && k.shift ? keys.FLAG_SHIFT : 0;
  return [
    { kind: 'char', code, flags, text, down: true },
    { kind: 'char', code, flags, text, down: false },
  ];
}

/** 指针原地动一下（不改位置），锁屏上和碰了一下鼠标一样：露出密码框 */
function nudgeInputs() {
  return [{ kind: 'mouse', pt: null, flags: 0 }];
}

/** 依次发出事件，返回发出去的个数。没有辅助功能权限时系统会悄悄丢掉，这里先看一下，免得以为发出去了 */
function sendInputs(inputs) {
  if (!inputs || !inputs.length || !AXIsProcessTrusted()) return 0;
  let n = 0;
  for (const input of inputs) {
    if (!input) continue;
    if (input.kind === 'mouse') n += postMouse(input);
    else if (input.kind === 'key') n += postKey(input);
    else if (input.kind === 'text') n += postText(input);
    else if (input.kind === 'char') n += postChar(input);
  }
  return n;
}

/**
 * 叫醒显示器（和有人碰了一下鼠标键盘一样），返回 1；系统不答应时返回 0。
 * 用"声明用户活动"，不动指针
 */
function wakeDisplay() {
  const id = [0];
  if (IOPMAssertionDeclareUserActivity(cfs('RemoteClaude'), 0 /* kIOPMUserActiveLocal */, id) !== 0) return 0;
  setTimeout(() => IOPMAssertionRelease(id[0]), 1000).unref?.();
  return 1;
}

// ---------------------------------------------------------------- 锁屏

/** 屏幕是否锁着（锁屏、切换用户后的登录界面）。锁着时采集不到画面，注入的输入也到不了程序 */
function isLocked() {
  const d = CGSessionCopyCurrentDictionary();
  if (isNull(d)) return true; // 没有图形会话（比如在登录界面）
  try {
    return cfBool(CFDictionaryGetValue(d, cfs('CGSSessionScreenIsLocked')));
  } finally {
    CFRelease(d);
  }
}

/**
 * 这个用户的会话是不是在屏幕上（kCGSessionOnConsoleKey）。快速切换用户、屏幕上是别人的登录界面时是 false：
 * 这时不能往屏幕上输这个用户的密码（unlock.js 回 no-logon-screen）
 */
function sessionOnConsole() {
  const d = CGSessionCopyCurrentDictionary();
  if (isNull(d)) return false;
  try {
    return cfBool(CFDictionaryGetValue(d, cfs('kCGSSessionOnConsoleKey')));
  } finally {
    CFRelease(d);
  }
}

let sacLock;
/** 锁定屏幕，和按 Control+Command+Q 一样 */
function lockWorkStation() {
  try {
    if (sacLock === undefined) {
      const login = koffi.load('/System/Library/PrivateFrameworks/login.framework/Versions/Current/login');
      sacLock = login.func('int SACLockScreenImmediate()');
    }
    if (sacLock && sacLock() === 0) return true;
  } catch {
    sacLock = null;
  }
  // 退一步：按 Control+Command+Q
  return sendInputs(tapInputs({ code: keys.keyCode('q') }, keys.MOD_CTRL | keys.MOD_WIN)) > 0;
}

// ---------------------------------------------------------------- 剪贴板（协议文档 4.9）

function pasteboard() {
  return msgPtr(objc_getClass('NSPasteboard'), sel('generalPasteboard'));
}

/** 剪贴板序号（NSPasteboard 的 changeCount）：内容每变一次就加。不读内容，可以频繁调 */
function clipboardSeq() {
  const pb = pasteboard();
  return isNull(pb) ? 0 : Number(msgLong(pb, sel('changeCount'))) >>> 0;
}

function pasteboardHas(type) {
  const pb = pasteboard();
  if (isNull(pb)) return false;
  const types = msgPtr(pb, sel('types'));
  return !isNull(types) && msgBoolPtr(types, sel('containsObject:'), cfs(type));
}

/** 剪贴板里有没有文字 */
function clipboardHasText() {
  return pasteboardHas('public.utf8-plain-text');
}

/**
 * 剪贴板里的内容是不是标了"不要让监视剪贴板的程序处理"：密码管理器这类程序按 nspasteboard.org 的约定
 * 带上 ConcealedType（敏感内容）。TransientType 只是"别记进剪贴板历史"（比如输入法的跨设备剪贴板也带它），照常同步
 */
function clipboardExcluded() {
  return pasteboardHas('org.nspasteboard.ConcealedType');
}

// ---------------------------------------------------------------- 权限

/** 有没有辅助功能权限（注入输入、切前台、按窗口按钮要用） */
function accessibilityTrusted() {
  return !!AXIsProcessTrusted();
}

/** 有没有屏幕录制权限（采集画面、读别的程序的窗口标题要用） */
function screenCaptureAllowed() {
  return !!CGPreflightScreenCaptureAccess();
}

module.exports = {
  // 和 win32.js 同名的部分
  MOD_CTRL: keys.MOD_CTRL,
  MOD_SHIFT: keys.MOD_SHIFT,
  MOD_ALT: keys.MOD_ALT,
  MOD_WIN: keys.MOD_WIN,
  clipboardSeq,
  clipboardHasText,
  clipboardExcluded,
  enumTargetWindows,
  enumCodexWindows: () => enumTargetWindows(CODEX_IDS).filter((w) => isCodexWindow(w.hwnd)),
  isCodexWindow,
  isTargetWindow,
  restoreIfMinimized,
  windowPid,
  processExePath,
  windowTitle,
  frameBounds,
  isFront,
  isLocked,
  /** Mac 上不管显示器的分辨率、虚拟屏（docs/11 只在 Windows 上做） */
  activeDisplays: () => [],
  lockWorkStation,
  postClose,
  /** 旧的 Python 版平铺工具只有 Windows 上有 */
  hasWindowClass: () => false,
  bringToFront,
  foreground,
  toScreen,
  pointHitsWindow,
  mouseInput,
  buttonOnlyInput,
  keyToVk,
  tapInputs,
  textInputs,
  sendInputs,
  wakeDisplay,
  BUTTON_DOWN,
  BUTTON_UP,
  MOUSEEVENTF_WHEEL,
  MOUSEEVENTF_HWHEEL,
  // Mac 才有的
  setFrame,
  charInputs,
  nudgeInputs,
  sessionOnConsole,
  FRONT_WAIT_MS,
  accessibilityTrusted,
  screenCaptureAllowed,
  processNames,
  windowInfo,
  windowList,
  scaleAt,
  // 给会话的界面自动化（sessions/mac-ui.js）用的底层工具
  ax: {
    axApp,
    axCopy,
    axRead,
    axReadMany,
    axValueToJs,
    axWindows,
    axWindowId,
    releaseAxWindows,
    withAxWindow,
    cfs,
    cfString,
    cfArray,
    cfBool,
    CFRelease,
    CFRetain,
    isNull,
    kCFBooleanTrue,
    kCFBooleanFalse,
    AXUIElementPerformAction,
    AXUIElementSetAttributeValue,
    AXUIElementSetMessagingTimeout,
  },
};
