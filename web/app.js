'use strict';
/**
 * RemoteClaude 网页控制端
 *
 * 账号（注册、登录、找回密码）走 HTTP 接口 api/auth/...；
 * 信令（列窗口、选窗口、WebRTC 协商）走 WebSocket，发给电脑的消息都带上 host（要操作哪台电脑）；
 * 画面走 WebRTC 视频轨道，鼠标键盘事件走 WebRTC 数据通道。协议见 docs/03-protocol.md。
 * 审批和提问（2.7，界面在 approvals.js）、电脑锁屏状态和不连画面的锁定解锁（2.9、4.6，加密在 unlock.js）
 * 走信令通道，停在会话列表、没看画面时也能用。隐私屏、记住解锁密码、结束控制见 2.9 和 docs/11 第 4.2、4.4 节。
 * 0.6.0 起补上安卓 App 有的：全部会话（2.5，界面在 sessions.js）、关闭会话窗口（2.8）、平铺菜单（2.9、4.7）、
 * 新建环境（2.9，界面在 newenv.js）、看整块显示器（2.11）、发文件（4.8，files.js）、同步电脑剪贴板（4.9）、
 * 统计信息、设置、被控端升级（2.6），手势和 App 一样（放大后单指挪画面、双指滚动、惯性）。
 *
 * 发给被控端的输入事件：
 *   {t:'m', x, y}            移动指针，x/y 是窗口内 0~1 的相对位置
 *   {t:'d'|'u', x, y, b}     按下 / 松开鼠标键，b: 0 左 1 中 2 右
 *   {t:'w', x, y, dx, dy}    滚轮，单位是 Windows 的滚轮增量（一格 120）
 *   {t:'k', k, m}            敲一下按键，m 是修饰键位掩码: 1 Ctrl 2 Shift 4 Alt
 *   {t:'t', s}               输入一段文字
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const el = {
    auth: $('auth'), authForm: $('authForm'), authHint: $('authHint'), email: $('email'), codeRow: $('codeRow'),
    code: $('code'), sendCode: $('sendCode'), password: $('password'), authSubmit: $('authSubmit'),
    authError: $('authError'), authInfo: $('authInfo'), toLogin: $('toLogin'), toRegister: $('toRegister'), toForgot: $('toForgot'),
    app: $('app'), dot: $('dot'), curTitle: $('curTitle'), stage: $('stage'), video: $('video'), hint: $('hint'),
    tools: $('tools'), keys: $('keys'), deskKeys: $('deskKeys'), fontBar: $('fontBar'), composer: $('composer'), text: $('text'),
    btnAttach: $('btnAttach'), imageFile: $('imageFile'), anyFile: $('anyFile'),
    attachLayer: $('attachLayer'), attachFileNote: $('attachFileNote'),
    uploadBar: $('uploadBar'), uploadText: $('uploadText'), uploadFill: $('uploadFill'), uploadCancel: $('uploadCancel'),
    stats: $('stats'),
    picker: $('picker'), pickerTitle: $('pickerTitle'), hostTabs: $('hostTabs'), list: $('list'), accountEmail: $('accountEmail'), toast: $('toast'),
    tabs: $('tabs'), listTabs: $('listTabs'), openCount: $('openCount'), allCount: $('allCount'), allList: $('allList'), deskList: $('deskList'),
    btnKeys: $('btnKeys'), btnFont: $('btnFont'), menuStats: $('menuStats'), menuInstall: $('menuInstall'),
    menuArrange: $('menuArrange'), menuRaise: $('menuRaise'), menuPause: $('menuPause'), menuTileNote: $('menuTileNote'),
    menuNewEnv: $('menuNewEnv'), newEnv: $('newEnv'), menuDownload: $('menuDownload'), downloads: $('downloads'),
    settings: $('settings'), setEmail: $('setEmail'), setAwake: $('setAwake'), setVibrate: $('setVibrate'), setStats: $('setStats'),
    setClip: $('setClip'), setPushRow: $('setPushRow'), setPush: $('setPush'), setPushNote: $('setPushNote'), setWebVersion: $('setWebVersion'), setHostBox: $('setHostBox'), setHostTitle: $('setHostTitle'),
    setHostNote: $('setHostNote'), setHostAction: $('setHostAction'), setWakers: $('setWakers'), setWakerAdd: $('setWakerAdd'),
    askDlg: $('askDlg'), askDlgTitle: $('askDlgTitle'), askDlgText: $('askDlgText'), askDlgOk: $('askDlgOk'), askDlgCancel: $('askDlgCancel'),
    waitDlg: $('waitDlg'), waitDlgText: $('waitDlgText'),
    banners: $('banners'), pickerBanners: $('pickerBanners'), btnAppr: $('btnAppr'), apprCount: $('apprCount'),
    approvals: $('approvals'), apprTitle: $('apprTitle'), apprList: $('apprList'), apprEmpty: $('apprEmpty'),
    menuLayer: $('menuLayer'), menu: $('menu'), menuHost: $('menuHost'), menuLock: $('menuLock'), menuLockNote: $('menuLockNote'),
    menuEmail: $('menuEmail'), lockDlg: $('lockDlg'), lockDlgText: $('lockDlgText'),
    menuPrivacy: $('menuPrivacy'), menuForget: $('menuForget'), menuShutdown: $('menuShutdown'), menuRestart: $('menuRestart'),
    hostMenu: $('hostMenu'), menuHostEntry: $('menuHostEntry'), menuWake: $('menuWake'), menuWakeNote: $('menuWakeNote'),
    menuOffline: $('menuOffline'), menuHostEmpty: $('menuHostEmpty'), menuRename: $('menuRename'),
    renameDlg: $('renameDlg'), renameText: $('renameDlgText'), renameInput: $('renameInput'),
    unlockDlg: $('unlockDlg'), unlockForm: $('unlockForm'), unlockPw: $('unlockPw'),
    unlockTitle: $('unlockDlgTitle'), unlockNote: $('unlockDlgNote'), unlockHint: $('unlockDlgHint'),
    unlockRememberBox: $('unlockRememberBox'), unlockRemember: $('unlockRemember'),
  };

  const PROTO = 2;
  const CLIENT = 'web/0.9.14';
  const SPECIAL_KEYS = new Set([
    'Backspace', 'Tab', 'Enter', 'Escape', 'PageUp', 'PageDown', 'End', 'Home',
    'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Insert', 'Delete',
    'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  ]);
  const BROWSER_KEYS = new Set(['F5', 'F11', 'F12']); // 留给浏览器自己用，不转发
  const IGNORED_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS', 'CapsLock', 'NumLock', 'ScrollLock', 'ContextMenu', 'Process', 'Unidentified', 'Dead']);
  const ERROR_TEXT = {
    'codex-changed': '无法核对当前 Codex 聊天，请从「全部会话」重新打开，或从「已打开」手动确认窗口',
    'front-failed': '电脑上无法把该窗口切到前台',
    'locked': '电脑锁屏了，解锁后才能操作',
    'covered': '点击位置被电脑上的其它窗口挡住了',
    // 被控端 0.9.38 起（协议文档第 5 节）
    'elevated': '电脑上以管理员身份运行的窗口（比如任务管理器）收不到手机的操作；点一下别的窗口会把它最小化',
    'window-gone': '该窗口已关闭',
    'capture-failed': '采集该窗口失败',
    'host-offline': '这台电脑不在线',
    'image-too-large': '图片太大了',
    'image-bad': '图片数据有误，没能粘贴',
    'image-timeout': '图片传输中断了',
    'closed': '画面连接断开了，图片没有发出去',
    // 发文件（协议文档 4.8、第 5 节）
    'file-too-large': '文件太大了，电脑不收',
    'file-bad': '文件传输出错，电脑没有保存',
    'file-timeout': '文件传输中断了',
    'disk-full': '电脑的磁盘空间不够了',
    'file-failed': '电脑上保存文件失败',
    // 看整块显示器（协议文档 2.11）
    'desktop-off': '电脑上关了查看整个桌面（被控端配置里的 desktop）',
    'guard-failed': '电脑上没能关掉防录屏，看不了这块屏',
    'guard-on': '这块屏被防录屏盖着',
    // 解锁的结果（协议文档 4.6、2.9）
    'not-locked': '电脑没有锁屏',
    'no-service': '电脑上没装解锁服务',
    'bad-service': '电脑上的解锁服务要重新安装（版本太旧或没通过核实）',
    'rate-limited': '失败次数太多，15 分钟后再试',
    'still-locked': '没解开，请检查密码或 PIN',
    'no-logon-screen': '没找到电脑的登录界面，没有输入密码',
    'busy': '正在解锁，请稍候',
    // 隐私屏开着、解锁前要先盖却没盖上，被控端没有解锁（docs/11 第 4.4 节）
    'privacy-failed': '隐私屏没盖上，没有解锁。电脑上的解锁服务可能要重新安装；也可以先在菜单里“关闭隐私屏”再解锁',
    // 用记下的密码解锁的结果（协议文档 2.9"记住解锁密码"）；一般会直接弹出输入框，用不到这两句
    'saved-wrong': '记下的密码不对了（可能改过密码），已经删掉，请重新输入',
    'no-saved': '电脑上没有记下的密码了，请输入密码',
    'failed': '解锁失败',
    'bad-op': '电脑上的被控端不认这个命令，请升级被控端',
  };
  /** 不打开会话窗口就锁定、解锁，要被控端从这个版本起（协议文档 2.9） */
  const HOST_CMD_MIN_VERSION = '0.9.6';
  const UNLOCK_REPLY_TIMEOUT_MS = 30000;
  /** 开关隐私屏、忘掉记下的密码等回执的时间：电脑上盖、撤黑幕最多要十几秒（同安卓 PRIVACY_REPLY_TIMEOUT_MS） */
  const HOST_CMD_REPLY_TIMEOUT_MS = 20000;
  /** 关机、重启等回执的时间（协议文档 2.9 的 shutdown、restart，同安卓、鸿蒙） */
  const SHUTDOWN_REPLY_TIMEOUT_MS = 10000;
  /** 图片 id -> 收到回执时调用，参数是错误码，成功时是 'ok'（协议文档 4.5） */
  const imageWaiters = new Map();
  const WHEEL_PER_PIXEL = 1.2; // 浏览器滚轮一格约 100 像素，对应 Windows 的 120

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* 隐私模式下可能不可用 */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };

  // 旧版的"解锁时打开隐私屏"（rc.privacyOnUnlock）不用了：隐私屏的开关改成记在电脑上（docs/11 第 4.4 节），存下的值不再读
  /** 解锁框里"记住密码"上次勾没勾（默认勾）。只记这个选择，密码本身浏览器不存 */
  const REMEMBER_UNLOCK_KEY = 'rc.rememberUnlock';

  /** 设置页的开关（同安卓 data/SettingsStore.kt 的 AppSettings），记在本浏览器里 */
  const SETTINGS = {
    awake: { key: 'rc.awake', def: true }, // 看画面时保持屏幕常亮
    vibrate: { key: 'rc.vibrate', def: true }, // 长按时震动
    stats: { key: 'rc.stats', def: false }, // 显示统计信息
    clip: { key: 'rc.syncClip', def: true }, // 同步电脑剪贴板（协议文档 4.9）
    push: { key: 'rc.push', def: false }, // 新的提问和审批发系统通知（docs/09 第 13 节）
  };
  function setting(name) {
    const v = store.get(SETTINGS[name].key);
    return v === null ? SETTINGS[name].def : v === '1';
  }
  const setSetting = (name, on) => store.set(SETTINGS[name].key, on ? '1' : '0');

  /** 打开、新建会话和新建环境时最多等电脑多久（协议文档 2.5） */
  const OPEN_TIMEOUT_MS = 60000;
  /** Codex 历史聊天可能需要等待独立窗口载入后再核对。 */
  const CODEX_OPEN_TIMEOUT_MS = 190000;
  /** 关闭会话窗口：电脑最多等 3 秒窗口消失，再加上生成新列表和网络来回（协议文档 2.8） */
  const CLOSE_TIMEOUT_MS = 10000;
  /** 列目录、建文件夹的回执（新建环境） */
  const DIR_REPLY_TIMEOUT_MS = 15000;
  /** 要了显示器列表、电脑回的列表这么久一直不带，就是 0.9.35 以前的被控端（协议文档 2.11） */
  const DESKTOP_PROBE_MS = 2500;
  const CLOSE_UNSUPPORTED_TEXT = '从这里关闭会话窗口要电脑上的被控端 0.9.1 或更新的版本。可以让它现在升级，升级时被控端会重启，几十秒后自动重连。';

  /** 本浏览器的设备编号：第一次打开时随机生成，不是机密 */
  function deviceId() {
    let id = store.get('rc.device');
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      store.set('rc.device', id);
    }
    return id;
  }

  function deviceName() {
    const ua = navigator.userAgent;
    const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows'
      : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
    return os ? `浏览器（${os}）` : '浏览器';
  }

  let ws = null;
  let authed = false;
  let token = store.get('rc.token');
  let email = store.get('rc.email') || '';
  let iceServers = [];
  let retry = 1000;
  let retryTimer = null;

  let hosts = []; // 账号下的电脑 [{id, name, online}]
  let hostId = store.get('rc.host') || null; // 当前选中的电脑
  let pc = null;
  let dc = null;
  let pendingIce = [];
  let current = null; // 当前选中的窗口 { hwnd, title }；看整块显示器时 { hwnd: 0, title, screen }（协议文档 2.11）
  let windows = [];
  let wantHwnd = Number(store.get('rc.hwnd')) || 0; // 上次看的窗口，重连后自动选回去（看桌面不记）
  let wantCodexSession = null; // 绑定只在本次连接及其重连中保留，不写入本地存储
  let reselectTimer = null;
  /** 最近一次发 select 的时间：这期间到的窗口列表不再自动选一次，免得重复 select */
  let selectAt = 0;
  const isDesktop = () => !!current && Number.isInteger(current.screen);
  const isCodex = () => !!current && current.hwnd > 0 && !isDesktop() && current.codex === true;

  /** 电脑的显示器（协议文档 2.11）。desktopMode：null 还不知道，'on' 能看，'off' 电脑上关了 */
  let screens = [];
  let desktopMode = null;
  /** 最近一次要显示器列表的时间（判断被控端是不是太旧） */
  let screensAskedAt = 0;
  /** 用户同意过关掉防录屏：这一次看桌面期间重连、换屏不再问；页面藏到后台再回来要再问 */
  let guardConfirmed = false;
  /**
   * 会话面板有两行页签（同安卓）：上面选应用（Claude Code、Codex）或者"电脑桌面"，选了应用下面才分"已打开""全部会话"。
   * codexTab 是当前电脑选的应用（true 是 Codex，null 是还没定，见 decideApp），换电脑重新定；
   * listTab（open 已打开、all 全部会话）两个应用共用，看完"电脑桌面"（desktopTab）回来也还在原来那个
   */
  let codexTab = null;
  let listTab = 'open';
  let desktopTab = false;
  /** 正在看哪个列表：open 已打开、all 全部会话、desktop 电脑桌面 */
  const shownList = () => desktopTab ? 'desktop' : listTab;
  /** 窗口、显示器的旧缩略图：先到的列表不带图时沿用（协议文档 2.4"缩略图后补"） */
  const thumbCache = new Map();
  const screenThumbs = new Map();
  /** 手上的窗口列表是先到的那份（缩略图还没来） */
  let thumbsPending = false;

  /**
   * 电脑 id -> 被控端推来的状态 { lock: {locked, unlock, untrusted, saved}, key, privacy, v032 }（协议文档 2.9）；
   * 电脑下线、断开服务器时作废。privacy 是隐私屏开着没有：0.9.33 起是记在电脑上的开关（开着时从手机解锁先盖黑幕），
   * 0.9.32 是黑幕此刻盖没盖着，更旧的没有，当作没开；
   * v032 是被控端 0.9.32 起、认隐私屏和"记住解锁密码"（0.9.32 起的 host-state 总带布尔的 privacy，拿它认版本）
   */
  const hostStates = new Map();
  /** 数据通道上收到的锁屏状态（协议文档 4.6），只对正在看的这台电脑、这条画面连接有效 */
  let peerLock = null;
  /** 当前电脑回了窗口列表却没推过 host-state：被控端是 0.9.6 以前的版本，不认不连画面的命令 */
  let hostTooOld = false;
  /** 等回执的命令（解锁、开关隐私屏、忘掉记下的密码）的编号 -> 收到回执时调用（参数是错误码，成功时是 'ok'），via 是 peer 或 server */
  const cmdWaiters = new Map();
  let cmdSeq = 0;
  let unlocking = false;
  /** 解锁框是为哪台电脑打开的：提交时选的电脑换了就不发（输的是原来那台的密码） */
  let unlockFor = null;
  /** 正在等开关隐私屏的回执：要开时是 true、要关时是 false，没在等时是 null */
  let privacyBusy = null;
  /** 正在等"忘掉记下的解锁密码"的回执 */
  let forgetting = false;
  /** 正在等关机或重启的回执：'shutdown' / 'restart'，没在等时是 null。等着的时候"重启""关机"两项都不能点 */
  let powerBusy = null;

  /** 账号下配对过的开机器 [{ id, name, online }]（docs/14、协议文档 2.12） */
  let wakers = [];
  /** 正在开的电脑 { host, req, sent, timer }：sent 是开机器回了"发出去了"；电脑上线、等太久、出错时清掉 */
  let waking = null;
  /** 上次开机等了 3 分钟也没上线的那台电脑：提示条里说可能的原因 */
  let wakeFailedHost = null;
  /** 点了"添加开机器"、在等配对码 */
  let wakerCodeAsked = false;

  const currentHost = () => hosts.find((h) => h.id === hostId) || null;
  const hostOnline = () => {
    const h = currentHost();
    return !!h && h.online;
  };

  // ---------------------------------------------------------------- 账号：登录、注册、找回密码

  let authMode = 'login';
  let codeTimer = null;

  function authMessage(error, info) {
    el.authError.textContent = error || '';
    el.authError.hidden = !error;
    el.authInfo.textContent = info || '';
    el.authInfo.hidden = !info;
  }

  function setAuthMode(mode) {
    authMode = mode;
    const reg = mode === 'register';
    const forgot = mode === 'forgot';
    el.codeRow.hidden = !(reg || forgot);
    el.authHint.textContent = reg ? '用邮箱注册账号。电脑上的被控端和手机登录同一个账号，就能配对使用'
      : forgot ? '用邮箱验证码重新设置密码，所有已登录的设备都会下线'
        : '登录后查看和操作电脑上的会话窗口';
    el.password.placeholder = reg ? '设置密码（至少 8 位）' : forgot ? '新密码（至少 8 位）' : '密码';
    el.password.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    el.authSubmit.textContent = reg ? '注册并登录' : forgot ? '重置密码' : '登录';
    el.toLogin.hidden = mode === 'login';
    el.toRegister.hidden = reg;
    el.toForgot.hidden = forgot;
    authMessage('', '');
  }

  function showAuth(mode, error) {
    el.app.hidden = true;
    el.auth.hidden = false;
    setAuthMode(mode || 'login');
    if (error) authMessage(error, '');
    el.password.value = '';
    el.code.value = '';
    if (email && !el.email.value) el.email.value = email;
    (el.email.value ? el.password : el.email).focus();
  }

  /** 调账号接口；失败时抛出 { code, message, retryAfter } */
  async function api(path, body, bearer) {
    const headers = { 'content-type': 'application/json' };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    let res;
    try {
      res = await fetch(`api/auth/${path}`, { method: 'POST', headers, body: JSON.stringify(body || {}) });
    } catch {
      throw { message: '连不上服务器，请检查网络' };
    }
    let data = {};
    try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
    if (!res.ok) throw { code: data.error, message: data.message || `请求失败（HTTP ${res.status}）`, retryAfter: data.retryAfter };
    return data;
  }

  function startCodeCooldown(sec) {
    clearInterval(codeTimer);
    let left = Math.max(1, Math.round(sec));
    el.sendCode.disabled = true;
    const tick = () => {
      if (left <= 0) {
        clearInterval(codeTimer);
        el.sendCode.disabled = false;
        el.sendCode.textContent = '重新发送';
        return;
      }
      el.sendCode.textContent = `${left} 秒后重发`;
      left -= 1;
    };
    tick();
    codeTimer = setInterval(tick, 1000);
  }

  el.sendCode.addEventListener('click', async () => {
    const addr = el.email.value.trim();
    if (!addr) {
      authMessage('请先填写邮箱', '');
      el.email.focus();
      return;
    }
    el.sendCode.disabled = true;
    try {
      const r = await api('send-code', { email: addr, purpose: authMode === 'forgot' ? 'reset' : 'register' });
      authMessage('', authMode === 'forgot' ? '如果这个邮箱注册过，验证码已经发出，请查收' : '验证码已发出，请查收邮件（也看看垃圾邮件）');
      startCodeCooldown(r.cooldown || 60);
      el.code.focus();
    } catch (err) {
      authMessage(err.message, '');
      if (err.retryAfter) startCodeCooldown(err.retryAfter);
      else el.sendCode.disabled = false;
    }
  });

  el.authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const addr = el.email.value.trim();
    const pw = el.password.value;
    const code = el.code.value.trim();
    if (!addr || !pw) {
      authMessage('请填写邮箱和密码', '');
      return;
    }
    if (authMode !== 'login' && !/^\d{6}$/.test(code)) {
      authMessage('请填写邮件里的 6 位验证码', '');
      return;
    }
    el.authSubmit.disabled = true;
    authMessage('', '');
    try {
      if (authMode === 'forgot') {
        await api('reset-password', { email: addr, code, password: pw });
        history.replaceState(null, '', location.pathname);
        setAuthMode('login');
        el.password.value = '';
        authMessage('', '密码已重置，请用新密码登录');
        el.password.focus();
        return;
      }
      const device = { clientType: 'viewer', deviceId: deviceId(), deviceName: deviceName() };
      const r = authMode === 'register'
        ? await api('register', { email: addr, code, password: pw, ...device })
        : await api('login', { email: addr, password: pw, ...device });
      signedIn(r.token, r.email);
    } catch (err) {
      authMessage(err.message, '');
    } finally {
      el.authSubmit.disabled = false;
    }
  });

  for (const [link, mode] of [[el.toLogin, 'login'], [el.toRegister, 'register'], [el.toForgot, 'forgot']]) {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      history.replaceState(null, '', mode === 'login' ? location.pathname : `#${mode}`);
      setAuthMode(mode);
    });
  }

  function signedIn(newToken, newEmail) {
    token = newToken;
    email = newEmail;
    store.set('rc.token', token);
    store.set('rc.email', email);
    history.replaceState(null, '', location.pathname);
    el.password.value = '';
    el.code.value = '';
    el.accountEmail.textContent = email;
    showApp();
    refreshStatus();
    connect();
  }

  /** 清掉登录状态回到登录页，返回原来的令牌（用于通知服务器作废） */
  function signOut(error) {
    // 退出登录：先告诉正在控制的电脑不控制了（还连着服务器时才发得出去；登录失效时就不用了）
    releaseHost(hostId);
    const old = token;
    token = null;
    store.del('rc.token');
    clearTimeout(retryTimer);
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    authed = false;
    // 推送的公钥、等着的确认都是这次登录的
    webPushKey = '';
    pushTest = false;
    pushAsked = false;
    pushLost = false;
    pushRenewed = 0;
    clearTimeout(probeTimer);
    idsAtHide = null;
    listWhenVisible = false;
    current = null;
    wantCodexSession = null;
    hosts = [];
    windows = [];
    wakers = [];
    clearWaking();
    wakeFailedHost = null;
    closePeer();
    closePicker();
    forgetHostData();
    resetHostViews();
    closeOverlays();
    el.fontBar.hidden = true;
    showAuth('login', error);
    return old;
  }

  // ---------------------------------------------------------------- 界面状态

  function showApp() {
    el.auth.hidden = true;
    el.app.hidden = false;
    fitViewport();
  }

  function setDot(kind) {
    el.dot.className = 'dot ' + kind;
  }

  function setHint(text) {
    el.hint.textContent = text || '';
    el.hint.hidden = !text;
  }

  let toastTimer = null;
  function toast(text) {
    el.toast.textContent = text;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 2600);
  }

  const isLive = () => !!dc && dc.readyState === 'open';

  function refreshStatus() {
    el.curTitle.textContent = current ? current.title : '选择会话';
    const host = currentHost();
    if (!authed) {
      setDot('off');
      setHint('与服务器的连接已断开，正在重连…');
    } else if (!hosts.length) {
      setDot('off');
      setHint('这个账号还没有电脑登录。请在电脑上运行被控端，用同一个账号登录');
    } else if (!host) {
      setDot('wait');
      setHint('请选择要查看的电脑');
    } else if (!host.online) {
      setDot(waking && waking.host === host.id ? 'wait' : 'off');
      setHint(waking && waking.host === host.id ? `电脑「${host.name}」正在开机…` : `电脑「${host.name}」不在线`);
    } else if (!current) {
      setDot('wait');
      setHint('请选择要查看的会话');
    } else if (pc && pc.connectionState === 'connected' && el.video.videoWidth) {
      setDot('on');
      setHint('');
    } else {
      setDot('wait');
      setHint('正在连接画面…');
    }
    syncBars();
    syncStats();
    renderHostUi();
  }

  // ---------------------------------------------------------------- 信令

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  /**
   * 告诉电脑不再控制它了（host-cmd 的 release，被控端 0.9.32 起，docs/11 第 4.2 节）：被控端马上关掉为这次控制开的虚拟屏、
   * 不再防息屏（0.9.32 还会把开着的隐私屏先锁屏再撤，0.9.33 起隐私屏一直盖着）。换到别的电脑、退出登录时发；页面只是切到后台时不发（回个消息就不该算结束）。
   * 只发给推过 host-state 的电脑（认 host-cmd）；0.9.32 以前的回 bad-op，不带 req 就没有回执，不影响什么
   */
  function releaseHost(id) {
    if (id && authed && hostStates.has(id)) send({ type: 'host-cmd', host: id, op: 'release' });
  }

  /** 发给当前所选电脑的消息 */
  function sendHost(obj) {
    if (hostId) send({ ...obj, host: hostId });
  }

  /** 页面藏在后台时连上服务器、电脑上线，没要窗口列表，等回到前台再要 */
  let listWhenVisible = false;

  /**
   * 连上服务器、电脑上线时自动要窗口列表。页面藏在后台（切到别的标签页、手机 App 退到后台）时不要：
   * 被控端会当成在控制这台电脑，防息屏、开虚拟屏（docs/11 第 4.2 节）；记下来，回到前台时再要（见 visibilitychange）
   */
  function requestList() {
    if (!hostOnline()) return;
    if (document.hidden) {
      listWhenVisible = true;
      return;
    }
    listWhenVisible = false;
    // 缩略图可以后补（协议文档 2.4）；停在"电脑桌面"页签、正在看整块屏时连显示器列表一起要（2.11）
    const msg = { type: 'list', thumbs: 'later' };
    if (isDesktop() || (desktopTab && !el.picker.hidden)) {
      msg.screens = true;
      screensAskedAt = Date.now();
      // 被控端太旧时一直不带显示器列表：过一会儿再画一次"电脑桌面"，说明要升级
      setTimeout(() => { if (desktopTab && !el.picker.hidden) renderPicker(); }, DESKTOP_PROBE_MS + 100);
    }
    sendHost(msg);
  }

  function wsUrl() {
    const u = new URL('ws', location.href);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return u.href;
  }

  function connect() {
    clearTimeout(retryTimer);
    if (!token) return;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    authed = false;
    const sock = new WebSocket(wsUrl());
    ws = sock;
    sock.onopen = () => sock.send(JSON.stringify({ type: 'auth', role: 'viewer', token, proto: PROTO, client: CLIENT }));
    sock.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      onMessage(msg).catch((err) => console.error(err));
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      authed = false;
      // 服务器会通知电脑这个控制端已离开，画面连接随之作废；电脑的状态也作废，重连后电脑会再推。
      // 审批卡片先留着（正在填的说明、选项不丢），重连后电脑推来的新列表会整份替换
      closePeer();
      forgetHostData({ keepApprovals: true });
      // 等着的回执（打开会话、列目录）发给的是这条旧连接，不会再来了
      if (opening) {
        stopOpening();
        toast('与服务器的连接断开了，请稍后再试');
      }
      newEnvUi.close();
      downloadsUi.close();
      // 开机指令的回执会回到这条旧连接上，不会再来了；已经发出去的照样等电脑上线
      if (waking && !waking.sent) clearWaking();
      wakerCodeAsked = false;
      // 打开通知的登记没等到回复：重连后重新登记，还要那条确认
      if (pushAsked) {
        pushAsked = false;
        pushTest = true;
      }
      refreshStatus();
      if (!token) return;
      retryTimer = setTimeout(connect, retry);
      retry = Math.min(retry * 2, 10000);
    };
    sock.onerror = () => {};
  }

  /** 选电脑：记住的那台还在就用它；否则只有一台（在线）时自动选上 */
  function chooseHost() {
    if (hostId && hosts.some((h) => h.id === hostId)) return;
    const online = hosts.filter((h) => h.online);
    const pick = online.length === 1 ? online[0] : hosts.length === 1 ? hosts[0] : null;
    setHost(pick ? pick.id : null);
  }

  function setHost(id) {
    if (id === hostId) return;
    if (hostId && pc) sendHost({ type: 'stop' });
    // 换到别的电脑：告诉原来那台不控制了（马上关虚拟屏；0.9.32 还会把开着的隐私屏先锁屏再撤）。原来那台下线、被删掉了就不用发
    releaseHost(hostId);
    closePeer();
    current = null;
    windows = [];
    hostId = id;
    hostTooOld = false;
    resetHostViews();
    // 解锁框是为原来那台开的（标题、"记住密码"都是那台的）：关掉、清掉输了一半的密码。提交时还会再核对一次
    if (!el.unlockDlg.hidden && unlockFor !== id) {
      closeUnlock();
      toast('选的电脑换了，解锁框已经关掉，密码没有发出去');
    }
    if (id) store.set('rc.host', id);
    else store.del('rc.host');
    wantHwnd = 0;
    wantCodexSession = null;
    store.del('rc.hwnd');
  }

  /** 不管是不是当前所选的电脑都要处理的消息：审批推给所有控制端，状态按电脑分别记 */
  const ANY_HOST_TYPES = new Set(['error', 'approvals', 'approval-result', 'host-state', 'host-cmd-result', 'wake-result', 'host-rename-result']);

  async function onMessage(msg) {
    // 电脑发来的其它消息只处理当前所选的那台
    if (typeof msg.host === 'string' && !ANY_HOST_TYPES.has(msg.type) && msg.host !== hostId) return;

    switch (msg.type) {
      case 'auth-ok':
        authed = true;
        authedAt = Date.now();
        retry = 1000;
        iceServers = Array.isArray(msg.iceServers) ? msg.iceServers : [];
        hosts = Array.isArray(msg.hosts) ? msg.hosts : [];
        wakers = Array.isArray(msg.wakers) ? msg.wakers : [];
        webPushKey = typeof msg.webPushKey === 'string' ? msg.webPushKey : '';
        pruneOfflineHosts();
        checkWaking();
        if (msg.email) {
          email = msg.email;
          store.set('rc.email', email);
        }
        el.accountEmail.textContent = email;
        chooseHost();
        showApp();
        renderHostTabs();
        refreshStatus();
        if (hostOnline()) requestList();
        else if (hosts.length) openPicker();
        syncPush();
        if (!el.settings.hidden) openSettings(); // 没连上就打开了的：通知开关、电脑版本要连上才知道
        break;

      case 'auth-fail':
        if (msg.reason === 'locked') {
          toast('连接失败次数太多，稍后自动重试');
          retry = 60000;
          break;
        }
        signOut(msg.reason === 'bad-proto' ? '网页版本太旧，请刷新页面'
          : msg.reason === 'revoked' ? '账号已在别处退出登录或修改了密码，请重新登录'
            : '登录已过期，请重新登录');
        break;

      case 'hosts': {
        const wasOnline = hostOnline();
        hosts = Array.isArray(msg.hosts) ? msg.hosts : [];
        pruneOfflineHosts();
        checkWaking();
        if (hostId && !hosts.some((h) => h.id === hostId)) setHost(null);
        chooseHost();
        renderHostTabs();
        if (wasOnline && !hostOnline()) {
          stopOpening();
          closePeer();
        }
        if (hostOnline() && (!wasOnline || !windows.length)) requestList();
        if (!el.picker.hidden) renderPicker();
        refreshStatus();
        break;
      }

      case 'windows':
        onWindows(msg);
        break;

      case 'offer':
        await onOffer(msg);
        break;

      case 'ice':
        if (!msg.candidate) break;
        if (pc && pc.remoteDescription) await pc.addIceCandidate(msg.candidate).catch(() => {});
        else pendingIce.push(msg.candidate);
        break;

      case 'selected':
        if ('previousHwnd' in msg) {
          if (!pc || selectAt || opening || !RcSessions.followsCodex(msg, current, wantHwnd, wantCodexSession)) break;
          // 电脑已经切到独立窗口，断线时直接选回它。会话编号仍然只保存在内存里。
          wantHwnd = msg.hwnd;
          wantCodexSession = msg.codexSession;
          store.set('rc.hwnd', String(wantHwnd));
        }
        current = currentFrom(msg);
        selectAt = 0;
        resetView();
        refreshStatus();
        break;

      case 'window-closed':
        toast(isDesktop() ? '这块屏已经没有了' : '该窗口已关闭');
        current = null;
        wantCodexSession = null;
        closePeer();
        refreshStatus();
        openPicker();
        break;

      case 'approvals':
        if (typeof msg.host !== 'string') break;
        approvalsByHost.set(msg.host, (Array.isArray(msg.list) ? msg.list : []).map(RcApprovals.normalize).filter(Boolean));
        publishApprovals();
        break;

      case 'approval-result':
        onApprovalResult(msg);
        break;

      case 'host-state':
        if (typeof msg.host !== 'string') break;
        hostStates.set(msg.host, {
          lock: lockFrom(msg.lock),
          tile: tileFrom(msg.tile),
          key: typeof msg.key === 'string' && msg.key ? msg.key : null,
          privacy: msg.privacy === true,
          v032: typeof msg.privacy === 'boolean',
        });
        if (msg.host === hostId) hostTooOld = false;
        refreshStatus();
        break;

      case 'host-cmd-result':
        if (typeof msg.req === 'string' && cmdWaiters.has(msg.req)) {
          cmdWaiters.get(msg.req).done(msg.ok === true ? 'ok' : (typeof msg.code === 'string' && msg.code) || 'failed', msg);
        }
        break;

      case 'sessions':
        onSessions(msg);
        break;

      case 'session-opened':
        onSessionOpened(msg);
        break;

      case 'session-failed':
        if (opening && opening.req === msg.req) {
          stopOpening();
          toast(sessionErrorText(typeof msg.code === 'string' ? msg.code : 'failed'));
        }
        break;

      case 'close-window-result':
        onCloseResult(msg);
        break;

      case 'host-update-state':
        hostUpdate = msg;
        renderSettings();
        break;

      case 'wakers':
        wakers = Array.isArray(msg.wakers) ? msg.wakers : [];
        renderSettings();
        refreshStatus();
        break;

      case 'waker-code':
        onWakerCode(msg);
        break;

      case 'wake-result':
        onWakeResult(msg);
        break;

      case 'host-rename-result':
        toast(msg.ok !== true ? RENAME_ERROR_TEXT[msg.code] || '备注名没有改成'
          : msg.name ? `备注名已改成「${msg.name}」` : '已恢复电脑原来的名字');
        break;

      case 'push-register-result':
        // 平时注册的结果只记一下，不打扰用户（服务器可能还不认 push-register）；用户刚在设置里打开通知时才说
        console.info('push-register-result', msg.ok === true ? 'ok' : msg.code || msg.error || '');
        clearTimeout(probeTimer);
        if (msg.error === 'gone') renewPush(msg.token).catch((err) => console.error(err));
        else if (pushAsked) onPushAnswer(msg.ok === true);
        break;

      case 'error':
        if (msg.host !== hostId) break;
        selectAt = 0;
        if (msg.code === 'guard-on' && Number.isInteger(msg.screen)) {
          // 列表拉到之后才打开的防录屏：原来在看的画面不变，问用户要不要关（协议文档 2.11）
          current = guardReturn;
          guardConfirmed = false;
          refreshStatus();
          askGuard(screens.find((s) => s.screen === msg.screen) || { screen: msg.screen, title: `屏幕 ${msg.screen}` });
          break;
        }
        toast(ERROR_TEXT[msg.code] || '操作失败');
        if (msg.code === 'codex-changed') {
          // 绑定失效时停止重选，等待用户明确选定会话或窗口。
          if (pc) sendHost({ type: 'stop' });
          closePeer();
          current = null;
          wantHwnd = 0;
          wantCodexSession = null;
          store.del('rc.hwnd');
          refreshStatus();
          codexTab = true;
          openPicker('all');
          refreshTab();
          break;
        }
        if (msg.code === 'host-offline') { stopOpening(); closePeer(); refreshStatus(); }
        if (msg.code === 'desktop-off') desktopMode = 'off';
        if (msg.code === 'capture-failed' || ((msg.code === 'guard-failed' || msg.code === 'desktop-off') && !el.video.videoWidth)) {
          current = null;
          refreshStatus();
          openPicker(msg.code === 'capture-failed' && !Number.isInteger(msg.screen) ? undefined : 'desktop');
        }
        break;

      default:
    }
  }

  // ---------------------------------------------------------------- WebRTC

  function closePeer() {
    clearTimeout(reselectTimer);
    selectAt = 0;
    pendingIce = [];
    for (const done of [...imageWaiters.values()]) done('closed');
    for (const w of [...cmdWaiters.values()]) if (w.via === 'peer') w.done('closed');
    peerLock = null;
    peerTile = null;
    fileMax = null;
    getMax = null;
    clipParts = null;
    stopStats();
    if (dc) { dc.onclose = null; dc = null; }
    if (pc) {
      pc.onconnectionstatechange = null;
      pc.ontrack = null;
      try { pc.close(); } catch { /* ignore */ }
      pc = null;
    }
    el.video.srcObject = null;
  }

  async function onOffer(msg) {
    closePeer();
    let conn;
    try {
      conn = new RTCPeerConnection({ iceServers });
    } catch (err) {
      sendHost({ type: 'stop' });
      refreshStatus();
      throw err;
    }
    pc = conn;
    current = currentFrom(msg);

    conn.ontrack = (e) => {
      try { e.receiver.jitterBufferTarget = 0; } catch { /* 不支持就用默认缓冲 */ }
      el.video.srcObject = e.streams[0] || new MediaStream([e.track]);
      el.video.play().catch(() => {});
    };
    conn.ondatachannel = (e) => {
      dc = e.channel;
      dc.onopen = refreshStatus;
      dc.onclose = refreshStatus;
      dc.onmessage = (m) => {
        let ev;
        try { ev = JSON.parse(m.data); } catch { return; }
        // 带 id 的是图片回执（协议文档 4.5）
        if ((ev.t === 'img-ok' || ev.t === 'err') && typeof ev.id === 'string' && imageWaiters.has(ev.id)) {
          imageWaiters.get(ev.id)(ev.t === 'img-ok' ? 'ok' : ev.code || 'unknown');
          return;
        }
        // 锁屏状态和解锁回执（协议文档 4.6）
        if (ev.t === 'lock') {
          peerLock = lockFrom(ev);
          refreshStatus();
          return;
        }
        // 平铺状态（4.7）、能不能收文件（4.8）、电脑上新复制的文字（4.9）
        if (ev.t === 'tile-state') {
          peerTile = tileFrom(ev);
          renderHostUi();
          return;
        }
        if (ev.t === 'file-caps') {
          fileMax = Number.isFinite(ev.max) && ev.max > 0 ? ev.max : null;
          // 能下载的单个文件上限（协议文档 4.10，被控端 0.9.43 起）：没有这个字段是旧版被控端，0 是电脑上不让下载
          getMax = Number.isFinite(ev.get) && ev.get >= 0 ? ev.get : null;
          return;
        }
        if (ev.t === 'clip') {
          onClip(ev);
          return;
        }
        if (ev.t === 'clip-skip') {
          if (setting('clip') && ev.code === 'too-large') toast('电脑上复制的文字太长，没有同步过来');
          return;
        }
        if (ev.t === 'unlock-result') {
          const w = typeof ev.id === 'string' && cmdWaiters.get(ev.id);
          if (w) w.done(ev.ok === true ? 'ok' : (typeof ev.code === 'string' && ev.code) || 'failed');
          return;
        }
        if (ev.t === 'err') toast(ERROR_TEXT[ev.code] || '操作失败');
      };
    };
    conn.onicecandidate = (e) => {
      if (e.candidate) sendHost({ type: 'ice', candidate: e.candidate });
    };
    conn.onconnectionstatechange = () => {
      if (pc !== conn) return;
      refreshStatus();
      clearTimeout(reselectTimer);
      if (conn.connectionState === 'failed' || conn.connectionState === 'disconnected') {
        // 网络抖动后自己恢复不了：先让电脑关掉旧连接，再重新要一次画面
        reselectTimer = setTimeout(() => {
          if (pc === conn && conn.connectionState !== 'connected' && current && authed && hostOnline()) {
            const again = selectMsg(current);
            sendHost({ type: 'stop' });
            closePeer();
            if (!opening) {
              selectAt = Date.now();
              sendHost(again);
            }
            refreshStatus();
          }
        }, conn.connectionState === 'failed' ? 300 : 5000);
      }
    };

    try {
      await conn.setRemoteDescription(msg.sdp);
      if (pc !== conn) return;
      const candidates = pendingIce;
      pendingIce = [];
      for (const c of candidates) await conn.addIceCandidate(c).catch(() => {});
      await conn.setLocalDescription(await conn.createAnswer());
    } catch (err) {
      if (pc !== conn) return;
      // 不保留协商失败的连接，下一次选择需要电脑重新发 offer。
      sendHost({ type: 'stop' });
      closePeer();
      refreshStatus();
      throw err;
    }
    if (pc !== conn) return;
    sendHost({ type: 'answer', sdp: conn.localDescription });
    resetView();
    refreshStatus();
  }

  /** offer、selected 里的窗口：看整块屏时带 screen、hwnd 是 0（协议文档 2.11） */
  function currentFrom(msg) {
    const c = { hwnd: Number(msg.hwnd) || 0, title: typeof msg.title === 'string' ? msg.title : '' };
    c.codex = RcSessions.isCodexWindow(msg);
    if (Number.isInteger(msg.screen) && msg.screen > 0) {
      c.screen = msg.screen;
      if (!c.title) c.title = `屏幕 ${msg.screen}`;
    }
    return c;
  }

  /** 重新要一次画面用的 select：看整块屏时带 screen，同意过关防录屏就带 guardOff（重连时不再问） */
  function selectMsg(c) {
    if (Number.isInteger(c.screen)) return guardConfirmed ? { type: 'select', screen: c.screen, guardOff: true } : { type: 'select', screen: c.screen };
    return RcSessions.windowSelect(c.hwnd, false, c.hwnd === wantHwnd ? wantCodexSession : null);
  }

  /**
   * byUser：用户亲手点的窗口，带 unlock，电脑锁着、记着解锁密码时被控端 0.9.33 起先用它解开（docs/06"记住解锁密码"）。
   * 回到上次看的窗口是自己选的，不带，免得没人操作时把电脑解开
   */
  function select(w, byUser = false, codexSession = null) {
    current = currentFrom(w);
    wantHwnd = w.hwnd;
    wantCodexSession = byUser ? null : codexSession;
    selectAt = Date.now();
    store.set('rc.hwnd', String(w.hwnd));
    sendHost(RcSessions.windowSelect(w.hwnd, byUser, wantCodexSession));
    closePicker();
    refreshStatus();
  }

  /** 电脑回 guard-on 时退回到原来在看的（协议文档 2.11："原来在看的画面不变"） */
  let guardReturn = null;

  /**
   * 看某块显示器（协议文档 2.11）。guardOff：用户同意了先关掉防录屏。不记成"上次看的"，重开页面不会自动回到桌面。
   * byUser 同 select：用户亲手点的才带 unlock
   */
  function selectScreen(s, guardOff = false, byUser = true) {
    wantCodexSession = null;
    guardReturn = current;
    current = { hwnd: 0, title: s.title || `屏幕 ${s.screen}`, screen: s.screen };
    selectAt = Date.now();
    const msg = { type: 'select', screen: s.screen };
    if (byUser) msg.unlock = true;
    if (guardOff) msg.guardOff = true;
    sendHost(msg);
    closePicker();
    refreshStatus();
  }

  /** 点了一块屏：被防录屏盖着就先问（用户要求关之前二次确认，同安卓 RemoteController.selectScreen） */
  function pickScreen(s) {
    if (s.guarded) {
      askGuard(s);
      return;
    }
    guardConfirmed = false;
    selectScreen(s, false);
  }

  function askGuard(s) {
    const name = s.title || `屏幕 ${s.screen}`;
    ask({
      title: '关掉电脑上的防录屏？',
      text: `「${name}」被防录屏（ScreenCheat）盖着，截出来是全黑的。要看它得先关掉防录屏，这期间电脑上的录屏软件也能录到真实画面。离开桌面画面几秒后会自动重新打开。`,
      ok: '关掉并查看',
    }, () => {
      guardConfirmed = true;
      selectScreen(s, true);
    }, () => {
      // 还没有画面（等着确认时）就回列表
      if (!el.video.videoWidth) {
        current = null;
        refreshStatus();
        openPicker('desktop');
      }
    });
  }

  /** 电脑回的窗口列表（协议文档 2.4）：缩略图可能后补；要了显示器时还带 screens（2.11） */
  function onWindows(msg) {
    const list = (Array.isArray(msg.list) ? msg.list : []).filter((w) => w && Number.isFinite(w.hwnd));
    if (msg.thumbs === 'pending') {
      // 先到的这份没有图：沿用同一个窗口上一次的
      for (const w of list) if (!w.thumb && thumbCache.has(w.hwnd)) w.thumb = thumbCache.get(w.hwnd);
    } else {
      thumbCache.clear();
      for (const w of list) if (typeof w.thumb === 'string') thumbCache.set(w.hwnd, w.thumb);
    }
    windows = list;
    thumbsPending = msg.thumbs === 'pending';
    // 关掉了的窗口不用再等回执
    for (const [hwnd, c] of [...closing]) {
      if (!windows.some((w) => w.hwnd === hwnd)) {
        clearTimeout(c.timer);
        closing.delete(hwnd);
      }
    }
    if (msg.desktop === 'on' || msg.desktop === 'off') {
      desktopMode = msg.desktop;
      const got = (Array.isArray(msg.screens) ? msg.screens : []).filter((s) => s && Number.isInteger(s.screen));
      if (msg.thumbs === 'pending') {
        for (const s of got) if (!s.thumb && !s.guarded && screenThumbs.has(s.screen)) s.thumb = screenThumbs.get(s.screen);
      } else {
        screenThumbs.clear();
        for (const s of got) if (typeof s.thumb === 'string') screenThumbs.set(s.screen, s.thumb);
      }
      screens = got;
    }
    decideApp();
    // host-state 总比这个控制端的第一份 windows 先到；回了列表还没有，就是旧版被控端（协议文档 2.9）
    hostTooOld = !hostStates.has(hostId);
    renderPicker();
    // 等待打开、select 回执或 WebRTC 数据通道就绪时，旧列表只刷新卡片。
    if (RcSessions.canAutoSelect({ opening, pc, thumbs: msg.thumbs, selectAt, now: Date.now() })) {
      if (isDesktop()) {
        const s = screens.find((x) => x.screen === current.screen);
        if (s && (!s.guarded || guardConfirmed)) selectScreen(s, !!s.guarded && guardConfirmed, false);
        else if (desktopMode !== null) { current = null; openPicker('desktop'); }
      } else {
        const again = windows.find((w) => w.hwnd === (current ? current.hwnd : wantHwnd));
        if (again) select(again, false, again.hwnd === wantHwnd ? wantCodexSession : null);
        else { current = null; openPicker(); }
      }
    }
    refreshStatus();
  }

  // ---------------------------------------------------------------- 选电脑、选会话

  /**
   * 会话面板上的电脑栏：账号下每台电脑一个标签（只有一台也显示）。左边点名字切到这台；
   * 右边的"⋮"弹出这台电脑的操作菜单（开机、关机、重启、锁屏……），不是当前这台的先切过去。
   * 起过备注名的（协议文档 2.13）宽屏时下面再用小字写原名；重画不改变滚到了哪里
   */
  function renderHostTabs() {
    const { scrollLeft, scrollTop } = el.hostTabs;
    el.hostTabs.textContent = '';
    for (const h of hosts) {
      const tab = document.createElement('div');
      tab.className = 'host-tab' + (h.id === hostId ? ' current' : '') + (h.online ? '' : ' offline');
      tab.dataset.host = h.id;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'host-tab-name';
      const dot = document.createElement('span');
      dot.className = 'dot ' + (h.online ? 'on' : 'off');
      const name = span('host-tab-label', '');
      name.append(span('host-tab-title', h.online ? h.name : `${h.name}（离线）`));
      if (h.realName) name.append(span('host-tab-real', h.realName));
      b.title = h.realName ? `${h.name}（${h.realName}）` : h.name;
      b.append(dot, name);
      b.addEventListener('click', () => switchHost(h.id));
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'host-tab-more';
      more.textContent = '⋮';
      more.title = `「${h.name}」的操作`;
      more.setAttribute('aria-label', `「${h.name}」的操作`);
      more.setAttribute('aria-haspopup', 'menu');
      more.addEventListener('click', () => {
        switchHost(h.id);
        // 切过去以后电脑栏重画过（之后也可能再重画），每次都按现在画着的那个"⋮"定位
        openHostMenu(() => hostTabMore(h.id));
      });
      tab.append(b, more);
      el.hostTabs.append(tab);
    }
    el.hostTabs.scrollLeft = scrollLeft;
    el.hostTabs.scrollTop = scrollTop;
  }

  /** 电脑多、当前这台没露出来（或只露出一半）时，把电脑栏滚到看得见它 */
  function revealHostTab() {
    const tab = el.hostTabs.querySelector('.host-tab.current');
    if (tab) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // 窄屏时电脑排成横的一行：鼠标滚轮只会竖着滚，换成横着滚（触摸屏、触控板本来就能横着滑）。Ctrl 加滚轮是缩放页面，不拦
  el.hostTabs.addEventListener('wheel', (e) => {
    if (e.ctrlKey || el.hostTabs.scrollWidth <= el.hostTabs.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    e.preventDefault();
    el.hostTabs.scrollLeft += e.deltaY;
  }, { passive: false });

  /** 电脑栏上点了某台电脑（名字或"⋮"）：不是当前这台就切过去 */
  function switchHost(id) {
    if (id === hostId) return;
    setHost(id);
    renderHostTabs();
    revealHostTab();
    renderPicker();
    refreshStatus();
    refreshTab();
  }

  /** 列表为空、电脑不在线时的说明；都正常时返回空串 */
  function hostEmptyText() {
    return !hosts.length ? '这个账号还没有电脑登录被控端'
      : !hostId ? '请先在上面选一台电脑'
        : !hostOnline() ? '这台电脑不在线' : '';
  }

  function emptyRow(box, text) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = text;
    box.append(empty);
  }

  /** 这台电脑还没选过应用时，按它开着的窗口、有的会话定一个；定过、用户点过的不改 */
  function decideApp() {
    codexTab = RcSessions.pickApp({ codex: codexTab, windows, currentHwnd: current?.hwnd || wantHwnd, groups: sessionsState.groups });
  }

  function markTab(b, on) {
    b.classList.toggle('current', on);
    b.setAttribute('aria-selected', String(on));
  }

  /** 会话面板：标题是电脑的名字，下面两行页签，各个列表各画各的 */
  function renderPicker() {
    const h = currentHost();
    el.pickerTitle.textContent = h ? h.name : '选择会话';
    const top = desktopTab ? 'desktop' : codexTab ? 'codex' : 'claude';
    for (const b of el.tabs.querySelectorAll('button[data-tab]')) markTab(b, b.dataset.tab === top);
    for (const b of el.listTabs.querySelectorAll('button[data-list]')) markTab(b, b.dataset.list === listTab);
    // 个数只算选中的应用；没有、还不知道（没读过会话目录）时不写
    const n = RcSessions.appCounts(codexTab === true, windows, sessionsState.groups);
    el.openCount.textContent = n.open || '';
    el.allCount.textContent = n.all || '';
    const shown = shownList();
    el.listTabs.hidden = desktopTab;
    el.list.hidden = shown !== 'open';
    el.allList.hidden = shown !== 'all';
    el.deskList.hidden = shown !== 'desktop';
    if (shown === 'open') renderOpen();
    else if (shown === 'all') renderAll();
    else renderDesk();
  }

  /** "已打开"：窗口网格，卡片右上角能关掉电脑上的窗口（协议文档 2.8） */
  const openList = RcSessions.createOpenList({ box: el.list, drawCards: drawOpenCards });

  function renderOpen() {
    openList.render({ hostId, codex: codexTab === true, windows, emptyHint: hostEmptyText() });
  }

  function drawOpenCards(visible) {
    for (const w of visible) {
      const wrap = document.createElement('div');
      wrap.className = 'win-wrap';
      const btn = document.createElement('button');
      btn.type = 'button';
      const busy = closing.has(w.hwnd);
      btn.className = 'win' + (current && !isDesktop() && current.hwnd === w.hwnd ? ' current' : '') + (busy ? ' closing' : '');
      if (typeof w.thumb === 'string' && w.thumb.startsWith('data:image/')) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = w.thumb;
        btn.append(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'noimg';
        // 新出现的窗口图还没到时先空着，不显示"无预览"
        ph.textContent = w.minimized ? '已最小化' : thumbsPending ? '' : '无预览';
        btn.append(ph);
      }
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = RcSessions.isCodexWindow(w) ? String(w.title || '').replace(/^Codex · /, '') || 'Codex' : w.title;
      btn.append(name);
      btn.addEventListener('click', () => select(w, true));
      wrap.append(btn);
      if (RcSessions.showCloseButton(w)) {
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'win-close';
        x.title = RcSessions.isCodexWindow(w) ? '关闭 Codex 独立窗口，保留聊天记录' : '关掉电脑上的这个窗口（会话不删，在"全部会话"里能再打开）';
        x.setAttribute('aria-label', `关闭「${w.title}」`);
        const dot = document.createElement('span');
        if (busy) dot.append(Object.assign(document.createElement('span'), { className: 'spinner' }));
        else dot.textContent = '✕';
        x.append(dot);
        x.disabled = busy;
        x.addEventListener('click', (e) => {
          e.stopPropagation();
          closeWindow(w);
        });
        wrap.append(x);
      }
      el.list.append(wrap);
    }
  }

  /** "电脑桌面"：一块显示器一张卡片（协议文档 2.11） */
  function renderDesk() {
    const box = el.deskList;
    box.textContent = '';
    const bad = hostEmptyText();
    if (bad) return emptyRow(box, bad);
    if (desktopMode === 'off') return emptyRow(box, '电脑上关了查看整个桌面（被控端配置里的 desktop）');
    if (desktopMode === null) {
      return emptyRow(box, screensAskedAt && Date.now() - screensAskedAt > DESKTOP_PROBE_MS
        ? '电脑上的被控端版本太旧，升级到 0.9.35 以后才能看整个桌面'
        : '正在读取电脑的显示器…');
    }
    if (!screens.length) return emptyRow(box, '电脑上没有找到显示器');
    for (const s of screens) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'screen-card' + (isDesktop() && current.screen === s.screen ? ' current' : '');
      const ratio = s.width > 0 && s.height > 0 ? `${s.width} / ${s.height}` : '16 / 9';
      if (s.guarded) {
        const ph = document.createElement('div');
        ph.className = 'noimg';
        ph.style.aspectRatio = ratio;
        const lock = document.createElement('span');
        lock.className = 'lock';
        lock.textContent = '🔒';
        ph.append(lock, document.createTextNode('防录屏开着，点进去先确认关掉'));
        b.append(ph);
      } else if (typeof s.thumb === 'string' && s.thumb.startsWith('data:image/')) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = s.thumb;
        img.style.aspectRatio = ratio;
        b.append(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'noimg';
        ph.style.aspectRatio = ratio;
        b.append(ph);
      }
      const name = document.createElement('div');
      name.className = 'screen-name';
      name.textContent = s.title || `屏幕 ${s.screen}`;
      if (s.primary) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = '主屏';
        name.append(tag);
      }
      const sub = document.createElement('div');
      sub.className = 'screen-sub';
      sub.textContent = [s.name, s.width && s.height ? `${s.width}×${s.height}` : ''].filter(Boolean).join(' · ');
      b.append(name, sub);
      b.addEventListener('click', () => pickScreen(s));
      box.append(b);
    }
  }

  /** 打开会话面板，[shown] 是要停在哪个列表（open、all、desktop），不带时停在原来的 */
  function openPicker(shown) {
    if (shown) desktopTab = shown === 'desktop';
    if (shown && !desktopTab) listTab = shown;
    renderHostTabs();
    renderPicker();
    const wasHidden = el.picker.hidden;
    el.picker.hidden = false;
    if (wasHidden) revealHostTab();
    // 刚连上、换了电脑时面板是等窗口列表来了自己打开的，会话目录还没要过
    if (!desktopTab && !sessionsState.groups) requestSessionsOnce();
  }

  function closePicker() {
    el.picker.hidden = true;
  }

  /**
   * 刷新正在看的列表：已打开、电脑桌面要窗口列表（桌面带 screens），全部会话要会话目录。
   * 已打开连会话目录一起要（同安卓）："全部会话"的个数要它，没开窗口时停在哪个应用也看它
   */
  function refreshTab() {
    if (!hostOnline()) return;
    const shown = shownList();
    if (shown === 'all') return requestSessions();
    requestList();
    if (shown === 'open') requestSessionsOnce();
  }

  $('btnPick').addEventListener('click', () => {
    openPicker();
    refreshTab();
  });
  $('btnRefresh').addEventListener('click', refreshTab);
  $('btnClose').addEventListener('click', closePicker);
  el.picker.addEventListener('click', (e) => {
    if (e.target === el.picker) closePicker();
  });
  el.tabs.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b) return;
    const wasDesktop = desktopTab;
    desktopTab = b.dataset.tab === 'desktop';
    if (!desktopTab) codexTab = b.dataset.tab === 'codex';
    renderPicker();
    // 两个应用的列表是一起要来的，互相切换只是换着看，不用再要
    if (wasDesktop !== desktopTab) refreshTab();
  });
  el.listTabs.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-list]');
    if (!b || b.dataset.list === listTab) return;
    listTab = b.dataset.list;
    renderPicker();
    refreshTab();
  });

  // ---------------------------------------------------------------- 关闭会话窗口（协议文档 2.8）

  /** 正在关的窗口：hwnd -> { req, title, codex, timer } */
  const closing = new Map();

  function closeWindow(w) {
    if (!authed || !hostOnline()) return toast('这台电脑不在线');
    if (!RcSessions.showCloseButton(w)) return;
    if (w.closable !== true) {
      askUpgrade(CLOSE_UNSUPPORTED_TEXT);
      return;
    }
    if (closing.has(w.hwnd)) return;
    const req = `c${Date.now().toString(36)}${++cmdSeq}`;
    const timer = setTimeout(() => {
      const c = closing.get(w.hwnd);
      if (!c || c.req !== req) return;
      closing.delete(w.hwnd);
      renderPicker();
      toast('电脑没有回应');
      requestList();
    }, CLOSE_TIMEOUT_MS);
    closing.set(w.hwnd, { req, title: w.title, codex: RcSessions.isCodexWindow(w), timer });
    sendHost({ type: 'close-window', hwnd: w.hwnd, title: w.title, req });
    renderPicker();
  }

  function onCloseResult(msg) {
    const entry = [...closing].find(([, c]) => c.req === msg.req);
    if (!entry) return;
    const [hwnd, c] = entry;
    clearTimeout(c.timer);
    closing.delete(hwnd);
    const ok = msg.ok === true;
    const code = typeof msg.code === 'string' ? msg.code : 'failed';
    if (ok || code === 'gone') {
      windows = windows.filter((w) => w.hwnd !== hwnd);
      // 关掉的正好是要自动回去看的窗口：忘掉它，Claude 以后可能拿这个句柄开别的会话
      if (wantHwnd === hwnd) {
        wantHwnd = 0;
        wantCodexSession = null;
        store.del('rc.hwnd');
      }
      if (current?.hwnd === hwnd) {
        if (pc) sendHost({ type: 'stop' });
        closePeer();
        current = null;
        refreshStatus();
        el.picker.hidden = false;
      }
      if (shownList() === 'all') requestSessions();
    } else if (c.codex && (code === 'not-closable' || code === 'codex-changed')) {
      requestList();
    }
    renderPicker();
    toast(RcSessions.closeResultText(ok, code, c.title, c.codex));
  }

  /** 被控端太旧时：说明，可以让它马上升级（协议文档 2.6 的 install） */
  function askUpgrade(text) {
    ask({ title: '电脑上的被控端版本太旧', text, ok: '升级被控端' }, () => {
      if (!authed || !hostOnline()) return toast('这台电脑不在线');
      sendHost({ type: 'host-update', op: 'install' });
      toast('已让电脑升级被控端，几十秒后自动重连');
    });
  }

  // ---------------------------------------------------------------- 全部会话（协议文档 2.5）

  let sessionsState = { loading: false, error: null, available: true, groups: null };
  let sessionsTimer = null;
  const sessionsList = RcSessions.createList({
    box: el.allList,
    onOpen: (s) => openSession(s),
    onNew: (g) => newSession(g),
    onManage: (s) => toggleManaged(s),
    load: (k) => store.get(k),
    save: (k, v) => store.set(k, v),
  });

  function renderAll() {
    const bad = hostEmptyText();
    if (bad) {
      el.allList.textContent = '';
      emptyRow(el.allList, bad);
      return;
    }
    sessionsList.render({ ...sessionsState, hostId, codex: codexTab === true });
  }

  function requestSessions() {
    if (!hostOnline()) return;
    sessionsState = { ...sessionsState, loading: true, error: null };
    if (shownList() === 'all') renderAll();
    sendHost({ type: 'list-sessions' });
    clearTimeout(sessionsTimer);
    sessionsTimer = setTimeout(() => {
      if (!sessionsState.loading) return;
      sessionsState = {
        ...sessionsState,
        loading: false,
        error: sessionsState.groups ? null : '电脑没有回应。电脑上的被控端可能太旧（0.6.0 以前的版本不认），请升级',
      };
      if (shownList() === 'all') renderAll();
    }, 8000);
  }

  /** 顺带要的：上一次还没回、页面藏在后台（同 requestList）时不要 */
  function requestSessionsOnce() {
    if (!sessionsState.loading && !document.hidden) requestSessions();
  }

  function onSessions(msg) {
    clearTimeout(sessionsTimer);
    sessionsState = {
      loading: false,
      error: null,
      available: msg.available !== false,
      groups: Array.isArray(msg.groups) ? msg.groups.filter((g) => g && typeof g === 'object') : [],
    };
    decideApp();
    renderPicker(); // 页签上的个数、停在哪个应用也跟着变
  }

  /** 正在等电脑打开、新建的：{ req, isNew, timer, sessionId }（同一时间只等一个） */
  let opening = null;

  function startOpening(req, text, isNew, sessionId = null) {
    stopOpening();
    const timer = setTimeout(() => {
      if (!opening || opening.req !== req) return;
      stopOpening();
      toast('电脑没有回应，请在电脑上看看');
    }, !isNew && typeof sessionId === 'string' && sessionId.startsWith('codex:') ? CODEX_OPEN_TIMEOUT_MS : OPEN_TIMEOUT_MS);
    opening = { req, isNew, timer, sessionId };
    el.waitDlgText.textContent = text;
    el.waitDlg.hidden = false;
  }

  function stopOpening() {
    if (opening) clearTimeout(opening.timer);
    opening = null;
    el.waitDlg.hidden = true;
  }
  // "不等了"：就算电脑那边把窗口开出来也不再跳过去
  $('waitDlgCancel').addEventListener('click', stopOpening);

  function openSession(s) {
    if (!authed || !hostOnline()) return toast('这台电脑不在线');
    const req = `s${Date.now().toString(36)}${++cmdSeq}`;
    const title = s.title || '这个会话';
    startOpening(req, s.open ? `正在切到「${title}」…` : `正在电脑上打开「${title}」…`, false, s.id);
    sendHost({ type: 'open-session', session: s.id, req });
  }

  function newSession(g) {
    ask({ title: `在「${g.name}」新建会话？`, text: RcSessions.newSessionText(g), ok: '新建' }, () => {
      if (!authed || !hostOnline()) return toast('这台电脑不在线');
      const req = `n${Date.now().toString(36)}${++cmdSeq}`;
      startOpening(req, `正在电脑上新建会话（${g.name}）…`, true);
      sendHost({ type: 'new-session', env: g.env, req });
    });
  }

  /** 开、关一个会话的托管（docs/09 第 12 节），它的子会话跟着变 */
  function toggleManaged(s) {
    const prompt = RcSessions.managedPrompt(s);
    ask(prompt, async () => {
      if (!hostCommandTarget()) return; // 发不了的原因它已经提示了
      const r = await hostCmd('managed', { session: s.id, on: prompt.on }, DIR_REPLY_TIMEOUT_MS);
      if (r.code === 'bad-op') return askUpgrade('这台电脑上的被控端还不支持托管，升级以后再开。');
      toast(r.code === 'ok' ? (prompt.on ? '已开始托管' : '已关掉托管')
        : r.code === null ? '电脑没有回应，刷新一下看看改成了没有'
          : r.code === 'closed' ? '这台电脑不在线'
            : r.code === 'not-found' ? '电脑上找不到这个会话了，刷新一下'
              : `没能改托管（${r.code}）`);
      if (r.code === 'ok') requestSessions();
    });
  }

  function onSessionOpened(msg) {
    if (!opening || opening.req !== msg.req) return;
    const { isNew, sessionId } = opening;
    stopOpening();
    const codexSession = typeof msg.codexSession === 'string' && msg.codexSession.startsWith('codex:') ? msg.codexSession : null;
    if (codexSession && codexSession !== sessionId) return toast(ERROR_TEXT['codex-changed']);
    if (isNew && msg.envOk === false) toast('没能自动选上环境，请在画面里手动选');
    if (Number.isFinite(msg.hwnd) && msg.hwnd) select({ hwnd: msg.hwnd, title: typeof msg.title === 'string' ? msg.title : '' }, false, codexSession);
  }

  function sessionErrorText(code) {
    return {
      'busy': '电脑正在打开另一个会话，稍等再试',
      'locked': '电脑锁屏了，解锁后再试',
      'not-found': '电脑上找不到这个会话了，刷新一下',
      'no-title': '这个会话还没有标题，没法自动打开，请在电脑上操作',
      'no-claude': '电脑上没找到 Claude 桌面端',
      'no-codex': '未能切换到 Codex 窗口，请确认已安装并打开 Codex 桌面版',
      'codex-changed': ERROR_TEXT['codex-changed'],
      'no-main': 'Claude 主窗口没有出来，请确认 Claude 在运行',
      'ui-missing': '没在 Claude 界面里找到要点的菜单（可能 Claude 升级了），请在电脑上操作',
      'no-window': '电脑上没等到新窗口出来，请在电脑上看看',
      'timeout': '电脑上的操作超时了',
      'stuck': 'Claude 给的会话窗口卡住了，没能显示这个会话，请在电脑上重启 Claude',
    }[code] || `没能打开（${code}）`;
  }

  // ---------------------------------------------------------------- 新建环境（协议文档 2.9，界面在 newenv.js）

  const newEnvUi = RcNewEnv.create({
    layer: el.newEnv,
    cmd: (op, params) => hostCmd(op, params, DIR_REPLY_TIMEOUT_MS),
    onCreate: (folder, name, trust) => createEnv(folder, name, trust),
    envNames: () => (sessionsState.groups || []).filter((g) => typeof g.env === 'string' && g.env && !g.env.startsWith('codex:')).map((g) => String(g.name || '')),
    toast,
  });

  async function createEnv(folder, name, trust) {
    const host = hostCommandTarget();
    if (!host) return;
    const req = `e${Date.now().toString(36)}${++cmdSeq}`;
    startOpening(req, `正在电脑上新建环境「${name}」…`, true);
    const r = await hostCmd('new-env', { folder, name, trust }, OPEN_TIMEOUT_MS, req);
    if (!opening || opening.req !== req) return; // 点了"不等了"，或者已经超时提示过
    stopOpening();
    if (r.code !== 'ok') {
      // 失败时选文件夹界面留着，改了再试
      toast(r.code === null ? '电脑没有回应，请在电脑上看看' : RcNewEnv.createErrorText(r.code));
      return;
    }
    const m = r.msg || {};
    newEnvUi.close();
    if (sessionsState.groups) requestSessions();
    if (Number.isFinite(m.hwnd) && m.hwnd) select({ hwnd: m.hwnd, title: typeof m.title === 'string' && m.title ? m.title : '新会话' }, false);
    if (m.trustPending) toast(`环境「${m.env || name}」已建好，请在画面里点“信任工作区”`);
    else if (m.envOk === false) toast('没能自动建好环境，请在画面里接着弄（环境菜单 > 新建环境）');
  }

  /**
   * 发一条带回执的 host-cmd（协议文档 2.9），等回执，返回 { code, msg }：code 为 'ok' 成功，null 是没等到，
   * 'closed' 是连接断了或者发不出去
   */
  async function hostCmd(op, params, ms, req) {
    const host = hostCommandTarget();
    if (!host) return { code: 'closed', msg: null };
    const id = req || `h${Date.now().toString(36)}${++cmdSeq}`;
    const reply = new Promise((resolve) => {
      cmdWaiters.set(id, { via: 'server', done: (code, msg) => resolve({ code, msg: msg || null }) });
    });
    send({ ...params, type: 'host-cmd', host, op, req: id });
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ code: null, msg: null }), ms); });
    const r = await Promise.race([reply, timeout]);
    clearTimeout(timer);
    cmdWaiters.delete(id);
    return r;
  }

  // ---------------------------------------------------------------- 画面布局与缩放

  const view = { zoom: 1, panX: 0, panY: 0 };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function layout() {
    const vw = el.video.videoWidth;
    const vh = el.video.videoHeight;
    const sw = el.stage.clientWidth;
    const sh = el.stage.clientHeight;
    if (!vw || !vh || !sw || !sh) return;
    const fit = Math.min(sw / vw, sh / vh, 1.5); // 小窗口最多放大到 1.5 倍，再大就糊了
    const bw = vw * fit;
    const bh = vh * fit;
    const w = bw * view.zoom;
    const h = bh * view.zoom;
    view.panX = w <= sw ? (sw - w) / 2 : clamp(view.panX, sw - w, 0);
    view.panY = h <= sh ? (sh - h) / 2 : clamp(view.panY, sh - h, 0);
    el.video.style.width = bw + 'px';
    el.video.style.height = bh + 'px';
    el.video.style.transform = `translate(${view.panX}px, ${view.panY}px) scale(${view.zoom})`;
  }

  function resetView() {
    view.zoom = 1;
    view.panX = 0;
    view.panY = 0;
    layout();
  }

  /** 以舞台上的 (cx, cy) 为中心缩放，保持手指下的内容不动 */
  function zoomAt(cx, cy, zoom) {
    const next = clamp(zoom, 1, 6);
    const k = next / view.zoom;
    view.panX = cx - (cx - view.panX) * k;
    view.panY = cy - (cy - view.panY) * k;
    view.zoom = next;
    layout();
  }

  /** 屏幕坐标 -> 远程窗口内 0~1 的相对位置；落在画面外时返回 null（clampEdge 为真则贴边） */
  function toRemote(clientX, clientY, clampEdge) {
    const r = el.video.getBoundingClientRect();
    if (!el.video.videoWidth || !r.width || !r.height) return null;
    let x = (clientX - r.left) / r.width;
    let y = (clientY - r.top) / r.height;
    if (clampEdge) {
      x = clamp(x, 0, 1);
      y = clamp(y, 0, 1);
    } else if (x < 0 || x > 1 || y < 0 || y > 1) {
      return null;
    }
    return { x: +x.toFixed(5), y: +y.toFixed(5) };
  }

  /**
   * 滚动的落点：在画面上就用手指下的点；落在画面外的黑边上时改用画面区正中间那一点（放大后是看得见的那块的中间）。
   * 不贴到最近的边上：窗口最边上多半是边框、标题栏或输入框，滚轮在那儿滚不动正文
   */
  function scrollPoint(clientX, clientY) {
    const pt = toRemote(clientX, clientY, false);
    if (pt) return pt;
    const box = el.stage.getBoundingClientRect();
    return toRemote(box.left + box.width / 2, box.top + box.height / 2, true);
  }

  el.video.addEventListener('resize', () => { layout(); refreshStatus(); });
  el.video.addEventListener('loadedmetadata', () => { layout(); refreshStatus(); });
  el.video.addEventListener('playing', () => { refreshStatus(); keepAwake(); });
  new ResizeObserver(layout).observe(el.stage);
  $('btnFit').addEventListener('click', resetView);

  // ---------------------------------------------------------------- 输入发送

  function sendInput(ev) {
    if (!isLive()) return false;
    dc.send(JSON.stringify(ev));
    return true;
  }

  // 指针移动和滚动合并后每 16 毫秒最多发一次，避免把数据通道灌满。
  // 用定时器而不是 requestAnimationFrame：页面不在前台时后者完全不触发，事件会一直积压。
  let pendingMove = null;
  const wheel = { x: 0, y: 0, pt: null };
  let frameQueued = false;

  function queueFrame() {
    if (frameQueued) return;
    frameQueued = true;
    setTimeout(() => {
      frameQueued = false;
      if (pendingMove) {
        sendInput({ t: 'm', x: pendingMove.x, y: pendingMove.y });
        pendingMove = null;
      }
      const dx = Math.trunc(wheel.x);
      const dy = Math.trunc(wheel.y);
      if ((dx || dy) && wheel.pt) {
        sendInput({ t: 'w', x: wheel.pt.x, y: wheel.pt.y, dx, dy });
        wheel.x -= dx;
        wheel.y -= dy;
      }
    }, 16);
  }

  function click(pt, button) {
    if (!pt) return;
    sendInput({ t: 'm', x: pt.x, y: pt.y });
    sendInput({ t: 'd', x: pt.x, y: pt.y, b: button });
    sendInput({ t: 'u', x: pt.x, y: pt.y, b: button });
  }

  // ---------------------------------------------------------------- 鼠标（电脑浏览器）

  const isTouch = (e) => e.pointerType === 'touch';

  /** 捕获指针，让移出画面后的移动和抬起事件仍然发给舞台 */
  function capture(e) {
    try { el.stage.setPointerCapture(e.pointerId); } catch { /* 指针已失效时会抛错，忽略 */ }
  }

  function mouseDown(e) {
    if (e.button > 2) return;
    e.preventDefault();
    stopFling();
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    const pt = toRemote(e.clientX, e.clientY, false);
    if (!pt) return;
    capture(e);
    pendingMove = null;
    sendInput({ t: 'm', x: pt.x, y: pt.y });
    sendInput({ t: 'd', x: pt.x, y: pt.y, b: e.button });
  }

  function mouseMove(e) {
    // 拖动时允许移出画面（贴边），否则只在画面内才移动远程指针
    const pt = toRemote(e.clientX, e.clientY, e.buttons !== 0);
    if (!pt) return;
    pendingMove = pt;
    queueFrame();
  }

  function mouseUp(e) {
    if (e.button > 2) return;
    const pt = toRemote(e.clientX, e.clientY, true);
    if (!pt) return;
    pendingMove = null;
    sendInput({ t: 'u', x: pt.x, y: pt.y, b: e.button });
  }

  el.stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const box = el.stage.getBoundingClientRect();
    if (e.ctrlKey) {
      // Ctrl+滚轮（或触控板捏合）：本地缩放画面
      zoomAt(e.clientX - box.left, e.clientY - box.top, view.zoom * Math.exp(-e.deltaY / 300));
      return;
    }
    const pt = toRemote(e.clientX, e.clientY, false);
    if (!pt) return;
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
    wheel.pt = pt;
    wheel.y -= e.deltaY * unit * WHEEL_PER_PIXEL;
    wheel.x += e.deltaX * unit * WHEEL_PER_PIXEL;
    queueFrame();
  }, { passive: false });

  el.stage.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---------------------------------------------------------------- 触摸（手机）
  // 和安卓 App 一样（docs/04-android-client.md"手势映射"，RemoteStageView）：
  //   单指轻点 = 左键；连续两次轻点落在差不多的位置用同一个坐标，电脑认得出双击
  //   单指长按 = 右键，震动一下；看整块屏时长按后不松手接着拖 = 按住左键拖（拖窗口、框选），不拖松手才是右键
  //   单指拖动：没放大时滚动远程内容（起手定方向）；放大后挪本地画面，往哪个方向都行。松手后都有惯性
  //   双指拖动 = 滚动远程内容（有惯性），落点是两指放下时的中点；双指张开、捏合 = 缩放本地画面
  //   两指放下后，看两指距离的变化和中点的移动哪个先超过容差：距离先变是缩放，中点先动是拖动，定了就不再变

  const touches = new Map();
  let gesture = null;
  const TAP_SLOP = 10;
  const LONG_PRESS_MS = 550;
  const DOUBLE_TAP_MS = 400;
  const DOUBLE_TAP_SLOP = 24;
  /** 惯性：速度按这个时间常数指数衰减，低于 FLING_STOP 就停（像素/秒） */
  const FLING_TIME_CONSTANT_S = 0.3;
  const FLING_STOP = 200;
  const MIN_FLING = 150;
  const MAX_FLING = 8000;
  /** 上一次轻点：{ t, x, y, pt } */
  let lastTap = null;

  /** 两根手指：距离，中点（相对舞台的 mx、my，屏幕坐标 cx、cy） */
  function twoFingers() {
    const [a, b] = [...touches.values()];
    const box = el.stage.getBoundingClientRect();
    const cx = (a.x + b.x) / 2;
    const cy = (a.y + b.y) / 2;
    return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx, cy, mx: cx - box.left, my: cy - box.top };
  }

  /** 画面比画面区宽或高（放大了）：单指挪画面而不是滚动 */
  function canPan() {
    if (!el.video.videoWidth) return false;
    const r = el.video.getBoundingClientRect();
    return r.width > el.stage.clientWidth + 0.5 || r.height > el.stage.clientHeight + 0.5;
  }

  /** 屏幕上 1 像素对应远程多少像素 */
  function remotePerPx() {
    const r = el.video.getBoundingClientRect();
    return r.height ? el.video.videoHeight / r.height : 1;
  }

  /** 屏幕上的手指位移换算成远程滚动量；手指向下拖，内容跟着向下（向上滚）。g: { axis, pt } */
  function emitScroll(g, dx, dy) {
    if (!g.pt) return;
    const k = remotePerPx();
    if (g.axis === 'y') {
      if (!dy) return;
      wheel.y += dy * k;
    } else {
      if (!dx) return;
      wheel.x -= dx * k;
    }
    wheel.pt = g.pt;
    queueFrame();
  }

  /** 记下最近 100 毫秒的位置，抬手时算速度 */
  function track(g, x, y) {
    const t = performance.now();
    g.samples.push({ t, x, y });
    while (g.samples.length > 2 && t - g.samples[0].t > 100) g.samples.shift();
  }

  /** 抬手时的速度（像素/秒）；最后 40 毫秒没动过就当手指停下了，没有惯性 */
  function velocity(g) {
    const s = g.samples;
    if (!s || s.length < 2) return { vx: 0, vy: 0 };
    const last = s[s.length - 1];
    if (performance.now() - last.t > 40) return { vx: 0, vy: 0 };
    const first = s[0];
    const dt = (last.t - first.t) / 1000;
    if (dt <= 0) return { vx: 0, vy: 0 };
    const c = (v) => clamp(v, -MAX_FLING, MAX_FLING);
    return { vx: c((last.x - first.x) / dt), vy: c((last.y - first.y) / dt) };
  }

  /**
   * 惯性：kind 是 scroll（接着发滚轮）或 pan（接着挪画面）。每 16 毫秒走一步；用定时器而不是 requestAnimationFrame，
   * 理由同 queueFrame（页面不在前台时后者完全不触发）
   */
  let fling = null;
  function startFling(kind, v, g) {
    stopFling();
    fling = { kind, vx: v.vx, vy: v.vy, last: performance.now(), axis: g.axis, pt: g.pt, timer: setTimeout(flingFrame, 16) };
  }
  function stopFling() {
    if (fling) clearTimeout(fling.timer);
    fling = null;
  }
  function flingFrame() {
    const f = fling;
    if (!f) return;
    const now = performance.now();
    const dt = (now - f.last) / 1000;
    f.last = now;
    if (dt > 0) {
      const decay = Math.exp(-dt / FLING_TIME_CONSTANT_S);
      f.vx *= decay;
      f.vy *= decay;
      if (f.kind === 'scroll') {
        const v = f.axis === 'y' ? f.vy : f.vx;
        if (Math.abs(v) < FLING_STOP) { fling = null; return; }
        emitScroll(f, f.vx * dt, f.vy * dt);
      } else {
        if (Math.hypot(f.vx, f.vy) < FLING_STOP) { fling = null; return; }
        const x = view.panX;
        const y = view.panY;
        view.panX += f.vx * dt;
        view.panY += f.vy * dt;
        layout();
        // 撞到边上的方向就停
        if (view.panX === x) f.vx = 0;
        if (view.panY === y) f.vy = 0;
        if (!f.vx && !f.vy) { fling = null; return; }
      }
    }
    f.timer = setTimeout(flingFrame, 16);
  }

  function touchDown(e) {
    e.preventDefault();
    capture(e);
    stopFling();
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 1) {
      const g = {
        kind: 'tap', sx: e.clientX, sy: e.clientY, lx: e.clientX, ly: e.clientY,
        pt: toRemote(e.clientX, e.clientY, false), axis: 'y', samples: [], timer: null, dragPt: null,
      };
      track(g, e.clientX, e.clientY);
      g.timer = setTimeout(() => {
        if (gesture !== g || g.kind !== 'tap') return;
        if (setting('vibrate') && navigator.vibrate) navigator.vibrate(30);
        if (isDesktop()) {
          // 先不点右键：拖了就是按住左键拖，没拖松手才是右键
          g.kind = 'armed';
          return;
        }
        g.kind = 'done';
        if (g.pt) click(g.pt, 2);
      }, LONG_PRESS_MS);
      gesture = g;
    } else if (touches.size === 2) {
      if (gesture) clearTimeout(gesture.timer);
      // 正在拖时多放一根手指不打断拖动
      if (gesture && gesture.kind === 'drag') return;
      const t = twoFingers();
      gesture = { kind: 'two', dist: t.dist, mx0: t.mx, my0: t.my, cx0: t.cx, cy0: t.cy, axis: 'y', pt: null, samples: [] };
      track(gesture, t.mx, t.my);
    }
  }

  function touchMove(e) {
    const p = touches.get(e.pointerId);
    if (!p || !gesture) return;
    p.x = e.clientX;
    p.y = e.clientY;
    const g = gesture;

    if (touches.size >= 2 && (g.kind === 'two' || g.kind === 'pinch' || g.kind === 'twoScroll')) {
      const t = twoFingers();
      if (g.kind === 'two') {
        const spread = Math.abs(t.dist - g.dist);
        const moved = Math.hypot(t.mx - g.mx0, t.my - g.my0);
        if (spread > TAP_SLOP && spread >= moved) {
          // 从这一刻起算，画面不会跳一下
          g.kind = 'pinch';
          g.dist = t.dist;
          g.zoom = view.zoom;
          g.mx = t.mx;
          g.my = t.my;
        } else if (moved > TAP_SLOP) {
          g.kind = 'twoScroll';
          g.axis = Math.abs(t.mx - g.mx0) > Math.abs(t.my - g.my0) * 2 ? 'x' : 'y';
          // 滚动落点是两指放下时的中点；落在黑边上就改到画面区正中间
          g.pt = scrollPoint(g.cx0, g.cy0);
          g.lx = g.mx0;
          g.ly = g.my0;
        }
      }
      if (g.kind === 'pinch') {
        view.panX += t.mx - g.mx;
        view.panY += t.my - g.my;
        g.mx = t.mx;
        g.my = t.my;
        zoomAt(t.mx, t.my, g.zoom * (t.dist / g.dist));
      } else if (g.kind === 'twoScroll') {
        // 第一下连起手那段位移一起算
        track(g, t.mx, t.my);
        emitScroll(g, t.mx - g.lx, t.my - g.ly);
        g.lx = t.mx;
        g.ly = t.my;
      }
      return;
    }

    if (g.kind === 'armed' || g.kind === 'drag') {
      if (g.kind === 'armed' && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > TAP_SLOP) {
        g.kind = 'drag';
        if (g.pt) {
          pendingMove = null;
          sendInput({ t: 'm', x: g.pt.x, y: g.pt.y });
          sendInput({ t: 'd', x: g.pt.x, y: g.pt.y, b: 0 });
        }
      }
      if (g.kind === 'drag') {
        const pt = toRemote(e.clientX, e.clientY, true);
        if (pt) {
          g.dragPt = pt;
          pendingMove = pt;
          queueFrame();
        }
      }
      return;
    }

    if (g.kind === 'tap' && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > TAP_SLOP) {
      clearTimeout(g.timer);
      if (canPan()) {
        // 放大后单指只挪画面，去找要点的地方；滚动电脑内容用双指
        g.kind = 'pan';
      } else {
        g.kind = 'scroll';
        // 起手方向定轴：横向位移超过纵向两倍才算横向滚动
        g.axis = Math.abs(e.clientX - g.sx) > Math.abs(e.clientY - g.sy) * 2 ? 'x' : 'y';
        // 在黑边上按下的也能滚（横屏时两边的黑边很宽），落点改到画面区正中间
        g.pt = scrollPoint(g.sx, g.sy);
      }
    }
    if (g.kind === 'scroll' || g.kind === 'pan') {
      track(g, e.clientX, e.clientY);
      // 第一下连起手那段位移一起算（lx、ly 还停在按下的位置），手指和内容不脱节
      if (g.kind === 'scroll') {
        emitScroll(g, e.clientX - g.lx, e.clientY - g.ly);
      } else {
        view.panX += e.clientX - g.lx;
        view.panY += e.clientY - g.ly;
        layout();
      }
      g.lx = e.clientX;
      g.ly = e.clientY;
    }
  }

  function tapAt(g) {
    let pt = g.pt;
    if (!pt) return;
    const now = performance.now();
    if (lastTap && now - lastTap.t < DOUBLE_TAP_MS && Math.hypot(g.sx - lastTap.x, g.sy - lastTap.y) < DOUBLE_TAP_SLOP) pt = lastTap.pt;
    lastTap = { t: now, x: g.sx, y: g.sy, pt };
    click(pt, 0);
  }

  /** 松开拖动的左键：还没发的移动先不要了，在最后的位置松开 */
  function endDrag(g) {
    const pt = g.dragPt || g.pt;
    pendingMove = null;
    if (!pt) return;
    sendInput({ t: 'm', x: pt.x, y: pt.y });
    sendInput({ t: 'u', x: pt.x, y: pt.y, b: 0 });
  }

  function touchUp(e) {
    if (!touches.delete(e.pointerId) || !gesture) return;
    const g = gesture;
    const cancelled = e.type === 'pointercancel';
    if (touches.size > 0) {
      // 双指操作中抬起一指后，剩下那指不再触发任何操作，直到全部抬起
      if (g.kind === 'twoScroll') {
        const v = velocity(g);
        if (!cancelled && Math.abs(g.axis === 'y' ? v.vy : v.vx) > MIN_FLING) startFling('scroll', v, g);
        gesture = { kind: 'done' };
      } else if (g.kind === 'two' || g.kind === 'pinch') {
        gesture = { kind: 'done' };
      }
      return;
    }
    clearTimeout(g.timer);
    if (g.kind === 'tap' && !cancelled) tapAt(g);
    else if (g.kind === 'armed' && !cancelled && g.pt) click(g.pt, 2);
    // 拖到一半被打断（比如弹出了系统界面）也要松开，不然电脑上左键一直按着
    else if (g.kind === 'drag') endDrag(g);
    else if (g.kind === 'scroll' && !cancelled) {
      const v = velocity(g);
      if (Math.abs(g.axis === 'y' ? v.vy : v.vx) > MIN_FLING) startFling('scroll', v, g);
    } else if (g.kind === 'pan' && !cancelled) {
      const v = velocity(g);
      if (Math.hypot(v.vx, v.vy) > MIN_FLING) startFling('pan', v, g);
    }
    gesture = null;
  }

  el.stage.addEventListener('pointerdown', (e) => (isTouch(e) ? touchDown(e) : mouseDown(e)));
  el.stage.addEventListener('pointermove', (e) => (isTouch(e) ? touchMove(e) : mouseMove(e)));
  el.stage.addEventListener('pointerup', (e) => (isTouch(e) ? touchUp(e) : mouseUp(e)));
  el.stage.addEventListener('pointercancel', (e) => (isTouch(e) ? touchUp(e) : mouseUp(e)));

  // ---------------------------------------------------------------- 键盘（电脑浏览器）

  const inEditable = (target) => !!target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT');

  document.addEventListener('keydown', (e) => {
    if (el.app.hidden) return;
    // 弹出层（面板、菜单、对话框）打开时按键不发给电脑，Esc 关掉最上面那一层
    const top = topOverlay();
    if (top) {
      if (e.key === 'Escape') {
        e.preventDefault();
        top();
      }
      return;
    }
    if (inEditable(e.target)) return;
    if (!isLive() || e.isComposing || IGNORED_KEYS.has(e.key) || BROWSER_KEYS.has(e.key)) return;

    const ctrl = e.ctrlKey || e.metaKey;
    const mods = (ctrl ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0);

    if (SPECIAL_KEYS.has(e.key)) {
      e.preventDefault();
      sendInput({ t: 'k', k: e.key, m: mods });
      return;
    }
    if (e.key.length !== 1) return;
    if (ctrl && !e.altKey && e.key.toLowerCase() === 'v') return; // 交给 paste 事件：粘贴的是本机剪贴板里的文字
    e.preventDefault();
    if ((ctrl || e.altKey) && !(e.ctrlKey && e.altKey)) {
      sendInput({ t: 'k', k: e.key, m: mods }); // 快捷键，如 Ctrl+A
    } else {
      sendInput({ t: 't', s: e.key }); // 普通字符（Ctrl+Alt 同按是 AltGr，也当字符处理）
    }
  });

  document.addEventListener('paste', (e) => {
    // 剪贴板里有图片（比如截图）：在页面任何地方粘贴，包括输入框里，都发到远程窗口
    const file = !el.app.hidden && !topOverlay() && clipboardImage(e);
    if (file) {
      e.preventDefault();
      sendImage(file);
      return;
    }
    // 弹出层（面板、菜单、对话框）开着时文字也不发给电脑，和按键一样
    if (el.app.hidden || topOverlay() || inEditable(e.target) || !isLive()) return;
    const s = e.clipboardData ? e.clipboardData.getData('text') : '';
    if (!s) return;
    e.preventDefault();
    sendInput({ t: 't', s });
  });

  // ---------------------------------------------------------------- 发图片（协议文档 4.5）

  const IMAGE_MAX_EDGE = 2048;
  const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
  const PNG_LIMIT = 6 * 1024 * 1024;
  const IMAGE_CHUNK = 16 * 1024;
  const MAX_BUFFERED = 256 * 1024;
  const IMAGE_REPLY_TIMEOUT_MS = 20000;
  /** 正在发的：'image' 图片、'file' 文件，同一时间只发一个 */
  let uploading = null;

  function clipboardImage(e) {
    const items = e.clipboardData ? [...e.clipboardData.items] : [];
    const item = items.find((i) => i.kind === 'file' && i.type.startsWith('image/'));
    return item ? item.getAsFile() : null;
  }

  function canvasBlob(canvas, type, quality) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  }

  /** 按拍摄方向转正、长边缩到 2048 以内、重新编码：PNG 保持 PNG（太大才转 JPEG），其它转 JPEG */
  async function prepareImage(file) {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    let blob = file.type === 'image/png' ? await canvasBlob(canvas, 'image/png') : null;
    if (!blob || blob.size > PNG_LIMIT) {
      // JPEG 没有透明通道：在图片下面垫一层白色，透明处才不会变黑
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      blob = await canvasBlob(canvas, 'image/jpeg', 0.85);
    }
    if (!blob) throw new Error('编码失败');
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type };
  }

  function waitBuffered(channel) {
    if (channel.bufferedAmount <= MAX_BUFFERED) return Promise.resolve();
    return new Promise((resolve) => {
      channel.bufferedAmountLowThreshold = MAX_BUFFERED / 2;
      channel.addEventListener('bufferedamountlow', resolve, { once: true });
      channel.addEventListener('close', resolve, { once: true });
    });
  }

  /**
   * 输入栏上方的进度条（同安卓 RemoteScreen 的 UploadBar）。u 为 null 时收起；
   * u: { file（图片时为 null）, sent, total, preparing, pasting }。发文件时右边有"取消"
   */
  function showUpload(u) {
    el.btnAttach.disabled = !!u;
    if (!u) {
      el.uploadBar.hidden = true;
      return;
    }
    el.uploadBar.hidden = false;
    const pct = u.total > 0 ? Math.min(100, Math.floor((u.sent * 100) / u.total)) : 100;
    const size = `${RcFiles.sizeText(u.sent || 0)} / ${RcFiles.sizeText(u.total || 0)}`;
    el.uploadText.textContent = u.download
      ? (u.total ? `正在下载「${u.file}」${pct}%（${size}）` : `正在请电脑发送「${u.file}」…`)
      : u.file === null
        ? (u.pasting ? '图片已传到电脑，正在粘贴…' : u.preparing ? '正在处理图片…' : `正在发送图片 ${pct}%（${size}）`)
        : (u.pasting ? `「${u.file}」已传到电脑，正在保存、粘贴路径…` : u.preparing ? '正在读取文件…' : `正在发送「${u.file}」${pct}%（${size}）`);
    const busy = !!(u.preparing || u.pasting || (u.download && !u.total));
    el.uploadBar.classList.toggle('busy', busy);
    el.uploadFill.style.width = busy ? '' : `${pct}%`;
    el.uploadCancel.hidden = !(u.file !== null && !u.pasting);
  }

  async function sendImage(file) {
    if (uploading) return toast(busyText());
    if (!isLive()) return toast('还没有连上画面');
    uploading = 'image';
    showUpload({ file: null, preparing: true });
    try {
      let img;
      try {
        img = await prepareImage(file);
      } catch {
        return toast('读取图片失败');
      }
      if (img.bytes.length > IMAGE_MAX_BYTES) return toast('图片太大了');
      toast(await transferImage(img.bytes, img.mime));
    } finally {
      uploading = null;
      showUpload(null);
    }
  }

  async function transferImage(bytes, mime) {
    const channel = dc;
    if (!isLive()) return '还没有连上画面';
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    let done;
    const reply = new Promise((resolve) => { done = resolve; });
    imageWaiters.set(id, done);
    try {
      channel.send(JSON.stringify({ t: 'img', id, mime, size: bytes.length }));
      for (let offset = 0; offset < bytes.length; offset += IMAGE_CHUNK) {
        await waitBuffered(channel);
        if (dc !== channel || channel.readyState !== 'open') return ERROR_TEXT.closed;
        channel.send(bytes.subarray(offset, Math.min(offset + IMAGE_CHUNK, bytes.length)));
        const sent = Math.min(offset + IMAGE_CHUNK, bytes.length);
        showUpload({ file: null, sent, total: bytes.length });
      }
      channel.send(JSON.stringify({ t: 'img-end', id }));
      showUpload({ file: null, pasting: true });
      const timer = new Promise((resolve) => setTimeout(() => resolve('timeout'), IMAGE_REPLY_TIMEOUT_MS));
      const code = await Promise.race([reply, timer]);
      if (code === 'ok') return '图片已粘贴到输入框';
      if (code === 'timeout') return '电脑没有回应，电脑上的被控端可能需要更新';
      return ERROR_TEXT[code] || '图片没能粘贴（' + code + '）';
    } catch {
      return ERROR_TEXT.closed;
    } finally {
      imageWaiters.delete(id);
    }
  }

  el.imageFile.addEventListener('change', () => {
    const file = el.imageFile.files && el.imageFile.files[0];
    el.imageFile.value = '';
    if (file) sendImage(file);
  });

  // ---------------------------------------------------------------- 发文件（协议文档 4.8，传输在 files.js）

  /** 电脑能收的单个文件上限（数据通道上的 file-caps）；没收到说明被控端太旧 */
  let fileMax = null;
  let fileCancelled = false;

  /** 选文件之前检查：电脑上的被控端能不能收。不能时提示原因，返回 false */
  function canSendFile() {
    const reason = uploading ? busyText()
      : !isLive() ? '还没有连上画面'
        : !fileMax ? '电脑上的被控端版本太旧，更新到 0.9.0 以后才能发文件' : '';
    if (reason) toast(reason);
    return !reason;
  }

  async function sendFile(file) {
    if (!canSendFile()) return;
    const name = (file.name || '').split(/[\\/]/).pop().trim() || 'file';
    if (file.size > fileMax) return toast(`「${name}」太大了，最大 ${RcFiles.limitText(fileMax)}`);
    uploading = 'file';
    fileCancelled = false;
    showUpload({ file: name, preparing: true });
    const conn = pc;
    try {
      const r = await RcFiles.transfer({
        pc: conn,
        input: dc,
        file,
        onProgress: (p) => showUpload({ file: name, sent: p.sent, total: p.total, pasting: p.pasting }),
        isCancelled: () => fileCancelled,
        stillLive: () => pc === conn && isLive(),
        errorText: (code) => ERROR_TEXT[code] || `电脑没能保存文件（${code}）`,
      });
      // 路径没能粘贴进电脑上的输入框：放进这里的输入框，用户接着写要说的话，点"发送"连路径一起发出去
      if (r.fillPath) {
        const t = el.text.value;
        el.text.value = !t || t.endsWith(' ') ? t + r.fillPath : `${t} ${r.fillPath}`;
        autosize();
      }
      toast(r.text);
    } finally {
      uploading = null;
      showUpload(null);
    }
  }

  el.anyFile.addEventListener('change', () => {
    const file = el.anyFile.files && el.anyFile.files[0];
    el.anyFile.value = '';
    if (file) sendFile(file);
  });

  /** 正在发图片、发文件或者下载时，再要发、要下载的提示 */
  function busyText() {
    return uploading === 'download' ? '文件还在下载' : uploading === 'file' ? '上一个文件还在发送' : '图片还在发送';
  }

  // ---------------------------------------------------------------- 下载电脑上的文件（协议文档 4.10，传输和选文件的界面在 downloads.js）

  /** 能下载的单个文件上限（file-caps 的 get）：null 是被控端太旧（0.9.43 以前），0 是电脑上不让下载 */
  let getMax = null;

  const downloadsUi = RcDownloads.createBrowser({
    layer: el.downloads,
    cmd: (op, params) => hostCmd(op, params, DIR_REPLY_TIMEOUT_MS),
    onPick: (f) => downloadFile(f),
    maxBytes: () => getMax || 0,
  });

  /** 打开选文件的界面之前检查：连着画面、电脑能发。不能时提示原因，返回 false */
  function canDownload() {
    const reason = uploading ? busyText()
      : !isLive() ? '还没有连上画面'
        : getMax === null ? '电脑上的被控端版本太旧，更新到 0.9.43 以后才能下载文件'
          : getMax === 0 ? '电脑上没有开放下载文件（被控端配置里的 download；Mac 版还没有这个功能）' : '';
    if (reason) toast(reason);
    return !reason;
  }

  async function downloadFile(f) {
    if (!canDownload()) return;
    if (f.size > getMax) return toast(`「${f.name}」太大了，最大 ${RcFiles.limitText(getMax)}`);
    uploading = 'download';
    fileCancelled = false;
    let name = f.name;
    showUpload({ download: true, file: name, sent: 0, total: 0 });
    const conn = pc;
    try {
      const r = await RcDownloads.receive({
        pc: conn,
        input: dc,
        path: f.path,
        onProgress: (p) => {
          if (p.name) name = p.name;
          showUpload({ download: true, file: name, sent: p.got, total: p.total });
        },
        isCancelled: () => fileCancelled,
        stillLive: () => pc === conn && isLive(),
      });
      if (!r.blob) return toast(r.text);
      RcDownloads.save(r.blob, r.name);
      toast(`「${r.name}」已下载（${RcFiles.sizeText(r.size)}），在浏览器的“下载”里`);
    } finally {
      uploading = null;
      showUpload(null);
    }
  }
  // 进度条上的"取消"：不发了，电脑删掉已经收到的部分
  el.uploadCancel.addEventListener('click', () => { fileCancelled = true; });

  // 输入栏的"＋"：图片、文件两项（同安卓端）
  function openAttach() {
    el.attachFileNote.textContent = '存到电脑上，把路径粘贴进输入框' + (fileMax ? `，最大 ${RcFiles.limitText(fileMax)}` : '');
    el.attachLayer.hidden = false;
  }
  const closeAttach = () => { el.attachLayer.hidden = true; };
  el.btnAttach.addEventListener('click', openAttach);
  el.attachLayer.addEventListener('click', (e) => {
    if (e.target === el.attachLayer) closeAttach();
  });
  $('attachImage').addEventListener('click', () => {
    closeAttach();
    el.imageFile.click();
  });
  $('attachFile').addEventListener('click', () => {
    closeAttach();
    if (canSendFile()) el.anyFile.click();
  });

  // ---------------------------------------------------------------- 按键栏、字体大小与输入框（手机）

  // 按键栏和"字体大小"那一条上的按钮都是发一个按键事件（data-k 是键，data-m 是修饰键）。
  // 只有 Codex 字号按钮带 font 标记，方便被控端在电脑字号变化后重新定位对话区。
  for (const bar of [el.keys, el.deskKeys, el.fontBar]) {
    // 点的时候不要抢走输入框的焦点，否则手机软键盘会收起
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) e.preventDefault();
    });
    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-k]');
      if (!btn) return;
      const key = { t: 'k', k: btn.dataset.k, m: Number(btn.dataset.m) || 0 };
      if (bar === el.fontBar && isCodex() && key.m === 1 && ['-', '0', '='].includes(key.k)) {
        stopFling();
        resetView();
        key.font = true;
      }
      if (!sendInput(key)) toast('还没有连上画面');
    });
  }

  function autosize() {
    el.text.style.height = 'auto';
    el.text.style.height = Math.min(el.text.scrollHeight + 2, 112) + 'px';
  }

  function sendText(withEnter) {
    if (!isLive()) {
      toast('还没有连上画面');
      return;
    }
    // 文件走单独的通道，文字不会排在它后面：这时发出去，路径就落在文字之后了。留在输入框里，等路径粘贴好再发
    if (uploading === 'file') {
      toast('文件还在发送，等路径粘贴好再发文字');
      return;
    }
    const s = el.text.value;
    if (s) sendInput({ t: 't', s });
    if (withEnter) sendInput({ t: 'k', k: 'Enter', m: 0 });
    el.text.value = '';
    autosize();
  }

  el.text.addEventListener('input', autosize);
  el.text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      sendText(true);
    }
  });
  el.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    sendText(true);
  });
  $('btnType').addEventListener('click', () => sendText(false));
  // 按键栏默认收起（安卓端 0.9.2 起也不显示），从菜单里叫出来；开着还是收着记在本浏览器里。
  // 看整块屏时换成桌面那一套（#deskKeys），一直显示
  function syncBars() {
    const desk = isDesktop();
    el.deskKeys.hidden = !desk;
    el.keys.hidden = desk || store.get('rc.keys') !== '1';
    if (desk) el.fontBar.hidden = true;
    el.text.placeholder = desk ? '打字发到电脑上当前的窗口' : '在这里打字，再发到远程窗口';
  }
  syncBars();
  el.btnKeys.addEventListener('click', () => {
    closeMenu();
    store.set('rc.keys', store.get('rc.keys') === '1' ? '0' : '1');
    syncBars();
  });
  // "字体大小"那一条：从菜单里叫出来，调完点"完成"收起，不记
  $('btnFont').addEventListener('click', () => {
    closeMenu();
    el.fontBar.hidden = false;
    layout();
  });
  $('btnFontDone').addEventListener('click', () => {
    el.fontBar.hidden = true;
    layout();
  });

  // ---------------------------------------------------------------- 审批和提问（协议文档 2.7，docs/09）

  /** 电脑 id -> 这台电脑上全部等待中的审批（已整理，见 approvals.js 的 normalize） */
  const approvalsByHost = new Map();
  /** 审批 id -> 当前等待的回执。同一题超时后可能再次提交。 */
  const answerRequests = new Map();
  let approvalSeq = 0;
  const ANSWER_REPLY_TIMEOUT_MS = 20000;
  const CODEX_ANSWER_UNKNOWN = '未能确认发送结果，请先查看电脑上的 Codex 原会话，勿重复提交';
  /** 从通知打开时要找的那一条：{ id, timer, deadline }，可能还没连上服务器、审批列表还没推过来 */
  let pendingFocus = null;
  const PENDING_FOCUS_MS = 10000;
  /** 还没登录、没连上时，从通知带来的那一条最多留这么久 */
  const PENDING_FOCUS_MAX_MS = 60000;
  /** 连上服务器以后至少等这么久，电脑的审批列表才算推过来了 */
  const APPROVALS_SETTLE_MS = 5000;
  /** 网页回到前台后，这么久以内（重连、等电脑推列表）还找藏着时新来的审批 */
  const RETURN_LOOK_MS = 30000;
  /** 回到前台后请服务器回个话，这么久没回就当连接断了。要比 APPROVALS_SETTLE_MS 短 */
  const PROBE_MS = 4000;
  let authedAt = 0;

  const approvalPanel = RcApprovals.createPanel({ list: el.apprList, onAnswer: answerApproval, copy: copyText });

  /** 所有在线电脑的审批合在一起，按出现时间排 */
  function approvalEntries() {
    const out = [];
    for (const [hid, items] of approvalsByHost) {
      const h = hosts.find((x) => x.id === hid);
      const name = h ? h.name : '电脑';
      for (const item of items) out.push({ hostId: hid, hostName: name, item });
    }
    return out.sort((a, b) => a.item.createdAt - b.item.createdAt);
  }

  function publishApprovals() {
    const entries = approvalEntries();
    const answering = new Set();
    for (const { item, hostId } of entries) {
      if (answerRequests.get(item.id)?.host === hostId) answering.add(item.id);
    }
    for (const [id, pending] of answerRequests) {
      if (answering.has(id)) continue;
      clearTimeout(pending.timer);
      answerRequests.delete(id);
    }
    const manyHosts = new Set(entries.map((e) => e.hostId)).size > 1;
    approvalPanel.update(entries, { manyHosts, answering });
    const n = entries.length;
    el.apprTitle.textContent = n ? `等你处理（${n}）` : '等你处理';
    el.apprEmpty.hidden = n > 0;
    el.btnAppr.hidden = n === 0;
    el.apprCount.textContent = String(n);
    document.title = n ? `(${n}) RemoteClaude` : 'RemoteClaude';
    // 都处理完了就收起面板
    if (!n && !el.approvals.hidden && !pendingFocus) closeApprovals();
    tryPendingFocus(false);
    openNewSinceHidden();
    renderHostUi();
  }

  function openApprovals() {
    closeMenu();
    publishApprovals();
    el.approvals.hidden = false;
  }

  function closeApprovals() {
    el.approvals.hidden = true;
  }

  /**
   * 回答一条审批：choice 是 allow 或 deny，拒绝时 text 是说明；回答提问时 answers 是
   * 问题原文 -> 选项或自己填的文字（多选给数组）。格式和安卓端 Protocol.approvalAnswer 一样
   */
  function answerApproval(hid, id, choice, text, answers) {
    if (!authed || !ws || ws.readyState !== WebSocket.OPEN) {
      toast('与服务器的连接断开了，等重连后再答');
      return;
    }
    const msg = { type: 'approval-answer', host: hid, id, req: `a${++approvalSeq}`, choice, text: text || '' };
    if (answers) msg.answers = answers;
    send(msg);
    const item = approvalsByHost.get(hid)?.find((item) => item.id === id);
    const codexAnswer = choice === 'allow' && item?.provider === 'codex' && item.kind === 'ask' && !item.codexNotice;
    clearTimeout(answerRequests.get(id)?.timer);
    // 电脑可能已经发送了答案。超时后恢复按钮，提醒用户先核对原会话。
    const timer = setTimeout(() => {
      if (answerRequests.get(id)?.req !== msg.req) return;
      answerRequests.delete(id);
      publishApprovals();
      toast(codexAnswer ? CODEX_ANSWER_UNKNOWN : '没收到电脑的确认，可以再答一次');
    }, ANSWER_REPLY_TIMEOUT_MS);
    answerRequests.set(id, { host: hid, req: msg.req, timer });
    publishApprovals();
  }

  /** 下线、退出登录的电脑：它推过的审批和状态作废 */
  function pruneOfflineHosts() {
    for (const id of [...approvalsByHost.keys(), ...hostStates.keys()]) {
      if (!hosts.some((h) => h.id === id && h.online)) {
        approvalsByHost.delete(id);
        hostStates.delete(id);
      }
    }
    publishApprovals();
  }

  function onApprovalResult(msg) {
    if (typeof msg.id !== 'string') return;
    const pending = answerRequests.get(msg.id);
    if (!pending || msg.host !== pending.host || msg.req !== pending.req) return;
    clearTimeout(pending.timer);
    answerRequests.delete(msg.id);
    publishApprovals();
    if (msg.ok === true) return; // 电脑随后推来的新列表里就没有这一条了
    if (msg.code === 'codex-stale') return toast('问题已变化，请回到原会话确认');
    if (msg.code === 'codex-unavailable') return toast(msg.notSent === true
      ? '本次答案未发出，请保持电脑上的 Codex 窗口可用，稍后重试' : CODEX_ANSWER_UNKNOWN);
    if (msg.code === 'codex-unsupported') return toast('这张卡片需要回到 Codex 会话中作答');
    if (msg.code === 'busy') return toast('正在处理另一个请求，请稍后再试');
    if (msg.code === 'locked') return toast('请先解锁电脑，再提交答案');
    toast(msg.code === 'gone' ? '这个审批已经在别处答了或已经结束'
      : msg.code === 'bad' ? '答案不完整，请每个问题都选一下'
        : `没能提交（${msg.code || '未知错误'}）`);
  }

  /** 从通知打开：等这一条出现就打开面板并滚到它；一直没出现就如实提示 */
  function focusApprovalWhenReady(id) {
    if (pendingFocus) clearTimeout(pendingFocus.timer);
    pendingFocus = { id, timer: setTimeout(() => tryPendingFocus(true), PENDING_FOCUS_MS), deadline: Date.now() + PENDING_FOCUS_MAX_MS };
    tryPendingFocus(false);
  }

  function tryPendingFocus(final) {
    if (!pendingFocus) return;
    const { id, timer, deadline } = pendingFocus;
    // 还没登录、没连上服务器，或刚连上电脑还没推列表：再等等，不要说"已经结束"
    const settled = token && authed && Date.now() - authedAt >= APPROVALS_SETTLE_MS;
    if (final && !settled) {
      if (Date.now() < deadline) {
        pendingFocus.timer = setTimeout(() => tryPendingFocus(true), PENDING_FOCUS_MS / 2);
        return;
      }
      pendingFocus = null;
      if (token) toast('还没连上服务器，审批列表等连上后在"审批"里看');
      return;
    }
    if (!token) return;
    const entries = approvalEntries();
    if (entries.some((e) => e.item.id === id)) {
      clearTimeout(timer);
      pendingFocus = null;
      closePicker();
      openApprovals();
      approvalPanel.focus(id);
      return;
    }
    if (!final) return;
    pendingFocus = null;
    if (entries.length) {
      openApprovals();
      toast('这条已经处理过了，下面是其它等你处理的');
    } else {
      toast('这条审批已经在别处答了或已经结束');
    }
  }

  /** 网页藏到后台时已经有的审批；没藏过、已经看过了为 null */
  let idsAtHide = null;
  let returnedAt = 0;

  /**
   * iPhone 上网页在后台时点通知，系统常常只把网页翻到前台，不告诉它点的是哪一条（WebKit 的问题）。
   * 所以打开了通知的，回到前台后自己找：藏着的这段时间里新来的审批，打开最新的那条。
   */
  function openNewSinceHidden() {
    if (!idsAtHide || !returnedAt) return;
    // 连上以后电脑几秒内就会发来列表；再往后来的是正看着的时候来的，不抢着打开
    const settled = authed && Date.now() - Math.max(returnedAt, authedAt) > APPROVALS_SETTLE_MS;
    if (settled || Date.now() - returnedAt > RETURN_LOOK_MS) {
      idsAtHide = null;
      return;
    }
    const fresh = approvalEntries().filter((e) => !idsAtHide.has(e.item.id));
    if (!fresh.length) return;
    idsAtHide = null;
    focusApprovalWhenReady(fresh[fresh.length - 1].item.id);
  }

  /** 复制到手机剪贴板。页面不是 https 打开时没有 navigator.clipboard，退回到老办法 */
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制');
      return;
    } catch { /* 退回到下面 */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'offscreen';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
    toast(ok ? '已复制' : '没能复制，请长按文字手动复制');
  }

  el.btnAppr.addEventListener('click', openApprovals);
  $('apprClose').addEventListener('click', closeApprovals);
  el.approvals.addEventListener('click', (e) => {
    if (e.target === el.approvals) closeApprovals();
  });
  // 卡片上的时间（"5 分钟前"）每分钟更新一次
  setInterval(() => { if (!el.approvals.hidden) publishApprovals(); }, 60000);

  // ---------------------------------------------------------------- 电脑锁屏、锁定与解锁（协议文档 4.6、2.9）

  /** 退出登录、和服务器断开时：电脑推过的状态作废；审批在断开时先留着（keepApprovals） */
  function forgetHostData({ keepApprovals = false } = {}) {
    if (!keepApprovals) approvalsByHost.clear();
    hostStates.clear();
    for (const pending of answerRequests.values()) clearTimeout(pending.timer);
    answerRequests.clear();
    hostTooOld = false;
    for (const w of [...cmdWaiters.values()]) w.done('closed');
    publishApprovals();
  }

  /**
   * 电脑报来的锁屏状态（host-state 的 lock、数据通道的 lock 消息）。untrusted：电脑上有解锁服务在跑，
   * 但被控端核实不过它（多半是旧版服务，被控端自动升级了、服务没升级），这时 unlock 是 false。
   * saved：电脑记着上次解锁的密码（被控端 0.9.32 起，协议文档 2.9"记住解锁密码"），只在解锁服务能用时算数
   */
  function lockFrom(m) {
    const o = m && typeof m === 'object' ? m : {};
    const unlock = o.unlock === true;
    return { locked: o.locked === true, unlock, untrusted: !unlock && o.untrusted === true, saved: unlock && o.saved === true };
  }

  /** 锁着但不能从这里解锁时的说明 */
  function noUnlockText(lock) {
    return lock && lock.untrusted
      ? '电脑上的解锁服务要重新安装（版本太旧或没通过核实），现在要回到电脑前解锁'
      : '电脑上没装解锁服务，要回到电脑前解锁';
  }

  /** 当前电脑的锁屏状态：连着画面时以数据通道上的为准，否则用 host-state 的；都没有时返回 null */
  function lockInfo() {
    if (isLive() && peerLock) return peerLock;
    const st = hostId && hostStates.get(hostId);
    return st ? st.lock : null;
  }

  /** 右上角菜单里锁定那一项（同安卓 windows/HostCommands.kt 的 menu） */
  function lockMenu() {
    const online = authed && hostOnline();
    const commands = !!hostId && hostStates.has(hostId);
    const ready = online && (commands || isLive());
    const lock = lockInfo() || { locked: false, unlock: false };
    let note = '';
    if (!hostId) note = '还没有选电脑';
    else if (!online) note = '这台电脑不在线';
    else if (!ready) {
      note = hostTooOld ? `不打开会话窗口就锁定、解锁，要电脑上的被控端 ${HOST_CMD_MIN_VERSION} 或更新的版本；升级之前请先打开一个会话窗口`
        : '正在等电脑报告状态…';
    } else if (lock.locked && !lock.unlock) note = noUnlockText(lock);
    return { show: !!hostId, unlock: lock.locked, enabled: ready && (!lock.locked || lock.unlock) && !unlocking, note };
  }

  let bannerSig = '';

  /** 顶栏下面（和会话选择面板里）的提示条：有审批在等、电脑锁屏了、电脑上复制的文字等着点"复制"；顺带更新菜单 */
  function renderHostUi() {
    const entries = approvalEntries();
    const lock = authed && hostOnline() ? lockInfo() : null;
    // 电脑不在线、账号用着开机器时：提示条上带"开机"（docs/14）
    const h = currentHost();
    const off = authed && h && !h.online && (h.wake || wakers.length) ? h : null;
    const offSig = off && [off.id, off.name, !!off.wake, waking && [waking.host, waking.sent], wakeFailedHost, wakers.some((w) => w.online)];
    const sig = JSON.stringify([entries.map((e) => [e.item.id, e.item.title, e.item.tool, e.item.kind]), lock, unlocking, pendingClip, offSig]);
    if (sig !== bannerSig) {
      bannerSig = sig;
      for (const box of [el.banners, el.pickerBanners]) {
        box.textContent = '';
        if (entries.length) box.append(approvalBanner(entries));
        if (off) box.append(offlineBanner(off));
        if (lock && lock.locked) box.append(lockBanner(lock));
        if (pendingClip !== null && box === el.banners) box.append(clipBanner());
      }
    }
    renderOpenMenu();
  }

  function span(cls, text) {
    const s = document.createElement(cls === 'strong' ? 'strong' : 'span');
    if (cls !== 'strong') s.className = cls;
    s.textContent = text;
    return s;
  }

  function approvalBanner(entries) {
    const first = entries[0].item;
    const app = first.provider === 'codex' ? 'Codex' : 'Claude';
    const n = entries.length;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'banner warn';
    const text = span('banner-text', '');
    text.append(
      span('strong', n > 1 ? `有 ${n} 条待办` : first.codexNotice ? 'Codex 会话提醒'
        : first.kind === 'ask' ? `${app} 在问你` : `${app} 要审批 ${first.tool || '工具'}`),
      span('muted', first.title),
    );
    b.append(text, span('banner-act', '处理'));
    b.addEventListener('click', openApprovals);
    return b;
  }

  // ---------------------------------------------------------------- 开机器：让家里的开机器把关着的电脑叫醒（docs/14、协议文档 2.12）

  /** 发出开机信号以后最多等多久电脑上线 */
  const WAKE_WAIT_MS = 3 * 60 * 1000;
  const WAKE_ERROR_TEXT = {
    online: '电脑已经在线了',
    'no-host': '账号下没有这台电脑',
    'no-mac': '服务器还不知道这台电脑的网卡地址：电脑开着时运行一次新版被控端，就会报上来',
    'no-waker': '开机器不在线：看看它通着电、连着家里的 Wi-Fi 没有',
    'rate-limited': '开机太频繁了，稍后再试',
    'send-failed': '开机器没能发出开机信号',
    timeout: '开机器没有回应，稍后再试',
    unsupported: '服务器版本太旧，还不支持开机器',
  };

  /** 电脑不在线时，提示条（和电脑操作菜单里"开机"下面）的那句说明：正在开、上次没开成、能不能开、为什么开不了 */
  function offlineNote(h) {
    const busy = !!waking && waking.host === h.id;
    return busy ? (waking.sent ? '开机信号已发出，等电脑开机、被控端上线（一般一两分钟）' : '正在让开机器发开机信号…')
      : wakeFailedHost === h.id ? '上次发了开机信号，3 分钟没等到它上线。看看 BIOS 里的网络唤醒、Windows 的快速启动和网线，见说明文档'
        : h.wake ? '可以让家里的开机器把它打开'
          : wakers.some((w) => w.online) ? '服务器还不知道它的网卡地址：电脑开着时运行一次新版被控端就行'
            : '开机器不在线，开不了机';
  }

  /** 电脑不在线时的提示条：能开机时带"开机"按钮 */
  function offlineBanner(h) {
    const busy = !!waking && waking.host === h.id;
    const box = document.createElement('div');
    box.className = 'banner bad';
    const text = span('banner-text', '');
    text.append(span('strong', busy ? `电脑「${h.name}」正在开机` : `电脑「${h.name}」不在线`), span('muted wrap', offlineNote(h)));
    box.append(text);
    if (h.wake || busy) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'primary';
      b.textContent = busy ? '开机中…' : '开机';
      b.disabled = busy;
      b.addEventListener('click', () => startWake(h));
      box.append(b);
    }
    return box;
  }

  function startWake(h) {
    if (!authed) return toast('和服务器的连接断开了，稍后再试');
    if (!h || h.online || (waking && waking.host === h.id)) return;
    clearWaking();
    const req = `w${++cmdSeq}`;
    waking = { host: h.id, req, sent: false, timer: setTimeout(() => wakeGaveUp(h.id), WAKE_WAIT_MS) };
    wakeFailedHost = null;
    send({ type: 'wake', host: h.id, req });
    refreshStatus();
  }

  function clearWaking() {
    if (waking) clearTimeout(waking.timer);
    waking = null;
  }

  function wakeGaveUp(id) {
    if (!waking || waking.host !== id) return;
    clearWaking();
    wakeFailedHost = id;
    const h = hosts.find((x) => x.id === id);
    toast(`等了 3 分钟，电脑「${h ? h.name : ''}」还没上线`);
    refreshStatus();
  }

  function onWakeResult(msg) {
    if (!waking || msg.req !== waking.req) return;
    if (msg.ok === true) {
      waking.sent = true;
      toast('开机信号已经发出，等电脑开机…');
    } else {
      clearWaking();
      toast(WAKE_ERROR_TEXT[msg.code] || `开机失败（${msg.code || '未知错误'}）`);
    }
    refreshStatus();
  }

  /**
   * 电脑列表变了：正在开的那台上线了就算开好了。
   * 上次没等到上线的那台（wakeFailedHost）后来上线了、或者不在列表里了，那句"3 分钟没等到它上线"就不对了，清掉
   */
  function checkWaking() {
    if (wakeFailedHost) {
      const failed = hosts.find((x) => x.id === wakeFailedHost);
      if (!failed || failed.online) wakeFailedHost = null;
    }
    if (!waking) return;
    const h = hosts.find((x) => x.id === waking.host);
    if (!h) return clearWaking();
    if (!h.online) return;
    clearWaking();
    toast(`电脑「${h.name}」已经开机上线`);
  }

  /** 设置里的开机器列表 */
  function renderWakers() {
    el.setWakers.textContent = '';
    for (const w of wakers) {
      const row = document.createElement('div');
      row.className = 'set-waker';
      const dot = document.createElement('span');
      dot.className = 'dot ' + (w.online ? 'on' : 'off');
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'link';
      rm.textContent = '移除';
      rm.addEventListener('click', () => ask({
        title: `移除开机器「${w.name}」？`,
        text: '移除后它就收不到开机指令了，它自己会回到配网模式；想再用，在这里重新添加、填新的配对码就行。',
        ok: '移除',
      }, () => send({ type: 'waker-remove', id: w.id })));
      row.append(dot, span('set-waker-name', w.name), span('muted small', w.online ? '在线' : '离线'), rm);
      el.setWakers.append(row);
    }
  }

  el.setWakerAdd.addEventListener('click', () => {
    if (!authed) return toast('和服务器的连接断开了，稍后再试');
    wakerCodeAsked = true;
    send({ type: 'waker-code' });
  });

  /** 拿到配对码：弹框说怎么配 */
  function onWakerCode(msg) {
    if (!wakerCodeAsked) return;
    wakerCodeAsked = false;
    if (msg.ok !== true) {
      toast(msg.error === 'too-many' ? '配对码要得太频繁了，过一会儿再试'
        : msg.error === 'unsupported' ? '服务器版本太旧，还不支持开机器' : '没能拿到配对码');
      return;
    }
    const mins = Math.round((Number(msg.expiresIn) || 600) / 60);
    ask({
      title: `配对码 ${msg.code}`,
      text: `${mins} 分钟内有效，用一次就作废。\n`
        + '1. 给开机器通上电。还没配过的开机器会开一个名字以"RC-Waker"开头的 Wi-Fi 热点。\n'
        + '2. 手机连上这个热点，会自动弹出设置页（没弹出就在浏览器里打开 192.168.4.1）。\n'
        + `3. 选家里的 Wi-Fi、填密码，服务器填 ${location.host}，再填这个配对码，保存。\n`
        + '开机器连上以后，这里的列表会显示它"在线"。',
      ok: '复制配对码',
      cancel: '关闭',
    }, () => copyText(msg.code));
  }

  function lockBanner(lock) {
    const box = document.createElement('div');
    box.className = 'banner bad';
    const text = span('banner-text', '');
    text.append(span('strong', '电脑已锁屏'), span('muted', lock.unlock ? '解锁后才能操作' : noUnlockText(lock)));
    box.append(text);
    if (lock.unlock) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'primary';
      b.textContent = unlocking ? '解锁中…' : '解锁';
      b.disabled = unlocking;
      b.addEventListener('click', startUnlock);
      box.append(b);
    }
    return box;
  }

  /** 右上角"更多"菜单：只放和电脑无关的；从顶栏（画面页，那里没有电脑栏）打开时多一项"电脑「名字」"，点了换成电脑操作菜单 */
  function renderMenu() {
    const h = currentHost();
    el.menuHostEntry.hidden = !(menuFromTop && h);
    el.menuHostEntry.textContent = h ? `电脑「${h.name}」${h.online ? '' : '（离线）'}` : '';
    el.menuHostEntry.setAttribute('aria-label', h ? `电脑「${h.name}」的操作` : '');
    el.menuEmail.textContent = email;
    const desk = isDesktop();
    el.btnKeys.textContent = store.get('rc.keys') === '1' ? '隐藏按键栏' : '显示按键栏';
    // 看整块屏时按键栏一直在；"字体大小"的快捷键会发给电脑上当前的窗口，不一定是 Claude，也不给
    el.btnKeys.hidden = desk;
    el.btnFont.hidden = desk;
    el.menuStats.hidden = !current;
    el.menuStats.textContent = setting('stats') ? '隐藏统计信息' : '显示统计信息';
    // 鸿蒙 App 里包着的网页本来就是从图标打开的，不用装
    el.menuInstall.hidden = !!nativeShell() || !RcInstall.available();
  }

  /**
   * 电脑操作菜单：当前所选那台电脑的开机、平铺、锁屏、隐私屏、新建环境、下载文件、重启、关机。
   * 每一项什么时候显示、能不能点，和原来放在"更多"里时一样
   */
  function renderHostMenu() {
    const h = currentHost();
    el.menuHost.textContent = h ? `电脑：${h.name}${h.online ? '' : '（离线）'}${h.realName ? ` · 原名 ${h.realName}` : ''}` : '';
    el.menuHost.hidden = !h;
    // 不在线：能远程开机（同提示条：这台有 wake，或者账号下有开机器）就给"开机"，否则只说一句不在线
    const offline = !!h && !h.online;
    const wakeShow = offline && authed && (h.wake === true || wakers.length > 0);
    const wakeBusy = wakeShow && !!waking && waking.host === h.id;
    el.menuWake.hidden = !wakeShow;
    el.menuWake.textContent = wakeBusy ? '开机中…' : '开机';
    el.menuWake.disabled = wakeBusy || !(h && h.wake === true);
    const wakeNote = wakeShow && !wakeBusy && (h.wake !== true || wakeFailedHost === h.id) ? offlineNote(h) : '';
    el.menuWakeNote.textContent = wakeNote;
    el.menuWakeNote.hidden = !wakeNote;
    el.menuOffline.hidden = !(offline && !wakeShow);
    // 锁定、解锁：电脑不在线时不显示（上面已经说了不在线，"这台电脑不在线"的灰字不再重复一遍）
    const m = lockMenu();
    const lockShow = m.show && !offline;
    el.menuLock.hidden = !lockShow;
    el.menuLock.textContent = m.unlock ? (unlocking ? '正在解锁电脑…' : '解锁电脑') : '锁定电脑';
    el.menuLock.disabled = !m.enabled;
    el.menuLockNote.textContent = m.note;
    el.menuLockNote.hidden = !lockShow || !m.note;
    renderPrivacyMenu();
    // 平铺：电脑在线、平铺在运行时才有（同安卓 HostCommands 的菜单）
    const tile = tileInfo();
    const tileOk = !!tile && tile.available && authed && hostOnline() && (hostStates.has(hostId) || isLive());
    el.menuArrange.hidden = !tileOk;
    el.menuRaise.hidden = !tileOk;
    el.menuPause.hidden = !tileOk;
    el.menuPause.textContent = tile && tile.paused ? '恢复自动平铺' : '暂停自动平铺';
    // 新建环境：被控端推过 host-state 才认 host-cmd；0.9.36 以前的回 bad-op，界面里再说
    el.menuNewEnv.hidden = !(hostId && hostStates.has(hostId));
    el.menuNewEnv.disabled = !(authed && hostOnline());
    // 下载电脑上的文件走画面连接，只在画面页有（点了再说能不能下）
    el.menuDownload.hidden = !current;
    // 改备注名只和服务器有关：电脑不在线、没收到它的状态也能改
    el.menuRename.hidden = !h;
    el.menuRename.disabled = !authed;
    // 电脑在线、却没有一项能操作它（比如还没收到它的 host-state）：说一句原因，不让人以为就只有改备注名
    const any = [...el.hostMenu.querySelectorAll('button')].some((b) => b !== el.menuRename && !b.hidden);
    const empty = !any && !!h && !offline
      ? (!authed ? '和服务器的连接断开了，稍后再试'
        : hostTooOld ? `电脑上的被控端版本太旧，升级到 ${HOST_CMD_MIN_VERSION} 以后才能在这里操作`
          : '还没收到电脑的状态，稍等再试')
      : !h ? '还没有选电脑' : '';
    el.menuHostEmpty.textContent = empty;
    el.menuHostEmpty.hidden = !empty;
  }

  /** "更多"菜单是从顶栏的 #btnMore 打开的（这时多一项"电脑「名字」"） */
  let menuFromTop = false;
  /** 电脑操作菜单开着时，它是为哪台电脑开的；换了电脑就收起来，免得点到别的电脑上 */
  let hostMenuFor = null;

  /**
   * 把菜单挂在点开它的那个按钮下面：右边和按钮对齐，左右、下边都不出界面（放不下时菜单里面滚动）。
   * anchor 没有（或者不在界面上）时用 CSS 里默认的位置
   */
  function placeMenu(menu, anchor) {
    const r = anchor && anchor.getBoundingClientRect();
    menu.style.left = '';
    menu.style.right = '';
    menu.style.top = '';
    menu.style.maxHeight = '';
    if (!r || !r.width) return;
    const box = el.app.getBoundingClientRect();
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    // 下面放不下、上面地方更大时挂在按钮上面（电脑栏在面板靠下的位置时）
    const below = box.bottom - r.bottom - 14;
    const above = r.top - box.top - 14;
    const up = h > below && above > below;
    const top = up ? Math.round(Math.max(8, r.top - box.top - 6 - Math.min(h, above))) : Math.round(r.bottom - box.top + 6);
    // 右边和按钮对齐；左边放不下（按钮靠左，比如电脑栏上第一台的"⋮"）就改成左边和按钮对齐
    let left = Math.round(r.right - box.left - w);
    if (left < 8) left = Math.round(r.left - box.left);
    left = Math.min(Math.max(8, left), Math.max(8, Math.round(box.width - w - 8)));
    menu.style.top = `${top}px`;
    menu.style.left = `${left}px`;
    menu.style.right = 'auto';
    menu.style.maxHeight = `${Math.max(120, Math.round(up ? Math.min(h, above) : box.height - top - 8))}px`;
  }

  /** 开着的菜单挂在哪个按钮上：返回那个按钮的函数（电脑栏重画后按钮换了，要重新找） */
  let menuAnchor = null;

  /** 面板的大小变了（窗口列表到了、提示条出来了，面板跟着变高、挪位置）：开着的菜单跟着按钮重新摆 */
  function replaceMenu() {
    if (el.menuLayer.hidden || !menuAnchor) return;
    placeMenu(el.hostMenu.hidden ? el.menu : el.hostMenu, menuAnchor());
  }
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => replaceMenu());
    ro.observe(el.picker.querySelector('.sheet'));
  }

  /** 电脑栏上某台电脑的"⋮" */
  function hostTabMore(id) {
    const tab = [...el.hostTabs.querySelectorAll('.host-tab')].find((t) => t.dataset.host === id);
    return tab ? tab.querySelector('.host-tab-more') : null;
  }

  /** 打开右上角"更多"菜单（顶栏上的，或会话选择面板里的那个"⋮"） */
  function openMenu(e) {
    const anchor = e && e.currentTarget;
    menuFromTop = !!anchor && anchor.id === 'btnMore';
    hostMenuFor = null;
    menuAnchor = () => anchor;
    renderMenu();
    el.hostMenu.hidden = true;
    el.menu.hidden = false;
    el.menuLayer.hidden = false;
    placeMenu(el.menu, anchor);
  }

  /** 打开当前所选电脑的操作菜单，挂在 getAnchor() 返回的按钮（电脑栏上的"⋮"，或顶栏的"更多"）下面 */
  function openHostMenu(getAnchor) {
    if (!hostId) return;
    hostMenuFor = hostId;
    menuAnchor = getAnchor;
    renderHostMenu();
    el.menu.hidden = true;
    el.hostMenu.hidden = false;
    el.menuLayer.hidden = false;
    placeMenu(el.hostMenu, getAnchor());
    const first = [...el.hostMenu.querySelectorAll('button')].find((b) => !b.hidden && !b.disabled);
    if (first && document.activeElement && document.activeElement.closest('#menuLayer')) first.focus();
  }

  /** 状态变了、菜单开着：重画开着的那个；电脑操作菜单开着时换了电脑就收起 */
  function renderOpenMenu() {
    if (el.menuLayer.hidden) return;
    if (!el.hostMenu.hidden) {
      if (hostMenuFor !== hostId) closeMenu();
      else renderHostMenu();
    } else {
      renderMenu();
    }
  }

  function closeMenu() {
    el.menuLayer.hidden = true;
    hostMenuFor = null;
    menuAnchor = null;
  }

  $('btnMore').addEventListener('click', openMenu);
  $('btnMore2').addEventListener('click', openMenu);
  el.menuHostEntry.addEventListener('click', () => {
    // 换成电脑操作菜单，挂在顶栏的"⋮"下面（"更多"原来的位置）
    const top = $('btnMore');
    openHostMenu(() => top);
  });
  el.menuWake.addEventListener('click', () => {
    closeMenu();
    const h = currentHost();
    if (h && h.wake === true) startWake(h);
  });
  el.menuLayer.addEventListener('click', (e) => {
    if (e.target === el.menuLayer) closeMenu();
  });
  // 菜单的位置是打开时算的，窗口大小一变（转屏、拖窗口）就收起，免得留在不对的地方
  window.addEventListener('resize', closeMenu);
  el.menuLock.addEventListener('click', () => {
    closeMenu();
    const m = lockMenu();
    if (!m.enabled) return;
    if (m.unlock) startUnlock();
    else openLockConfirm();
  });

  /**
   * 菜单里隐私屏、记下的密码那几项（同安卓 ui/HostMenu.kt）。这两个命令只走信令通道的 host-cmd，
   * 要电脑认这种命令（推过 host-state）、在线；隐私屏还要被控端 0.9.32 起（v032，更旧的回 bad-op），
   * 靠解锁服务，装了且核实过才显示。锁着时也显示：被控端记下开关，开着的话下次从手机解锁时盖上（0.9.33 起）
   */
  function renderPrivacyMenu() {
    const st = authed && hostOnline() && hostId ? hostStates.get(hostId) : null;
    const lock = st ? lockInfo() : null;
    el.menuPrivacy.hidden = !(st && st.v032 && lock.unlock);
    el.menuPrivacy.textContent = privacyBusy === true ? '正在打开隐私屏…'
      : privacyBusy === false ? '正在关闭隐私屏…'
        : st && st.privacy ? '关闭隐私屏' : '打开隐私屏';
    el.menuPrivacy.disabled = privacyBusy !== null;
    el.menuForget.hidden = !(lock && lock.saved);
    el.menuForget.textContent = forgetting ? '正在忘掉记下的解锁密码…' : '忘掉记下的解锁密码';
    el.menuForget.disabled = forgetting;
    // 关机（被控端 0.9.49 起）、重启（0.9.50 起）：同样只走信令通道，电脑在线、推过 host-state 就显示，锁着时也能关、能重启；
    // 旧版被控端回 bad-op，点了再说。等其中一个的回执时两项都不能点
    el.menuShutdown.hidden = !st;
    el.menuShutdown.disabled = powerBusy !== null;
    el.menuRestart.hidden = !st;
    el.menuRestart.disabled = powerBusy !== null;
  }

  el.menuPrivacy.addEventListener('click', () => {
    closeMenu();
    const st = hostId && hostStates.get(hostId);
    setPrivacy(!(st && st.privacy));
  });
  el.menuForget.addEventListener('click', () => {
    closeMenu();
    forgetPassword();
  });
  el.menuRename.addEventListener('click', () => {
    closeMenu();
    openRename();
  });
  el.menuShutdown.addEventListener('click', () => {
    closeMenu();
    openPowerConfirm('shutdown');
  });
  el.menuRestart.addEventListener('click', () => {
    closeMenu();
    openPowerConfirm('restart');
  });

  /**
   * 给电脑发一条和具体窗口无关的命令。连着画面时走数据通道（旧版被控端只认这条路）；
   * 没连画面时走信令通道的 host-cmd（被控端 0.9.6 起）。发不出去时提示原因，返回 false
   */
  function sendHostCommand(op, peerEvent) {
    if (sendInput(peerEvent)) return true;
    const host = hostCommandTarget();
    if (!host) return false;
    send({ type: 'host-cmd', host, op });
    return true;
  }

  /** 能经信令通道收命令的那台电脑；不行时提示原因，返回 null */
  function hostCommandTarget() {
    if (!hostId || !authed || !hostOnline()) toast('这台电脑不在线');
    else if (hostStates.has(hostId)) return hostId;
    else if (hostTooOld) toast(`电脑上的被控端版本太旧，升级到 ${HOST_CMD_MIN_VERSION} 以后才能在这里操作`);
    else toast('还没收到电脑的状态，稍等再试');
    return null;
  }

  function openLockConfirm() {
    const lock = lockInfo();
    el.lockDlgText.textContent = lock && lock.saved
      ? '效果和在电脑上按 Win+L 一样。电脑记着上次的解锁密码，之后在这里点"解锁"就能解开。'
      : lock && lock.unlock
        ? '效果和在电脑上按 Win+L 一样。之后可以在这里输入 Windows 密码或 PIN 解锁。'
        : lock && lock.untrusted
          ? '效果和在电脑上按 Win+L 一样。这台电脑上的解锁服务要重新安装（版本太旧或没通过核实），锁定后只能回到电脑前解锁。'
          : '效果和在电脑上按 Win+L 一样。这台电脑没装解锁服务，锁定后只能回到电脑前解锁。';
    el.lockDlg.hidden = false;
    $('lockDlgCancel').focus();
  }

  $('lockDlgCancel').addEventListener('click', () => { el.lockDlg.hidden = true; });
  el.lockDlg.addEventListener('click', (e) => {
    if (e.target === el.lockDlg) el.lockDlg.hidden = true;
  });
  $('lockDlgOk').addEventListener('click', () => {
    el.lockDlg.hidden = true;
    // 只在用户明确点了才锁；断开连接、退出登录都不会锁定
    if (sendHostCommand('lock', { t: 'lock-now' })) toast('已发送锁定命令');
  });

  // ---------------------------------------------------------------- 改电脑的备注名（协议文档 2.13）

  const MAX_REMARK_LEN = 32;
  const RENAME_ERROR_TEXT = {
    'no-host': '这台电脑已经不在账号里了',
    'bad-name': `备注名最多 ${MAX_REMARK_LEN} 个字`,
    'rate-limited': '备注名改得太频繁，过一会儿再试',
  };
  /** 改名框是为哪台电脑开的：框开着时当前电脑可能换了 */
  let renameFor = null;

  function openRename() {
    const h = currentHost();
    if (!h) return;
    const real = h.realName || h.name;
    renameFor = h.id;
    el.renameText.textContent = `电脑自己的名字是「${real}」。备注名跟着账号走，其它浏览器和手机 App 上也显示它；留空就恢复原名。`;
    el.renameInput.value = h.realName ? h.name : '';
    el.renameInput.placeholder = real;
    el.renameDlg.hidden = false;
    el.renameInput.focus();
    el.renameInput.select();
  }

  function closeRename() {
    el.renameDlg.hidden = true;
    renameFor = null;
  }

  /** 交给服务器改；改没改成等 host-rename-result 再说，新名字随 hosts 消息到 */
  function submitRename() {
    if (!authed) return toast('和服务器的连接断开了，稍后再试');
    const name = el.renameInput.value.trim();
    // 太长时框留着让用户改短。和服务器一样按字数算；输入框的 maxlength 把一个表情算成两个，所以不用它
    if ([...name].length > MAX_REMARK_LEN) return toast(RENAME_ERROR_TEXT['bad-name']);
    send({ type: 'host-rename', host: renameFor, name });
    closeRename();
  }

  $('renameCancel').addEventListener('click', closeRename);
  $('renameOk').addEventListener('click', submitRename);
  el.renameInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    submitRename();
  });
  el.renameDlg.addEventListener('click', (e) => {
    if (e.target === el.renameDlg) closeRename();
  });

  /** 电脑在提示里的叫法：「办公室电脑」，不知道名字时是"这台电脑" */
  function hostLabel(id) {
    const h = hosts.find((x) => x.id === id);
    return h && h.name ? `「${h.name}」` : '这台电脑';
  }

  /**
   * 点了"解锁"：电脑记着密码（lock.saved，协议文档 2.9"记住解锁密码"）就不弹输入框，直接让电脑用记下的解锁，
   * 只试一次、不自动重试（Windows 和解锁服务都限制输错的次数）；没记着就弹输入框
   */
  function startUnlock() {
    if (unlocking || !hostId) return;
    const lock = lockInfo();
    if (lock && lock.saved) unlockPc(hostId, { saved: true });
    else openUnlock('');
  }

  /** 这台电脑的被控端认不认"记住解锁密码"（0.9.32 起）；旧版不认 save，勾了也记不住，就不显示那个勾 */
  function canRemember(id) {
    const st = id && hostStates.get(id);
    return !!st && st.v032;
  }

  /** 弹出输入密码的框，记下是为哪台电脑弹的。note 是框里最上面的提醒（记下的密码不对了），没有时是空串 */
  function openUnlock(note) {
    if (unlocking || !hostId) return;
    unlockFor = hostId;
    el.unlockTitle.textContent = `解锁${hostLabel(hostId)}`;
    el.unlockNote.textContent = note || '';
    el.unlockNote.hidden = !note;
    const remember = canRemember(hostId);
    el.unlockRememberBox.hidden = !remember;
    el.unlockRemember.checked = store.get(REMEMBER_UNLOCK_KEY) !== '0';
    el.unlockHint.textContent = remember ? '输入这台电脑的 Windows 登录密码或 PIN。'
      : '输入这台电脑的 Windows 登录密码或 PIN。只用这一次，手机和电脑都不保存。';
    el.unlockPw.value = '';
    el.unlockDlg.hidden = false;
    el.unlockPw.focus();
  }

  function closeUnlock() {
    el.unlockPw.value = '';
    el.unlockDlg.hidden = true;
    unlockFor = null;
  }

  $('unlockCancel').addEventListener('click', closeUnlock);
  $('unlockOk').addEventListener('click', submitUnlock);
  el.unlockPw.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      submitUnlock();
    }
  });
  function submitUnlock() {
    const pw = el.unlockPw.value;
    if (!pw) {
      el.unlockPw.focus();
      return;
    }
    const host = unlockFor;
    // 勾没显示（旧版被控端）就不带 save
    const save = el.unlockRememberBox.hidden ? undefined : el.unlockRemember.checked;
    closeUnlock(); // 密码只在这里经过一下，浏览器不保存、不写日志；记不记住由电脑解开以后自己办
    if (!host || host !== hostId) {
      // 框开着的时候换了电脑：输的是原来那台的密码，不能发给现在这台
      toast('选的电脑已经换了，密码没有发出去');
      return;
    }
    if (save !== undefined) store.set(REMEMBER_UNLOCK_KEY, save ? '1' : '0');
    unlockPc(host, { password: pw, save });
  }

  /** 登记一条等回执的命令，返回收到回执时完成的 Promise */
  function waitCmd(id, via) {
    return new Promise((resolve) => {
      cmdWaiters.set(id, { via, done: resolve });
    });
  }

  /** 等 waitCmd 登记的回执，最多等 ms 毫秒。返回错误码，成功时是 'ok'，没等到时是 null */
  async function awaitReply(id, reply, ms) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    const code = await Promise.race([reply, timeout]);
    clearTimeout(timer);
    cmdWaiters.delete(id);
    return code;
  }

  function setUnlocking(on) {
    unlocking = on;
    refreshStatus();
  }

  /**
   * 让电脑 host（就是当前所选的那台）解锁。password 是用户这次输入的 Windows 密码或 PIN，save 是解开以后要不要电脑记住它
   * （被控端 0.9.32 起，false 时电脑把原来记下的也删掉，undefined 时不带、不动）；saved 为 true 时不带密码，让电脑用记下的。
   * 旧版被控端不认这几个字段，照旧解锁。不带 privacy：盖不盖隐私屏由被控端记下的开关定（docs/11 第 4.4 节，0.9.33 起）
   */
  async function unlockPc(host, { password = '', save, saved = false } = {}) {
    if (unlocking || (!saved && !password) || !host || host !== hostId) return;
    const id = `u${Date.now().toString(36)}${++cmdSeq}`;
    let reply;
    if (isLive()) {
      // 连着画面：走数据通道，端到端加密（协议文档 4.6）
      reply = waitCmd(id, 'peer');
      sendInput(saved ? { t: 'unlock', id, saved: true } : { t: 'unlock', id, p: password, save });
    } else {
      // 没连画面：经服务器转发（协议文档 2.9）。用记下的密码时什么都不带，否则先用电脑给的公钥加密
      if (hostCommandTarget() !== host) return;
      const msg = saved
        ? { type: 'host-cmd', host, op: 'unlock', req: id, saved: true }
        : await sealedUnlock(host, id, password, save);
      if (!msg) return;
      reply = waitCmd(id, 'server');
      send(msg);
    }
    if (saved) toast(`正在用记下的密码解锁${hostLabel(host)}…`);
    setUnlocking(true);
    const code = await awaitReply(id, reply, UNLOCK_REPLY_TIMEOUT_MS);
    setUnlocking(false);
    if (!token) return; // 退出登录了就不提示
    if (saved && (code === 'saved-wrong' || code === 'no-saved')) {
      // 记下的不对了（电脑已经删掉）、电脑上其实没有：弹输入框让用户手动输。这期间换了电脑就只提示
      if (authed && hostId === host) {
        el.toast.hidden = true;
        openUnlock(ERROR_TEXT[code]);
      } else {
        toast(unlockText(code));
      }
      return;
    }
    toast(unlockText(code)); // 别的错误照常提示，电脑记下的密码留着
  }

  /** 不连画面时的解锁请求：密码用电脑给的公钥加密（unlock.js）。发不了时提示原因、返回 null */
  async function sealedUnlock(host, id, password, save) {
    const key = hostStates.get(host).key;
    if (!key) {
      toast('电脑上的被控端刚启动，还没准备好，过几秒再试');
      return null;
    }
    setUnlocking(true);
    const r = await RcUnlock.encrypt(key, password);
    if (!r.enc) {
      setUnlocking(false);
      toast(r.code === 'too-long' ? '密码太长，在这里发不了。请打开一个会话窗口，在画面里解锁'
        : r.code === 'no-crypto' ? '浏览器不让在这个页面里加密（要用 https 打开）。请打开一个会话窗口，在画面里解锁'
          : '没能加密密码。请打开一个会话窗口，在画面里解锁');
      return null;
    }
    // 加密要一会儿，这期间可能断开、换了电脑
    if (!authed || hostId !== host || !hostOnline()) {
      setUnlocking(false);
      toast('这台电脑不在线');
      return null;
    }
    return { type: 'host-cmd', host, op: 'unlock', req: id, enc: r.enc, save };
  }

  /**
   * 开、关隐私屏（host-cmd 的 privacy，被控端 0.9.32 起，docs/11 第 4.4 节）：开是电脑的显示器盖上黑幕、挡住电脑前的键盘鼠标，
   * 关只撤黑幕、不锁屏。被控端 0.9.33 起把开关记在电脑上，锁着时也接受：开着的话下次从手机解锁时盖上。
   * 只走信令通道，等回执；开着没有以电脑随后推来的 host-state 为准（同安卓 RemoteController.setPrivacy）
   */
  async function setPrivacy(on) {
    if (privacyBusy !== null) return;
    const host = hostCommandTarget();
    if (!host) return;
    const lock = lockInfo();
    const locked = !!(lock && lock.locked);
    const req = `p${Date.now().toString(36)}${++cmdSeq}`;
    const reply = waitCmd(req, 'server');
    send({ type: 'host-cmd', host, op: 'privacy', req, on });
    privacyBusy = on;
    renderHostUi();
    const code = await awaitReply(req, reply, HOST_CMD_REPLY_TIMEOUT_MS);
    privacyBusy = null;
    renderHostUi();
    if (token) toast(privacyText(on, code, locked));
  }

  /**
   * 开关隐私屏的回执对应的提示；code 为 null 表示没等到回执。
   * locked：发命令时电脑锁着，打开只是记下，下次从手机解锁时才盖上（被控端 0.9.33 起）
   */
  function privacyText(on, code, locked) {
    if (code === 'ok') {
      if (!on) return '已关闭隐私屏';
      return locked ? '已打开隐私屏：从手机解锁后，电脑的显示器会盖上黑幕' : '已打开隐私屏：电脑的显示器盖上了黑幕';
    }
    if (code === null) return '电脑没有回应';
    if (code === 'closed') return on ? '连接断开了，不知道隐私屏打开了没有' : '连接断开了，不知道隐私屏关掉了没有';
    if (code === 'bad-op') return '电脑上的被控端太旧，不支持隐私屏，请升级';
    return on ? '隐私屏没打开，电脑上的解锁服务可能要重新安装' : '隐私屏没关掉';
  }

  /**
   * 关机（host-cmd 的 shutdown，被控端 0.9.49 起）和重启（restart，0.9.50 起），协议文档 2.9：只走信令通道、带 req 等回执。
   * 两个只差文字：verb 是提示里的动词，min 是要求的被控端版本，text(h) 是确认框的正文
   */
  const POWER_OPS = {
    shutdown: {
      verb: '关机',
      min: '0.9.49',
      // 这台电脑现在不能远程开机（hosts 里没有 wake: true）时还提醒关了以后只能回到电脑前开
      text: (h) => '电脑会在几秒后关机：没保存的内容会丢失，正在运行的 Claude 任务会中断。\n\n'
        + (h && h.wake ? '关机后可以在这里点"开机"把它再打开。'
          : '这台电脑现在不能远程开机（没有在线的开机器，或者服务器还不知道它的网卡地址），关机后只能回到电脑前开机。'),
    },
    restart: {
      verb: '重启',
      min: '0.9.50',
      text: () => '电脑会在几秒后重启：没保存的内容会丢失，正在运行的 Claude 任务会中断。\n\n'
        + '重启后要等 Windows 自动登录、被控端自己启动，电脑才会重新上线；没设自动登录的话，要回到电脑前登录。',
    },
  };

  /**
   * 关机、重启前先确认，写明没保存的内容会丢、Claude 任务会中断。
   * 成功后不用做别的：几秒后电脑下线，"电脑不在线"的提示条（带"开机"）自己会出来；重启的过一会儿自己上线
   */
  function openPowerConfirm(op) {
    const p = POWER_OPS[op];
    if (!p || powerBusy !== null || !hostCommandTarget()) return;
    const host = hostId;
    ask({
      title: `让${hostLabel(host)}${p.verb}？`,
      text: p.text(currentHost()),
      ok: p.verb,
      cancel: '取消',
    }, () => {
      // 框开着的时候换了电脑：确认的是原来那台，不能让现在这台关机、重启
      if (host !== hostId) {
        toast(`选的电脑已经换了，${p.verb}命令没有发出去`);
        return;
      }
      powerPc(host, op);
    });
  }

  async function powerPc(host, op) {
    const p = POWER_OPS[op];
    if (!p || powerBusy !== null || hostCommandTarget() !== host) return;
    const req = `${op === 'restart' ? 'r' : 's'}${Date.now().toString(36)}${++cmdSeq}`;
    const reply = waitCmd(req, 'server');
    send({ type: 'host-cmd', host, op, req });
    powerBusy = op;
    renderHostUi();
    const code = await awaitReply(req, reply, SHUTDOWN_REPLY_TIMEOUT_MS);
    powerBusy = null;
    renderHostUi();
    if (!token) return;
    toast(code === 'ok' ? `${hostLabel(host)}正在${p.verb}`
      : code === null ? `电脑没有回应，不知道${p.verb}了没有`
        : code === 'closed' ? `连接断开了，不知道${p.verb}了没有`
          : code === 'bad-op' ? `电脑上的被控端版本太旧，升级到 ${p.min} 以后才能${p.verb}`
            : code === 'mac-unsupported' ? `Mac 版被控端还不支持远程${p.verb}`
              : `没能${p.verb}（${code}）`);
  }

  /** 让电脑忘掉记下的解锁密码（host-cmd 的 forget-password，被控端 0.9.32 起）。删掉以后电脑会推来不带 saved 的状态 */
  async function forgetPassword() {
    if (forgetting) return;
    const host = hostCommandTarget();
    if (!host) return;
    const req = `f${Date.now().toString(36)}${++cmdSeq}`;
    const reply = waitCmd(req, 'server');
    send({ type: 'host-cmd', host, op: 'forget-password', req });
    forgetting = true;
    renderHostUi();
    const code = await awaitReply(req, reply, HOST_CMD_REPLY_TIMEOUT_MS);
    forgetting = false;
    renderHostUi();
    if (!token) return;
    toast(code === 'ok' ? `${hostLabel(host)}不再记着解锁密码了，下次解锁要重新输入`
      : code === null ? '电脑没有回应'
        : code === 'closed' ? '连接断开了，不知道电脑删掉了没有'
          : code === 'bad-op' ? '电脑上的被控端太旧，请升级'
            : '没能忘掉记下的解锁密码');
  }

  /** 解锁回执对应的提示；code 为 null 表示没等到回执（同安卓 HostCommands.unlockText） */
  function unlockText(code) {
    if (code === null) return '电脑没有回应，电脑上的被控端可能需要更新';
    if (code === 'ok') return '电脑已解锁';
    if (code === 'closed') return '连接断开了，不知道电脑解锁了没有';
    // 被控端重启后换了密钥，这里手里的还是旧的；新的随后会推过来
    if (code === 'bad-key' || code === 'replayed') return '电脑上的被控端刚重启过，请再试一次';
    return ERROR_TEXT[code] || `解锁失败（${code}）`;
  }

  // ---------------------------------------------------------------- 系统通知：向服务器登记，点通知时找到那一条
  // 鸿蒙 App 注入 window.RemoteClaudeNative：getPushToken() -> 推送令牌，还没拿到时是空串；
  // consumeLaunchIntent() -> 空串，或点通知打开时的 {"approvalId":"…"}。
  // 普通浏览器里没有这个对象，用浏览器自己的推送（push.js），设置里打开了才登记，令牌就是浏览器给的订阅。

  const PUSH_POLL_MS = 3000;
  let pushToken = '';
  /** 在哪条信令连接上用哪个令牌注册过：每次重连都要再注册一次 */
  let pushSent = { sock: null, token: '' };
  let pushPollTimer = null;
  /** 服务器的网页推送公钥（auth-ok 带来的）；服务器没开、太旧时为空，设置里不显示那个开关 */
  let webPushKey = '';
  /** 用户刚在设置里打开了通知：下次登记时请服务器发一条确认，结果要告诉用户 */
  let pushTest = false;
  let pushAsked = false;
  /** 正在打开：等用户点“允许”、等浏览器订阅 */
  let pushTurning = false;
  /** 开着，但上次没能向浏览器订到：现在收不到通知 */
  let pushLost = false;
  let probeTimer = null;
  /** 因为订阅失效连着换过几次、上次是什么时候；隔了 RENEW_RESET_MS 以上重新数 */
  const RENEW_RESET_MS = 3600 * 1000;
  let pushRenewed = 0;
  let renewedAt = 0;
  let renewing = false;

  function nativeShell() {
    try {
      const n = window.RemoteClaudeNative;
      return n && (typeof n === 'object' || typeof n === 'function') ? n : null;
    } catch {
      return null;
    }
  }

  /** 调手机壳的一个方法，返回字符串；没有这个方法、出错时返回空串。同步、异步返回都认 */
  async function callNative(name) {
    const n = nativeShell();
    if (!n || typeof n[name] !== 'function') return '';
    try {
      const v = await n[name]();
      return typeof v === 'string' ? v.trim() : '';
    } catch {
      return '';
    }
  }

  /** 这个浏览器的通知开着：设置里开了，权限也还在（可能在系统、浏览器里被收回了） */
  const pushOn = () => setting('push') && window.Notification?.permission === 'granted';

  /**
   * 拿到推送令牌、连着服务器、这条连接上还没注册过这个令牌时，发 push-register。发了返回 true。
   * sub 是刚订好的订阅，不给就问浏览器要；again 为真时注册过也再发一次
   */
  async function syncPush(sub, again) {
    const native = !!nativeShell();
    const webOn = () => !!webPushKey && pushOn();
    if (!native && !webOn()) {
      // 权限在系统设置里被收回了：苹果照样收下推送、悄悄丢掉，服务器不会知道。只认 denied：旧 iOS 点通知打开网页时会把允许误报成 default
      const denied = setting('push') && window.Notification?.permission === 'denied';
      if (authed && (denied || !setting('push'))) { // 关掉了。没连上时关的，等连上再告诉服务器
        unregisterPush();
        pushToken = '';
        // 重新打开过网页的话，手里没有登记的是哪个，要问浏览器。重新允许后会自动再订
        if (denied) RcWebPush.disable().then((sub) => { if (sub && authed) send({ type: 'push-unregister', token: sub }); });
      }
      return false;
    }
    const t = native ? await callNative('getPushToken') : sub || await RcWebPush.token(webPushKey);
    if (t) pushToken = t;
    if (!native) {
      if (!webOn()) return syncPush(); // 等订阅时用户关掉了、退出登录了：按没开着的办
      pushLost = !t;
      renderSettings();
      if (!t) return false;
    }
    if (!pushToken || !authed || !ws || ws.readyState !== WebSocket.OPEN) return false;
    if (pushSent.sock === ws && pushSent.token === pushToken && !pushTest && !again) return false;
    send({ type: 'push-register', platform: native ? 'harmony' : 'web', token: pushToken, ...(pushTest ? { test: true } : {}) });
    pushSent = { sock: ws, token: pushToken };
    if (pushTest) pushAsked = true;
    pushTest = false;
    return true;
  }

  /**
   * 打开了通知的，回到前台时重新登记一次，顺便看连接还在不在：iPhone 锁屏后服务器早就断开了，网页有时收不到 close，
   * 那样点通知回来看到的还是旧列表。服务器收到登记一定会回，没回就按断线处理，重连。
   */
  async function probeByPush() {
    const sock = ws;
    if (await syncPush('', true) && ws === sock) expectPushReply(sock);
  }

  /** 刚发了登记，等服务器回话 */
  function expectPushReply(sock) {
    clearTimeout(probeTimer);
    if (document.visibilityState !== 'visible') return; // 又藏到后台了：回来时再看
    probeTimer = setTimeout(() => {
      if (ws !== sock || !sock.onclose) return;
      const lost = sock.onclose;
      sock.onclose = null;
      sock.close();
      lost();
    }, PROBE_MS);
  }

  /** 设置里打开通知。要在点击里直接调用：苹果只在点击时弹询问框 */
  async function turnOnPush() {
    const login = token;
    pushRenewed = 0;
    pushTurning = true;
    renderSettings();
    try {
      const sub = await RcWebPush.enable(webPushKey);
      if (token !== login) { // 等的时候退出登录了：不算打开
        if (token && setting('push')) syncPush();
        else RcWebPush.disable();
        return;
      }
      setSetting('push', true);
      pushTest = true;
      if (await syncPush(sub)) expectPushReply(ws);
      else toast('通知已打开，连上服务器后生效');
    } catch (err) {
      if (token === login) {
        turnOffPush();
        toast(err.message);
      }
    } finally {
      pushTurning = false;
      renderSettings();
    }
  }

  function turnOffPush() {
    setSetting('push', false);
    pushTest = false;
    pushAsked = false;
    syncPush();
    RcWebPush.disable();
    renderSettings();
  }

  /** 刚打开通知，服务器登记完了 */
  function onPushAnswer(ok) {
    pushAsked = false;
    if (ok) return toast('通知已打开，马上会收到一条确认');
    turnOffPush();
    toast('服务器没能登记这台设备，通知没打开，请稍后再试');
  }

  /**
   * 推送服务说这个订阅（dead）已经失效，浏览器却还留着它：退掉，重新订一个再登记，要一条确认来验证新的好不好用。
   * 连换两次还不行就关掉开关，不让用户以为开着。说的不是现在这个订阅、或者正在换，就不用管。
   */
  async function renewPush(dead) {
    if (renewing || dead !== pushToken) return;
    pushAsked = false;
    if (!setting('push')) return;
    if (Date.now() - renewedAt > RENEW_RESET_MS) pushRenewed = 0;
    renewedAt = Date.now();
    if (pushRenewed >= 2) {
      turnOffPush();
      return toast('推送服务一直不认这台设备，通知没打开，过一会儿再试');
    }
    pushRenewed++;
    const login = token;
    renewing = true;
    try {
      await RcWebPush.disable();
      if (token !== login || !setting('push')) return; // 等的时候退出登录、关掉了
      pushTest = true;
      if (await syncPush()) expectPushReply(ws);
    } finally {
      renewing = false;
    }
    // 没订到新的：下次回到前台、重连时会再试
    if (token === login && setting('push') && pushToken === dead) toast('浏览器没能连上推送服务，通知暂时收不到，下次打开网页时再试');
  }

  /** 令牌可能过一会儿才到：没拿到之前每几秒问一次 */
  function startPushPoll() {
    clearInterval(pushPollTimer);
    if (!nativeShell()) return;
    pushPollTimer = setInterval(async () => {
      await syncPush();
      if (pushToken) {
        clearInterval(pushPollTimer);
        pushPollTimer = null;
      }
    }, PUSH_POLL_MS);
  }

  /** 告诉服务器别再往这台手机推。服务器上是最后登记的那个；断线时关了又开的，手里的可能是还没登记的新的 */
  function unregisterPush() {
    const t = pushSent.token || pushToken;
    if (t && authed) send({ type: 'push-unregister', token: t });
    pushSent = { sock: null, token: '' };
  }

  // 点通知时网页开着：sw.js 告诉这里是哪一条
  navigator.serviceWorker?.addEventListener('message', (e) => {
    const { type, approvalId } = e.data || {};
    if (type !== 'open-approval' || typeof approvalId !== 'string' || !approvalId) return;
    idsAtHide = null;
    focusApprovalWhenReady(approvalId);
  });

  /** 点通知时网页没开着：sw.js 打开的网址里带着编号。读完就从网址里去掉，免得刷新时又找一遍 */
  function checkLaunchUrl() {
    const id = new URLSearchParams(location.search).get('approval');
    if (!id) return;
    history.replaceState(null, '', location.pathname + location.hash);
    focusApprovalWhenReady(id);
  }

  /** 点通知打开 App 时，打开审批面板并找到那一条 */
  async function checkLaunchIntent() {
    const raw = await callNative('consumeLaunchIntent');
    if (!raw) return;
    let intent = null;
    try { intent = JSON.parse(raw); } catch { return; }
    if (intent && typeof intent.approvalId === 'string' && intent.approvalId) focusApprovalWhenReady(intent.approvalId);
  }

  // ---------------------------------------------------------------- 换电脑、退出登录时清掉的东西

  /** 这些都是原来那台电脑的：显示器、缩略图、正在关的窗口、会话目录、等着的打开、选文件夹界面、升级状态 */
  function resetHostViews() {
    screens = [];
    desktopMode = null;
    screensAskedAt = 0;
    guardConfirmed = false;
    thumbCache.clear();
    screenThumbs.clear();
    for (const c of closing.values()) clearTimeout(c.timer);
    closing.clear();
    clearTimeout(sessionsTimer);
    sessionsState = { loading: false, error: null, available: true, groups: null };
    codexTab = null;
    stopOpening();
    newEnvUi.close();
    // 下载时选文件的界面，和上次看到的目录（那是原来那台电脑上的）
    downloadsUi.close();
    downloadsUi.forget();
    hostUpdate = null;
    peerTile = null;
  }

  // ---------------------------------------------------------------- 窗口平铺（协议文档 4.7、2.9）

  /** 数据通道上收到的平铺状态，只对这条画面连接有效 */
  let peerTile = null;

  function tileFrom(t) {
    return t && typeof t === 'object' ? { available: t.available === true, paused: t.paused === true } : null;
  }

  /** 当前电脑的平铺状态：连着画面时以数据通道上的为准，否则用 host-state 的 */
  function tileInfo() {
    if (isLive() && peerTile) return peerTile;
    const st = hostId && hostStates.get(hostId);
    return st ? st.tile : null;
  }

  /** 连着画面时走数据通道（旧版被控端只认这条路），没连画面时走信令通道的 host-cmd */
  function sendTile(op) {
    if (sendInput({ t: 'tile', op })) return true;
    const host = hostCommandTarget();
    if (!host) return false;
    send({ type: 'host-cmd', host, op });
    return true;
  }

  el.menuArrange.addEventListener('click', () => {
    closeMenu();
    if (sendTile('arrange')) toast('已让电脑重排窗口');
  });
  el.menuRaise.addEventListener('click', () => {
    closeMenu();
    if (sendTile('raise')) toast('已让电脑把所有会话提到最前');
  });
  el.menuPause.addEventListener('click', () => {
    closeMenu();
    const t = tileInfo();
    const resume = !!(t && t.paused);
    if (sendTile(resume ? 'resume' : 'pause')) toast(resume ? '已恢复自动平铺' : '已暂停自动平铺：新开、关闭窗口时不再自动重排');
  });
  el.menuNewEnv.addEventListener('click', () => {
    closeMenu();
    if (!hostCommandTarget()) return;
    // 确认框要查环境重名：还没拉过会话目录就拉一次（电脑那边也会查，回 name-taken）
    if (!sessionsState.groups && !sessionsState.loading) requestSessions();
    newEnvUi.open();
  });
  el.menuDownload.addEventListener('click', () => {
    closeMenu();
    if (canDownload() && hostCommandTarget()) downloadsUi.open();
  });

  // ---------------------------------------------------------------- 统计信息

  let statsTimer = null;
  let statsPrev = null;

  /** 设置开着、连着画面时每秒读一次；不需要时停掉。可以随便多调 */
  function syncStats() {
    const on = setting('stats') && isLive();
    if (on && !statsTimer) {
      statsPrev = null;
      el.stats.textContent = '…';
      el.stats.hidden = false;
      statsTimer = setInterval(readStats, 1000);
      readStats();
    } else if (!on && statsTimer) {
      stopStats();
    }
  }

  function stopStats() {
    clearInterval(statsTimer);
    statsTimer = null;
    statsPrev = null;
    el.stats.hidden = true;
  }

  /** 分辨率、帧率、码率、延迟、直连还是经中继、编码（同安卓 RemoteScreen 的 StatsOverlay） */
  async function readStats() {
    const conn = pc;
    if (!conn) return;
    let report;
    try { report = await conn.getStats(); } catch { return; }
    if (conn !== pc || !statsTimer) return;
    let inbound = null;
    let pairId = null;
    const pairs = [];
    report.forEach((r) => {
      if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r;
      else if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId;
      else if (r.type === 'candidate-pair') pairs.push(r);
    });
    const pair = (pairId && report.get(pairId)) || pairs.find((x) => x.nominated && x.state === 'succeeded') || null;
    const local = pair && report.get(pair.localCandidateId);
    const remote = pair && report.get(pair.remoteCandidateId);
    const codec = inbound && inbound.codecId && report.get(inbound.codecId);
    const now = performance.now();
    const bytes = inbound ? inbound.bytesReceived || 0 : 0;
    const kbps = statsPrev && now > statsPrev.t ? Math.max(0, Math.round(((bytes - statsPrev.bytes) * 8) / (now - statsPrev.t))) : 0;
    statsPrev = { t: now, bytes };
    const w = (inbound && inbound.frameWidth) || el.video.videoWidth;
    const hgt = (inbound && inbound.frameHeight) || el.video.videoHeight;
    const fps = inbound && inbound.framesPerSecond ? Math.round(inbound.framesPerSecond) : 0;
    const rtt = pair && typeof pair.currentRoundTripTime === 'number' ? `${Math.round(pair.currentRoundTripTime * 1000)} ms` : '—';
    const types = [local && local.candidateType, remote && remote.candidateType].filter(Boolean);
    const path = !types.length ? '—' : types.includes('relay') ? '经中继' : '直连';
    const codecName = codec && codec.mimeType ? codec.mimeType.replace(/^video\//i, '') : '—';
    el.stats.textContent = `${w}×${hgt} · ${fps} fps · ${kbps} kbps\n延迟 ${rtt} · ${path}${types.length ? ` (${types.join('/')})` : ''}\n编码 ${codecName}`;
  }

  el.menuStats.addEventListener('click', () => {
    closeMenu();
    setSetting('stats', !setting('stats'));
    syncStats();
  });

  // ---------------------------------------------------------------- 安装到桌面（install.js）

  el.menuInstall.addEventListener('click', () => {
    closeMenu();
    if (RcInstall.prompt()) return;
    ask({ title: '安装到桌面', text: RcInstall.guide(), ok: '知道了', cancel: '' });
  });
  RcInstall.onInstalled(() => toast('已安装，以后可以从桌面图标打开'));

  // ---------------------------------------------------------------- 同步电脑剪贴板（协议文档 4.9）

  /** 正在拼的一段：{ id, n, parts } */
  let clipParts = null;
  /** 浏览器不让写剪贴板时，等用户点"复制"的那段文字；没有时是 null */
  let pendingClip = null;

  /** 收到 i 为 0 的块就开始新的一段，还没拼完的上一段丢掉；中途对不上整段丢掉（同安卓 ClipAssembler） */
  function onClip(ev) {
    if (typeof ev.id !== 'string' || typeof ev.s !== 'string' || !Number.isInteger(ev.i) || !Number.isInteger(ev.n)) return;
    if (ev.n < 1 || ev.i < 0 || ev.i >= ev.n) return;
    if (ev.i === 0) clipParts = { id: ev.id, n: ev.n, parts: [] };
    if (!clipParts || clipParts.id !== ev.id || clipParts.n !== ev.n || clipParts.parts.length !== ev.i) {
      clipParts = null;
      return;
    }
    clipParts.parts.push(ev.s);
    if (clipParts.parts.length < clipParts.n) return;
    const text = clipParts.parts.join('');
    clipParts = null;
    // 设置里关了：电脑照样会发，收到了不写剪贴板、不提示
    if (setting('clip') && text) writeClip(text);
  }

  async function writeClip(text) {
    try {
      if (!navigator.clipboard || document.visibilityState !== 'visible') throw new Error('no clipboard');
      await navigator.clipboard.writeText(text);
      pendingClip = null;
      renderHostUi();
      toast('已复制电脑上的文字');
    } catch {
      // 没在点击里写剪贴板，有的浏览器不让（Safari、页面不是 https）：顶栏下面给一个"复制"按钮，点了再写
      pendingClip = text;
      renderHostUi();
    }
  }

  function clipBanner() {
    const box = document.createElement('div');
    box.className = 'banner warn';
    const text = span('banner-text', '');
    text.append(span('strong', '电脑上复制了文字'), span('muted', `${pendingClip.length} 个字，浏览器要你点一下才能放进剪贴板`));
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'primary';
    copy.textContent = '复制';
    copy.addEventListener('click', () => {
      const t = pendingClip;
      pendingClip = null;
      renderHostUi();
      if (t !== null) copyText(t);
    });
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = '✕';
    dismiss.setAttribute('aria-label', '不要了');
    dismiss.addEventListener('click', () => {
      pendingClip = null;
      renderHostUi();
    });
    box.append(text, copy, dismiss);
    return box;
  }

  // ---------------------------------------------------------------- 设置

  /** 电脑被控端的版本和升级状态（协议文档 2.6），打开设置时问一次，之后有变化电脑会推 */
  let hostUpdate = null;

  function openSettings() {
    closeMenu();
    hostUpdate = null;
    el.settings.hidden = false;
    if (authed && hostOnline()) sendHost({ type: 'host-update', op: 'status' });
    renderSettings();
  }

  function closeSettings() {
    el.settings.hidden = true;
  }

  function hostUpdateNote(h) {
    if (!h) return '正在询问电脑…（被控端 0.7.0 以前的版本不会回答）';
    const v = h.newVersion || '';
    return {
      dev: '从源码运行的开发版，不自动升级',
      idle: '还没检查更新',
      checking: '正在检查更新…',
      latest: '已是最新',
      downloading: `正在下载新版本 ${v}（${Number(h.percent) || 0}%）`,
      ready: `新版本 ${v} 已下载，没人看画面时自动升级`,
      installing: `正在升级到 ${v}，稍后自动重连`,
      error: '检查更新失败',
    }[h.status] || String(h.status || '');
  }

  function renderSettings() {
    if (el.settings.hidden) return;
    el.setEmail.textContent = email;
    el.setAwake.checked = setting('awake');
    el.setVibrate.checked = setting('vibrate');
    el.setStats.checked = setting('stats');
    el.setClip.checked = setting('clip');
    el.setPushRow.hidden = !webPushKey || !!nativeShell();
    const blocked = RcWebPush.blocked();
    el.setPush.checked = pushTurning || pushOn();
    el.setPush.disabled = pushTurning || !!blocked;
    el.setPushNote.textContent = pushTurning ? '正在打开…' : blocked || (pushOn() && pushLost && '浏览器没能连上推送服务，暂时收不到，下次打开网页时再试') || 'Codex 限时请求会立即推送，其他待办按服务器设置提醒。网页关着也能收到。';
    el.setWebVersion.textContent = `网页 ${CLIENT.replace(/^web\//, '')}`;
    renderWakers();
    const online = authed && hostOnline();
    el.setHostBox.hidden = !online;
    if (!online) return;
    const h = hostUpdate && hostUpdate.host === hostId ? hostUpdate : null;
    el.setHostTitle.textContent = '电脑被控端' + (h && h.version ? ` ${h.version}` : '');
    el.setHostNote.textContent = hostUpdateNote(h);
    const act = h && h.status === 'ready' ? '立即升级' : h && ['idle', 'latest', 'error'].includes(h.status) ? '检查更新' : '';
    el.setHostAction.textContent = act;
    el.setHostAction.hidden = !act;
  }

  $('menuSettings').addEventListener('click', openSettings);
  $('settingsClose').addEventListener('click', closeSettings);
  el.settings.addEventListener('click', (e) => {
    if (e.target === el.settings) closeSettings();
  });
  el.setHostAction.addEventListener('click', () => {
    if (!authed || !hostOnline()) return toast('这台电脑不在线');
    const h = hostUpdate;
    sendHost({ type: 'host-update', op: h && h.status === 'ready' ? 'install' : 'check' });
  });
  el.setAwake.addEventListener('change', () => {
    setSetting('awake', el.setAwake.checked);
    if (!el.setAwake.checked && wakeLock) wakeLock.release().catch(() => {});
    else if (isLive()) keepAwake();
  });
  el.setVibrate.addEventListener('change', () => setSetting('vibrate', el.setVibrate.checked));
  el.setStats.addEventListener('change', () => {
    setSetting('stats', el.setStats.checked);
    syncStats();
  });
  el.setClip.addEventListener('change', () => setSetting('clip', el.setClip.checked));
  el.setPush.addEventListener('change', () => (el.setPush.checked ? turnOnPush() : turnOffPush()));

  // ---------------------------------------------------------------- 通用的确认框

  let askOk = null;
  let askCancel = null;

  /** 弹一个确认框：点 ok 调 onOk，取消、点框外、Esc 调 onCancel；cancel 给空串时只有一个按钮（只是告诉用户一件事） */
  function ask({ title, text, ok = '确定', cancel = '取消' }, onOk, onCancel) {
    el.askDlgTitle.textContent = title;
    el.askDlgText.textContent = text || '';
    el.askDlgText.hidden = !text;
    el.askDlgOk.textContent = ok;
    el.askDlgCancel.textContent = cancel;
    el.askDlgCancel.hidden = !cancel;
    askOk = onOk || null;
    askCancel = onCancel || null;
    el.askDlg.hidden = false;
    el.askDlgOk.focus();
  }

  function closeAsk(confirmed) {
    if (el.askDlg.hidden) return;
    el.askDlg.hidden = true;
    const f = confirmed ? askOk : askCancel;
    askOk = null;
    askCancel = null;
    if (f) f();
  }

  el.askDlgOk.addEventListener('click', () => closeAsk(true));
  el.askDlgCancel.addEventListener('click', () => closeAsk(false));
  el.askDlg.addEventListener('click', (e) => {
    if (e.target === el.askDlg) closeAsk(false);
  });

  // ---------------------------------------------------------------- 弹出层

  /** 最上面那一层弹出的东西的关闭函数；没有时返回 null */
  function topOverlay() {
    if (!el.unlockDlg.hidden) return closeUnlock;
    if (!el.askDlg.hidden) return () => closeAsk(false);
    if (!el.renameDlg.hidden) return closeRename;
    if (!el.waitDlg.hidden) return stopOpening;
    if (!el.lockDlg.hidden) return () => { el.lockDlg.hidden = true; };
    if (!el.attachLayer.hidden) return closeAttach;
    if (!el.menuLayer.hidden) return closeMenu;
    if (!el.approvals.hidden) return closeApprovals;
    if (newEnvUi.isOpen()) return () => newEnvUi.escape();
    if (downloadsUi.isOpen()) return () => downloadsUi.escape();
    if (!el.settings.hidden) return closeSettings;
    if (!el.picker.hidden) return closePicker;
    return null;
  }

  function closeOverlays() {
    closeUnlock();
    closeAsk(false);
    closeRename();
    stopOpening();
    el.lockDlg.hidden = true;
    closeAttach();
    closeMenu();
    newEnvUi.close();
    downloadsUi.close();
    closeSettings();
    closeApprovals();
  }

  // ---------------------------------------------------------------- 杂项

  // 手机软键盘弹出时，把界面高度收到可视区域内，让输入框停在键盘上方
  function fitViewport() {
    const vv = window.visualViewport;
    if (!vv) return;
    document.documentElement.style.setProperty('--vvh', vv.height + 'px');
    window.scrollTo(0, 0);
    layout();
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitViewport);
    window.visualViewport.addEventListener('scroll', fitViewport);
  }

  // 看画面时不让手机自动息屏
  let wakeLock = null;
  async function keepAwake() {
    if (!setting('awake') || !navigator.wakeLock || wakeLock || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { /* 省电模式下会被拒绝，无妨 */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      // 同意关掉防录屏只管这一次看桌面：藏到后台再回来要再问（那时防录屏多半已经自动打开了，同安卓 onBackground）
      guardConfirmed = false;
      if (pushOn()) idsAtHide = new Set(approvalEntries().map((e) => e.item.id));
      returnedAt = 0;
      clearTimeout(probeTimer);
      return;
    }
    // 藏在后台时没要的窗口列表，现在要；还没连上服务器就等连上时再要（auth-ok）
    if (listWhenVisible && authed) requestList();
    if (isLive()) keepAwake();
    checkLaunchIntent();
    if (pushOn()) probeByPush();
    else syncPush();
    renderSettings(); // 可能刚去系统设置里改过通知权限
    if (pushOn()) RcWebPush.clear(); // 等着处理的网页里都有，通知栏里的不用留
    returnedAt = Date.now();
    openNewSinceHidden();
  });

  function logout() {
    closeMenu();
    unregisterPush();
    RcWebPush.disable(); // 设置里的开关不动：下次登录时自动重新订阅
    if (pendingFocus) clearTimeout(pendingFocus.timer);
    pendingFocus = null;
    const old = signOut('');
    if (old) api('logout', {}, old).catch(() => {});
  }
  $('menuLogout').addEventListener('click', logout);
  $('setLogout').addEventListener('click', logout);

  // 被控端上"注册账号""忘记密码"的链接会带 #register、#forgot 打开这里
  const hashMode = location.hash === '#register' ? 'register' : location.hash === '#forgot' ? 'forgot' : null;
  if (token && !hashMode) {
    el.accountEmail.textContent = email;
    showApp();
    refreshStatus();
    connect();
  } else {
    showAuth(hashMode || 'login');
  }
  startPushPoll();
  checkLaunchIntent();
  checkLaunchUrl();
  if (pushOn()) RcWebPush.clear();
})();
