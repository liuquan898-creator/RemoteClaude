'use strict';
/**
 * RemoteClaude 被控端（Electron 主进程）
 *
 * 分工：
 *   - 渲染进程 renderer.js：连接信令服务器、按窗口采集画面、通过 WebRTC 推流
 *   - 主进程（本文件）：枚举 Claude 窗口、生成缩略图、把远程输入注入到选中的窗口
 */
const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  powerSaveBlocker,
  powerMonitor,
  clipboard,
  shell,
  Tray,
  Menu,
  nativeImage,
  globalShortcut,
  ClipboardItem,
  dialog,
  screen,
  safeStorage,
  systemPreferences,
} = require('electron');
const fs = require('fs');
const path = require('path');
// 和操作系统有关的都从平台层拿（docs/12 第 1 节）：Windows 上 native 就是 win32.js，macOS 上是 platform/darwin/native.js
const platform = require('./platform');
const native = platform.native;
const { Account, AUTH_FILE } = require('./account');
const serverAddress = require('./serveraddress');
const files = require('./files');
const downloads = require('./downloads');
const { isClosable } = require('./sessions');
const { sortByPosition } = require('./winorder');
const { createCodex, isCodexId, windowTitle: codexTitle } = require('./sessions/codex');
const { createLogFile, teeConsole } = require('./logfile');
const { createClipWatch } = require('./clipwatch');
const { createControlSession } = require('./controlsession');
const { createVirtualDisplay, fitVirtualMode } = require('./vdisplay');
const { createPrivacy, unlockWithPrivacy, readSetting: readPrivacySetting, writeSetting: writePrivacySetting } = require('./privacy');
const desktop = require('./desktop');
const { createScreenGuard } = require('./screenguard');
const { createElevatedFront, NO_ELEVATED } = require('./elevated');
const { createElevatedInput } = require('./elevatedinput');
const { createHitPoint } = require('./hitpoint');
const { createTouchPan } = require('./touchpan');
const { createInputQueue } = require('./inputqueue');
const videoEncode = require('./videoencode');
const { createPower } = require('./power');
const popupLib = require('./popups');
const popupSetting = require('./popups/setting');
const firstSetup = require('./firstsetup');
const bootLock = require('./bootlock');
const wakeInfo = require('./wakeinfo');

const MAX_TEXT = 20000;
/**
 * 被控端最后一次注入键鼠、手机最后一次在电脑桌面上操作的时间。弹窗提醒（docs/09 第 11 节）据此分辨"电脑前有没有人在操作"。
 * 放在最前面：注入、切前台的函数都要写它
 */
let lastInjectAt = 0;
let lastScreenInputAt = 0;

// 用户数据目录（登录状态、设备编号）固定为 %APPDATA%\remote-claude-host，开发版和装好的正式版共用，
// 换成安装版不用重新登录，也还是同一台电脑。两个同时启动时，后启动的会因为单实例锁退出。
// 开发测试用：RC_HOST_PROFILE 指定另一个数据目录，就能在同一台电脑上再跑一个被控端，
// 它有自己的登录状态和设备编号（相当于另一台电脑），单实例锁也按目录分开
app.setPath(
  'userData',
  process.env.RC_HOST_PROFILE ? path.resolve(process.env.RC_HOST_PROFILE) : path.join(app.getPath('appData'), 'remote-claude-host')
);

// 日志同时写进 <用户数据目录>\logs\host.log：正式版的控制台没人看，出了问题要靠这个文件查
teeConsole(createLogFile(path.join(app.getPath('userData'), 'logs', 'host.log')));
console.log(`被控端 ${app.getVersion()} 启动（进程 ${process.pid}）`);

/**
 * 配置文件：开发版是 host/config.json；装好的正式版在用户数据目录里，没有就全用默认值。
 * 服务器地址（server）也在这里：在窗口里填或改了会写回这个文件（只改 server，别的设置不动）
 */
const CONFIG_PATH =
  process.env.RC_HOST_CONFIG || (app.isPackaged ? path.join(app.getPath('userData'), 'config.json') : path.join(__dirname, 'config.json'));

function loadConfig() {
  let raw;
  try {
    raw = serverAddress.readConfig(CONFIG_PATH);
  } catch (err) {
    const msg = `读取配置失败: ${CONFIG_PATH}\n${err.message}\n改好或删掉这个文件后重新打开。`;
    console.error(msg);
    // 装好的正式版没有控制台，不弹个框的话双击了什么反应都没有
    if (app.isPackaged) dialog.showErrorBox('RemoteClaude 被控端', msg);
    process.exit(1);
  }
  const cfg = {
    codexDesktop: raw.codexDesktop === true,
    codexFocus: platform.name === 'win32' && raw.codexFocus !== false,
    codexReminders: raw.codexReminders === true,
    // Windows 上是进程名；macOS 上是 bundle id 或可执行文件名，claude.exe 换成 Claude 桌面端的 bundle id（platform.targets）
    targets: platform.targets((Array.isArray(raw.targets) && raw.targets.length ? raw.targets : ['claude.exe']).map((s) => String(s).toLowerCase())),
    // 默认值见 docs/05 的 2.14：满屏文字滚动时 VP8 一帧要 90KB 上下，VP9 同样带宽下能稳定 30 帧
    maxBitrateKbps: Number(raw.maxBitrateKbps) || 10000,
    maxFps: Number(raw.maxFps) || 30,
    // 连接一开始的带宽估计（默认 300kbps 太低，见 sdp.js），不超过码率上限
    startBitrateKbps: Number(raw.startBitrateKbps) || 2500,
    // 优先用的编码（没写时 app ready 后定：现在一律 VP9，显卡信息只写进日志，见 videoencode.js 和下面的 codecReady）、
    // 要不要硬件编码（默认开，写 false 才关）
    ...videoEncode.encodeConfig(raw),
    // 画面不变时每秒至少送几帧（默认 5，0 为关，不超过 maxFps），免得显卡编码器闲下来后下一帧要等几百毫秒，见 videoencode.js
    minFps: videoEncode.minFpsOf(raw, Number(raw.maxFps) || 30),
    // 控制端发来的文件存在这里（协议文档 4.8）。放在"下载"里，电脑前的人好找，也不受 Claude 商店版转向 AppData 的影响
    fileDir: raw.fileDir ? path.resolve(String(raw.fileDir)) : path.join(app.getPath('downloads'), 'RemoteClaude'),
    // 控制端浏览电脑上的文件、下载到手机（协议文档 4.10，0.9.43 起）。写成 false 可以关掉。
    // 路径按 Windows 的写法处理，Mac 版第一版没有（和新建环境一样）
    download: platform.name === 'win32' && raw.download !== false,
    // 下载的单个文件最大多少 MB，默认 200（用户定的）。文件经中继转发时进出都算服务器的流量
    downloadMax: Number(raw.downloadMaxMB) > 0 ? Math.round(Number(raw.downloadMaxMB) * 1024 * 1024) : downloads.DOWNLOAD_MAX,
    // 从手机打开、新建的会话窗口调成多大（只有 Mac 版有，它没有窗口平铺）。写 false 关掉，写 { "width": 480, "height": 900 } 换大小
    phoneWindow: platform.name === 'darwin' ? require('./platform/darwin/phonewindow').sizeOf(raw.phoneWindow) : null,
    // 有人看画面时，把电脑上新复制的文字发给控制端（协议文档 4.9）。写成 false 可以关掉
    clipboardSync: raw.clipboardSync !== false,
    // 手机上拖动会话窗口时，用一根注入的手指在窗口上拖（协议文档 4.11，0.9.44 起）。只有 Windows 版有（Mac 没有触摸注入）。
    // 默认关：用户真机试了觉得反而慢半拍、字更糊（docs/05 的 2.58），写成 true 才打开
    touchPan: raw.touchPan === true,
    // 低延迟显示（docs/05 的 2.71）：发出去的视频带上 playout-delay 扩展（最小、最大都是 0），控制端收到一帧就显示，
    // 不在抖动缓冲里攒着等。默认开，写成 false 关掉（用户真机觉得更差时不用发版就能退回去）
    lowLatency: raw.lowLatency !== false,
    // Windows 开机自动登录后，被控端一启动就锁屏（host/bootlock.js）。默认关：本来就故意用着自动登录的人不能升级后突然被锁，写成 true 才打开
    lockOnBoot: raw.lockOnBoot === true,
    // Claude 桌面端自己弹的确认框（"允许 Claude 操作这个网站？"等）提醒到手机（docs/09 第 4 节）。写成 false 可以关掉
    dialogNotice: raw.dialogNotice !== false,
    // 电脑上别的程序弹的确认框（防火墙、"是否运行此文件"、消息框……）提醒到手机、在手机上选（docs/09 第 11 节，0.9.41 起）。
    // 被控端窗口里有开关，开关过以后以开关为准；从没开关过时按这里，默认开（写成 false 默认关）。只有 Windows 版有
    popupNotice: !!platform.features.popups && raw.popupNotice !== false,
    // 隐私屏（docs/11 第 4.4 节）的开关在手机上手动开、关以后记在 privacy.json 里；从没开关过时按这里，默认开（写成 false 默认关）
    privacyOnUnlock: raw.privacyOnUnlock !== false,
    // Claude 桌面端的日志文件，不写就自己找
    claudeLogFile: raw.claudeLogFile ? path.resolve(String(raw.claudeLogFile)) : '',
    // 让控制端查看、操作整个桌面（0.9.35 起，协议文档 2.11；Mac 上见 docs/12）。写成 false 只能看 Claude 窗口
    desktop: platform.features.desktop && raw.desktop !== false,
    // 看整个桌面时发给控制端的画面长边不超过这么多像素（4K 屏原样发太费流量，手机也解不动），0 表示原样发
    desktopMaxSize: raw.desktopMaxSize === 0 ? 0 : Number(raw.desktopMaxSize) || 2560,
    // 防录屏程序 ScreenCheat 的位置（协议文档 2.11"防录屏"），不写就找默认装的位置，写成 false 不管它
    // ScreenCheat 是 Windows 程序，Mac 上不管它
    screenGuard:
      !platform.features.screenGuard || raw.screenGuard === false
        ? ''
        : raw.screenGuard
          ? path.resolve(String(raw.screenGuard))
          : path.join(process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'), 'Programs', 'ScreenCheat', 'ScreenCheat.exe'),
  };
  if (raw.hostToken) console.warn('提示: hostToken 已不再使用，被控端改为用账号登录，可以从配置里删掉。');
  return { cfg, configuredServer: raw.server };
}

const loaded = loadConfig();
const cfg = loaded.cfg;
function codexOpened(hwnd) {
  try { tiler?.codexOpened(hwnd); } catch (err) { console.warn('Codex 窗口重排失败', err.message); }
}
const codexOnline = () => cfg.codexDesktop && trayState.online && !lock.lockedNow();
// 平铺登记只用于找候选。选中会话或关闭窗口前还要核对索引、真实页头和进程。
function isIndependentCodex(hwnd, pid) {
  return codexTiling.hooks.isCodexPopout(hwnd, pid) || native.isCodexTiled(hwnd, pid) ||
    codexWindows.isPopout(hwnd, pid);
}
const codexTitles = platform.name === 'win32' ? require('./sessions/codex-titles').createWindowTitles({
  native, enabled: codexOnline, isIndependent: isIndependentCodex,
  isPending: (hwnd, pid) => codexTiling.isPending(hwnd, pid),
}) : null;
const codexWindows = platform.name === 'win32' ? require('./sessions/codex-windows').createWindowSessions({
  native, enabled: codexOnline, isIndependent: isIndependentCodex,
  locateMinimized: codexTitles.locateMinimized, titleFor: codexTitles.titleFor,
  log: (msg) => console.log('[Codex] ' + msg),
  onPopout: (hwnd) => codexTiling.opened(hwnd),
}) : null;
// 关窗按手机收到的每一行单独核验。同一聊天打开多份时，输入绑定无法区分这些副本。
const codexClosures = codexWindows && require('./sessions/codex-closures').createWindowClosures({
  native, enabled: codexOnline, isIndependent: isIndependentCodex, isPending: codexWindows.isPending,
  candidate: codexTitles.candidate,
});
function resetCodexWindowList() {
  codexClosures?.reset();
  codexTitles?.reset();
}
const codex = createCodex({
  enabled: () => cfg.codexDesktop,
  bindings: codexWindows,
  closures: codexClosures,
  pendingRestore: () => codexTiling?.beforeNavigate(),
  prepareNavigation: codexWindows && require('./sessions/codex-navigation').createNavigationGuard({
    native, enabled: codexOnline, isIndependent: isIndependentCodex,
    isPending: (hwnd, pid) => codexTiling.isPending(hwnd, pid),
    log: (msg) => console.log('[Codex] ' + msg),
  }),
  native,
  answerView: platform.name === 'win32' ? require('./sessions/codex-return').createAnswerView({
    native, enabled: () => cfg.codexDesktop && cfg.codexReminders && trayState.online && !lock.lockedNow(),
    idleMs: () => require('./popups/win').lastInputAgo(),
    beforeActivate: quietTiler,
    log: (msg) => console.log('[Codex 答题] ' + msg),
  }) : undefined,
  openUrl: (url) => shell.openExternal(url),
  log: (msg) => console.log('[Codex] ' + msg),
});
// 手机与桌面打开的子窗共享平铺登记。窗口销毁时同步撤销列表中的关窗记录。
const codexTiling = codexWindows && require('./sessions/codex-tiling').createCodexTiling({
  native, codex, automatic: codexWindows, enabled: () => cfg.codexDesktop && !lock.lockedNow(),
  onDestroyed(hwnd) {
    codexTitles.destroyed(hwnd);
    codexClosures.destroyed(hwnd);
  },
  onPopout: codexOpened, log: (msg) => console.log('[Codex] ' + msg),
});
const codexFollow = require('./sessions/codex-follow').createFollow({
  codex, enabled: () => !!codexWindows && cfg.codexDesktop && trayState.online && !lock.lockedNow(),
  notify: (event, ...args) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('rc:codex-draft-' + event, ...args);
  },
  log: (msg) => console.log('[Codex] ' + msg),
});
const allowedWindow = (hwnd) => Number.isSafeInteger(hwnd) && hwnd > 0 &&
  (native.isTargetWindow(hwnd, cfg.targets) || codex.accepts(hwnd));
/**
 * 现在连的服务器。安装包里不带地址（docs/08 第 1 节）：配置文件里没写 server 时，从上次的登录状态找回
 * （旧版安装包升级上来的情况，见 serveraddress.js 的 resolveServer），都没有就空着，窗口里显示登录页让用户填。
 *   url     整理好的 ws:// 或 wss:// 地址，没设置时为空
 *   input   登录页地址框里预填的内容
 *   notice  给用户看的问题说明（比如配置文件里的地址写错了）
 *   migrate 地址是从登录状态找回的，启动后要写进配置文件
 */
