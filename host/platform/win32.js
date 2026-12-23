'use strict';
/**
 * Windows 平台：把原来 main.js 里直接用的 Windows 模块原样接过来，行为不变（docs/12 第 1 节）。
 * 这些模块（win32.js、sessioninfo.js、unlockpipe-native.js、tiler/win.js）一加载就用 koffi 打开 user32.dll 这些系统库，
 * 只能在 Windows 上 require，所以都经这里拿，Mac 上不会碰到。
 */
const native = require('../win32');

/** 第一次用到时才建：列进程的那部分一加载就打开系统库 */
let claudeHomes = null;

module.exports = {
  name: 'win32',
  label: 'Windows',
  native,
  features: {
    /** 看、操作整块显示器（协议文档 2.11） */
    desktop: true,
    /** 窗口平铺（host/tiler） */
    tiler: true,
    /** 从手机解锁、远程桌面断开后接回（解锁服务，docs/06） */
    unlock: true,
    /** 解锁服务要在被控端窗口里安装、更新（docs/06）；Mac 上从手机解锁不用装服务 */
    unlockService: true,
    /** 从手机锁屏 */
    lock: true,
    /** 从手机关机和重启（host-cmd 的 shutdown、restart，power.js） */
    shutdown: true,
    /** 没有亮着的显示器时开虚拟屏（docs/11） */
    virtualDisplay: true,
    /** 隐私屏（docs/11 第 4.4 节） */
    privacy: true,
    /** 看桌面时临时关掉防录屏 ScreenCheat */
    screenGuard: true,
    /** 从自己的服务器自动升级（docs/08） */
    autoUpdate: true,
    /** 被控端窗口里显示"系统权限"那一栏（Windows 不用另外授权） */
    permissions: false,
    /** 别的程序弹的确认框提醒到手机、在手机上选（host/popups，docs/09 第 11 节） */
    popups: true,
    /** 替用户按会话里"建议的任务"卡片，启动 Claude 提议的子会话（host/sidecards.js，docs/09 第 4.1 节） */
    sideCards: true,
  },
  unsupportedCode: 'failed',
  targets: (list) => list,
  pasteNewline: '\r\n',
  orderedMonitors: () => require('../tiler').orderedMonitors(),
  allMonitors: () => require('../tiler').allMonitors(),
  sessionInfo: () => require('../sessioninfo').current(),
  createUnlockPipe: (opts) => require('../unlockpipe').createUnlockPipe(opts),
  /** 会话的界面自动化：Windows 上 sessions/index.js 自己跑 claude-ui.ps1，不用另给 */
  createSessionUi: () => undefined,
  isClaudeCodeExe: (p) => /[\\/]claude\.exe$/i.test(p),
  claudeHomes() {
    claudeHomes = claudeHomes || require('../claudehomes').createClaudeHomes({ list: require('../claudeprocs').list, log: (msg) => console.log('[Claude 目录] ' + msg) });
    return claudeHomes.current();
  },
};
