'use strict';
// 只把被控端页面需要的几个调用暴露出去，页面本身拿不到 Node 和 Electron 的其它能力
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rc', {
  getConfig: () => ipcRenderer.invoke('rc:config'),
  getAccount: () => ipcRenderer.invoke('rc:account'),
  getToken: () => ipcRenderer.invoke('rc:token'),
  // 本机的网卡地址（开机器用，协议文档 2.12），连上服务器时报一次
  getWakeInfo: () => ipcRenderer.invoke('rc:wake-info'),
  login: (email, password) => ipcRenderer.invoke('rc:login', email, password),
  logout: () => ipcRenderer.invoke('rc:logout'),
  // 设置或更换服务器：地址在主进程里整理和检查，返回 { server, changed } 或 { error }
  setServer: (input) => ipcRenderer.invoke('rc:set-server', String(input)),
  // 托盘菜单点了"更换服务器…"
  onEditServer: (cb) => ipcRenderer.on('rc:edit-server', () => cb()),
  sessionInvalid: () => ipcRenderer.invoke('rc:session-invalid'),
  openAccountPage: (which) => ipcRenderer.invoke('rc:open-account-page', which),
  // opts.thumbs 为 false 时不截缩略图，马上就回
  listWindows: (opts) => ipcRenderer.invoke('rc:list', opts),
  setCodex: (setting, on) => ipcRenderer.invoke('rc:codex-set', setting, on),
  codexLayout: (hwnd) => ipcRenderer.invoke('rc:codex-layout', hwnd),
  focusComposer: (viewerId, hwnd, activate) => ipcRenderer.send('rc:focus-composer', viewerId, hwnd, activate === true),
  cancelComposer: (viewerId) => ipcRenderer.send('rc:cancel-composer', viewerId),
  prepareCapture: (hwnd, session) => ipcRenderer.invoke('rc:prepare', hwnd, session),
  // 看整个桌面（协议文档 2.11）：显示器列表 { desktop, screens }；准备采集编号 n 的屏，返回 { sourceId, title, width, height, scale } 或 { error }
  listScreens: (opts) => ipcRenderer.invoke('rc:screens', opts),
  prepareScreen: (viewerId, n, guardOff) => ipcRenderer.invoke('rc:prepare-screen', viewerId, n, guardOff === true),
  // 这个控制端开始看、不再看整块屏了：没人看了就把为它关掉的防录屏打开
  screenView: (viewerId, watching) => ipcRenderer.send('rc:screen-view', viewerId, watching === true),
  input: (viewerId, hwnd, ev, binding) => ipcRenderer.send('rc:input', viewerId, hwnd, ev, binding),
  // 画面日志（logs\stream.log，协议文档 4.12）：一行拼好的文字交给主进程写
  streamLog: (line) => ipcRenderer.send('rc:stream-log', String(line)),
  release: (viewerId) => ipcRenderer.send('rc:release', viewerId),
  pasteImage: (viewerId, hwnd, bytes, binding) => ipcRenderer.invoke('rc:paste-image', viewerId, hwnd, bytes, binding),
  fileBegin: (viewerId, id, name, size) => ipcRenderer.invoke('rc:file-begin', viewerId, id, name, size),
  fileData: (viewerId, id, bytes) => ipcRenderer.send('rc:file-data', viewerId, id, bytes),
  fileAbort: (viewerId) => ipcRenderer.send('rc:file-abort', viewerId),
  fileEnd: (viewerId, id, sha256, hwnd, binding) => ipcRenderer.invoke('rc:file-end', viewerId, id, sha256, hwnd, binding),
  // 控制端下载电脑上的文件（协议文档 4.10）：打开 { name, size, mtime } 或 { code }；读下一块 { bytes } / { end, sha256 } / { code }
  getOpen: (viewerId, id, p) => ipcRenderer.invoke('rc:get-open', viewerId, id, p),
  getRead: (viewerId, id) => ipcRenderer.invoke('rc:get-read', viewerId, id),
  getAbort: (viewerId) => ipcRenderer.send('rc:get-abort', viewerId),
  getLockState: () => ipcRenderer.invoke('rc:lock-state'),
  getTileState: () => ipcRenderer.invoke('rc:tile-state'),
  tile: (op) => ipcRenderer.invoke('rc:tile', op),
  // 自动隐藏主窗口（平铺配置的 hide_main_window）：现在开没开在 tile-state 的 hideMain 里；set 返回 { ok, ...改完的 tile-state }
  setHideMain: (on) => ipcRenderer.invoke('rc:hide-main-set', on),
  onTileState: (cb) => ipcRenderer.on('rc:tile-state', (_e, state) => cb(state)),
  getUpdateState: () => ipcRenderer.invoke('rc:update-state'),
  update: (op) => ipcRenderer.invoke('rc:update', op),
  onUpdateState: (cb) => ipcRenderer.on('rc:update-state', (_e, state) => cb(state)),
  getApprovals: () => ipcRenderer.invoke('rc:approvals'),
  answerApproval: (id, ans) => ipcRenderer.invoke('rc:approval-answer', id, ans),
  onApprovals: (cb) => ipcRenderer.on('rc:approvals', (_e, list) => cb(list)),
  listSessions: () => ipcRenderer.invoke('rc:sessions'),
  openSession: (id) => ipcRenderer.invoke('rc:open-session', id),
  newSession: (envId) => ipcRenderer.invoke('rc:new-session', envId),
  watchCodexDraft: (viewerId, hwnd, draft) => ipcRenderer.send('rc:codex-draft-watch', viewerId, hwnd, draft),
  cancelCodexDraft: (viewerId, draft) => ipcRenderer.send('rc:codex-draft-cancel', viewerId, draft),
  onCodexDraftBind: (cb) => ipcRenderer.on('rc:codex-draft-bind', (_e, viewerId, draft, binding) => cb(viewerId, draft, binding)),
  onCodexDraftOpened: (cb) => ipcRenderer.on('rc:codex-draft-opened', (_e, viewerId, draft, result) => cb(viewerId, draft, result)),
  // 新建环境（docs/07 第 9 节）：浏览电脑上的文件夹、建文件夹、在 Claude 里新建环境并新建会话
  // opts.files：连文件一起列（下载电脑上的文件，协议文档 4.10）
  listDirs: (p, opts) => ipcRenderer.invoke('rc:list-dirs', p, opts),
  makeDir: (parent, name) => ipcRenderer.invoke('rc:make-dir', parent, name),
  newEnv: (folder, name, trust) => ipcRenderer.invoke('rc:new-env', folder, name, trust),
  // 打开、关掉一个会话的托管（docs/09 第 12 节）：回 true，或者没成时的错误码
  setManaged: (session, on) => ipcRenderer.invoke('rc:managed-set', session, on),
  closeWindow: (hwnd, title) => ipcRenderer.invoke('rc:close-window', hwnd, title),
  windowState: (hwnd) => ipcRenderer.invoke('rc:window-state', hwnd),
  lockNow: () => ipcRenderer.invoke('rc:lock-now'),
  // 远程关机（host-cmd 的 shutdown，协议文档 2.9）：回 true、false，Mac 上回 mac-unsupported
  shutdown: () => ipcRenderer.invoke('rc:shutdown'),
  // 远程重启（host-cmd 的 restart，协议文档 2.9）：回值同关机
  restart: () => ipcRenderer.invoke('rc:restart'),
  unlock: (password, privacy, save) => ipcRenderer.invoke('rc:unlock', password, privacy, save),
  // 记住解锁密码（docs/06）：用记下的解锁、忘掉；和服务器之间的 unlock-secret 消息由页面转
  unlockSaved: (privacy) => ipcRenderer.invoke('rc:unlock-saved', privacy),
  // 手机要看画面时电脑锁着：记着密码就先解开（不等结果）
  unlockForView: () => ipcRenderer.send('rc:unlock-for-view'),
  forgetPassword: () => ipcRenderer.invoke('rc:forget-password'),
  secretFetch: () => ipcRenderer.send('rc:secret-fetch'),
  secretReply: (msg) => ipcRenderer.send('rc:secret-reply', msg),
  // 信令连接登录上了（true）、断开了（false）
  signalingState: (up) => ipcRenderer.send('rc:signaling', up === true),
  onSecretSend: (fn) => ipcRenderer.on('rc:secret-send', (_e, msg) => fn(msg)),
  onLockState: (cb) => ipcRenderer.on('rc:lock-state', (_e, state) => cb(state)),
  getHostKey: () => ipcRenderer.invoke('rc:host-key'),
  onHostKey: (cb) => ipcRenderer.on('rc:host-key', (_e, key) => cb(key)),
  unlockEnc: (enc, privacy, save) => ipcRenderer.invoke('rc:unlock-enc', enc, privacy, save),
  // 隐私屏（docs/11 第 4.4 节）：手机上开关；记下的开关是开是关
  setPrivacy: (on) => ipcRenderer.invoke('rc:privacy', on),
  getPrivacyState: () => ipcRenderer.invoke('rc:privacy-state'),
  onPrivacyState: (cb) => ipcRenderer.on('rc:privacy-state', (_e, on) => cb(on)),
  // 解锁服务装没装、是不是新版本：{ source, installing }；install 弹管理员确认后安装，返回 { result, exitCode? }
  getUnlockService: () => ipcRenderer.invoke('rc:unlock-service'),
  installUnlockService: () => ipcRenderer.invoke('rc:unlock-service-install'),
  // 打开、关闭"操作管理员窗口"（docs/06）：弹说明和管理员确认，返回 { result, exitCode? }；状态在 getUnlockService 的 input 里
  setElevatedInput: (on) => ipcRenderer.invoke('rc:elevated-input-set', on),
  // 系统弹窗提醒（docs/09 第 11 节）：电脑上别的程序弹的确认框提醒到手机、在手机上选。{ supported, on }；set 返回改完的状态
  getPopupNotice: () => ipcRenderer.invoke('rc:popup-notice'),
  setPopupNotice: (on) => ipcRenderer.invoke('rc:popup-notice-set', on),
  // 手机审批插件装没装、是不是新版本（pluginauto.js 的 state）；install 安装、更新或重新启用，返回 { result, message }
  getClaudePlugin: () => ipcRenderer.invoke('rc:claude-plugin'),
  installClaudePlugin: () => ipcRenderer.invoke('rc:claude-plugin-install'),
  // macOS 的系统权限（docs/12 第 2 节）：{ screen, accessibility }，Windows 上是 null；申请 'screen' 或 'accessibility'
  getPermissions: () => ipcRenderer.invoke('rc:permissions'),
  requestPermission: (which) => ipcRenderer.invoke('rc:permission-request', which),
  // 主进程自动装上面两样（firstsetup.js 第一次运行时装解锁服务，pluginauto.js 每次启动都查插件）：{ what: 'unlock'|'plugin', phase: 'start'|'done', result? }
  onFirstSetup: (cb) => ipcRenderer.on('rc:first-setup', (_e, ev) => cb(ev)),
  setActive: (count) => ipcRenderer.send('rc:active', count),
  // 控制端在控制这台电脑（看画面以外的操作）、结束控制了（docs/11 第 4.2 节）
  controlActivity: (viewerId) => ipcRenderer.send('rc:control', viewerId, 'activity'),
  controlRelease: (viewerId) => ipcRenderer.send('rc:control', viewerId, 'release'),
  // 控制端断开了：再等一会儿才算控制结束（docs/11 第 4.2 节）
  controlGone: (viewerId) => ipcRenderer.send('rc:control', viewerId, 'gone'),
  setStatus: (kind, text) => ipcRenderer.send('rc:status', kind, text),
  onInputError: (cb) => ipcRenderer.on('rc:input-error', (_e, viewerId, code) => cb(viewerId, code)),
  // 电脑上新复制的文字，已经整理成要发给控制端的消息（协议文档 4.9）
  onClipboard: (cb) => ipcRenderer.on('rc:clipboard', (_e, msgs) => cb(msgs)),
});