const serverState = (() => {
  const r = serverAddress.resolveServer({
    configured: loaded.configuredServer,
    accountServer: serverAddress.readAccountServer(path.join(app.getPath('userData'), AUTH_FILE)),
  });
  if (r.error) console.error(`${r.error}（${CONFIG_PATH}）`);
  return { url: r.server, input: r.input, notice: r.error, migrate: r.source === 'account' };
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 被控端窗口经常在后台或被挡住，不能让 Chromium 因此降频，否则画面会卡
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
// 第二项：Chromium 默认把本机局域网 IP 藏成 mDNS 的 .local 名字，浏览器能解析，
// 安卓 App 用的 WebRTC 原生库解析不了，结果同一个 Wi-Fi 下也直连不上、只能绕道中继。
// 被控端是自己的程序，ICE 候选只发给自己的控制端，不需要隐藏。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,WebRtcHideLocalIpsWithMdns');
// 低延迟显示：WebRTC 的实验开关，发送端给每帧视频带上 playout-delay 扩展（最小、最大都是 0），接收端（网页、安卓、鸿蒙
// 用的都是 libwebrtc）据此收到就解码显示，不在抖动缓冲里等。Electron 45 上实测生效：本页两个连接对连，接收端平均每帧
// 在缓冲里等的时间从约 8ms 降到 0.1～0.3ms；把协商里的 playout-delay 扩展去掉就没有效果（docs/05 的 2.71 之后的记录）
if (cfg.lowLatency) app.commandLine.appendSwitch('force-fieldtrials', 'WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/');
console.log(cfg.lowLatency ? '低延迟显示：开（视频带 playout-delay 0，控制端收到就显示）' : '低延迟显示：关（配置 lowLatency 是 false）');
console.log(videoEncode.minFpsLogLine(cfg.minFps));
// 硬件编码默认开（videoencode.js）：软编里 OpenH264 太糊（量化参数下限 26）、VP9 软编稀疏变化后第一帧要等约 1 秒。
// 配置 hardwareEncode 写成 false 才关
for (const [name, value] of videoEncode.encodeSwitches(cfg)) {
  if (value === undefined) app.commandLine.appendSwitch(name);
  else app.commandLine.appendSwitch(name, value);
}

/**
 * 定下优先用的编码（cfg.codec）：配置里写了就照用，没写时由 videoencode.js 的 pickCodec 定（现在一律 VP9）。
 * 显卡信息要 app ready 之后异步取，最多等 3 秒，拿不到按 VP9。页面要配置（rc:config）时先等它定好，
 * 别的启动步骤不等它
 */
const GPU_INFO_TIMEOUT_MS = 3000;
let codecReady = null;
function resolveCodec() {
  if (!codecReady) {
    codecReady = (async () => {
      let ids = null;
      if (!cfg.codec) {
        let timer = null;
        const timeout = new Promise((resolve) => (timer = setTimeout(() => resolve(null), GPU_INFO_TIMEOUT_MS)));
        try {
          const info = await Promise.race([app.getGPUInfo('basic'), timeout]);
          ids = info ? videoEncode.gpuVendorIdsOf(info) : null;
        } catch (err) {
          console.log('取显卡信息失败:', err.message);
        } finally {
          clearTimeout(timer);
        }
      }
      const pick = videoEncode.pickCodec({ configured: cfg.codec, gpuVendorIds: ids, hardwareEncode: cfg.hardwareEncode });
      cfg.codec = pick.codec;
      console.log(videoEncode.encodeLogLine(cfg, pick));
    })();
  }
  return codecReady;
}

// 画面日志（协议文档 4.12）：建连各阶段用时、每 5 秒的发送端统计、控制端发来的统计，页面拼好一行行交过来
const streamLogFile = createLogFile(path.join(app.getPath('userData'), 'logs', 'stream.log'));
/** 画面日志一行最长多少个字符，多的截掉 */
const STREAM_LOG_MAX = 1000;

// 同一个数据目录只能跑一个被控端（比如开发版在跑时又打开了安装版）：后启动的直接退出，什么都不做
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

// 开机自动登录后锁屏（host/bootlock.js）：越早越好，不等窗口、不等连服务器。后启动、马上要退出的那个不做
if (gotLock) {
  bootLock
    .run({
      platform: process.platform,
      enabled: cfg.lockOnBoot,
      packaged: app.isPackaged,
      env: process.env,
      dir: app.getPath('userData'),
      win32: native,
      log: (m) => console.log('[开机锁屏] ' + m),
    })
    .catch((err) => console.error('[开机锁屏] 出错：' + err.message));
}

/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {Account | null} */
let account = null;
/** @type {Tray | null} */
let tray = null;
/** 只有从托盘菜单选"退出"（或系统关机）才真正退出；点窗口的关闭按钮只是藏到托盘 */
let quitting = false;
let trayHintShown = false;
const trayState = { online: false, status: '正在启动…', viewers: 0 };

const asset = (name) => path.join(__dirname, 'assets', name);

function showWindow() {
  // 窗口万一被销毁了（不是经关闭按钮），重新建一个；页面会自动重连
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function updateTray() {
  if (!tray) return;
  tray.setImage(nativeImage.createFromPath(asset(trayState.online ? 'tray-on.png' : 'tray-off.png')));
  const watching = trayState.viewers > 0 ? `\n${trayState.viewers} 个设备正在查看` : '';
  // 系统限制提示文字最长 127 个字符
  tray.setToolTip(`RemoteClaude 被控端\n${trayState.status}${watching}`.slice(0, 127));
}

/**
 * 托盘菜单“屏幕顺序”的子菜单：先往哪个屏放会话窗口，点一下就写进平铺配置并马上重排。
 * 前面是按位置的排法（从左到右等），屏不多时后面再列出按屏幕序号的所有排法（屏 2 → 3 → 1 这种）。
 * 用打勾的项而不是单选项：单选项被分隔线隔成两组后，系统会给没选中的那一组也勾上第一项。
 */
function tileOrderItems() {
  return tiler.monitorOrderChoices().map((c) => {
    if (c.separator) return { type: 'separator' };
    return {
      // 屏太多、没列出排法时，配置文件里自己指定的顺序只能在配置文件里改，点它就打开配置文件
      label: c.custom ? `${c.label}（在配置文件里改）` : c.label,
      type: 'checkbox',
      checked: c.checked,
      click: () => (c.custom ? shell.openPath(tiler.configPath) : setTileOrder(c.value)),
    };
  });
}

function setTileOrder(order) {
  if (!tiler) return;
  if (!tiler.setMonitorOrder(order) && tray) {
    tray.displayBalloon({
      iconType: 'warning',
      title: '屏幕顺序没改成',
      content: '平铺配置文件里有写错的地方，或者写不进去。可以从托盘菜单“打开平铺配置文件”看一下。',
    });
  }
  refreshTrayMenu(); // 没改成、或者点的就是现在这一项时，把菜单上的勾恢复成配置里实际的样子
}

function trayMenu() {
  let tileItems = [];
  if (tiler) {
    tileItems = [
      { label: '立即重排会话窗口', click: () => tiler.arrange('托盘菜单') },
      { label: '把所有会话窗口提到最前', click: () => tiler.raiseAll() },
      { label: '暂停自动平铺', type: 'checkbox', checked: tiler.paused, click: (item) => tiler.setPaused(item.checked) },
      { label: '屏幕顺序（先往哪个屏放）', submenu: tileOrderItems() },
      { label: '打开平铺配置文件', click: () => shell.openPath(tiler.configPath) },
      { type: 'separator' },
    ];
  } else if (tilerBlocked) {
    tileItems = [{ label: '窗口平铺：旧的平铺插件还在运行，没有启用', enabled: false }, { type: 'separator' }];
  }
  return Menu.buildFromTemplate([
    { label: '显示窗口', click: showWindow },
    { label: '更换服务器…', click: editServer },
    { type: 'separator' },
    ...tileItems,
    ...updateMenuItems(),
    {
      label: '退出 RemoteClaude',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

/** 托盘菜单"更换服务器…"：打开窗口，让页面显示改地址的输入框（没登录时就是登录页的地址框） */
function editServer() {
  showWindow();
  const wc = mainWindow && mainWindow.webContents;
  if (!wc) return;
  if (wc.isLoading()) wc.once('did-finish-load', () => wc.send('rc:edit-server'));
  else wc.send('rc:edit-server');
}

function refreshTrayMenu() {
  if (tray) tray.setContextMenu(trayMenu());
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(asset('tray-off.png')));
  tray.setContextMenu(trayMenu());
  // Windows 上单击托盘图标打开窗口，右键出菜单
  tray.on('click', showWindow);
  updateTray();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 560,
    height: 680,
    title: 'RemoteClaude 被控端',
    icon: asset('icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer.html'));
  // 启动时不抢焦点，免得打断正在用电脑的人
  mainWindow.once('ready-to-show', () => mainWindow && mainWindow.showInactive());
  // 这个窗口只显示本地页面，禁止跳转和新开窗口
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  const resetCodexView = () => {
    composerFocus.cancel();
    codexFollow.reset();
    resetCodexWindowList();
    codexFont.close();
  };
  mainWindow.webContents.on('render-process-gone', resetCodexView);
  mainWindow.webContents.on('did-start-loading', resetCodexView);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 关闭按钮只把窗口藏到托盘：页面继续运行，远程连接不受影响
  mainWindow.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    mainWindow.hide();
    if (!trayHintShown && tray) {
      trayHintShown = true;
      tray.displayBalloon({
        iconType: 'info',
        title: 'RemoteClaude 仍在运行',
        content: '已最小化到托盘，远程查看不受影响。要退出请右键托盘图标。',
      });
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  if (!gotLock) return;
  // 按显卡选编码，不等它（页面要配置时才等）
  resolveCodec();
  // 要在写设备编号（new Account）、开机自启标记（setupAutoStart）之前看：它们在不在就是以前运行过没有
  const firstRun = firstSetup.decide({ dir: app.getPath('userData'), packaged: app.isPackaged, env: process.env });
  persistMigratedServer();
  account = new Account(serverState.url);
  setupAutoStart();
  createUpdater();
  approvals.start();
  createTray();
  createWindow();
  setInterval(pollLock, LOCK_POLL_MS);
  pollLock();
  startTiler();
  // 显示器插拔、DP 显示器断电（系统当它拔掉了）：控制期间据此开关虚拟屏
  function displayConnectionChanged() {
    virtualDisplay.displaysChanged();
    tiler?.displaysChanged();
  }
  screen.on('display-added', displayConnectionChanged);
  screen.on('display-removed', displayConnectionChanged);
  screen.on('display-metrics-changed', () => tiler?.displaysChanged());
  // 桌面端自己弹的确认框提醒手机。另起的第二个被控端同样不做，免得同一个框提醒两遍
  if (watchesDialogs) {
    setInterval(() => {
      try {
        dialogWatch.tick();
        sideCards.tick();
      } catch (err) {
        console.error('确认框提醒出错:', err);
      }
    }, dialogWatchLib.TICK_MS);
  }
  // 别的程序弹的确认框提醒手机（docs/09 第 11 节）。另起的第二个被控端同样不做
  if (platform.features.popups && (!process.env.RC_HOST_PROFILE || process.env.RC_POPUP_WATCH)) {
    setInterval(() => {
      try {
        popupWatch.tick();
      } catch (err) {
        console.error('弹窗提醒出错:', err);
      }
    }, popupLib.TICK_MS);
  }
  // 上次关掉防录屏后没来得及打开就退出了：补开
  screenGuard.recover();
  // 上次没收完就退出了留下的临时文件
  fileReceiver.cleanupStale();
  console.log('收到的文件存在 ' + cfg.fileDir);
  if (firstRun !== 'dev') startPluginAuto();
  if (firstRun === 'run') startFirstSetup();
  else if (firstRun === 'upgrade') firstSetup.markDone(app.getPath('userData'), { log: (m) => console.log('[首次运行] ' + m) });
});

app.on('will-quit', () => {
  if (!gotLock || !app.isReady()) return;
  globalShortcut.unregisterAll();
  if (tiler) tiler.stop();
  codexTiling?.stop();
  resetCodexWindowList();
  if (updater?.state.status === 'installing') codexReminders.stopForUpdate();
  else codexReminders.setEnabled(false);
  codexFollow.reset();
  codexWindows?.forget();
  approvals.stop();
  composerFocus.cancel();
  codexFont.close(true);
  codexLayout.close();
});
// 已经在运行时再次启动（比如又双击了快捷方式）：把藏在托盘里的窗口显示出来
app.on('second-instance', showWindow);
// macOS：窗口藏起来以后点 Dock 上的图标，把它显示出来（Windows 上没有这个事件）
app.on('activate', () => {
  if (app.isReady() && gotLock) showWindow();
});
// 系统关机、注销时也要能退出，不能被"藏到托盘"拦住
app.on('before-quit', () => {
  quitting = true;
  // 尽量把为这次控制开的虚拟屏关掉；来不及也没关系，服务 15 秒收不到平安会自己关
  if (virtualDisplay.state() === 'on') askUnlockService('DISPLAY OFF', 1000).catch(() => {});
  // 隐私屏开着就先锁屏再撤；来不及的话服务 15 秒收不到平安也会这么做
  if (privacyScreen.isOn()) askUnlockService('SHADE END', 1000).catch(() => {});
  // 为看桌面关掉的防录屏打开
  screenGuard.restoreOnQuit(screenGuardStatusSync);
});
app.on('window-all-closed', () => {
  if (quitting) app.quit();
});

/**
 * 从旧版升级上来、配置文件里没有 server 时，把从登录状态找回的地址写进配置文件，以后启动就不再依赖登录状态。
 * 写不进去也照样用这个地址连，下次启动再试
 */
function persistMigratedServer() {
  if (!serverState.migrate) return;
  try {
    serverAddress.saveServer(CONFIG_PATH, serverState.url);
    serverState.migrate = false;
    console.log(`配置里没有服务器地址，按上次登录的服务器补上: ${serverAddress.displayOf(serverState.url)}（${CONFIG_PATH}）`);
  } catch (err) {
    console.error(`把服务器地址写进配置文件失败（这次照样连 ${serverState.url}）: ${err.message}`);
  }
}

// 页面把连接状态告诉主进程，用来更新托盘图标和提示文字
ipcMain.on('rc:status', (e, kind, text) => {
  if (!mainWindow || e.sender !== mainWindow.webContents) return;
  trayState.online = kind === 'on';
  if (!trayState.online) {
    composerFocus.cancel();
    codexFollow.reset();
    codexTiling?.offline();
    resetCodexWindowList();
    codexWindows?.forget();
  }
  // 登录并连上服务器才让钩子等手机。掉线、退出登录时立即交还给桌面端。
  approvals.setCodex(trayState.online && cfg.codexDesktop && codexInstaller.state().current);
  codexReminders.setEnabled(cfg.codexDesktop && cfg.codexReminders, trayState.online);
  trayState.status = String(text || '').slice(0, 60);
  updateTray();
});

// ---------------------------------------------------------------- 窗口列表与采集准备

// 编码按显卡选好以后再交给页面（resolveCodec，最多等 3 秒）
ipcMain.handle('rc:config', async () => (await resolveCodec(), {
  server: serverState.url,
  // 界面上显示和预填的是简写（rc.example.com），和手机 App 填的一样
  serverDisplay: serverAddress.displayOf(serverState.url),
  serverInput: serverState.url ? serverAddress.displayOf(serverState.url) : serverState.input,
  serverNotice: serverState.notice,
  targets: cfg.targets,
  codexDesktop: cfg.codexDesktop,
  codexFocus: cfg.codexFocus,
  codexReminders: cfg.codexReminders,
  codexHooks: cfg.codexDesktop ? codexInstaller.state() : {},
  maxBitrateKbps: cfg.maxBitrateKbps,
  maxFps: cfg.maxFps,
  minFps: cfg.minFps,
  startBitrateKbps: Math.min(cfg.startBitrateKbps, cfg.maxBitrateKbps),
  codec: cfg.codec,
  fileMax: files.FILE_MAX,
  // 能下载的单个文件上限（协议文档 4.10），0 表示不让下载（配置里关了，或者是 Mac 版）
  getMax: cfg.download ? cfg.downloadMax : 0,
  // 能不能触摸滚动（协议文档 4.11）：页面在 input 通道打开时用 input-caps 告诉控制端
  touchPan: !!touchPan,
  version: app.getVersion(),
  // 'win32' 或 'darwin'：页面据此显示 Mac 才有的"系统权限"那一栏（docs/12 第 2 节）
  platform: platform.name,
}));

// ---------------------------------------------------------------- 账号

const fromOwnWindow = (e) => !!mainWindow && e.sender === mainWindow.webContents;

// 本机的网卡地址：页面连上服务器时报上去，电脑关机后开机器拿它发网络唤醒包（docs/14、协议文档 2.12）
ipcMain.handle('rc:wake-info', (e) => {
  if (!fromOwnWindow(e)) return [];
  try {
    return wakeInfo.macAddresses();
  } catch (err) {
    console.log('读网卡地址出错:', err && err.message);
    return [];
  }
});

ipcMain.handle('rc:account', (e) => {
  if (!fromOwnWindow(e)) return null;
  return {
    loggedIn: !!account.state,
    email: account.state ? account.state.email : null,
    deviceName: account.deviceName,
    httpBase: account.httpBase,
  };
});

/**
 * 设置或更换服务器（登录页的地址框、登录后的"更换服务器"）。地址在主进程里整理和检查，只接受 ws:// 和 wss://；
 * 写进配置文件后退出旧服务器上的登录（通知旧服务器作废令牌），换成新服务器，页面接着显示登录页。
 * 返回 { server, changed } 或 { error }
 */
async function setServer(input) {
  let url;
  try {
    url = serverAddress.wsUrlOf(input);
  } catch (err) {
    return { error: err.message };
  }
  if (!url) return { error: '请填写服务器地址' };
  if (!/^wss?:\/\/[^\s]+$/.test(url)) return { error: '服务器地址必须是 ws:// 或 wss:// 地址' };
  if (url === serverState.url) return { server: url, changed: false };
  try {
    serverAddress.saveServer(CONFIG_PATH, url);
  } catch (err) {
    return { error: `服务器地址没保存上：${err.message}` };
  }
  // logout() 先同步清掉本地登录状态、再去通知旧服务器，所以下面新建的 Account 读不到旧令牌
  const loggingOut = account.logout();
  account = new Account(url);
  Object.assign(serverState, { url, input: url, notice: '', migrate: false });
  console.log(`服务器地址改为 ${serverAddress.displayOf(url)}（已写进 ${CONFIG_PATH}）`);
  await loggingOut;
  return { server: url, changed: true };
}

ipcMain.handle('rc:set-server', (e, input) => {
  if (!fromOwnWindow(e) || typeof input !== 'string' || input.length > serverAddress.MAX_LENGTH) return { error: '参数不对' };
  return setServer(input);
});

ipcMain.handle('rc:token', (e) => (fromOwnWindow(e) && account.state ? account.state.token : null));

ipcMain.handle('rc:login', async (e, email, password) => {
  if (!fromOwnWindow(e) || typeof email !== 'string' || typeof password !== 'string') return { error: '参数不对' };
  return account.login(email.trim(), password);
});

ipcMain.handle('rc:logout', async (e) => {
  if (fromOwnWindow(e)) await account.logout();
});

// 服务器说令牌已失效（被作废或过期）：清掉本地登录状态
ipcMain.handle('rc:session-invalid', (e) => {
  if (fromOwnWindow(e)) account.clear();
});

// 注册和找回密码在网页上完成，用系统浏览器打开
ipcMain.handle('rc:open-account-page', (e, which) => {
  if (!fromOwnWindow(e) || !['register', 'forgot'].includes(which) || !account.httpBase) return;
  shell.openExternal(`${account.httpBase}/#${which}`);
});

/** Electron 的窗口采集源 id 形如 "window:<HWND>:0" */
const sourceIdOf = (hwnd) => `window:${hwnd}:0`;

/**
 * 给目标窗口截缩略图。getSources 会给电脑上所有窗口各截一张（没法只截某几个），实测十个窗口要 0.6 秒左右，
 * 所以列表可以不等它（见 rc:list 的 opts.thumbs）
 */
async function captureThumbs() {
  const thumbs = new Map();
  try {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: 360, height: 360 },
      fetchWindowIcons: false,
    });
    for (const s of sources) {
      const hwnd = Number(s.id.split(':')[1]);
      if (hwnd && s.thumbnail && !s.thumbnail.isEmpty()) {
        thumbs.set(hwnd, 'data:image/jpeg;base64,' + s.thumbnail.toJPEG(70).toString('base64'));
      }
    }
  } catch (err) {
    console.error('生成缩略图失败:', err.message);
  }
  return thumbs;
}

/**
 * 给控制端的窗口列表，按窗口在屏幕上的位置排（winorder.js，协议文档 2.4）：屏的先后跟平铺配置走，同屏从左到右。
 * 系统枚举出来是最近操作过的在最前，手机上点进哪个窗口它就跑到第一个，所以不能直接用。
 * 取显示器出了错就只按从左到右排，不能因此回不了列表
 */
function listTargetWindows() {
  let monitors = [];
  try {
    monitors = platform.orderedMonitors();
  } catch (err) {
    console.error('取显示器顺序失败，窗口列表只按从左到右排:', err.message);
  }
  const extra = codex.windows();
  const regular = native.enumTargetWindows(cfg.targets).filter((w) => !extra.some((x) => x.hwnd === w.hwnd));
  return sortByPosition([...regular, ...extra], monitors);
}

const { windowEntry } = require('./winlist');
// 纯文字首包只在主窗可能与独立窗重复时等待核对。补图和一次性列表并行核对页头、截取缩略图。
ipcMain.handle('rc:list', async (_e, opts) => {
  const fast = opts?.thumbs === false;
  const [thumbs] = await Promise.all([fast ? new Map() : captureThumbs(), codexTitles?.refreshList(codex.windows(), fast)]);
  // 异步核对期间可能关窗、最小化或暂停共享，发出前重新枚举。
  const wins = listTargetWindows().filter((w) => !w.codex || codex.accepts(w.hwnd));
  const labelled = codexTitles?.decorate(wins.filter((w) => w.codex));
  const checked = codexClosures?.decorate(labelled);
  const byHandle = new Map(checked?.map((w) => [w.hwnd, w]));
  return wins.filter((w) => !w.codex || !checked || byHandle.has(w.hwnd))
    .map((w) => windowEntry(byHandle.get(w.hwnd) || w, thumbs, isClosable));
});

const codexLayout = require('./sessions/codex-layout').createLayout({
  native, accepts: (hwnd) => cfg.codexFocus && codex.accepts(hwnd),
});
const { createCodexFont, fontKey } = require('./sessions/codex-font');
const codexFont = createCodexFont({
  native, layout: codexLayout, enabled: () => cfg.codexFocus && cfg.codexDesktop,
  canPress: (hwnd) => codex.accepts(hwnd) && !lock.lockedNow(), ensureFront, settleKeyboard, sleep,
});
ipcMain.handle('rc:codex-layout', (e, hwnd) =>
  isOwnSender(e) ? codexLayout.get(Number(hwnd), codexFont.width(Number(hwnd))) : null);

// 只在手动选中会话后尝试一次。激活已有窗口时不注入 Alt、不挪开管理员窗口。
const composerFocus = require('./sessions/codex-focus').createComposerFocus({
  native,
  accepts: (hwnd) => platform.name === 'win32' && trayState.online && !codex.navigating() && codex.accepts(hwnd),
  locked: () => lock.lockedNow(),
  activate(hwnd) {
    const idle = require('./popups/win').lastInputAgo();
    if (!Number.isFinite(idle) || idle < 500) return false;
    if (tiler) tiler.ignoreActivation();
    return native.bringToFront(hwnd, false);
  },
});
ipcMain.on('rc:focus-composer', (e, viewerId, hwnd, activate) => {
  if (isOwnSender(e) && typeof viewerId === 'string' && Number.isSafeInteger(hwnd)) {
    void composerFocus.start(viewerId, hwnd, activate === true);
  }
});
ipcMain.on('rc:cancel-composer', (e, viewerId) => {
  if (isOwnSender(e) && typeof viewerId === 'string') composerFocus.cancel(viewerId);
});
ipcMain.on('rc:codex-draft-watch', (e, viewerId, hwnd, token) => {
  if (isOwnSender(e)) codexFollow.watch(viewerId, hwnd, token);
});
ipcMain.on('rc:codex-draft-cancel', (e, viewerId, token) => {
  if (isOwnSender(e)) codexFollow.cancel(viewerId, token);
});

ipcMain.handle('rc:prepare', async (e, hwnd, session) => {
  hwnd = Number(hwnd);
  if (!isOwnSender(e) || !allowedWindow(hwnd)) {
    throw new Error('not-a-target');
  }
  if (native.restoreIfMinimized(hwnd)) await sleep(400); // 等还原动画结束，否则第一帧是空的
  if (!allowedWindow(hwnd)) throw new Error('not-a-target');
  const isCodex = codex.accepts(hwnd);
  const codexPid = isCodex && codexWindows ? native.windowPid(hwnd) : null;
  const popup = codexPid && codexWindows.forWindow(hwnd, codexPid);
  if (popup) session ??= popup.id;
  if (codexPid && codexOnline()) {
    // 手选右键弹窗、重连、从最小化恢复时也显示会话名。显示结果不能生成输入绑定。
    await codexTitles.refresh([{ hwnd, pid: codexPid, minimized: false }]);
    if (!codex.accepts(hwnd) || native.windowPid(hwnd) !== codexPid) return { error: 'codex-changed' };
  }
  if (session != null && (!codexPid || (!lock.lockedNow() &&
      !await codex.verify(hwnd, { id: session, pid: codexPid }, false, true)))) return { error: 'codex-changed' };
  const title = isCodex ? (codexTitles?.titleFor(hwnd, codexPid) || popup?.title || codexTitle(native.windowTitle(hwnd)))
    : native.windowTitle(hwnd);
  const b = native.frameBounds(hwnd);
  return { sourceId: sourceIdOf(hwnd), title, codex: isCodex,
    codexPid, codexSession: session,
    width: b ? b.width : 0, height: b ? b.height : 0 };
});

// ---------------------------------------------------------------- 看整个桌面（协议文档 2.11）

/** 显示器（Windows 是 Win32 的物理像素，macOS 是点坐标）。输入时每条事件都要查屏的位置，留 2 秒；列屏幕、选屏幕时重新取 */
let monitorCache = null;
function monitors() {
  if (monitorCache && Date.now() - monitorCache.at < 2000) return monitorCache.list;
  monitorCache = { at: Date.now(), list: platform.allMonitors() };
  return monitorCache.list;
}

/** 编号 n 的显示器的位置 [l, t, r, b]（和注入输入同一套坐标），没有这块屏时 null */
function screenRect(n) {
  const m = monitors().find((x) => desktop.displayNumber(x.device) === n);
  return m ? m.rect : null;
}

/**
 * Electron 的显示器，左上角换成 monitors() 那套坐标，用来对上：Windows 上换成物理像素；
 * macOS 上 Electron 的显示器坐标本来就是点坐标，原样用（dipToScreenRect 只有 Windows、Linux 有）
 */
function electronDisplays() {
  return screen.getAllDisplays().map((d) => {
    const r = platform.name === 'win32' ? screen.dipToScreenRect(null, d.bounds) : d.bounds;
    return { id: d.id, label: d.label, phys: { x: r.x, y: r.y } };
  });
}

/**
 * 电脑上的显示器，按从左到右排。[withSources] 为真时顺带要 Electron 的屏幕采集源（选屏时要用它的 id），
 * [thumbs] 为真时再截缩略图（三块屏约 0.4 秒）
 */
async function currentScreens({ withSources = false, thumbs = false } = {}) {
  monitorCache = null;
  let sources = [];
  if (withSources || thumbs) {
    sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: thumbs ? { width: 360, height: 360 } : { width: 0, height: 0 },
      fetchWindowIcons: false,
    });
  }
  const list = desktop.matchScreens(monitors(), electronDisplays(), sources);
  if (thumbs) {
    const byId = new Map(sources.map((s) => [s.id, s]));
    for (const s of list) {
      const src = s.sourceId ? byId.get(s.sourceId) : null;
      s.thumb = src && src.thumbnail && !src.thumbnail.isEmpty() ? 'data:image/jpeg;base64,' + src.thumbnail.toJPEG(70).toString('base64') : null;
    }
  }
  return list;
}

