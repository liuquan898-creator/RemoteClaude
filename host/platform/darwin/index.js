'use strict';
/**
 * macOS 平台（docs/12-macos-host.md）。
 *
 * 做了的：登录、列出 Claude 窗口并看画面、看整块显示器、鼠标键盘、发图片和文件、剪贴板回传、手机审批、锁屏、
 * 从手机解锁（unlock.js），浏览/打开/新建/关闭会话和确认框提醒（sessions/mac-ui.js）。
 * 没做的（手机点到时回 unsupportedCode，见协议文档第 5 节）：远程桌面接回、虚拟屏、隐私屏、
 * 窗口平铺、自动升级、从手机关机。
 */
const path = require('path');
const native = require('./native');
const { createMacUnlockPipe } = require('./unlock');
const desktop = require('../../desktop');
const claude = require('./claude');
const phoneWindow = require('./phonewindow');

/** 一次界面自动化最多等多久（和 sessions/index.js 的 UI_TIMEOUT_MS 一样） */
const UI_TIMEOUT_MS = 30000;

/**
 * 会话的界面自动化（sessions/mac-ui.js）的运行器，交给 sessions/index.js 的 runUi：每个动作另起一个进程
 * 跑一次（和 Windows 上每次跑一次 claude-ui.ps1 一样），读它最后一行输出的 JSON。只在主进程里用
 */
function createSessionUi({ log }) {
  const script = path.join(__dirname, '..', '..', 'sessions', 'mac-ui.js');
  return (action, args) =>
    new Promise((resolve) => {
      const { spawn } = require('child_process');
      const argv = ['--Action', action];
      for (const [k, v] of Object.entries(args || {})) argv.push('--' + k, String(v));
      let out = '';
      let err = '';
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r);
      };
      let child;
      try {
        // 不用 utilityProcess：它跑的是 Electron Helper，从源码运行（临时签名）时系统不把主程序的辅助功能授权算给它，
        // 每次都回 no-permission。改用主程序自己以 Node 方式跑，身份和主程序一样
        child = spawn(process.execPath, [script, ...argv], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      } catch (e) {
        log(`界面自动化（${action}）启动不了: ${e.message}`);
        resolve({ ok: false, code: 'failed' });
        return;
      }
      const timer = setTimeout(() => {
        log(`界面自动化（${action}）${UI_TIMEOUT_MS / 1000} 秒没返回，结束它`);
        child.kill();
        finish({ ok: false, code: 'timeout' });
      }, UI_TIMEOUT_MS);
      const parse = () => {
        const line = out.trim().split('\n').pop() || '';
        try {
          const r = JSON.parse(line);
          if (r && typeof r.ok === 'boolean') return finish(r);
        } catch {}
        log(`界面自动化（${action}）没有正常返回: ${err.trim().slice(0, 300)}`);
        finish({ ok: false, code: 'failed' });
      };
      // 进程退出的事件可能比输出先到：等输出读完（end）再看结果；进程退出后输出一直不结束，最多再等 1 秒
      let ended = false;
      let exited = false;
      child.stdout.on('data', (b) => (out += b));
      child.stderr.on('data', (b) => (err += b));
      child.on('error', (e) => {
        log(`界面自动化（${action}）启动不了: ${e.message}`);
        finish({ ok: false, code: 'failed' });
      });
      child.stdout.on('end', () => {
        ended = true;
        if (exited) parse();
      });
      child.on('exit', () => {
        exited = true;
        if (ended) parse();
        else setTimeout(parse, 1000);
      });
    });
}

/**
 * 从手机解锁（unlock.js）：没有单独的解锁服务，被控端自己往锁屏的密码框里输。对 lockstate.js、main.js 来说和
 * Windows 的解锁服务一样（STATUS、UNLOCK），别的命令（接回、隐私屏、虚拟屏……）回"不支持"
 */
function createUnlockPipe(opts = {}) {
  return createMacUnlockPipe({
    isLocked: () => native.isLocked(),
    onConsole: () => native.sessionOnConsole(),
    wake: () => native.wakeDisplay(),
    nudge: () => native.sendInputs(native.nudgeInputs()),
    typeChar: (ch) => native.sendInputs(native.charInputs(ch)) === 2,
    pressEnter: () => native.sendInputs(native.tapInputs(native.keyToVk('Enter'), 0)) === 2,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: opts.log,
  });
}