/**
 * 给控制端的屏幕列表（协议文档 2.11）：opts.thumbs 为 false 时不截图、防录屏的状态用缓存的，马上就回。
 * 返回 { desktop: 'on' | 'off', screens }；电脑上关了看桌面时 screens 是空的
 */
ipcMain.handle('rc:screens', async (e, opts) => {
  if (!isOwnSender(e)) return null;
  if (!cfg.desktop) return { desktop: 'off', screens: [] };
  const thumbs = !(opts && opts.thumbs === false);
  let list = [];
  try {
    list = await currentScreens({ thumbs });
  } catch (err) {
    console.error('列显示器失败:', err.message);
  }
  const screens = [];
  for (const s of list) {
    // 被防录屏盖着的屏截出来是全黑的，不发缩略图，手机上显示"防录屏开着"
    const guarded = await screenGuard.guarded(s.device, false);
    const item = { screen: s.screen, title: desktop.screenTitle(s), name: s.name, primary: s.primary, width: s.width, height: s.height, x: s.rect[0], y: s.rect[1] };
    if (guarded) item.guarded = true;
    item.thumb = thumbs && !guarded ? s.thumb || null : null;
    screens.push(item);
  }
  return { desktop: 'on', screens };
});

/**
 * 控制端要看编号 n 的屏。返回 { sourceId, title, width, height, scale } 或 { error }（锁屏时 sourceId 可能是 null）：
 *   desktop-off  电脑上关了看桌面
 *   not-found    没有这块屏，或者对不上采集源
 *   guard-on     防录屏盖着这块屏，控制端要先问用户、再带 guardOff 选一次
 *   guard-failed 用户同意了，但关不掉防录屏
 */
ipcMain.handle('rc:prepare-screen', async (e, viewerId, n, guardOff) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return { error: 'not-found' };
  // 配置里关了；没有这个功能的平台回 unsupportedCode（现在 Windows、macOS 都有）
  if (!cfg.desktop) return { error: platform.features.desktop ? 'desktop-off' : platform.unsupportedCode };
  n = Number(n);
  let list = [];
  try {
    list = await currentScreens({ withSources: true });
  } catch (err) {
    console.error('列显示器失败:', err.message);
  }
  const s = list.find((x) => x.screen === n);
  if (!s) return { error: 'not-found' };
  const info = { sourceId: s.sourceId, title: desktop.screenTitle(s), width: s.width, height: s.height, scale: desktop.sendScale(s.width, s.height, cfg.desktopMaxSize) };
  if (!s.sourceId) {
    // macOS 锁屏时系统一个屏幕采集源都不给（2026-12-04 实测）：屏还在就回没有采集源的，
    // 页面照锁屏时看窗口那样先只建连接，解锁后重新选这块屏、出画面
    return lock.lockedNow() ? info : { error: 'not-found' };
  }
  if (await screenGuard.guarded(s.device, true)) {
    if (guardOff !== true) return { error: 'guard-on' };
    if (!(await screenGuard.suspend())) return { error: 'guard-failed' };
  }
  screenGuard.view(viewerId, true);
  return info;
});

// 控制端开始看、不再看桌面了（关了画面、切到会话窗口、断开）：没人看了就把为它关掉的防录屏打开
ipcMain.on('rc:screen-view', (e, viewerId, watching) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return;
  screenGuard.view(viewerId, watching === true);
});

/** 运行 ScreenCheat 并等它退出，返回退出码 */
function runScreenCheat(args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = require('child_process').spawn(cfg.screenGuard, args, { windowsHide: true, stdio: 'ignore' });
    } catch (err) {
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(new Error(`ScreenCheat ${args.join(' ')} 20 秒没返回`));
    }, 20000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/** 退出前用：同步地问 ScreenCheat 的状态（退出码 1 开着、0 关着、2 没在运行） */
function screenGuardStatusSync() {
  return require('child_process').spawnSync(cfg.screenGuard, ['--status'], { windowsHide: true, stdio: 'ignore', timeout: 3000 }).status;
}

/** 被控端关掉了防录屏、还没打开时留着这个文件：被强行结束了，下次启动时补开 */
const SCREEN_GUARD_MARKER = path.join(app.getPath('userData'), 'screenguard-off.json');

const screenGuard = createScreenGuard({
  present: () => !!cfg.screenGuard && fs.existsSync(cfg.screenGuard),
  run: runScreenCheat,
  launch: (args) => {
    const child = require('child_process').spawn(cfg.screenGuard, args, { windowsHide: true, stdio: 'ignore', detached: true });
    child.unref();
  },
  coveredDevices: () => {
    try {
      const file = path.join(process.env.APPDATA || app.getPath('appData'), 'ScreenCheat', 'settings.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data.Monitors) ? data.Monitors : [];
    } catch {
      return null;
    }
  },
  marker: {
    exists: () => fs.existsSync(SCREEN_GUARD_MARKER),
    write: () => fs.writeFileSync(SCREEN_GUARD_MARKER, JSON.stringify({ at: new Date().toISOString(), pid: process.pid })),
    remove: () => fs.rmSync(SCREEN_GUARD_MARKER, { force: true }),
  },
  log: (msg) => console.log('[防录屏] ' + msg),
});

// 手机在控制这台电脑时（看画面，或者列会话、打开会话这些操作之后 3 分钟内，docs/11 第 4.2 节）不让显示器休眠：
// 锁屏或息屏后既采集不到画面也注入不了输入，息屏时 Claude 的窗口也不刷新画面。
// 防休眠只能拦着不关，显示器已经关着时叫不醒，所以开始时先动一下鼠标把它叫醒
let blockerId = null;
function updateKeepAwake() {
  const want = trayState.viewers > 0 || controlSession.isActive();
  if (want && blockerId === null) {
    lastInjectAt = Date.now(); // 唤醒屏幕时动的那一下鼠标是被控端自己的
    native.wakeDisplay();
    blockerId = powerSaveBlocker.start('prevent-display-sleep');
  } else if (!want && blockerId !== null) {
    powerSaveBlocker.stop(blockerId);
    blockerId = null;
  }
}

/** 手机是不是在控制这台电脑：防息屏、虚拟屏跟着它开关 */
const controlSession = createControlSession({
  onChange: (active) => {
    console.log(active ? '[控制] 手机开始控制这台电脑' : '[控制] 控制结束');
    updateKeepAwake();
    virtualDisplay.setActive(active);
    // 隐私屏开着时控制结束了也一直盖着、不锁屏（0.9.33 起，docs/11 第 4.4 节），这里不碰它
    if (!active && updater) updater.maybeInstall();
  },
});

// 页面从信令消息里看出来的控制端操作、结束控制（docs/11 第 4.2 节）
ipcMain.on('rc:control', (e, viewerId, kind) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string' || !viewerId || viewerId.length > 64) return;
  if (kind === 'activity') controlSession.activity(viewerId);
  else if (kind === 'release') controlSession.release(viewerId);
  else if (kind === 'gone') controlSession.gone(viewerId);
});

ipcMain.on('rc:active', (_e, count) => {
  trayState.viewers = Math.max(0, Number(count) || 0);
  updateTray();
  // 等没人看画面、也没在控制了再重启换新版本（isIdle 里判断）
  if (updater) updater.maybeInstall();
  controlSession.setWatching(trayState.viewers);
  updateKeepAwake();
  // 只在有人看画面的时候盯着剪贴板
  if (cfg.clipboardSync) {
    if (trayState.viewers > 0) clipWatch.start();
    else clipWatch.stop();
  }
});

// ---------------------------------------------------------------- 剪贴板回传（协议文档 4.9）

/** 电脑上新复制的文字交给页面，页面经数据通道发给正在看画面的控制端 */
const clipWatch = createClipWatch({
  seq: native.clipboardSeq,
  hasText: native.clipboardHasText,
  excluded: native.clipboardExcluded,
  locked: native.isLocked,
  readText: () => clipboard.readText(),
  emit: (msgs) => {
    if (mainWindow) mainWindow.webContents.send('rc:clipboard', msgs);
  },
  log: (msg) => console.log('[剪贴板] ' + msg),
});

// ---------------------------------------------------------------- 输入注入

/** viewerId -> 该控制端当前按住的鼠标键集合，断线时用来松开 */
const held = new Map();
const lastErrorAt = new Map();
/**
 * 所有输入事件串行执行，保证顺序（inputqueue.js）。同一个控制端、同一个目标在队尾连着的移动指针只留最后一条：
 * 前面的事件卡一下（切前台、粘贴图片）时，积压的移动不用一条条补完（docs/05 的 2.71）
 */
const inputQueue = createInputQueue();

/**
 * 经解锁服务（SYSTEM 身份）往管理员权限的窗口注入键鼠的通道（elevatedinput.js，docs/06"替被控端操作管理员窗口"）。
 * 管理员在这台电脑上打开了开关才连得上；连不上时 ready() 是 false，照没有这条通道时那样处理。
 * unlockPipe 在后面才建，这里到用的时候再取；Mac 上的替身没有 stream，一直连不上
 */
const elevatedInput = createElevatedInput({
  pipe: {
    stream: (line, timeoutMs) =>
      typeof unlockPipe.stream === 'function' ? unlockPipe.stream(line, timeoutMs) : Promise.resolve({ error: 'not-found' }),
  },
  log: (msg) => console.log('[管理员窗口] ' + msg),
});

/**
 * 以管理员身份运行的窗口（任务管理器等）在前台时，系统把被控端注入的键鼠全部丢掉（docs/02 坑 13）。
 * 判断它、让资源管理器把它挪开，都在这里（elevated.js）。这是 Windows 的权限隔离，macOS 上没有这回事，
 * 平台层也不给这几个函数：用 NO_ELEVATED，什么都不拦
 */
const elevated =
  typeof native.isAboveUs === 'function'
    ? createElevatedFront({
        win: {
          foreground: native.foreground,
          isAbove: native.isAboveUs,
          rootAt: native.rootWindowAt,
          shownWindows: native.shownTopWindows,
          isIconic: native.isIconic,
          restore: native.restoreNoActivate,
          showDesktop: native.showDesktop,
          title: native.windowTitle,
          exeName: native.windowExeName,
        },
        sleep,
        hold: (ms) => {
          if (tiler) tiler.hold(ms);
        },
        log: (msg) => console.log('[管理员窗口] ' + msg),
        service: elevatedInput,
      })
    : NO_ELEVATED;

/**
 * 注入一批键鼠。平常直接 SendInput；前台或者落点（pt，鼠标事件才有）是管理员权限的窗口、解锁服务那条通道又连着时，
 * 经它注入（普通权限注入的这时会被系统丢掉）。通道由 elevated.beforePointer、beforeKeys 在按下、滚动、按键之前接好，
 * 这里不等它：没连着就照常 SendInput。
 * hwnd：打字、粘贴是给哪个窗口的（调用方刚核对过它在前台）。给了就只在它自己是管理员窗口时才经服务：
 * 看单个会话窗口时目标是 Claude 窗口，这些输入永远不走服务（前台校验和原来一样，不因为多了这条通道放松）
 */
function inject(inputs, pt, hwnd) {
  lastInjectAt = Date.now();
  if (elevatedInput.isOpen() && elevated.needsService(pt, hwnd) && elevatedInput.send(inputs)) return inputs.length;
  return native.sendInputs(inputs);
}

/** 切不到前台时，分清是电脑锁屏了、管理员窗口挡着，还是别的原因 */
function frontFailure() {
  if (lock.lockedNow()) return 'locked';
  if (elevated.front()) return 'elevated';
  // 多半是系统的确认框（防火墙那种）挡着：它在的话马上提醒手机，不等那几秒（popups/index.js 的 poke）
  popupWatch.poke();
  return 'front-failed';
}

function reportError(viewerId, code) {
  if (code === 'front-failed') code = frontFailure();
  const now = Date.now();
  const key = viewerId + ':' + code;
  if (now - (lastErrorAt.get(key) || 0) < 1500) return;
  lastErrorAt.set(key, now);
  if (mainWindow) mainWindow.webContents.send('rc:input-error', viewerId, code);
}