/**
 * 窗口列表排序用的显示器（winorder.js 要的 { rect: [l, t, r, b] }，点坐标），从左到右、同样靠左的从上到下。
 * 只在主进程里用（要 Electron 的 screen）
 */
function orderedMonitors() {
  const { screen } = require('electron');
  return screen
    .getAllDisplays()
    .map((d) => ({ rect: [d.bounds.x, d.bounds.y, d.bounds.x + d.bounds.width, d.bounds.y + d.bounds.height] }))
    .sort((a, b) => a.rect[0] - b.rect[0] || a.rect[1] - b.rect[1]);
}

/**
 * 看整块显示器用的显示器（main.js 的 monitors()）：从左到右编号 1、2、3……，位置是全局点坐标（desktop.macMonitors）。
 * 只在主进程里用（要 Electron 的 screen）
 */
function allMonitors() {
  const { screen } = require('electron');
  return desktop.macMonitors(screen.getAllDisplays(), screen.getPrimaryDisplay().id);
}

/** 改大小后最多等多久看它变没变（macOS 上是异步的） */
const FIT_WAIT_MS = 600;

/**
 * 从手机打开、新建的会话窗口调成竖的（phonewindow.js）。返回调完的 { width, height }；没调（不该调、调不动）返回 null。
 * 等窗口真的变了才返回：控制端拿到结果马上就会开始采集。只在主进程里用（要 Electron 的 screen）
 */
async function fitPhoneWindow(hwnd, size, created) {
  const before = size && native.frameBounds(hwnd);
  if (!phoneWindow.shouldFit(before, created)) return null;
  const { screen } = require('electron');
  const area = screen.getDisplayMatching({ x: before.left, y: before.top, width: before.width, height: before.height }).workArea;
  const f = phoneWindow.targetFrame(before, area, size);
  if (before.width === f.width && before.height === f.height) return null;
  if (!native.setFrame(hwnd, f)) return null;
  // 窗口被别的窗口整个挡住时 Claude 不重画：大小变了，里面还是按原来的宽度排的，右边的字被切掉（2026-12-21 实测）。
  // 提到最前面它才重排
  if (!native.isFront(hwnd)) native.bringToFront(hwnd);
  for (const until = Date.now() + FIT_WAIT_MS; Date.now() < until; ) {
    const b = native.frameBounds(hwnd);
    if (b && (b.width !== before.width || b.height !== before.height)) return { width: b.width, height: b.height };
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return null;
}

module.exports = {
  fitPhoneWindow,
  name: 'darwin',
  label: 'macOS',
  native,
  features: {
    desktop: true,
    tiler: false,
    /** 从手机解锁：被控端自己往锁屏密码框里输（unlock.js），不用装解锁服务 */
    unlock: true,
    unlockService: false,
    lock: true,
    /** 从手机关机和重启：还没做，回 mac-unsupported */
    shutdown: false,
    virtualDisplay: false,
    privacy: false,
    screenGuard: false,
    autoUpdate: false,
    permissions: true,
    popups: false,
    /** 按"建议的任务"卡片：界面自动化（mac-ui.js）还没做 */
    sideCards: false,
  },
  /** 平台不支持的功能（解锁、隐私屏……）回给控制端的错误码（协议文档第 5 节） */
  unsupportedCode: 'mac-unsupported',
  /** 配置里的 targets：claude.exe 换成 Claude 桌面端的 bundle id，其余是 bundle id 或可执行文件名（claude.js 的 normalizeTargets） */
  targets: claude.normalizeTargets,
  pasteNewline: '\n',
  orderedMonitors,
  allMonitors,
  sessionInfo: () => null,
  createUnlockPipe,
  createSessionUi,
  /** Claude Code 命令行：桌面端自带的 claude.app/Contents/MacOS/claude，或者 npm、安装脚本装的 claude */
  isClaudeCodeExe: (p) => /\/claude$/.test(String(p || '')),
  claudeHomes: () => claude.homes(),
};