/** 确保目标窗口在前台；切换后稍等片刻让系统完成激活 */
async function ensureFront(hwnd) {
  if (native.isFront(hwnd)) return true;
  // 这是为远程输入切的前台，不要触发平铺的"把所有会话窗口提到最前"
  if (tiler) tiler.ignoreActivation();
  // 切前台时可能按一下 Alt：也算被控端自己注入的（弹窗提醒据此分辨"电脑前有没有人"）
  lastInjectAt = Date.now();
  if (!native.bringToFront(hwnd)) {
    lastInjectAt = Date.now();
    // 管理员窗口在前台时系统不让切（注入的 Alt 也被丢掉）：先让资源管理器把它挪开，再切一次
    if (!elevated.front() || !(await elevated.clear('手机要操作会话窗口'))) return false;
    if (tiler) tiler.ignoreActivation();
    if (!native.bringToFront(hwnd)) return false;
  }
  lastInjectAt = Date.now();
  await sleep(60);
  // macOS 切前台是异步的（native.FRONT_WAIT_MS），再等一会儿；Windows 上没有这一项，和以前一样只看这一次
  const deadline = Date.now() + (native.FRONT_WAIT_MS || 0);
  for (;;) {
    if (native.isFront(hwnd)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(30);
  }
}

/**
 * 看单个会话窗口时鼠标的落点：换成屏幕坐标，核对那一点最上层就是目标窗口（hitpoint.js）。目标在前台却被普通窗口
 * 盖着时先把它提到最上面再核对；核对不过照样不注入
 */
const hitPoint = createHitPoint({ native, sleep, log: (msg) => console.log('[输入] ' + msg) });

/**
 * 触摸滚动（协议文档 4.11，touchpan.js）：手机上的拖动变成一根注入的手指在会话窗口上拖。
 * 配置关了、平台没有触摸注入（Mac）、系统初始化不了时是 null：告诉控制端不支持（input-caps 的 pan 为假），控制端照旧发滚轮
 */
const touchPan = (() => {
  if (!cfg.touchPan || typeof native.touchAvailable !== 'function') return null;
  if (!native.touchAvailable()) {
    console.warn('[输入] 这台电脑上注入不了触摸，手机上拖动照旧用滚轮');
    return null;
  }
  return createTouchPan({
    inject: native.touchInput,
    screen: native.virtualScreen,
    highRes: native.highResTimer,
    onInject: () => {
      lastInjectAt = Date.now();
    },
    log: (msg) => console.log('[输入] ' + msg),
  });
})();

/**
 * 触摸滚动开始（ps）：和按下鼠标一样切前台、核对按下的位置，再放下触点开始回放。id 是收到 ps 时 touchPan.begin 给的编号，
 * 这期间到的 pm、pe 已经接在它后面了；没能放下就丢掉这次拖动
 */
async function startPan(viewerId, hwnd, ev, id) {
  const fail = (code) => {
    touchPan.drop(id);
    if (code) reportError(viewerId, code);
  };
  if (desktop.parseScreenTarget(hwnd)) return fail(null); // 看整块屏时控制端不该发，忽略
  hwnd = Number(hwnd);
  if (!allowedWindow(hwnd)) return fail('window-gone');
  if (!(await ensureFront(hwnd))) return fail('front-failed');
  const hit = await hitPoint.resolve(hwnd, ev.x0, ev.y0);
  if (hit.error) return fail(hit.error);
  const bounds = native.frameBounds(hwnd);
  if (!bounds) return fail('window-gone');
  // 注入失败多半是锁屏了，或者管理员窗口突然到了前台：frontFailure 会分清
  if (touchPan.activate(id, { downPt: hit.pt, bounds, dpi: native.windowDpi(hwnd) }) === 'failed') {
    reportError(viewerId, 'front-failed');
  }
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

async function handleInput(viewerId, hwnd, ev, binding) {
  if (!ev || typeof ev !== 'object' || typeof ev.t !== 'string') return;
  // 这个控制端的触摸拖动还没结束（回放还差一点、不甩的抬手在原地停着）：等手指抬起再执行，最多等 300 毫秒
  if (touchPan) await touchPan.settled(viewerId);
  const screenNo = desktop.parseScreenTarget(hwnd);
  if (screenNo) {
    lastScreenInputAt = Date.now();
    return handleScreenInput(viewerId, screenNo, ev);
  }
  hwnd = Number(hwnd);
  if (!allowedWindow(hwnd)) {
    reportError(viewerId, 'window-gone');
    return;
  }

  switch (ev.t) {
    case 'm': {
      // 只移动指针不抢前台：目标不在前台、或落点被别的窗口挡住时直接忽略
      if (!isFiniteNum(ev.x) || !isFiniteNum(ev.y) || !native.isFront(hwnd)) return;
      const pt = native.toScreen(hwnd, ev.x, ev.y);
      if (pt && native.pointHitsWindow(pt, hwnd)) native.sendInputs([native.mouseInput(pt, 0, 0)]);
      return;
    }
    case 'd': {
      const b = ev.b | 0;
      if (b < 0 || b > 2 || !isFiniteNum(ev.x) || !isFiniteNum(ev.y)) return;
      if (!(await ensureFront(hwnd))) return reportError(viewerId, 'front-failed');
      // 图片预览可能隐藏聊天页头。只允许左键、触摸轻点和单独的 Esc 通过预览核对。
      if (binding && !await codex.verify(hwnd, binding, true, b === 0)) return reportError(viewerId, 'codex-changed');
      const hit = await hitPoint.resolve(hwnd, ev.x, ev.y);
      if (hit.error) return reportError(viewerId, hit.error);
      const pt = hit.pt;
      native.sendInputs([native.mouseInput(pt, 0, 0), native.mouseInput(pt, native.BUTTON_DOWN[b], 0)]);
      if (!held.has(viewerId)) held.set(viewerId, new Set());
      held.get(viewerId).add(b);
      return;
    }
    case 'u': {
      const b = ev.b | 0;
      const set = held.get(viewerId);
      if (b < 0 || b > 2 || !set || !set.has(b)) return; // 没按下过就不松开
      set.delete(b);
      const pt = isFiniteNum(ev.x) && isFiniteNum(ev.y) ? native.toScreen(hwnd, ev.x, ev.y) : null;
      if (pt && native.isFront(hwnd)) {
        const sent = native.sendInputs([native.mouseInput(pt, native.BUTTON_UP[b], 0)]);
        return b === 0 && sent === 1;
      } else {
        native.sendInputs([native.buttonOnlyInput(native.BUTTON_UP[b])]); // 窗口已不在前台：只松键，不动指针
      }
      return;
    }
    case 'w': {
      if (!isFiniteNum(ev.x) || !isFiniteNum(ev.y)) return;
      const dy = Math.max(-2400, Math.min(2400, Math.round(Number(ev.dy) || 0)));
      const dx = Math.max(-2400, Math.min(2400, Math.round(Number(ev.dx) || 0)));
      if (!dx && !dy) return;
      if (!(await ensureFront(hwnd))) return reportError(viewerId, 'front-failed');
      const hit = await hitPoint.resolve(hwnd, ev.x, ev.y);
      if (hit.error) return reportError(viewerId, hit.error);
      const pt = hit.pt;
      const inputs = [native.mouseInput(pt, 0, 0)];
      if (dy) inputs.push(native.mouseInput(pt, native.MOUSEEVENTF_WHEEL, dy));
      if (dx) inputs.push(native.mouseInput(pt, native.MOUSEEVENTF_HWHEEL, dx));
      native.sendInputs(inputs);
      return;
    }
    case 'k': {
      if (platform.name === 'win32' && fontKey(ev)) {
        if (!(await codexFont.press(viewerId, hwnd, ev.k))) reportError(viewerId, 'front-failed');
        return;
      }
      const vk = native.keyToVk(ev.k);
      if (!vk) return;
      if (!(await ensureFront(hwnd))) return reportError(viewerId, 'front-failed');
      const escape = ev.k === 'Escape' && (ev.m === undefined || ev.m === 0);
      if (binding && !await codex.verify(hwnd, binding, true, escape)) return reportError(viewerId, 'codex-changed');
      const keys = native.tapInputs(vk, (ev.m | 0) & 15);
      const sent = native.sendInputs(keys);
      await settleKeyboard(hwnd);
      return ev.k === 'Enter' && !(ev.m & native.MOD_SHIFT) && sent === keys.length;
    }
    case 't': {
      if (typeof ev.s !== 'string' || !ev.s) return;
      const text = ev.s.slice(0, MAX_TEXT).replace(/\r\n?/g, '\n');
      if (!(await ensureFront(hwnd))) return reportError(viewerId, 'front-failed');
      if (binding && !await codex.verify(hwnd, binding)) return reportError(viewerId, 'codex-changed');
      if (text.includes('\n') || text.length > TYPE_LIMIT) {
        if (await pasteText(hwnd, text, binding) === false) return reportError(viewerId, 'codex-changed');
      } else {
        if (await typeText(hwnd, text, binding) === false) return reportError(viewerId, 'codex-changed');
      }
      return;
    }
    case 'pt': {
      // 触摸轻点（协议文档 4.11）：Claude 还在惯性滚时让它停下；鼠标点击停不下触摸惯性
      if (!touchPan || !isFiniteNum(ev.x) || !isFiniteNum(ev.y)) return;
      if (!(await ensureFront(hwnd))) return reportError(viewerId, 'front-failed');
      if (binding && !await codex.verify(hwnd, binding, true, true)) return reportError(viewerId, 'codex-changed');
      const hit = await hitPoint.resolve(hwnd, ev.x, ev.y);
      if (hit.error) return reportError(viewerId, hit.error);
      if (!(await touchPan.tap(hit.pt))) return reportError(viewerId, 'front-failed');
      return true;
    }
    default:
  }
}

/**
 * 看整个桌面时的输入（协议文档 2.11）：坐标是整块屏里的位置，点到哪个窗口就是哪个；
 * 不切前台、不做命中测试，按键和文字交给电脑上当前的前台窗口。
 * 被控端没有管理员权限，它注入的键鼠进不了以管理员身份运行的窗口（任务管理器、安装程序），这种窗口在前台时
 * 连点别的窗口也被系统丢掉（docs/02 坑 13）。管理员打开了"操作管理员窗口"时，这些输入经解锁服务注入（inject），
 * 和操作普通窗口一样；没打开时，点、滚到它身上和它在前台时按键打字回 'elevated'，点、滚别的窗口时先让资源管理器
 * 把它最小化再注入（elevated.js）。UAC 确认框在安全桌面上，画面都看不到
 */
async function handleScreenInput(viewerId, n, ev) {
  if (!cfg.desktop) return reportError(viewerId, 'window-gone');
  const rect = screenRect(n);
  if (!rect) return reportError(viewerId, 'window-gone');
  const at = () => (isFiniteNum(ev.x) && isFiniteNum(ev.y) ? desktop.toScreenPoint(rect, ev.x, ev.y) : null);
  switch (ev.t) {
    case 'm': {
      const pt = at();
      if (pt) inject([native.mouseInput(pt, 0, 0)], pt);
      return;
    }
    case 'd': {
      const b = ev.b | 0;
      const pt = at();
      if (b < 0 || b > 2 || !pt) return;
      if (lock.lockedNow()) return reportError(viewerId, 'locked');
      const blocked = await elevated.beforePointer(pt, '手机在桌面上点了别的窗口');
      if (blocked) return reportError(viewerId, blocked);
      // 和电脑前的人点一下一样：点到 Claude 窗口时平铺照常把会话窗口提到最前（不像看单个窗口时那样压住）
      inject([native.mouseInput(pt, 0, 0), native.mouseInput(pt, native.BUTTON_DOWN[b], 0)], pt);
      if (!held.has(viewerId)) held.set(viewerId, new Set());
      held.get(viewerId).add(b);
      return;
    }
    case 'u': {
      const b = ev.b | 0;
      const set = held.get(viewerId);
      if (b < 0 || b > 2 || !set || !set.has(b)) return;
      set.delete(b);
      const pt = at();
      inject([pt ? native.mouseInput(pt, native.BUTTON_UP[b], 0) : native.buttonOnlyInput(native.BUTTON_UP[b])], pt);
      return;
    }
    case 'w': {
      const pt = at();
      const dy = Math.max(-2400, Math.min(2400, Math.round(Number(ev.dy) || 0)));
      const dx = Math.max(-2400, Math.min(2400, Math.round(Number(ev.dx) || 0)));
      if (!pt || (!dx && !dy)) return;
      const blocked = await elevated.beforePointer(pt, '手机在桌面上滚动别的窗口');
      if (blocked) return reportError(viewerId, blocked);
      const inputs = [native.mouseInput(pt, 0, 0)];
      if (dy) inputs.push(native.mouseInput(pt, native.MOUSEEVENTF_WHEEL, dy));
      if (dx) inputs.push(native.mouseInput(pt, native.MOUSEEVENTF_HWHEEL, dx));
      inject(inputs, pt);
      return;
    }
    case 'k': {
      const vk = native.keyToVk(ev.k);
      if (!vk) return;
      if (lock.lockedNow()) return reportError(viewerId, 'locked');
      const blocked = await elevated.beforeKeys();
      if (blocked) return reportError(viewerId, blocked);
      inject(native.tapInputs(vk, (ev.m | 0) & 15));
      const fg = native.foreground();
      if (fg) await settleKeyboard(fg);
      return;
    }
    case 't': {
      if (typeof ev.s !== 'string' || !ev.s) return;
      if (lock.lockedNow()) return reportError(viewerId, 'locked');
      const blocked = await elevated.beforeKeys();
      if (blocked) return reportError(viewerId, blocked);
      const text = ev.s.slice(0, MAX_TEXT).replace(/\r\n?/g, '\n');
      const fg = native.foreground();
      if (!fg) return;
      if (text.includes('\n') || text.length > TYPE_LIMIT) await pasteText(fg, text);
      else await typeText(fg, text);
      return;
    }
    default:
  }
}

const TYPE_LIMIT = 40; // 超过这个长度的文字改用粘贴，逐字注入太慢
const FIRST_KEY_SETTLE_MS = 150;
const CHAR_GAP_MS = 8;

/** 已经收到过我们键盘输入的窗口 */
const warmed = new Set();

/**
 * 窗口第一次收到键盘输入时，系统要为它初始化输入法，这期间处理按键很慢。
 * 按 Unicode 注入的字符共用一份"当前字符"状态，后面的字符若在前一个被处理前到达，
 * 就会把前一个覆盖掉（实测：首字变成了后面的某个字符）。所以首次按键之后要等它就绪。
 */
async function settleKeyboard(hwnd) {
  if (warmed.has(hwnd)) return;
  warmed.add(hwnd);
  if (warmed.size > 256) warmed.clear();
  await sleep(FIRST_KEY_SETTLE_MS);
}

/** 逐字注入短文字：每个字符单独发送并留出间隔，避免上面说的字符互相覆盖 */
async function typeText(hwnd, text, binding) {
  let checked = Date.now();
  for (const ch of text) {
    // for...of 按码点遍历，表情这类代理对不会被拆开
    if (binding && (codex.navigating() || Date.now() - checked >= 120)) {
      if (!await codex.verify(hwnd, binding)) return false;
      checked = Date.now();
    }
    if (!native.isFront(hwnd)) return;
    inject(native.textInputs(ch), null, hwnd);
    if (warmed.has(hwnd)) await sleep(CHAR_GAP_MS);
    else await settleKeyboard(hwnd);
  }
}

/**
 * 多行或较长的文字走"写剪贴板 + Ctrl+V"，一次粘贴内容完整，也不会因为换行被当成回车而提前发送。
 * 剪贴板不恢复原内容：恢复得早了会把旧内容粘进去，比覆盖剪贴板更糟。
 */
async function pasteText(hwnd, text, binding) {
  // Windows 剪贴板里的换行约定是 CRLF，macOS 是 LF（platform.pasteNewline）。用 ownWrite 包着：这是控制端刚发来的文字，不要再当成电脑上的复制发回去
  await clipWatch.ownWrite(() => clipboard.writeText(text.replace(/\n/g, platform.pasteNewline)), text);
  await sleep(30);
  if (binding && !await codex.verify(hwnd, binding)) return false;
  if (!native.isFront(hwnd)) return;
  inject(native.tapInputs(native.keyToVk('v'), native.MOD_CTRL), null, hwnd);
  await settleKeyboard(hwnd);
  await sleep(120); // 等目标读完剪贴板，再处理后面的按键（比如紧跟着的回车）
}

/**
 * 粘贴图片、文件路径时要按 Ctrl+V 的窗口：看的是会话窗口就是它（之后先切到前台）；
 * 看的是整块屏（协议文档 2.11）就是电脑上当前的前台窗口。返回窗口句柄，或错误码
 */
async function pasteTarget(target) {
  if (desktop.parseScreenTarget(target)) {
    if (!cfg.desktop) return 'window-gone';
    lastScreenInputAt = Date.now();
    const fg = native.foreground();
    if (!fg) return frontFailure();
    // 管理员窗口在前台时 Ctrl+V 进不去，除非有解锁服务那条通道
    return (await elevated.beforeKeys()) || fg;
  }
  const hwnd = Number(target);
  if (!allowedWindow(hwnd)) return 'window-gone';
  return hwnd;
}

const IMAGE_MAX = 10 * 1024 * 1024;
/** 粘贴图片后多等一会儿：目标要从剪贴板读出整张图，比读文字慢 */
const IMAGE_SETTLE_MS = 400;

/**
 * 把控制端发来的图片写进剪贴板，再给目标窗口按 Ctrl+V（协议文档 4.5）。
 * 返回错误码，成功时返回 null。和其它输入一样排在 inputQueue 里串行执行。
 */
async function pasteImage(target, bytes, binding) {
  const hwnd = await pasteTarget(target);
  if (typeof hwnd === 'string') return hwnd;
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) return 'image-bad';
  if (bytes.byteLength > IMAGE_MAX) return 'image-too-large';
  const img = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  if (img.isEmpty()) return 'image-bad';
  // Electron 45 的剪贴板接口照着网页的 Clipboard API 做，图片只收 PNG：JPEG 在这里解码后转一次
  const png = img.toPNG();
  if (!(await ensureFront(hwnd))) return frontFailure();
  if (binding && !await codex.verify(hwnd, binding)) return 'codex-changed';
  // 和粘贴文字一样，不恢复剪贴板原来的内容
  await clipWatch.ownWrite(() => clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]));
  await sleep(30);
  if (binding && !await codex.verify(hwnd, binding)) return 'codex-changed';
  if (!native.isFront(hwnd)) return frontFailure();
  inject(native.tapInputs(native.keyToVk('v'), native.MOD_CTRL), null, hwnd);
  await settleKeyboard(hwnd);
  await sleep(IMAGE_SETTLE_MS);
  const { width, height } = img.getSize();
  console.log(`已粘贴图片 ${width}x${height}，${Math.round(bytes.byteLength / 1024)} KB`);
  return null;
}

function releaseHeld(viewerId) {
  const set = held.get(viewerId);
  if (set && set.size) {
    inject([...set].map((b) => native.buttonOnlyInput(native.BUTTON_UP[b])));
  }
  held.delete(viewerId);
}

function isOwnSender(e) {
  return !!mainWindow && e.sender === mainWindow.webContents;
}

// 聚焦不会占用输入队列，只有同一窗口紧跟着的打字、粘贴需要等待。
function queueInput(focusing, run, options) {
  return inputQueue.push(focusing ? () => focusing.then(run) : run, options);
}

ipcMain.on('rc:input', (e, viewerId, hwnd, ev, binding) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return;
  const t = ev && typeof ev === 'object' ? ev.t : null;
  // 刚点开就打字时让首个按键跟在聚焦之后。主动点击或滚动则立即中止聚焦。
  const focusing = composerFocus.beforeInput(viewerId, hwnd, t);
  // 触摸拖动的 pm、pe 不排队，马上接到轨迹后面：回放按它们在手机上的时间和到达的早晚走（touchpan.js）
  if (t === 'pm' || t === 'pe') {
    if (touchPan) touchPan.sample(viewerId, ev);
    return;
  }
  if (t === 'ps') {
    // 马上记下，这样放下触点之前到的 pm、pe 也接得上；切前台、放下触点和别的输入一样排队
    const id = touchPan ? touchPan.begin(viewerId, ev) : 0;
    if (!id) return;
    inputQueue.push(() => startPan(viewerId, hwnd, ev, id)).catch((err) => console.error('注入触摸失败:', err));
    return;
  }
  // 移动指针带合并键：同一个控制端、同一个目标在队尾连着的只留最后一条（inputqueue.js）
  const coalesce = t === 'm' ? `m\n${viewerId}\n${String(hwnd)}` : undefined;
  const draft = codexFollow.input(viewerId, hwnd);
  queueInput(focusing, async () => {
    const sent = await handleInput(viewerId, hwnd, ev, binding ?? draft?.binding);
    // 只观察已送出的回车、点击和轻点。等待会话落库或新窗口加载不能阻塞其他键鼠事件。
    if (draft && sent === true) void codexFollow.sent(draft);
  }, { coalesce }).catch((err) => console.error('注入输入失败:', err));
});

// 画面日志（协议文档 4.12）：页面拼好的一行，写进 logs\stream.log
ipcMain.on('rc:stream-log', (e, line) => {
  if (!isOwnSender(e) || typeof line !== 'string' || !line) return;
  // eslint-disable-next-line no-control-regex
  streamLogFile.write('INFO', line.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, STREAM_LOG_MAX));
});

ipcMain.handle('rc:paste-image', (e, viewerId, hwnd, bytes, binding) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return 'image-bad';
  // 同步排进队列：页面先调这里、再交存下的输入，顺序就和控制端发送的顺序一致
  const focusing = composerFocus.beforeInput(viewerId, hwnd, 't');
  const draft = codexFollow.input(viewerId, hwnd);
  return queueInput(focusing, () => pasteImage(hwnd, bytes, binding ?? draft?.binding)).catch((err) => {
    console.error('粘贴图片失败:', err);
    return 'image-bad';
  });
});

// ---------------------------------------------------------------- 接收文件（协议文档 4.8）

const fileReceiver = new files.FileReceiver({ dir: cfg.fileDir });

/**
 * 把收下的文件的完整路径写进剪贴板，给目标窗口按 Ctrl+V，Claude 就能按路径去读。
 * 返回错误码，成功时返回 null。和其它输入一样排在 inputQueue 里串行执行。
 */
async function pasteFilePath(target, filePath, binding) {
  if (target === null) return 'codex-changed';
  const hwnd = await pasteTarget(target);
  if (typeof hwnd === 'string') return hwnd;
  if (!(await ensureFront(hwnd))) return frontFailure();
  if (binding && !await codex.verify(hwnd, binding)) return 'codex-changed';
  try {
    // 和粘贴文字一样，不恢复剪贴板原来的内容
    const pathText = files.pasteTextFor(filePath);
    await clipWatch.ownWrite(() => clipboard.writeText(pathText), pathText);
  } catch {
    return frontFailure(); // 锁屏时剪贴板也写不了
  }
  await sleep(30);
  if (binding && !await codex.verify(hwnd, binding)) return 'codex-changed';
  if (!native.isFront(hwnd)) return frontFailure();
  inject(native.tapInputs(native.keyToVk('v'), native.MOD_CTRL), null, hwnd);
  await settleKeyboard(hwnd);
  await sleep(120);
  return null;
}

ipcMain.handle('rc:file-begin', (e, viewerId, id, name, size) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return 'file-bad';
  return fileReceiver.begin(viewerId, String(id), String(name == null ? '' : name), size);
});

ipcMain.on('rc:file-data', (e, viewerId, id, bytes) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string' || !(bytes instanceof Uint8Array)) return;
  fileReceiver.write(viewerId, String(id), bytes);
});

ipcMain.on('rc:file-abort', (e, viewerId) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return;
  fileReceiver.abort(viewerId);
});

/** 收完了：核对、存成正式文件，再把路径粘贴进 [hwnd]。粘贴失败时文件照样留着，回执里说明没粘贴上 */
ipcMain.handle('rc:file-end', async (e, viewerId, id, sha256, hwnd, binding) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return { code: 'file-bad' };
  const draft = codexFollow.input(viewerId, hwnd);
  const r = await fileReceiver.end(viewerId, String(id), typeof sha256 === 'string' ? sha256 : '');
  if (!r.path) return { code: r.code || 'file-failed' };
  const focusing = composerFocus.beforeInput(viewerId, hwnd, 't');
  const code = await queueInput(focusing, () => pasteFilePath(hwnd, r.path, binding ?? draft?.binding)).catch((err) => {
    console.error('粘贴文件路径失败:', err);
    return 'failed';
  });
  console.log(`收到文件 ${r.path}${code ? `，路径没能粘贴: ${code}` : '，已粘贴路径'}`);
  return { path: r.path, name: r.name, pasted: !code, code: code || undefined };
});

// ---------------------------------------------------------------- 控制端下载电脑上的文件（协议文档 4.10）

const fileSender = new downloads.FileSender({ maxBytes: cfg.downloadMax });

ipcMain.handle('rc:get-open', async (e, viewerId, id, p) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return { code: 'bad-request' };
  if (!cfg.download) return { code: platform.name === 'win32' ? 'download-off' : platform.unsupportedCode };
  const r = await fileSender.open(viewerId, String(id), typeof p === 'string' ? p : '');
  if (r.path) console.log(`控制端 ${viewerId} 下载 ${r.path}（${r.size} 字节）`);
  else if (r.code !== 'aborted') console.log(`控制端 ${viewerId} 要下载的文件打不开: ${r.code}`);
  return r.path ? { name: r.name, size: r.size, mtime: r.mtime } : r;
});

ipcMain.handle('rc:get-read', (e, viewerId, id) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return { code: 'bad-request' };
  return fileSender.read(viewerId, String(id));
});

ipcMain.on('rc:get-abort', (e, viewerId) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return;
  fileSender.abort(viewerId);
});

// ---------------------------------------------------------------- 窗口平铺（原 claude-window-tiler，协议文档 4.7）

/** 原来的 Python 版平铺工具的隐藏窗口类名；它在运行时内置平铺不启动，免得两个一起挪窗口 */
const PY_TILER_CLASS = 'ClaudeWindowTiler_main';
const PY_TILER_CHECK_MS = 30000;
let tiler = null;
let tilerBlocked = false;
let tilerHotkey = '';

/**
 * 启动内置平铺，之后每 30 秒看一次旧的 Python 版在不在：
 * 旧插件每次 Claude Code 会话启动都会把它拉起来，两个一起跑会抢着挪窗口，所以旧的在时内置的停下，旧的退出后再接手。
 */
function startTiler() {
  if (!platform.features.tiler) {
    console.log(`窗口平铺：${platform.label} 版没有`);
    return;
  }
  // 开发测试时同一台电脑上跑第二个被控端（RC_HOST_PROFILE），它不能也去排窗口
  if (process.env.RC_HOST_NO_TILER) {
    console.log('窗口平铺：设了 RC_HOST_NO_TILER，不启动');
    return;
  }
  checkTiler();
  setInterval(checkTiler, PY_TILER_CHECK_MS);
}

function checkTiler() {
  const pyRunning = native.hasWindowClass(PY_TILER_CLASS);
  if (pyRunning && !tilerBlocked) {
    console.log('窗口平铺：旧的平铺插件（Python 版）在运行，内置平铺先停下，它退出后自动接手');
    tilerBlocked = true;
    stopTiler();
  } else if (!pyRunning && !tiler) {
    tilerBlocked = false;
    createAndStartTiler();
  }
  refreshTrayMenu();
}

function registerTileHotkey() {
  if (tilerHotkey) globalShortcut.unregister(tilerHotkey);
  tilerHotkey = '';
  const accel = tiler ? tiler.hotkey : '';
  if (!accel) return;
  try {
    if (globalShortcut.register(accel, () => tiler && tiler.arrange('快捷键'))) tilerHotkey = accel;
    else console.warn(`窗口平铺：快捷键 ${accel} 被别的程序占用了`);
  } catch (err) {
    console.warn(`窗口平铺：快捷键 ${accel} 无效:`, err.message);
  }
}

function createAndStartTiler() {
  try {
    const { createTiler } = require('./tiler');
    tiler = createTiler({ log: (msg) => console.log('[平铺] ' + msg), claudeDataDirs: () => platform.claudeHomes().dataDirs,
      ...codexTiling?.hooks });
    tiler.onChange((change) => {
      if (change && change.what === 'hotkey') registerTileHotkey();
      refreshTrayMenu();
      sendTileState();
    });
    // 重排完，手机新建的会话窗口被挪到宽的位置、侧边栏自己展开了的，收起来一次（sessions 的 afterArrange，docs/07）
    tiler.onArranged(() => sessions.afterArrange());
    if (cfg.codexDesktop) codexTiling?.start(tiler.logPath);
    if (!tiler.start()) throw new Error('无法监听窗口显示事件，稍后自动重试');
    registerTileHotkey();
    console.log('窗口平铺已启动，配置文件: ' + tiler.configPath);
  } catch (err) {
    console.error('窗口平铺启动失败:', err);
    tiler?.stop();
    codexTiling?.stop();
    tiler = null;
  }
  sendTileState();
}

function stopTiler() {
  if (!tiler) return;
  if (tilerHotkey) globalShortcut.unregister(tilerHotkey);
  tilerHotkey = '';
  tiler.stop();
  codexTiling?.stop();
  tiler = null;
  sendTileState();
}

function tileState() {
  return { available: !!tiler, paused: !!(tiler && tiler.paused), hideMain: !!(tiler && tiler.hideMainWindow) };
}

function sendTileState() {
  if (mainWindow) mainWindow.webContents.send('rc:tile-state', tileState());
}

ipcMain.handle('rc:tile-state', () => tileState());

ipcMain.handle('rc:tile', (e, op) => {
  if (!isOwnSender(e)) return false;
  if (!platform.features.tiler) return platform.unsupportedCode;
  if (!tiler) return false;
  if (op === 'arrange') tiler.arrange('控制端');
  else if (op === 'raise') tiler.raiseAll();
  else if (op === 'pause') tiler.setPaused(true);
  else if (op === 'resume') tiler.setPaused(false);
  else return false;
  return true;
});

/** 被控端窗口里的"自动隐藏主窗口"开关，返回改完的状态。改成了会另外推一次 rc:tile-state（onChange） */
ipcMain.handle('rc:hide-main-set', (e, on) => {
  if (!isOwnSender(e) || typeof on !== 'boolean' || !tiler) return null;
  return { ok: tiler.setHideMainWindow(on), ...tileState() };
});

// ---------------------------------------------------------------- 自动升级、开机自启（说明见 docs/08）

/** @type {ReturnType<typeof import('./updater').createUpdater> | null} */
let updater = null;

function createUpdater() {
  updater = require('./updater').createUpdater({
    app,
    log: (msg) => console.log('[升级] ' + msg),
    getFeed: () => (account && account.state ? { url: `${account.httpBase}/download/host`, token: account.state.token } : null),
    // 有人看画面、或者手机正在控制（列会话、打开会话……）时不重启换新版本
    isIdle: () => trayState.viewers === 0 && !controlSession.isActive(),
    // Mac 版第一版不自动升级（docs/12）：和开发版一样状态是 dev
    enabled: platform.features.autoUpdate,
  });
  updater.onChange((state) => {
    refreshTrayMenu();
    if (mainWindow) mainWindow.webContents.send('rc:update-state', state);
  });
}

function updateMenuItems() {
  if (!updater) return [];
  const s = updater.state;
  const autoStart = {
    label: '开机自动启动',
    type: 'checkbox',
    checked: app.getLoginItemSettings().openAtLogin,
    click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
  };
  if (s.status === 'dev') {
    // 开发版什么都不显示。装好的 Mac 版不自动升级（状态也是 dev，docs/12），只显示版本和开机自启
    return app.isPackaged ? [{ label: `版本 ${s.version}（不自动升级）`, enabled: false }, autoStart, { type: 'separator' }] : [];
  }
  const text = {
    idle: `版本 ${s.version}`,
    checking: `版本 ${s.version}，正在检查更新…`,
    latest: `版本 ${s.version}，已是最新`,
    downloading: `正在下载新版本 ${s.newVersion}（${s.percent}%）`,
    ready: `新版本 ${s.newVersion} 已下载，没人看画面时自动升级`,
    installing: `正在升级到 ${s.newVersion}…`,
    error: `版本 ${s.version}，检查更新失败`,
  }[s.status];
  const items = [{ label: text, enabled: false }];
  if (s.status === 'ready') items.push({ label: `立即升级到 ${s.newVersion}`, click: () => updater.install() });
  else items.push({ label: '检查更新', enabled: s.status !== 'checking' && s.status !== 'downloading', click: () => updater.check() });
  items.push(autoStart);
  items.push({ type: 'separator' });
  return items;
}

/** 装好的正式版第一次运行时打开开机自启（之后以托盘菜单里的勾选为准） */
function setupAutoStart() {
  if (!app.isPackaged || process.env.RC_HOST_PROFILE) return;
  const marker = path.join(app.getPath('userData'), 'autostart-initialized');
  if (fs.existsSync(marker)) return;
  app.setLoginItemSettings({ openAtLogin: true });
  fs.writeFileSync(marker, new Date().toISOString() + '\n');
  console.log('已设置开机自动启动');
}

ipcMain.handle('rc:update-state', () => (updater ? updater.state : null));

/** 控制端要电脑检查更新或马上升级（协议文档 2.6） */
ipcMain.handle('rc:update', (e, op) => {
  if (!isOwnSender(e) || !updater) return null;
  if (op === 'check') updater.check();
  else if (op === 'install') updater.install();
  return updater.state;
});

// ---------------------------------------------------------------- 浏览、打开、新建 Claude 会话（协议文档 2.5，说明见 docs/07）

const sessions = require('./sessions').createSessions({
  log: (msg) => console.log('[会话] ' + msg),
  win32: native,
  targets: cfg.targets,
  openUrl: (url) => shell.openExternal(url),
  idleSeconds: () => powerMonitor.getSystemIdleTime(),
  // 点 Claude 界面：Windows 上 sessions 自己跑 claude-ui.ps1（这里给的是 undefined）；macOS 上是 sessions/mac-ui.js（docs/12 第 4 节）
  runUi: platform.createSessionUi({ log: (msg) => console.log('[会话] ' + msg) }),
  findDataDir: () => require('./sessions/catalog').findDataDir(process.env, process.platform, platform.claudeHomes().dataDirs),
});

/**
 * 新建环境（浏览电脑上的文件夹、在 Claude 里新建本地环境）在 Mac 版第一版没做（docs/12）：
 * 这三条命令回 mac-unsupported。Windows 上照旧
 */
const newEnvSupported = platform.name === 'win32';

/** 打开、新建会话时会切换 Claude 的窗口，别让平铺当成用户在切换、把所有会话窗口翻到最前 */
function quietTiler() {
  if (tiler) tiler.ignoreActivation(15000);
}

/** 手机打开、新建的会话窗口调成竖的（Mac 版，platform/darwin/phonewindow.js）。调不成不影响打开，只记一行 */
async function fitForPhone(r, created = !!(r && r.created)) {
  if (!r || !r.ok || !cfg.phoneWindow || !platform.fitPhoneWindow) return r;
  try {
    const got = await platform.fitPhoneWindow(r.hwnd, cfg.phoneWindow, created);
    if (got) console.log(`[会话] 窗口（${r.hwnd}）调成了 ${got.width}×${got.height}，方便手机上看`);
  } catch (err) {
    console.error(`[会话] 窗口（${r.hwnd}）没调成竖的: ${err.message}`);
  }
  return r;
}

/** 托管的会话（docs/09 第 12 节）：开关记在用户资料目录里，被控端重启也在 */
const managed = require('./managed').createManaged({
  file: path.join(app.getPath('userData'), 'managed.json'),
  log: (msg) => console.log('[托管] ' + msg),
  lineageForCli: (cli) => sessions.lineageForCli(cli),
  lineageOf: (id) => sessions.lineageOf(id),
});

ipcMain.handle('rc:sessions', async (e) => {
  if (!isOwnSender(e)) return null;
  if (codexTitles && codexOnline()) await codexTitles.refresh(codex.windows());
  return codex.list(sessions.list((lineage) => managed.ownerOf(lineage)), codexTitles?.openIds());
});

/** 手机打开、关掉一个会话的托管（协议文档 2.9 的 managed）：回 true，或者没成时的错误码 */
ipcMain.handle('rc:managed-set', (e, id, on) => {
  if (!isOwnSender(e) || typeof id !== 'string' || typeof on !== 'boolean') return 'failed';
  const lineage = sessions.lineageOf(id);
  if (!lineage.length) return 'not-found';
  if (!managed.set(lineage, on)) return 'failed';
  approvals.refresh(); // 正等着的提问马上带上（去掉）自动处理的时间
  return true;
});

// 电脑锁着、记着解锁密码时先解开再打开、新建（unlockForOpen）；解不开回 locked，和以前一样
ipcMain.handle('rc:open-session', async (e, id) => {
  if (!isOwnSender(e)) return { ok: false, code: 'failed' };
  composerFocus.cancel();
  if (!(await unlockForOpen('打开会话'))) return { ok: false, code: 'locked' };
  quietTiler();
  if (isCodexId(id)) return codexFollow.navigate(id, false);
  return fitForPhone(await sessions.open(id));
});

ipcMain.handle('rc:new-session', async (e, envId) => {
  if (!isOwnSender(e)) return { ok: false, code: 'failed' };
  composerFocus.cancel();
  if (!(await unlockForOpen('新建会话'))) return { ok: false, code: 'locked' };
  quietTiler();
  if (isCodexId(envId)) return codexFollow.navigate(envId, true);
  return fitForPhone(await sessions.create(envId), true);
});

// 新建环境（协议文档 2.9 的 list-dirs、mkdir、new-env，docs/07 第 9 节）
ipcMain.handle('rc:list-dirs', async (e, p, opts) => {
  if (!isOwnSender(e)) return { ok: false, code: 'failed' };
  if (!newEnvSupported) return { ok: false, code: platform.unsupportedCode };
  // 连文件一起列是给下载用的（协议文档 4.10）：电脑上关了下载就不列文件
  const withFiles = !!(opts && opts.files === true);
  if (withFiles && !cfg.download) return { ok: false, code: 'download-off' };
  const r = await sessions.dirs.list(typeof p === 'string' ? p : '', withFiles ? { files: true } : undefined);
  // 下载的上限一起告诉控制端（0.9.54 起，协议文档 2.9）：它没连着画面时收不到 file-caps，靠这个标出太大的文件；
  // 有这个字段也说明这台电脑认文件连接（host-cmd 的 file-link）
  return withFiles && r && r.ok ? { ...r, get: cfg.downloadMax } : r;
});

ipcMain.handle('rc:make-dir', (e, parent, name) => {
  if (!isOwnSender(e)) return { ok: false, code: 'failed' };
  if (!newEnvSupported) return { ok: false, code: platform.unsupportedCode };
  return sessions.dirs.mkdir(parent, name);
});

ipcMain.handle('rc:new-env', async (e, folder, name, trust) => {
  if (!isOwnSender(e)) return { ok: false, code: 'failed' };
  if (!newEnvSupported) return { ok: false, code: platform.unsupportedCode };
  if (!(await unlockForOpen('新建环境'))) return { ok: false, code: 'locked' };
  quietTiler();
  return sessions.createEnv(folder, name, trust === true);
});

/** 控制端要关掉一个会话窗口（协议文档 2.8）。会话本身不删，在后台照常跑 */
ipcMain.handle('rc:close-window', async (e, hwnd, title) => {
  if (!isOwnSender(e)) return { ok: false, code: 'failed' };
  hwnd = Number(hwnd);
  if (Number.isSafeInteger(hwnd) && hwnd > 0 && native.isCodexWindow(hwnd)) return codex.closeWindow(hwnd, title);
  return sessions.closeWindow(hwnd, typeof title === 'string' ? title : null);
});

// ---------------------------------------------------------------- 手机审批（协议文档 2.7，说明见 docs/09）

const sideCardsLib = require('./sidecards');
/** 读不读桌面端的日志（确认框、"建议的任务"卡片）。另起的第二个被控端不读，免得同一个框提醒两遍 */
const watchesDialogs = cfg.dialogNotice && (!process.env.RC_HOST_PROFILE || !!process.env.RC_DIALOG_WATCH);
const watchesSideCards = watchesDialogs && platform.features.sideCards;
/** 这条审批允许以后，被控端要接着替用户按"建议的任务"卡片的"开始会话"（docs/09 第 4.1 节） */
const startsSideSession = (req) => watchesSideCards && sideCardsLib.startsOnAllow(req);

const approvals = require('./approvals').createApprovals({
  log: (msg) => console.log('[审批] ' + msg),
  titleFor: (sid, provider) => provider === 'codex' ? codex.titleFor(sid) : sessions.titleForCli(sid),
  describe: (req) => (startsSideSession(req) ? 'Claude 建议新开一个会话去做这件事。允许后会直接启动这个子会话，不用再到电脑上点卡片。' : ''),
  onAllowed: (req) => {
    if (startsSideSession(req)) sideCards.allowed({ cli: req.sessionId, title: sideCardsLib.paramOf(req, 'title') });
  },
  managedSince: (cli) => managed.sinceForCli(cli),
});

/** Claude 提议的子会话："建议的任务"卡片出来以后替用户按，或者提醒手机来选 */
const sideCards = sideCardsLib.createSideCards({
  log: (msg) => console.log('[卡片] ' + msg),
  read: (session, id) => sessions.proposal(session, id),
  press: ({ session, choice, title }) => {
    quietTiler();
    return sessions.answerCard(session, choice, title);
  },
  notify: (key, n) => approvals.notify(key, n),
  clearNotice: (key) => approvals.clearNotice(key),
});

const codexInstaller = require('./approvals/codex-install').createInstaller({ dir: approvals.dir });
const codexReminders = require('./approvals/codex-reminders').createReminders({
  approvals,
  handoffPath: platform.name === 'win32' ? path.join(app.getPath('userData'), 'codex-reminders-update.json') : undefined,
  submit: platform.name === 'win32' ? require('./sessions/codex-question').createSubmit({
    codex, native,
    log: (msg) => console.log('[Codex 答题] ' + msg),
    enabled: () => cfg.codexDesktop && cfg.codexReminders && trayState.online,
    locked: () => lock.lockedNow(),
  }) : undefined,
  open(id) {
    if (!cfg.codexDesktop || !cfg.codexReminders || !trayState.online || lock.lockedNow()) return;
    void codex.navigate(id, false);
  },
});

// 这些开关只在本机操作，绝不由手机写入 Codex 的用户配置或代替用户信任钩子。
ipcMain.handle('rc:codex-set', (e, setting, on) => {
  if (!isOwnSender(e) || typeof on !== 'boolean') return null;
  try {
    if (setting === 'desktop') {
      serverAddress.updateConfig(CONFIG_PATH, { codexDesktop: on });
      cfg.codexDesktop = on;
      if (on && tiler) codexTiling?.start(tiler.logPath);
      if (!on) {
        composerFocus.cancel();
        codexFollow.reset();
        codexTiling?.stop();
        resetCodexWindowList();
        codexWindows?.forget();
      }
    } else if (setting === 'focus' && cfg.codexDesktop && platform.name === 'win32') {
      serverAddress.updateConfig(CONFIG_PATH, { codexFocus: on });
      cfg.codexFocus = on;
    } else if (setting === 'reminders' && cfg.codexDesktop) {
      serverAddress.updateConfig(CONFIG_PATH, { codexReminders: on });
      cfg.codexReminders = on;
    } else if (setting === 'hooks' && cfg.codexDesktop) {
      codexInstaller.set(on);
    } else return null;
    const hooks = cfg.codexDesktop ? codexInstaller.state() : {};
    approvals.setCodex(trayState.online && cfg.codexDesktop && hooks.current);
    codexReminders.setEnabled(cfg.codexDesktop && cfg.codexReminders, trayState.online);
    if (!cfg.codexDesktop || !cfg.codexFocus) {
      codexFont.close();
      codexLayout.close();
    }
    return { codexDesktop: cfg.codexDesktop, codexFocus: cfg.codexFocus,
      codexReminders: cfg.codexReminders, codexHooks: hooks };
  } catch (err) {
    return { error: err.message };
  }
});

approvals.onChange((list) => {
  if (mainWindow) mainWindow.webContents.send('rc:approvals', list);
});

ipcMain.handle('rc:approvals', (e) => (isOwnSender(e) ? approvals.list : []));

ipcMain.handle('rc:approval-answer', (e, id, ans) => {
  if (!isOwnSender(e) || typeof id !== 'string') return { ok: false, code: 'failed' };
  composerFocus.cancel();
  return approvals.answer(id, ans);
});

// ---------------------------------------------------------------- 桌面端自己弹的确认框提醒手机（docs/09 第 4 节）

const dialogWatchLib = require('./dialogwatch');
const sessionRegistry = dialogWatchLib.createSessionRegistry({
  running: () => platform.claudeHomes().configDirs,
  // 进程号会被别的程序重用，要确实是 Claude Code 的进程才算会话还在
  alive: (pid) => platform.isClaudeCodeExe(native.processExePath(pid)),
});
const dialogWatch = dialogWatchLib.createDialogWatch({
  log: (msg) => console.log('[确认框] ' + msg),
  logFile: () => cfg.claudeLogFile || dialogWatchLib.findLogFile(process.env, process.platform, platform.claudeHomes().dataDirs),
  sessionOf: (localId) => {
    const s = sessionRegistry.byLocal(localId);
    if (s.cli && s.title) return s;
    // Claude Code 的登记里没有（或没写标题）时，退回桌面端自己的会话记录
    const rec = sessions.infoForLocal(localId);
    return { ...s, cli: s.cli || rec.cli, title: s.title || rec.title };
  },
  sessionOfCli: (cliId) => sessionRegistry.byCli(cliId),
  approvals: () => approvals.pending(),
  notify: (key, n) => approvals.notify(key, n),
  clearNotice: (key) => approvals.clearNotice(key),
  // 手机上选了"允许一次"或"拒绝"：替用户按电脑上那个框的按钮（会话没有单独的窗口就先开一个）
  press: ({ session, choice, expect }) => {
    quietTiler();
    return sessions.answerDialog(session, choice, expect);
  },
  // 只看不按：会话已经开着的窗口里那个框上写的字（第一次打开某个网站的框，日志里没有网址）
  inspect: (session) => sessions.peekDialog(session),
  proposed: (card) => {
    if (watchesSideCards) sideCards.proposed(card);
  },
});

// ---------------------------------------------------------------- 系统弹窗提醒（docs/09 第 11 节）

/**
 * 电脑上别的程序弹的确认框（防火墙的"是否允许访问网络"、消息框、"是否运行此文件"……）提醒到手机，能按的在手机上直接选。
 * 只有 Windows 版有（platform.features.popups）；开关在被控端窗口里，记在 popups.json。
 */
const POPUP_FILE = path.join(app.getPath('userData'), 'popups.json');
const popupLog = (msg) => console.log('[弹窗] ' + msg);
/** 电脑上最近这么久有人动过键鼠（不是被控端替手机注入到会话窗口的），就当电脑前有人，先不往手机上提醒 */
const POPUP_QUIET_MS = 20000;
const NO_POPUP_WATCH = { tick() {}, poke() {}, setEnabled() {}, isEnabled: () => false };
const popupWatch = !platform.features.popups
  ? NO_POPUP_WATCH
  : (() => {
      const popupWin = require('./popups/win');
      const popupUi = require('./popups/ui');
      const watch = popupLib.createPopupWatch({
        native: popupWin,
        readUi: (cand) => popupUi.readUi(cand),
        pressUi: (cand, button) => popupUi.pressUi(cand, button),
        notify: (key, n) => approvals.notify(key, n),
        clearNotice: (key) => approvals.clearNotice(key),
        log: popupLog,
        // 电脑前有人在用，或者手机正在电脑桌面上操作（都看得见弹窗）：先不提醒，没人动了弹窗还在再说。
        // 手机在看单个会话窗口时注入的键鼠不算（它看不见弹窗）
        hold: () => {
          const now = Date.now();
          if (now - lastScreenInputAt < POPUP_QUIET_MS) return true;
          const ago = popupWin.lastInputAgo();
          return ago < POPUP_QUIET_MS && now - ago > lastInjectAt + 500;
        },
      });
      const saved = popupSetting.readSetting(POPUP_FILE, { log: popupLog });
      watch.setEnabled(saved === null ? cfg.popupNotice : saved);
      return watch;
    })();

ipcMain.handle('rc:popup-notice', (e) => (isOwnSender(e) ? { supported: !!platform.features.popups, on: popupWatch.isEnabled() } : null));

ipcMain.handle('rc:popup-notice-set', (e, on) => {
  if (!isOwnSender(e) || typeof on !== 'boolean' || !platform.features.popups) return null;
  popupWatch.setEnabled(on);
  try {
    popupSetting.writeSetting(POPUP_FILE, on);
  } catch (err) {
    popupLog('记开关失败: ' + err.message);
  }
  popupLog(on ? '已打开：电脑上的弹窗会提醒到手机' : '已关闭：电脑上的弹窗不再提醒到手机');
  return { supported: true, on: popupWatch.isEnabled() };
});

// ---------------------------------------------------------------- 锁定与解锁（协议文档 4.6，解锁服务见 docs/06）

const LOCK_POLL_MS = 2000;

// 连上管道后先核实对面确实是装在 Program Files 里、以 SYSTEM 运行的解锁服务，才发命令（docs/06 的"管道防冒充"）
// Mac 上没有解锁服务：平台层自己往锁屏密码框里输（platform/darwin/unlock.js），只认 STATUS、UNLOCK，别的回"不支持"
const unlockPipe = platform.createUnlockPipe({ log: (msg) => console.log('[解锁] ' + msg) });

/** 给解锁服务发一条命令，返回 { line } 或 { error }（'untrusted' 是核实不过，其余是没装、连不上、超时等） */
function askUnlockService(line, timeoutMs) {
  return unlockPipe.request(line, timeoutMs);
}

/** Mac 上没有虚拟屏（要解锁服务和 Windows 的虚拟屏驱动）：什么都不做的替身 */
const NO_VIRTUAL_DISPLAY = { displaysChanged() {}, setActive() {}, state: () => 'off' };

/** 虚拟屏（docs/11 第 4.3 节）：手机在控制、电脑上又没有亮着的真显示器时，让解锁服务开；控制结束关 */
const virtualDisplay = !platform.features.virtualDisplay ? NO_VIRTUAL_DISPLAY : createVirtualDisplay({
  ask: askUnlockService,
  displays: () => native.activeDisplays(),
  log: (msg) => console.log('[虚拟屏] ' + msg),
  // 虚拟屏出现在桌面上以后（服务答应后 2 秒多，由 display-added 带过来）：切到驱动支持的分辨率，再把 Claude 的窗口摆上去
  onReady: () => {
    fitVirtualMode({
      displays: () => native.activeDisplays(),
      modes: (adapter) => native.displayModes(adapter),
      setMode: (adapter, mode) => native.setDisplayMode(adapter, mode),
      log: (msg) => console.log('[虚拟屏] ' + msg),
    });
    if (tiler) tiler.arrange('虚拟屏');
  },
});

/**
 * 隐私屏（docs/11 第 4.4 节）：记在电脑上的开关，只有手机上手动开、关才改；开着时从手机解锁前先盖黑幕，控制结束也一直盖着。
 * 开关推给页面，页面放进 host-state 推给控制端
 */
const PRIVACY_FILE = path.join(app.getPath('userData'), 'privacy.json');
const privacyLog = (msg) => console.log('[隐私屏] ' + msg);
const privacyScreen = createPrivacy({
  ask: askUnlockService,
  log: privacyLog,
  initial: readPrivacySetting(PRIVACY_FILE, { log: privacyLog }),
  fallback: cfg.privacyOnUnlock,
  store: (on) => writePrivacySetting(PRIVACY_FILE, on),
  onChange: sendPrivacyState,
});

/**
 * 给控制端看的隐私屏开关（host-state 的 privacy）：开关开着、电脑上的解锁服务又认隐私屏才算开。
 * 解锁服务是旧版时开关开着也盖不上，手机上显示"打开隐私屏"，点了会提示要更新解锁服务
 */
function privacyForPhones() {
  return privacyScreen.wanted() && lock.shadeSupported();
}

function sendPrivacyState() {
  if (mainWindow) mainWindow.webContents.send('rc:privacy-state', privacyForPhones());
}

ipcMain.handle('rc:privacy-state', (e) => (isOwnSender(e) ? privacyForPhones() : false));

/**
 * 记住解锁密码（docs/06"记住解锁密码"）：用 Windows 的数据保护（safeStorage，只有这台电脑上这个 Windows 用户解得开）加密，
 * 密文经页面的信令连接存到服务器上，这里只在内存里留一份密文。有没有记下的随锁屏状态（saved）推给控制端
 */
const { createUnlockSecret, afterManualUnlock, createSavedUnlock } = require('./unlocksecret');
/** 页面和服务器的信令连接登录上了没有（页面告诉这里，见 rc:signaling） */
let signalingUp = false;
const unlockSecret = createUnlockSecret({
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (password) => safeStorage.encryptString(password).toString('base64'),
  decrypt: (blob) => safeStorage.decryptString(Buffer.from(blob, 'base64')),
  send: (msg) => {
    // 页面没连着服务器（重连中、还没登录上）时页面会把消息丢掉，这里得如实说发不出去，不然会一直等一个不会来的回应
    if (!mainWindow || !signalingUp) return false;
    mainWindow.webContents.send('rc:secret-send', msg);
    return true;
  },
  log: (msg) => console.log('[解锁] ' + msg),
  onChange: () => {
    if (mainWindow) mainWindow.webContents.send('rc:lock-state', lockStateForPage());
  },
});

// 锁屏，以及"远程桌面断开了、没有画面"（对控制端也算锁屏，解锁时先把会话接回电脑的显示器，docs/06）
const lockStateLib = require('./lockstate');
let codexSuspended = false;
const lock = lockStateLib.createLockState({
  screenLocked: () => native.isLocked(),
  sessionInfo: () => platform.sessionInfo(),
  ask: askUnlockService,
  log: (msg) => console.log('[解锁] ' + msg),
  // 页面再告诉所有控制端。detached 只给页面用（接回后重新采集），发给控制端的消息只取 locked、unlock、untrusted、saved。
  // 解锁服务换成认（或不认）隐私屏的版本也会通知（lockstate.js），隐私屏的开关跟着一起推
  onChange: (state) => {
    if (state.locked) composerFocus.cancel();
    if (state.locked || state.detached) {
      codexSuspended = true;
      codexFollow.reset();
      codexTiling?.suspend();
      resetCodexWindowList();
    } else if (codexSuspended) {
      codexSuspended = false;
      const current = tiler;
      codexTiling?.resume()?.then(() => {
        if (current && tiler === current && cfg.codexDesktop && !lock.lockedNow()) current.scheduleCodexResume();
      }).catch(() => console.warn('[Codex] 解锁后未能重新核对独立窗口'));
    }
    if (mainWindow) mainWindow.webContents.send('rc:lock-state', { ...state, saved: unlockSecret.has() });
    sendPrivacyState();
  },
});

/** 给页面的锁屏状态：再带上有没有记下的解锁密码 */
function lockStateForPage() {
  return { ...lock.current(), saved: unlockSecret.has() };
}

/** 定时看电脑是否锁屏、远程桌面是否断开、解锁服务在不在，有变化就告诉页面 */
function pollLock() {
  return lock.poll().catch((err) => console.error('查锁屏状态出错:', err));
}

ipcMain.handle('rc:lock-state', () => lockStateForPage());

// 画面停了时问一下：窗口还在不在、是不是锁屏了（远程桌面断开也算）
ipcMain.handle('rc:window-state', (e, hwnd) => {
  const screenNo = desktop.parseScreenTarget(hwnd);
  if (screenNo) {
    monitorCache = null;
    return { alive: cfg.desktop && !!screenRect(screenNo), locked: lock.lockedNow() };
  }
  hwnd = Number(hwnd);
  return { alive: allowedWindow(hwnd), locked: lock.lockedNow() };
});

// 只在控制端明确要求时锁定；控制端断开时不会自动锁定
ipcMain.handle('rc:lock-now', (e) => {
  if (!isOwnSender(e)) return false;
  const ok = native.lockWorkStation();
  setTimeout(pollLock, 500);
  return ok;
});

// 远程关机（host-cmd 的 shutdown，协议文档 2.9）：只在控制端明确要求、用户在控制端确认过时执行。
// 电脑锁着时一样能关；系统 5 秒后关机，开着的程序强制关掉（power.js）
const power = createPower({ platform });
ipcMain.handle('rc:shutdown', (e) => {
  if (!isOwnSender(e)) return false;
  return power.shutdown();
});
// 远程重启（host-cmd 的 restart，协议文档 2.9）：同关机，系统 5 秒后重启
ipcMain.handle('rc:restart', (e) => {
  if (!isOwnSender(e)) return false;
  return power.restart();
});

/**
 * 把控制端输入的 Windows 密码交给解锁服务。返回错误码，成功返回 null。密码不写日志、不保存。
 * 远程桌面断开时发的是 ATTACH（先接回电脑的显示器），否则是 UNLOCK，见 lockstate.js
 */
async function unlockWith(password, legacyPrivacy) {
  // 隐私屏（docs/11 第 4.4 节）：开关开着就先盖好黑幕再输密码，解锁那一刻不露桌面。细节见 privacy.js 的 unlockWithPrivacy。
  // 0.9.33 起按电脑上记下的开关；legacyPrivacy 是旧版 App 带的设置"解锁时打开隐私屏"，怎么用见 privacy.js 的 forUnlock。
  // 被控端自动升级了、电脑上的解锁服务还是旧版（不认 SHADE）时不盖、照常解锁，
  // 不这样的话每台没在电脑前点过"更新解锁服务"的电脑都从手机解不开了（回 privacy-failed）
  const supported = lock.shadeSupported();
  // 没有隐私屏的平台（Mac）不用盖，也不提"解锁服务是旧版"
  const wanted = platform.features.privacy && privacyScreen.forUnlock(legacyPrivacy);
  if (wanted && !supported) console.log('[隐私屏] 电脑上的解锁服务是旧版，不支持隐私屏，这次解锁不盖（在被控端窗口里更新解锁服务以后就有了）');
  try {
    return await unlockWithPrivacy({
      want: wanted && supported,
      detached: lock.current().detached,
      unlock: () => lock.unlock(password),
      shade: privacyScreen,
    });
  } finally {
    setTimeout(pollLock, 300);
  }
}

/**
 * 用记下的密码解锁（手机点"解锁"、锁着时打开会话自动解的共用一次），以及锁着时打开会话、看画面之前先解开
 * （用户 2026-11-29 要求，docs/06"记住解锁密码"），见 unlocksecret.js 的 createSavedUnlock
 */
const savedUnlock = createSavedUnlock({
  secret: unlockSecret,
  unlock: unlockWith,
  lockedNow: () => lock.lockedNow(),
  canUnlock: () => lock.current().unlock,
  log: (msg) => console.log('[解锁] ' + msg),
  sleep,
});

/** 打开会话、看画面之前：锁着又记着密码就先解开。返回现在能不能操作窗口 */
function unlockForOpen(what) {
  return savedUnlock.beforeOpen(what);
}

/** 旧版 App 解锁请求里带的 privacy：只认 true、false，别的当没带 */
function legacyFlag(v) {
  return typeof v === 'boolean' ? v : undefined;
}

// 连着画面时：密码走数据通道（端到端加密）到页面，再交到这里。save：解开以后记不记住这个密码
ipcMain.handle('rc:unlock', async (e, password, privacy, save) => {
  if (!isOwnSender(e)) return 'failed';
  if (!platform.features.unlock) return platform.unsupportedCode;
  const code = await unlockWith(password, legacyFlag(privacy));
  afterManualUnlock(unlockSecret, code, password, save);
  return code;
});

// 没连画面时（协议文档 2.9）：密码经服务器转发，用这把公钥加密过，页面和服务器都只见到密文，在这里解开
const unlockKey = require('./unlockkey').createUnlockKey({ log: (msg) => console.log('[解锁] ' + msg) });
unlockKey.ready.then(() => {
  if (mainWindow && unlockKey.publicKey) mainWindow.webContents.send('rc:host-key', unlockKey.publicKey);
});

ipcMain.handle('rc:host-key', (e) => (isOwnSender(e) ? unlockKey.publicKey : null));

ipcMain.handle('rc:unlock-enc', async (e, enc, privacy, save) => {
  if (!isOwnSender(e)) return 'failed';
  if (!platform.features.unlock) return platform.unsupportedCode;
  const r = unlockKey.open(enc);
  if (!r.password) return r.code;
  const code = await unlockWith(r.password, legacyFlag(privacy));
  afterManualUnlock(unlockSecret, code, r.password, save);
  return code;
});

// 用记下的密码解锁（手机点"解锁"时先试这个，不对再让用户输）。连着画面、没连画面都走这里
ipcMain.handle('rc:unlock-saved', (e, privacy) => {
  if (!isOwnSender(e)) return 'failed';
  if (!platform.features.unlock) return platform.unsupportedCode;
  return savedUnlock.once(legacyFlag(privacy));
});

// 手机要看某个窗口（select）时电脑锁着：记着密码就先解开，不等它，解开后页面照常重新采集（锁屏时先只建连接）
ipcMain.on('rc:unlock-for-view', (e) => {
  if (!isOwnSender(e)) return;
  unlockForOpen('看画面').catch((err) => console.error('看画面前解锁出错:', err));
});

// 手机上"忘掉记下的解锁密码"
ipcMain.handle('rc:forget-password', (e) => {
  if (!isOwnSender(e)) return false;
  unlockSecret.forget('手机上要求忘掉');
  return true;
});

// 服务器对 unlock-secret 的回应，页面原样交过来；连上服务器时页面让这里去取
ipcMain.on('rc:secret-reply', (e, msg) => {
  if (isOwnSender(e)) unlockSecret.reply(msg);
});
ipcMain.on('rc:secret-fetch', (e) => {
  if (isOwnSender(e)) unlockSecret.fetch();
});
// 页面的信令连接登录上了、断开了：之前那条连接上还没回的存、取不会再有回应（unlocksecret.js 的 connectionLost）。
// 登录上时也清：页面重新加载、崩了重来时旧连接没来得及报断开
ipcMain.on('rc:signaling', (e, up) => {
  if (!isOwnSender(e)) return;
  signalingUp = up === true;
  unlockSecret.connectionLost();
});

// 手机上开、关隐私屏（host-cmd 的 privacy，协议文档 2.9）：改的是记下的开关，锁着时也行（打开的话解锁时盖）。
// 解锁服务是旧版、不认 SHADE 时打不开：开关开着也盖不上，不如说清楚
ipcMain.handle('rc:privacy', async (e, on) => {
  if (!isOwnSender(e) || typeof on !== 'boolean') return false;
  if (!platform.features.privacy) return platform.unsupportedCode;
  if (on && !lock.shadeSupported()) {
    console.log('[隐私屏] 电脑上的解锁服务是旧版，不支持隐私屏，没打开（在被控端窗口里更新解锁服务以后就有了）');
    return false;
  }
  return privacyScreen.setWanted(on, lock.lockedNow());
});

// 被控端窗口里安装、更新解锁服务（docs/06）。源码和安装脚本跟着安装包走，在 resources\unlock-service 里
// Mac 上不用装解锁服务（从手机解锁是被控端自己输密码）：状态是 no-bundle，被控端窗口里不显示"从手机解锁"那一栏，第一次运行也不装
const unlockInstaller = !platform.features.unlockService
  ? {
      state: () => ({ source: 'no-bundle', installing: false, input: { supported: false, enabled: false } }),
      install: async () => ({ result: 'no-bundle' }),
      setElevatedInput: async () => ({ result: 'no-bundle' }),
    }
  : require('./unlockinstall').createUnlockInstaller({
      dir: app.isPackaged ? path.join(process.resourcesPath, 'unlock-service') : path.join(__dirname, 'unlock-service'),
      ask: askUnlockService,
      log: (msg) => console.log('[解锁服务] ' + msg),
    });

ipcMain.handle('rc:unlock-service', (e) => (isOwnSender(e) ? unlockInstaller.state() : null));

ipcMain.handle('rc:unlock-service-install', async (e) => {
  if (!isOwnSender(e)) return null;
  const r = await unlockInstaller.install();
  // 马上重新问一次服务，页面和控制端看到的"能不能解锁"跟着变；问完再回页面，页面拿到结果时状态已经是新的
  await lock.recheck().catch((err) => console.error('查锁屏状态出错:', err));
  return r;
});

// 被控端窗口里打开、关闭"操作管理员窗口"（docs/06"替被控端操作管理员窗口"）：手机看桌面时能不能操作任务管理器这类
// 以管理员身份运行的窗口。开关在只有管理员能改的安装目录里，改它要过管理员确认；打开前先说清楚代价
ipcMain.handle('rc:elevated-input-set', async (e, on) => {
  if (!isOwnSender(e) || typeof on !== 'boolean') return null;
  if (on) {
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'RemoteClaude 被控端',
      message: '让手机操作以管理员身份运行的窗口？',
      detail:
        '打开后，手机看电脑桌面时可以直接操作任务管理器、安装程序这类以管理员身份运行的窗口（由解锁服务以系统身份替被控端注入键鼠，ToDesk 等远程软件也是这样做的）。\n\n' +
        '代价：打开以后，这台电脑上以你的账号运行的其它程序，也能借解锁服务操作这些窗口。不需要时可以随时关掉。\n\n' +
        '接下来 Windows 会弹出管理员确认框。',
      buttons: ['打开', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (choice.response !== 0) return { result: 'declined' };
  }
  const r = await unlockInstaller.setElevatedInput(on);
  // 关了就把连着的通道断开；开了就不用等重试间隔，下一次点管理员窗口马上去连
  if (on) elevatedInput.retryNow();
  else elevatedInput.close();
  // 打开时可能顺便装了、升级了解锁服务：马上重新问一次，页面和控制端看到的"能不能解锁"跟着变
  await lock.recheck().catch((err) => console.error('查锁屏状态出错:', err));
  return r;
});

// 被控端窗口里安装、更新手机审批用的 Claude Code 插件（docs/09 第 8 节）。插件跟着安装包走，在 resources\claude-plugin 里，
// 开发时用仓库的 claude-plugin。装到正在运行的 Claude 用的那些配置目录，正式版每次启动还会自动装（pluginauto.js）
const pluginLog = (msg) => console.log('[审批插件] ' + msg);
/** 隔多久看一次有没有冒出新的配置目录（换了账号）、没装上的该不该再试 */
const PLUGIN_CHECK_MS = 60000;
const pluginAuto = require('./pluginauto').createPluginAuto({
  homes: () => platform.claudeHomes().configDirs,
  createInstaller: (env) =>
    require('./plugininstall').createPluginInstaller({
      bundleDir: app.isPackaged ? path.join(process.resourcesPath, 'claude-plugin') : path.join(__dirname, '..', 'claude-plugin'),
      env,
      dataDirs: () => platform.claudeHomes().dataDirs,
      log: pluginLog,
    }),
  notify: (key, n) => approvals.notify(key, n),
  clearNotice: (key) => approvals.clearNotice(key),
  deviceName: () => account.deviceName,
  onProgress: (ev) => sendFirstSetup({ what: 'plugin', ...ev }),
  log: pluginLog,
});

ipcMain.handle('rc:claude-plugin', (e) => (isOwnSender(e) ? pluginAuto.state() : null));

ipcMain.handle('rc:claude-plugin-install', (e) => (isOwnSender(e) ? pluginAuto.install() : null));

/** 自动装插件：启动时查一遍，之后每分钟看一次 */
function startPluginAuto() {
  const check = () => pluginAuto.tick().catch((err) => console.error('自动装手机审批插件出错:', err));
  afterPageLoaded(check);
  setInterval(check, PLUGIN_CHECK_MS);
}

// ---------------------------------------------------------------- macOS 的系统权限（docs/12 第 2 节）

/**
 * 屏幕录制（采集画面、读窗口标题）和辅助功能（注入输入、切前台、点 Claude 界面）授权了没有。
 * Windows 不用另外授权，返回 null，页面不显示这一栏
 */
function permissions() {
  if (!platform.features.permissions) return null;
  return {
    // granted、denied、not-determined、restricted
    screen: systemPreferences.getMediaAccessStatus('screen'),
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
  };
}

ipcMain.handle('rc:permissions', (e) => (isOwnSender(e) ? permissions() : null));

/**
 * 申请权限：系统只在第一次申请时弹框，之后只能在"系统设置 > 隐私与安全性"里手动打开，所以同时把那一页打开。
 * 授权以后系统要求重启被控端才生效（屏幕录制）
 */
ipcMain.handle('rc:permission-request', async (e, which) => {
  if (!isOwnSender(e) || !platform.features.permissions) return null;
  if (which === 'accessibility') {
    systemPreferences.isTrustedAccessibilityClient(true);
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  } else if (which === 'screen') {
    // 采集一次就会让系统弹"想要录制屏幕"的框（只在第一次弹）
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  }
  return permissions();
});

if (platform.features.permissions) {
  const p = permissions();
  console.log(`系统权限：屏幕录制 ${p.screen}，辅助功能 ${p.accessibility ? '已授权' : '没授权'}（没授权的在被控端窗口里点"去授权"）`);
}

/** 自动装解锁服务、插件的进度告诉页面 */
function sendFirstSetup(ev) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('rc:first-setup', ev);
}

/** 等窗口页面加载完再做：页面才收得到"正在安装" */
function afterPageLoaded(fn) {
  if (mainWindow && mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', fn);
  else fn();
}

/**
 * 这台电脑第一次运行被控端（刚双击装好）：自动装解锁服务，不用再在窗口里点一次（host/firstsetup.js）。
 * 先写"做过了"的标记再装，写不进去就不装
 */
function startFirstSetup() {
  const log = (m) => console.log('[首次运行] ' + m);
  if (!firstSetup.markDone(app.getPath('userData'), { log })) return;
  log('这台电脑第一次运行被控端，自动安装解锁服务');
  afterPageLoaded(() =>
    firstSetup
      .run({
        unlock: unlockInstaller,
        notify: sendFirstSetup,
        log,
        // 和窗口里点按钮装完一样：马上重新问一次服务，页面和控制端看到的"能不能解锁"跟着变
        afterUnlock: () => lock.recheck(),
      })
      .catch((err) => console.error('首次运行自动安装出错:', err))
  );
}

ipcMain.on('rc:release', (e, viewerId) => {
  if (!isOwnSender(e) || typeof viewerId !== 'string') return;
  composerFocus.cancel(viewerId);
  // 触摸拖动的手指马上抬起，不等排在前面的输入
  if (touchPan) touchPan.release(viewerId);
  inputQueue.push(() => {
    releaseHeld(viewerId);
    codexFont.release(viewerId);
  }).catch(() => {});
});

app.on('before-quit', () => {
  if (touchPan) touchPan.releaseAll();
  for (const id of [...held.keys()]) releaseHeld(id);
});
