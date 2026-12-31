'use strict';
/**
 * 被控端页面：连接信令服务器，按控制端的选择采集某个 Claude 窗口，
 * 通过 WebRTC 把画面推过去，并把数据通道里收到的输入事件交给主进程注入。
 */
const bridge = window.rc; // 由 preload.js 暴露；不能再声明同名的顶层变量
const $ = (id) => document.getElementById(id);

let cfg = null;
/** 触摸滚动、触摸轻点的事件（协议文档 4.11） */
const PAN_EVENTS = new Set(['ps', 'pm', 'pe', 'pt']);
let ws = null;
let iceServers = [];
let backoff = 1000;
let stopped = true; // 未登录、被顶替、退出登录时不自动重连
let reconnectTimer = null;

/**
 * viewerId -> { pc, dc, sender, stream, hwnd, screen, target, title, scale, paused, timeline, statsTimer, ... }
 * 每个控制端一条独立的 WebRTC 连接，各自可以选不同的窗口或显示器。
 * 看窗口时 hwnd 是窗口句柄、screen 是 0；看整块屏（协议文档 2.11）时 screen 是显示器编号、hwnd 是 0。
 * target 是交给主进程的输入目标：窗口句柄，或 "screen:<编号>"。
 * paused 是控制端暂停了画面（协议文档 4.12），timeline、statsTimer 见下面"画面日志"一节
 */
const peers = new Map();
// 核对聊天和启动采集都是异步的，较早的请求不能覆盖后一次选择，也不能在断开后重建连接。
const selections = new Map();
/**
 * 文件连接（协议文档 4.10"不连画面下载"）：控制端停在会话列表、没有画面连接时下载文件用，每个控制端最多一条，
 * 没有视频，和 peers 里的画面连接互不相干。见下面"文件连接"一节
 */
const fileLinks = new Map();
/** 电脑是否锁屏、能否从控制端解锁（协议文档 4.6），主进程有变化时推过来 */
let lockState = { locked: false, unlock: false, untrusted: false };
/** 窗口平铺是否在运行、是否暂停（协议文档 4.7） */
let tileState = { available: false, paused: false, hideMain: false };
const pendingIce = new Map(); // 对端应答到达前先收到的 ICE 候选
// 同一控制端只有最后一次打开或选择有效。历史会话和新建的 select 不带 unlock，
// 只在打开成功后短时间内匹配一次，避免把自动重连或恢复采集当成主动切换。
const composerIntents = new Map();
const COMPOSER_INTENT_MS = 5000;
const FOLLOW_INTENT_MS = 30000; // 与主进程中未连接的草稿有效期相同，不延长输入框聚焦时间。

function cancelComposer(id) {
  const previous = composerIntents.get(id);
  composerIntents.delete(id);
  cancelCodexDraft(id);
  bridge.cancelComposer(id);
  return previous;
}

function clearComposers() {
  composerIntents.clear();
  for (const id of peers.keys()) {
    cancelCodexDraft(id);
    bridge.cancelComposer(id);
  }
}

// 标识只在被控端内传递。另一台手机即使选中了同一源窗口，也不能跟着跳过去。
function cancelCodexDraft(id) {
  const peer = peers.get(id);
  if (!peer?.codexDraft) return;
  bridge.cancelCodexDraft(id, peer.codexDraft);
  peer.codexDraft = null;
}

function draftPeer(id, draft) {
  const peer = peers.get(id);
  if (draft && peer?.codexDraft === draft && peer.codex && !peer.screen && !peer.videoLost &&
      !peer.paused && peer.pc.connectionState === 'connected' && cfg.codexDesktop &&
      !lockState.locked && !lockState.detached) return peer;
}

bridge.onCodexDraftBind?.((id, draft, binding) => {
  const peer = draftPeer(id, draft);
  if (!peer || peer.switching || typeof binding?.id !== 'string' || !binding.id.startsWith('codex:') || !binding.pid ||
      peer.codexPid !== binding.pid || (peer.binding && peer.binding.id !== binding.id)) return;
  // 已发出首条消息。弹窗期间也核对聊天，避免继续在已切换的源窗口上输入。
  peer.binding = { id: binding.id, pid: binding.pid };
});

bridge.onCodexDraftOpened?.(async (id, draft, result) => {
  const peer = draftPeer(id, draft);
  if (!peer || peer.switching || peer.following === draft) return;
  if (!result?.ok || !result.created || !Number.isSafeInteger(result.hwnd) || result.hwnd <= 0 ||
      result.hwnd === peer.hwnd || !peer.binding || peer.binding.id !== result.codexSession) return;
  peer.following = draft;
  try {
    await startCapture(id, { hwnd: result.hwnd, codexSession: result.codexSession, follow: draft });
  } catch (err) {
    log('切换 Codex 独立窗口失败：' + err.message);
  } finally {
    if (peer.following === draft) peer.following = null;
    if (peer.codexDraft === draft) peer.codexDraft = null;
  }
});

function focusSelected(id, peer) {
  const intent = composerIntents.get(id);
  if (!intent?.stream || peer.pc.connectionState !== 'connected') return;
  composerIntents.delete(id);
  if (peers.get(id) !== peer || peer.stream !== intent.stream || peer.switching || peer.paused || peer.videoLost ||
      !cfg.codexDesktop || cfg.platform !== 'win32' ||
      !peer.codex || peer.screen || peer.hwnd !== intent.hwnd || lockState.locked || lockState.detached) return;
  if (intent.codexDraft) {
    peer.codexDraft = intent.codexDraft;
    bridge.watchCodexDraft(id, peer.hwnd, peer.codexDraft);
  }
  if (performance.now() <= intent.until) bridge.focusComposer(id, peer.hwnd, intent.activate);
}

function log(...args) {
  const line = `${new Date().toLocaleTimeString()} ${args.join(' ')}`;
  const el = $('log');
  el.textContent += line + '\n';
  if (el.textContent.length > 20000) el.textContent = el.textContent.slice(-15000);
  el.scrollTop = el.scrollHeight;
}

function setStatus(kind, text) {
  $('dot').className = 'dot ' + kind;
  $('status').textContent = text;
  bridge.setStatus(kind, text); // 同步到托盘图标和提示文字
}

function renderViewers() {
  const el = $('viewers');
  el.textContent = '';
  if (!peers.size && !fileLinks.size) {
    el.textContent = '暂无';
    el.classList.add('muted');
  } else {
    el.classList.remove('muted');
    const addRow = (what, id, p) => {
      const row = document.createElement('div');
      row.className = 'viewer';
      const a = document.createElement('span');
      a.textContent = what;
      const b = document.createElement('span');
      b.textContent = `${id} · ${p.pc.connectionState}`;
      row.append(a, b);
      el.append(row);
    };
    for (const [id, p] of peers) addRow(p.title || '(未选择窗口)', id, p);
    // 文件连接单列一行，不算在看画面的人数里（不盯剪贴板、托盘上不算有人在看）
    for (const [id, l] of fileLinks) addRow('下载文件', id, l);
  }
  bridge.setActive(peers.size);
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

// ---------------------------------------------------------------- 信令

async function connect() {
  clearTimeout(reconnectTimer);
  if (stopped) return;
  const token = await bridge.getToken();
  // 等令牌的时候可能已经断开了（退出登录、正在换服务器），不能再连
  if (stopped) return;
  if (!token) {
    showLogin('请先登录');
    return;
  }
  setStatus('wait', '正在连接服务器…');
  const sock = new WebSocket(cfg.server);
  ws = sock;
  sock.onopen = () => send({ type: 'auth', role: 'host', token, proto: 2, client: `host/${cfg.version}` });
  sock.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    onMessage(msg).catch((err) => log('处理消息出错:', err.message));
  };
  sock.onclose = () => {
    if (ws !== sock || stopped) return;
    clearComposers();
    bridge.signalingState(false);
    setStatus('off', '与服务器的连接已断开，稍后重试');
    reconnectTimer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 15000);
  };
  sock.onerror = () => {};
}

/** 停止连接并关掉所有画面连接（退出登录、令牌失效、被顶替时） */
function disconnect() {
  stopped = true;
  composerIntents.clear();
  selections.clear();
  clearTimeout(reconnectTimer);
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
    bridge.signalingState(false);
  }
  for (const id of [...peers.keys()]) closePeer(id);
  for (const id of [...fileLinks.keys()]) closeFileLink(id);
  // 和服务器断开了（被顶替、登录失效、网络断了）：控制端都看不到了，1 分钟内没重新连上、没人来操作就算控制结束
  for (const id of viewers) bridge.controlGone(id);
}

/**
 * 这些请求说明手机在控制这台电脑（docs/11 第 4.2 节），主进程据此防息屏、没有显示器时开虚拟屏。
 * 审批的回答不算：那是 Claude Code 的钩子，不用画面。host-cmd 里的锁定电脑、关机、重启也不算（锁了、关了还防息屏、开虚拟屏，
 * 和它们的意思相反）。结束控制（host-cmd 的 release）在 hostcmd.js 里
 */
const CONTROL_TYPES = new Set(['list', 'select', 'list-sessions', 'open-session', 'new-session', 'close-window', 'host-cmd']);
const NOT_CONTROL_OPS = new Set(['release', 'lock', 'shutdown', 'restart']);

async function onMessage(msg) {
  // Codex 可在同一个 HWND 里切换聊天，另一个控制端的导航或作答也会改变目标。
  if (msg.type === 'open-session' || msg.type === 'new-session' || msg.type === 'approval-answer') composerIntents.clear();
  if (typeof msg.from === 'string' && CONTROL_TYPES.has(msg.type) && !(msg.type === 'host-cmd' && NOT_CONTROL_OPS.has(msg.op))) {
    bridge.controlActivity(msg.from);
  }
  // 结束控制时它的画面连接也关掉：画面开着就一直算在控制（看画面的人数），release 就不起作用了
  if (msg.type === 'host-cmd' && msg.op === 'release' && typeof msg.from === 'string') {
    closePeer(msg.from);
    closeFileLink(msg.from);
  }
  switch (msg.type) {
    case 'auth-ok': {
      iceServers = Array.isArray(msg.iceServers) ? msg.iceServers : [];
      backoff = 1000;
      setStatus('on', '已上线，等待远程连接');
      log(`已连接服务器，账号 ${msg.email}`);
      // 断线期间离开的控制端，清掉它们残留的连接
      const alive = new Set(msg.viewers || []);
      for (const id of [...peers.keys()]) if (!alive.has(id)) closePeer(id);
      for (const id of [...fileLinks.keys()]) if (!alive.has(id)) closeFileLink(id);
      for (const id of viewers) if (!alive.has(id)) bridge.controlGone(id);
      viewers.clear();
      for (const id of alive) {
        viewers.add(id);
        sendHostState(id);
        sendApprovals(id);
      }
      // 记下的解锁密码（docs/06"记住解锁密码"）：密文在服务器上，每次连上取一次。先告诉主进程连上了，存、取才发得出去
      bridge.signalingState(true);
      bridge.secretFetch();
      // 网卡地址报给服务器，电脑关机后开机器拿它发网络唤醒包（docs/14、协议文档 2.12）。旧版服务器不认，丢掉就是了
      bridge.getWakeInfo().then((macs) => {
        if (Array.isArray(macs) && macs.length) send({ type: 'wake-info', macs });
      }).catch(() => {});
      break;
    }
    case 'unlock-secret':
      // 服务器对存、取、删密文的回应，交给主进程（这里只经手密文）
      bridge.secretReply(msg);
      break;
    case 'auth-fail':
      log('鉴权失败:', msg.reason);
      if (msg.reason === 'locked') {
        setStatus('off', '连接失败次数太多，15 分钟后自动重试');
        backoff = 15 * 60 * 1000;
      } else if (msg.reason === 'bad-proto') {
        disconnect();
        setStatus('off', '被控端版本太旧，和服务器不兼容，请更新');
      } else {
        // 令牌失效（在别处退出、重置了密码、长期没用过期）：回到登录页
        disconnect();
        await bridge.sessionInvalid();
        showLogin('登录已失效，请重新登录');
      }
      break;
    case 'replaced':
      disconnect();
      setStatus('off', '这台电脑在别处又启动了一个被控端，本窗口已下线');
      $('reconnect').hidden = false;
      log('同一台电脑上的另一个被控端连上了服务器，本窗口已下线');
      break;
    case 'viewer-join':
      log(`控制端 ${msg.id} 已连接`);
      viewers.add(msg.id);
      sendHostState(msg.id);
      sendApprovals(msg.id);
      break;
    case 'viewer-leave':
      log(`控制端 ${msg.id} 已断开`);
      updateWatchers.delete(msg.id);
      viewers.delete(msg.id);
      closePeer(msg.id);
      closeFileLink(msg.id);
      // 断开了不马上算结束：鸿蒙 App 退到后台就断开，回来会重新连上（docs/11 第 4.2 节）
      bridge.controlGone(msg.id);
      break;
    case 'list':
      // 控制端说缩略图可以后补时，先回不带图的列表，截完图再补一份；要了显示器列表的一起带上（winlist.js）
      await RcWinList.reply(msg, bridge.listWindows, send, bridge.listScreens);
      break;
    case 'select': {
      const previous = cancelComposer(msg.from);
      // 用户亲手点的窗口（unlock，控制端 0.9.33 起带）、电脑锁着、记着解锁密码：先解开（不等它，解开后锁屏期间建好的连接会重新采集）。
      // 重连、回到前台时控制端自己发的 select 不带，不解锁：不然手机上锁了屏、切出去再回来，电脑就被解开了
      if (msg.unlock === true && lockState.locked) bridge.unlockForView();
      // 带 screen 的是看整块显示器（协议文档 2.11），guardOff 是用户在手机上同意了先关掉防录屏
      // fromSelect：控制端亲自选的，暂停着的画面跟着恢复（协议文档 4.12）；解锁后、画面停了重新采集的不算
      if (msg.screen != null) {
        await startCapture(msg.from, { screen: Number(msg.screen) || 0, guardOff: msg.guardOff === true, fromSelect: true });
        break;
      }
      const activate = msg.unlock === true;
      const now = performance.now();
      const same = previous?.opened && previous.opened === msg.hwnd;
      const focus = same && previous.until >= now;
      const follow = same && !activate && previous.followUntil >= now && previous.codexDraft &&
        (!msg.codexSession || msg.codexSession === previous.codexSession);
      const opened = focus || follow;
      const intent = { hwnd: msg.hwnd, activate, until: activate || focus ? now + COMPOSER_INTENT_MS : -1 };
      if (follow) intent.codexDraft = previous.codexDraft;
      if ((activate || opened) && !lockState.locked && !lockState.detached) composerIntents.set(msg.from, intent);
      let peer;
      try {
        // 新控制端重连会带回绑定。旧控制端在打开成功紧接的 select 上也可使用同一保护。
        const existing = peers.get(msg.from);
        const codexSession = msg.codexSession ?? (activate ? undefined : opened ? previous.codexSession :
          (existing?.hwnd === msg.hwnd ? existing?.binding?.id : undefined));
        peer = await startCapture(msg.from, { hwnd: msg.hwnd, fromSelect: true, codexSession });
      } finally {
        if (composerIntents.get(msg.from) === intent) {
          if (!peer?.codex || peer.videoLost || peers.get(msg.from) !== peer) composerIntents.delete(msg.from);
          else {
            intent.stream = peer.stream;
            focusSelected(msg.from, peer);
          }
        }
      }
      break;
    }
    case 'list-sessions': {
      const r = (await bridge.listSessions()) || { available: false, reason: 'failed', groups: [] };
      send({ type: 'sessions', to: msg.from, ...r });
      break;
    }
    case 'open-session':
    case 'new-session':
      await openSession(msg);
      break;
    case 'close-window':
      await closeWindow(msg);
      break;
    case 'host-update':
      await hostUpdate(msg);
      break;
    case 'approval-answer':
      await answerApproval(msg);
      break;
    case 'host-cmd': {
      // file-link（不连画面下载，协议文档 4.10）的连接是这个页面建的，别的命令都交给主进程
      const reply = await RcHostCmd.run(msg, bridge, log, { fileLink: openFileLink });
      if (reply) send(reply);
      break;
    }
    case 'answer': {
      // 带 link: "file" 的是文件连接的（协议文档 4.10），不带的照旧是画面连接的；下面的 ice、stop 也一样
      if (msg.link === 'file') {
        await fileLinkAnswer(msg);
        break;
      }
      const p = peers.get(msg.from);
      if (!p || !msg.sdp) break;
      markTimeline(p.timeline, 'answer');
      // 控制端的 answer 里补上起步码率，打开画面后不用从 300kbps 慢慢爬（sdp.js）
      const sdp = typeof msg.sdp.sdp === 'string' ? { type: msg.sdp.type, sdp: RcSdp.withStartBitrate(msg.sdp.sdp, cfg.startBitrateKbps) } : msg.sdp;
      await p.pc.setRemoteDescription(sdp);
      for (const c of pendingIce.get(msg.from) || []) await p.pc.addIceCandidate(c).catch(() => {});
      pendingIce.delete(msg.from);
      break;
    }
    case 'ice': {
      if (msg.link === 'file') {
        await fileLinkIce(msg);
        break;
      }
      const p = peers.get(msg.from);
      if (!p || !msg.candidate) break;
      if (p.pc.remoteDescription) {
        await p.pc.addIceCandidate(msg.candidate).catch(() => {});
      } else {
        if (!pendingIce.has(msg.from)) pendingIce.set(msg.from, []);
        pendingIce.get(msg.from).push(msg.candidate);
      }
      break;
    }
    case 'stop':
      // 两条连接各关各的：下着文件时离开画面页，文件连接留着
      if (msg.link === 'file') closeFileLink(msg.from);
      else closePeer(msg.from);
      break;
    default:
  }
}

// ---------------------------------------------------------------- 采集与推流

async function captureWindow(sourceId, codexHwnd) {
  // Electron 里按采集源 id 直接取窗口画面，不弹系统的选择框
  const mandatory = {
    chromeMediaSource: 'desktop',
    chromeMediaSourceId: sourceId,
    maxFrameRate: cfg.maxFps,
    maxWidth: 8192,
    maxHeight: 8192,
  };
  // 画面不变时也按每秒 minFps 帧送给编码器（配置 minFps，默认 5，0 为关，videoencode.js）：Chromium 按最低帧率
  // 定时要刷新帧（media_stream_video_track.cc 的 StartTimerForRequestingFrames），采集源停着时把上一帧再送一遍。
  // Intel 的 VP9 硬件编码闲下来超过一两秒后下一帧要 200～500ms，每秒 5 帧就稳定在几毫秒。
  // 看会话窗口、看整块屏、换画面、恢复时重新采集都走这里。暂停时 encodings[0].active 是 false，补的帧不编不发
  if (cfg.minFps > 0) mandatory.minFrameRate = cfg.minFps;
  const raw = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory } });
  if (!codexHwnd || cfg.platform !== 'win32') return raw;
  try {
    return RcCodexView.focus(raw, () => cfg.codexFocus ? bridge.codexLayout(codexHwnd) : null, log);
  } catch (err) {
    log('无法裁剪 Codex，显示整个窗口：' + err.message);
    return raw;
  }
}

/** 把指定编码排到最前面、VP9 排第二，让协商优先选它，对方不支持时落到 VP9（sdp.js 的 orderCodecs） */
function preferCodec(transceiver, name) {
  if (!name || name === 'auto' || !transceiver.setCodecPreferences) return;
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps) return;
  const ordered = RcSdp.orderCodecs(caps.codecs, name);
  if (!ordered) return;
  try {
    transceiver.setCodecPreferences(ordered);
  } catch (err) {
    log('设置编码偏好失败:', err.message);
  }
}

/** 看整块屏时主进程回的错误码 -> 发给控制端的错误码（协议文档 2.11） */
const SCREEN_ERRORS = { 'desktop-off': 'desktop-off', 'guard-on': 'guard-on', 'guard-failed': 'guard-failed' };

/**
 * 按控制端的选择开始采集：[what] 是 { hwnd }（会话窗口）或 { screen, guardOff }（整块显示器，协议文档 2.11）。
 * 已经连着就换画面，否则新建连接
 */
async function startCapture(viewerId, what) {
  const selection = {};
  selections.set(viewerId, selection);
  const stale = () => selections.get(viewerId) !== selection || (what.follow && !draftPeer(viewerId, what.follow));
  function captureError(code) {
    // 自动跟随失败时原连接仍然可用。信令 error 会使控制端退出画面，只在原连接里提示。
    if (what.follow) {
      const peer = draftPeer(viewerId, what.follow);
      if (peer) sendToViewer(peer, { t: 'err', code });
    } else send({ type: 'error', to: viewerId, code });
  }
  const screenNo = what.screen || 0;
  const hwnd = screenNo ? 0 : what.hwnd;
  const session = what.fromSelect || what.follow ? what.codexSession : peers.get(viewerId)?.binding?.id;
  const label = screenNo ? `屏幕 ${screenNo}` : `窗口 ${hwnd}`;
  // 这次从收到 select 起各阶段的用时，最后写一行进 stream.log（画面日志一节）
  const tl = newTimeline('', viewerId, screenNo ? `看屏 ${screenNo}` : '看窗口');
  if (what.follow) tl.what += '（切换到 Codex 独立窗口）';
  else if (!what.fromSelect) tl.what += '（重新采集）';
  let info;
  if (screenNo) {
    const r = (await bridge.prepareScreen(viewerId, screenNo, what.guardOff)) || { error: 'not-found' };
    if (stale()) return;
    if (r.error) {
      log(`看${label}没成：${r.error === 'guard-on' ? '防录屏开着，等手机上确认' : r.error}`);
      send({ type: 'error', to: viewerId, code: SCREEN_ERRORS[r.error] || 'capture-failed', screen: screenNo });
      finishTimeline(Object.assign(tl, { kind: '建连' }), `没成：${r.error}`);
      // 原来在看的画面照旧（比如从一块屏切过来没成）
      return;
    }
    info = r;
  } else {
    try {
      info = await bridge.prepareCapture(hwnd, session);
    } catch (err) {
      if (stale()) return;
      log(`采集${label}失败:`, err.message);
      captureError('capture-failed');
      finishTimeline(Object.assign(tl, { kind: '建连' }), '没成：准备采集失败');
      return;
    }
  }
  if (stale()) return;
  markTimeline(tl, 'prepare');
  const verifiedSession = session ?? info.codexSession;
  if (!screenNo && (info.error === 'codex-changed' || (verifiedSession != null && (!info.codex || !info.codexPid)) ||
      (what.follow && info.codexPid !== peers.get(viewerId)?.codexPid))) {
    captureError('codex-changed');
    finishTimeline(Object.assign(tl, { kind: '建连' }), '无法核对 Codex 会话');
    return;
  }
  const binding = !screenNo && verifiedSession ? { id: verifiedSession, pid: info.codexPid } : null;
  const target = screenNo ? `screen:${screenNo}` : hwnd;
  const scale = info.scale > 1 ? info.scale : 1;
  let stream = null;
  try {
    // 锁屏时 macOS 不给屏幕采集源（主进程回的 sourceId 是 null），和采集失败一样处理
    if (!info.sourceId) throw new Error('没有采集源');
    stream = await captureWindow(info.sourceId, info.codex && hwnd);
  } catch (err) {
    if (stale()) return;
    log(`采集${label}失败:`, err.message);
    // 锁屏时采集不了窗口，但连接还要建：控制端要靠数据通道看到锁屏、发解锁（协议文档 4.6）
    if (!lockState.locked) {
      if (screenNo) bridge.screenView(viewerId, !!(peers.get(viewerId) || {}).screen);
      captureError('capture-failed');
      finishTimeline(Object.assign(tl, { kind: '建连' }), '没成：采集失败');
      return;
    }
    log('电脑锁屏了，先只建连接，解锁后再出画面');
  }
  if (stale()) {
    RcCodexView.stop(stream);
    return;
  }
  markTimeline(tl, 'capture');
  if (info.codex && !cfg.codexDesktop) {
    RcCodexView.stop(stream);
    send({ type: 'window-closed', to: viewerId });
    return;
  }
  const track = stream ? stream.getVideoTracks()[0] : null;
  if (track) {
    track.contentHint = 'text'; // 界面以文字为主：宁可降帧率也要保清晰度
    track.onended = () => onTrackEnded(viewerId, stream, info.title);
  }

  const existing = peers.get(viewerId);
  if (existing && ['new', 'connecting', 'connected'].includes(existing.pc.connectionState)) {
    // 已经连着：直接换轨道，不用重新协商，切换会话几乎没有停顿
    tl.kind = '换画面';
    finishTimeline(existing.timeline, '还没等到首帧就换了画面');
    existing.timeline = tl;
    // 记下"正在换画面"：恢复画面时的重新采集（refreshCapture）看到它就不再往上换旧画面源的轨道
    const seq = (existing.trackSeq || 0) + 1;
    Object.assign(existing, { trackSeq: seq, switching: true, switchingCodex: !!info.codex });
    try {
      await existing.sender.replaceTrack(track);
    } catch (err) {
      if (existing.trackSeq === seq) existing.switching = existing.switchingCodex = false;
      RcCodexView.stop(stream);
      throw err;
    }
    markTimeline(tl, 'replaced');
    // 控制端暂停着画面又发了 select：跟着恢复发送（协议文档 4.12）
    const resume = existing.paused && what.fromSelect;
    if (resume) existing.paused = false;
    await setSendScale(existing, scale);
    if (peers.get(viewerId) !== existing || existing.trackSeq !== seq) {
      RcCodexView.stop(stream);
      return;
    }
    // 自动切换中途用户又选了其他目标或暂停了画面。若新选择尚未换轨，先恢复原轨道，
    // 避免新选择失败时，手机看到的是独立窗口、键鼠却仍在原窗口上。
    if (what.follow && stale()) {
      try {
        await existing.sender.replaceTrack(existing.stream.getVideoTracks()[0]);
      } catch {
        if (peers.get(viewerId) === existing && existing.trackSeq === seq) closePeer(viewerId);
      } finally {
        if (existing.trackSeq === seq) existing.switching = existing.switchingCodex = false;
        RcCodexView.stop(stream);
      }
      return;
    }
    if (resume) {
      markTimeline(tl, 'resumed');
      log(`控制端 ${viewerId} 换画面，恢复发送画面`);
    }
    RcCodexView.stop(existing.stream);
    bridge.release(viewerId);
    // 从整块屏切回会话窗口：不再算在看桌面
    if (existing.screen && !screenNo) bridge.screenView(viewerId, false);
    const follow = what.follow ? { previousHwnd: existing.hwnd, codexSession: verifiedSession } : {};
    Object.assign(existing, { stream, sourceId: info.sourceId, hwnd, screen: screenNo, target, title: info.title, videoLost: !track });
    existing.codex = !!info.codex;
    existing.codexPid = info.codexPid;
    existing.binding = binding;
    existing.switching = existing.switchingCodex = false;
    send(withScreen({ type: 'selected', to: viewerId, hwnd, title: info.title, codex: !!info.codex, ...follow }, screenNo));
    log(`控制端 ${viewerId} 切换到「${info.title}」`);
    renderViewers();
    if (!track) finishTimeline(tl, '没有画面（电脑锁着）');
    else if (existing.paused) finishTimeline(tl, '画面暂停着');
    else waitFirstFrame(viewerId, existing, tl);
    return existing;
  }
  if (existing) closePeer(viewerId, true);
  // closePeer 把"在看桌面"清掉了，这次看的是屏就再记上
  if (screenNo) bridge.screenView(viewerId, true);

  tl.kind = '建连';
  const pc = new RTCPeerConnection({ iceServers });
  const peer = {
    pc,
    dc: null,
    fc: null,
    file: null,
    get: null,
    sender: null,
    stream,
    // 采集源 id（window:<句柄>:0 或屏幕的），恢复画面时重新采集用（refreshCapture）
    sourceId: info.sourceId,
    codex: !!info.codex,
    codexPid: info.codexPid,
    binding,
    hwnd,
    screen: screenNo,
    target,
    title: info.title,
    videoLost: !track,
    scale,
    // 新建的连接默认在发（协议文档 4.12）
    paused: false,
    pausedDuring: false,
    paramChain: Promise.resolve(),
    timeline: tl,
    statsTimer: 0,
    lastSnap: null,
  };
  peers.set(viewerId, peer);
  // 传文件的数据通道由控制端在要发文件时创建（协议文档 4.8）。网页控制端不认通道标签，被控端多建一条会把它弄乱
  pc.ondatachannel = (e) => {
    if (e.channel.label === 'file') setupFileChannel(viewerId, peer, e.channel);
  };

  // 没有画面时也建视频通道，解锁后 replaceTrack 就能出画面，不用重新协商
  const transceiver = pc.addTransceiver(track || 'video', {
    direction: 'sendonly',
    streams: stream ? [stream] : [],
    sendEncodings: [{ maxBitrate: cfg.maxBitrateKbps * 1000, maxFramerate: cfg.maxFps, scaleResolutionDownBy: scale }],
  });
  peer.sender = transceiver.sender;
  preferCodec(transceiver, cfg.codec);
  try {
    const params = peer.sender.getParameters();
    params.degradationPreference = 'maintain-resolution';
    await peer.sender.setParameters(params);
  } catch {
    /* 老版本不支持就算了 */
  }

  const dc = pc.createDataChannel('input', { ordered: true });
  dc.binaryType = 'arraybuffer';
  peer.dc = dc;
  dc.onmessage = (e) => {
    if (peers.get(viewerId) !== peer) return;
    if (typeof e.data !== 'string') return imageChunk(viewerId, peer, e.data);
    let ev;
    try {
      ev = JSON.parse(e.data);
    } catch {
      return;
    }
    if (!ev || typeof ev !== 'object') return;
    // 画面统计只写日志，暂停、恢复画面不排在传图队列里，都不交给主进程（协议文档 4.12）
    if (ev.t === 'vstats' || ev.t === 'vtiming') return viewerStats(viewerId, ev);
    if (ev.t === 'video') return setVideo(viewerId, peer, ev);
    // 锁定、解锁不排在传图队列里（协议文档 4.6）
    if (ev.t === 'lock-now') return lockNow(viewerId);
    if (ev.t === 'unlock') return unlock(viewerId, peer, ev);
    if (ev.t === 'tile') return tile(viewerId, ev);
    // 取消发文件走输入通道，不用排在 file 通道里还没发完的数据后面（协议文档 4.8）
    if (ev.t === 'file-cancel') return fileCancel(viewerId, peer, ev);
    // 取消下载也一样（协议文档 4.10）
    if (ev.t === 'get-cancel') return getCancel(viewerId, peer, ev);
    // 自动换轨期间仍可能收到针对上一帧的输入。不把它们重放到新窗口，文字和图片明确告知失败。
    if (peer.following && peer.switching) {
      if (ev.t === 'img' || ev.t === 'img-end') {
        dropImage(peer);
        sendToViewer(peer, { t: 'err', code: 'codex-changed', id: ev.id });
      } else if (ev.t === 't' || ev.t === 'k') sendToViewer(peer, { t: 'err', code: 'codex-changed' });
      else if (ev.t === 'u' || ev.t === 'pe') bridge.release(viewerId);
      return;
    }
    if (ev.t === 'img') return imageBegin(viewerId, peer, ev);
    if (ev.t === 'img-end') return imageEnd(viewerId, peer, ev);
    if (peer.codex) {
      ev = RcCodexView.input(peer.stream, ev);
      if (!ev) return;
    }
    // 传图期间的输入先存着，等图片粘贴完再按顺序执行（协议文档 4.5）。
    // 触摸拖动、轻点不存：过后再回放已经不是那时的手势了（协议文档 4.11）
    if (peer.upload) {
      if (PAN_EVENTS.has(ev.t)) return;
      if (peer.upload.queued.length < MAX_QUEUED) peer.upload.queued.push(ev);
      return;
    }
    bridge.input(viewerId, peer.target, ev, peer.binding);
  };
  dc.onopen = () => {
    sendToViewer(peer, lockMessage());
    sendToViewer(peer, tileMessage());
    // 告诉控制端能收文件，以及大小上限（协议文档 4.8）；旧版控制端不认这条，会忽略。
    // get 是能下载的单个文件上限（协议文档 4.10，0.9.43 起），0 表示电脑上不让下载
    sendToViewer(peer, { t: 'file-caps', max: cfg.fileMax, get: cfg.getMax || 0 });
    // 能不能触摸滚动（协议文档 4.11，0.9.44 起）；旧版控制端不认这条，照旧发滚轮。
    // stats、pause：收画面统计、能暂停画面（协议文档 4.12，0.9.51 起），旧版控制端不认，照旧
    sendToViewer(peer, { t: 'input-caps', pan: !!cfg.touchPan, stats: true, pause: true });
  };
  dc.onclose = () => {
    dropImage(peer);
    if (peers.get(viewerId) !== peer) return;
    composerIntents.delete(viewerId);
    cancelCodexDraft(viewerId);
    bridge.release(viewerId);
  };

  pc.onicecandidate = (e) => {
    if (e.candidate) send({ type: 'ice', to: viewerId, candidate: e.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (peers.get(viewerId) !== peer) return;
    log(`控制端 ${viewerId} 连接状态: ${pc.connectionState}`);
    if (pc.connectionState === 'disconnected') cancelComposer(viewerId);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') closePeer(viewerId);
    else renderViewers();
    if (pc.connectionState === 'connected' && peers.get(viewerId) === peer) onPeerConnected(viewerId, peer);
  };

  await pc.setLocalDescription(await pc.createOffer());
  if (peers.get(viewerId) !== peer) return;
  send(withScreen({ type: 'offer', to: viewerId, sdp: pc.localDescription, hwnd, title: info.title, codex: !!info.codex }, screenNo));
  markTimeline(tl, 'offer');
  if (!track) tl.note = '没有画面（电脑锁着）';
  log(`控制端 ${viewerId} 开始查看「${info.title}」`);
  renderViewers();
  return peer;
}

/** 看的是整块屏时，offer、selected 里带上显示器编号（协议文档 2.11） */
function withScreen(msg, screenNo) {
  if (screenNo) msg.screen = screenNo;
  return msg;
}

/**
 * 发送时等比缩小（看 4K 屏时长边缩到配置的上限，协议文档 2.11）；会话窗口不缩。
 * 换画面时 replaceTrack 不重新协商，缩放要跟着改
 */
function setSendScale(peer, scale) {
  peer.scale = scale;
  return applySendParams(peer);
}

/**
 * 把这个连接的发送参数改成 peer 上记的样子：缩放（scale）、暂停着就不发（encodings[0].active，协议文档 4.12）。
 * 每次都按 peer 上的两项一起写，改缩放不会把暂停冲掉；同一个连接的修改排着队一个个来，
 * 免得两次 getParameters、setParameters 交错（后一次会因为参数过期失败）
 */
function applySendParams(peer) {
  const run = async () => {
    if (!peer.sender) return;
    try {
      const params = peer.sender.getParameters();
      if (!params.encodings || !params.encodings.length) return;
      const enc = params.encodings[0];
      const active = !peer.paused;
      if (enc.scaleResolutionDownBy === peer.scale && enc.active === active) return;
      enc.scaleResolutionDownBy = peer.scale;
      enc.active = active;
      await peer.sender.setParameters(params);
    } catch (err) {
      log('设置发送参数失败:', err.message);
    }
  };
  peer.paramChain = (peer.paramChain || Promise.resolve()).then(run, run);
  return peer.paramChain;
}

/**
 * 催编码器出一帧：发送参数的 active 关一下再开（和改缩放、暂停排在同一个队里）。编码器重新配置后马上要一帧新画面，
 * 窗口画面静止时也不用等 WebRTC 自己补帧。暂停着、没在发的不动（docs/05 的 2.71 之后的实测）
 */
function nudgeEncoder(peer) {
  const run = async () => {
    if (!peer.sender || peer.paused) return;
    try {
      let params = peer.sender.getParameters();
      if (!params.encodings || !params.encodings.length || params.encodings[0].active === false) return;
      params.encodings[0].active = false;
      await peer.sender.setParameters(params);
      params = peer.sender.getParameters();
      params.encodings[0].active = !peer.paused;
      await peer.sender.setParameters(params);
    } catch (err) {
      log('催第一帧失败:', err.message);
    }
  };
  peer.paramChain = (peer.paramChain || Promise.resolve()).then(run, run);
  return peer.paramChain;
}

// ---------------------------------------------------------------- 画面日志、暂停画面（协议文档 4.12，docs/05 的 2.71）
//
// <用户数据目录>\logs\stream.log 里记：每次建连、换画面、恢复画面各阶段的用时；连着时每 5 秒一行发送端统计；
// 控制端发来的 vstats、vtiming。拼行的逻辑在 streamstats.js，写文件在主进程。

/** 发送端统计多久记一行 */
const STATS_MS = 5000;
/** 连通（换画面、恢复）以后最多等多久第一帧发出去 */
const FIRST_FRAME_WAIT_MS = 10000;
const FIRST_FRAME_POLL_MS = 30;
/** 控制端发来的统计：每个控制端每秒最多收 2 条 */
const viewerStatsLimit = RcStreamStats.createRateLimit({ max: 2, windowMs: 1000 });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function streamLog(line) {
  if (line) bridge.streamLog(line);
}

/** kind：建连、换画面、恢复；what：看窗口、看屏 2 */
function newTimeline(kind, viewerId, what) {
  return { kind, viewer: viewerId, what, t0: performance.now(), marks: {}, note: '', done: false, waiting: false };
}

function markTimeline(tl, stage) {
  if (tl && !tl.done && tl.marks[stage] === undefined) tl.marks[stage] = performance.now() - tl.t0;
}

/** 这次的时间线写一行进日志；已经写过的不再写 */
function finishTimeline(tl, note, snap) {
  if (!tl || tl.done) return;
  tl.done = true;
  streamLog(RcStreamStats.timelineLine({ ...tl, note: [tl.note, note].filter(Boolean).join('，'), snap }));
}

async function statsSnapshot(peer) {
  try {
    return RcStreamStats.senderSnapshot(await peer.pc.getStats());
  } catch {
    return null; // 连接关了
  }
}

/**
 * 等第一帧发出去（framesSent 比 base 多），记下"首帧"，连同候选类型、往返时间写一行。
 * 连接还没连通时先不等，连通时 onPeerConnected 再来。base 不给时拿第一次看到的数当基数（换画面、恢复时用）。
 * nudge：刚连通时用，第一帧没发出就按 RcStreamStats.shouldNudge 催编码器（连通马上催一次，之后每 100ms 再催）
 */
async function waitFirstFrame(viewerId, peer, tl, base, nudge) {
  if (!tl || tl.done || tl.waiting || peer.pc.connectionState !== 'connected') return;
  tl.waiting = true;
  const start = performance.now();
  const deadline = start + FIRST_FRAME_WAIT_MS;
  let snap = null;
  let nudges = 0;
  for (;;) {
    if (peers.get(viewerId) !== peer || peer.timeline !== tl) return finishTimeline(tl, '连接关了或换了画面');
    if (tl.done) return;
    if (nudge && RcStreamStats.shouldNudge(performance.now() - start, nudges)) {
      nudges++;
      await nudgeEncoder(peer);
      if (peers.get(viewerId) !== peer || peer.timeline !== tl || tl.done) continue;
    }
    const s = await statsSnapshot(peer);
    if (s) {
      snap = s;
      if (base === undefined) base = s.out.framesSent;
      else if (s.out.framesSent > base) {
        markTimeline(tl, 'frame');
        // 催了不止一次才出帧的记一笔，看真机上多不多
        return finishTimeline(tl, nudges > 1 ? `催帧 ${nudges} 次` : '', snap);
      }
    }
    if (performance.now() > deadline) return finishTimeline(tl, `首帧 ${FIRST_FRAME_WAIT_MS / 1000} 秒没发出`, snap);
    await wait(FIRST_FRAME_POLL_MS);
  }
}

/** 连接连通了：时间线记下"连通"、开始等首帧；开始每 5 秒记一行发送端统计 */
function onPeerConnected(viewerId, peer) {
  focusSelected(viewerId, peer);
  const tl = peer.timeline;
  markTimeline(tl, 'connected');
  if (tl && !tl.done) {
    if (peer.videoLost) finishTimeline(tl, '');
    else if (peer.paused) finishTimeline(tl, '画面暂停着');
    // 刚连通：窗口画面静止时要催一下编码器才出第一帧（nudgeEncoder）
    else waitFirstFrame(viewerId, peer, tl, tl.kind === '建连' ? 0 : undefined, true);
  }
  if (!peer.statsTimer) peer.statsTimer = setInterval(() => sampleStats(viewerId, peer), STATS_MS);
}

async function sampleStats(viewerId, peer) {
  if (peer.statsBusy || peers.get(viewerId) !== peer) return;
  peer.statsBusy = true;
  try {
    const snap = await statsSnapshot(peer);
    if (!snap || peers.get(viewerId) !== peer) return;
    streamLog(RcStreamStats.senderLine(peer.lastSnap, snap, { viewer: viewerId, paused: peer.paused, pausedDuring: peer.pausedDuring }));
    peer.lastSnap = snap;
    peer.pausedDuring = peer.paused;
  } finally {
    peer.statsBusy = false;
  }
}

function stopStreamLog(viewerId, peer) {
  clearInterval(peer.statsTimer);
  peer.statsTimer = 0;
  finishTimeline(peer.timeline, '连接关了');
  viewerStatsLimit.forget(viewerId);
}

/** 控制端发来的画面统计、建连用时（vstats、vtiming）：清洗后写一行，不回 */
function viewerStats(viewerId, ev) {
  if (!viewerStatsLimit.allow(viewerId)) return;
  if (ev.t === 'vstats') {
    const s = RcStreamStats.cleanVstats(ev);
    if (s) streamLog(RcStreamStats.vstatsLine(viewerId, s));
  } else {
    const t = RcStreamStats.cleanVtiming(ev);
    if (t) streamLog(RcStreamStats.vtimingLine(viewerId, t));
  }
}

/**
 * 暂停、恢复画面（协议文档 4.12）：连接、数据通道、采集都留着，只是不编码不发。处理完原样回一条回执。
 * 恢复时重新采集一次换上去（refreshCapture）：硬编 VP9 时光打开就约 50 毫秒出帧，软编（配置关了硬件编码）时画面静止要等 1 秒多；
 * 恢复的用时照样写进 stream.log
 */
async function setVideo(viewerId, peer, ev) {
  if (typeof ev.on !== 'boolean' || peers.get(viewerId) !== peer) return;
  const on = ev.on;
  const changed = peer.paused === on;
  peer.paused = !on;
  if (!on) cancelCodexDraft(viewerId);
  let tl = null;
  if (changed) {
    if (!on) {
      peer.pausedDuring = true;
      finishTimeline(peer.timeline, '还没等到首帧就暂停了');
    }
    log(`控制端 ${viewerId} ${on ? '恢复' : '暂停'}了画面`);
    if (on && !peer.videoLost) {
      tl = newTimeline('恢复', viewerId, peer.screen ? `看屏 ${peer.screen}` : '看窗口');
      finishTimeline(peer.timeline, '还没等到首帧就暂停又恢复了');
      peer.timeline = tl;
    }
  }
  await applySendParams(peer);
  sendToViewer(peer, { t: 'video', on });
  if (tl) {
    markTimeline(tl, 'resumed');
    refreshCapture(viewerId, peer);
    waitFirstFrame(viewerId, peer, tl);
  }
}

/**
 * 恢复画面时重新采集同一个画面源、换上去。软编（配置 hardwareEncode 是 false，videoencode.js）时画面静止的话，光把 active 打开要等 1 秒多
 * 才出帧（采集端不出新帧，要等 WebRTC 自己补；硬编 VP9 约 60ms 是因为编码器里压着上一帧），暂停期间画面变过的
 * 也就一直显示旧的；关一下再开、换克隆的轨道都没用，重新采集一次 60ms 左右就出帧（docs/05 的 2.71 之后的实测）。
 * 默认的硬件编码（NVIDIA 的 H.264、别的显卡的 VP9）下重新采集也是 65～70ms 出帧。
 * 采集失败（比如锁屏了）就留着原来的轨道。
 *
 * 和换画面（startCapture 收到 select）撞在一起时以换画面为准：replaceTrack 按调用先后生效，
 * 换画面先调、这里后调的话最后留下的会是旧画面源，所以换画面进行中（switching）或期间换过（trackSeq 变了）就不往上换；
 * 这里先调、换画面后调的，等这边换完再查一遍，换画面的那条已经盖上去了，就把自己新采的停掉，
 * 不写 peer.stream（原来那条由换画面去停）
 */
async function refreshCapture(viewerId, peer) {
  const before = peer.stream;
  const seq = peer.trackSeq || 0;
  if (!peer.sourceId || !before || peer.videoLost || peer.switching) return;
  const stale = () => peers.get(viewerId) !== peer || (peer.trackSeq || 0) !== seq || peer.switching || peer.stream !== before;
  let stream;
  try {
    stream = await captureWindow(peer.sourceId, peer.codex && peer.hwnd);
  } catch (err) {
    log('恢复画面时重新采集失败，接着用原来的:', err.message);
    return;
  }
  const track = stream.getVideoTracks()[0];
  // 等采集的时候连接关了、换了画面、又暂停了：新采的不要
  if (!track || stale() || peer.paused) {
    RcCodexView.stop(stream);
    return;
  }
  track.contentHint = 'text';
  track.onended = () => onTrackEnded(viewerId, stream, peer.title);
  try {
    await peer.sender.replaceTrack(track);
  } catch (err) {
    log('恢复画面时换轨道失败:', err.message);
    RcCodexView.stop(stream);
    return;
  }
  // 换轨道的时候连接关了或者来了换画面：发送端留下的是换画面那条（或者连接已经没了），自己新采的停掉
  if (stale()) {
    RcCodexView.stop(stream);
    return;
  }
  peer.stream = stream;
  RcCodexView.stop(before);
}

// ---------------------------------------------------------------- 粘贴图片（协议文档 4.5）

const IMAGE_MAX = 10 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 30000;
const MAX_QUEUED = 2000;
const IMAGE_ID = /^[A-Za-z0-9]{1,32}$/;

function sendToViewer(peer, msg) {
  if (peer.dc && peer.dc.readyState === 'open') peer.dc.send(JSON.stringify(msg));
}

/** 结束当前这张图的接收，把期间存下的输入交给主进程。返回被结束的那张，没有时返回 null */
function finishImage(viewerId, peer) {
  const up = peer.upload;
  if (!up) return null;
  clearTimeout(up.timer);
  peer.upload = null;
  if (!uploadMoved(up, peer)) for (const ev of up.queued) bridge.input(viewerId, peer.target, ev, peer.binding);
  return up;
}

/** 数据通道关了：连同存下的输入一起丢掉 */
function dropImage(peer) {
  if (!peer.upload) return;
  clearTimeout(peer.upload.timer);
  peer.upload = null;
}

function armImageTimer(viewerId, peer) {
  const up = peer.upload;
  clearTimeout(up.timer);
  up.timer = setTimeout(() => {
    if (peer.upload !== up) return;
    log(`控制端 ${viewerId} 的图片传到一半中断了`);
    sendToViewer(peer, { t: 'err', code: 'image-timeout', id: up.id });
    finishImage(viewerId, peer);
  }, IMAGE_TIMEOUT_MS);
}

// 有会话绑定时，传输途中换聊天不能把图片、排队的回车或文件路径发给另一个聊天。
function uploadMoved(up, peer) {
  return !!(up.binding || peer.binding) && (up.target !== peer.target || up.binding?.id !== peer.binding?.id ||
    up.binding?.pid !== peer.binding?.pid);
}

function imageBegin(viewerId, peer, ev) {
  if (typeof ev.id !== 'string' || !IMAGE_ID.test(ev.id)) return;
  finishImage(viewerId, peer); // 上一张没传完就来了新的：丢掉上一张，它之后存下的输入照常执行
  const size = ev.size;
  if (ev.mime !== 'image/png' && ev.mime !== 'image/jpeg') return sendToViewer(peer, { t: 'err', code: 'image-bad', id: ev.id });
  if (!Number.isInteger(size) || size <= 0) return sendToViewer(peer, { t: 'err', code: 'image-bad', id: ev.id });
  if (size > IMAGE_MAX) return sendToViewer(peer, { t: 'err', code: 'image-too-large', id: ev.id });
  peer.upload = { id: ev.id, size, received: 0, chunks: [], queued: [], timer: 0, binding: peer.binding, target: peer.target };
  armImageTimer(viewerId, peer);
}

function imageChunk(viewerId, peer, data) {
  const up = peer.upload;
  if (!up || !(data instanceof ArrayBuffer)) return;
  up.received += data.byteLength;
  // 超出声明的大小就不再保存，到 img-end 时按字节数不对回报
  if (up.received <= up.size) up.chunks.push(new Uint8Array(data));
  armImageTimer(viewerId, peer);
}

function imageEnd(viewerId, peer, ev) {
  const up = peer.upload;
  if (!up || ev.id !== up.id) return;
  clearTimeout(up.timer);
  peer.upload = null;
  if (uploadMoved(up, peer)) return sendToViewer(peer, { t: 'err', code: 'codex-changed', id: up.id });
  if (up.received !== up.size) {
    sendToViewer(peer, { t: 'err', code: 'image-bad', id: up.id });
  } else {
    const bytes = new Uint8Array(up.size);
    let offset = 0;
    for (const c of up.chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
    // 先把粘贴交给主进程排队，再交存下的输入，主进程按到达顺序串行执行
    bridge.pasteImage(viewerId, peer.target, bytes, peer.binding).then((code) => {
      if (code) {
        log(`控制端 ${viewerId} 的图片没能粘贴: ${code}`);
        sendToViewer(peer, { t: 'err', code, id: up.id });
      } else {
        log(`控制端 ${viewerId} 粘贴了一张图片（${Math.round(up.size / 1024)} KB）`);
        sendToViewer(peer, { t: 'img-ok', id: up.id });
      }
    });
  }
  for (const q of up.queued) bridge.input(viewerId, peer.target, q, peer.binding);
}

// ---------------------------------------------------------------- 接收文件（协议文档 4.8）
//
// 文件走控制端建的 file 通道，和输入通道分开：大文件传好几分钟，期间点击、滚动、打字照常，不用排在文件后面。
// 数据块攒到 FILE_FLUSH_BYTES 再交给主进程写盘，主进程核对后存成正式文件、把路径粘贴进当前查看的窗口。

const FILE_TIMEOUT_MS = 30000;
const FILE_FLUSH_BYTES = 512 * 1024;
const FILE_ID = /^[A-Za-z0-9]{1,32}$/;

function setupFileChannel(viewerId, peer, fc) {
  if (peer.fc && peer.fc !== fc) {
    dropFile(viewerId, peer);
    dropGet(viewerId, peer);
    try {
      peer.fc.close();
    } catch {
      /* ignore */
    }
  }
  fc.binaryType = 'arraybuffer';
  peer.fc = fc;
  fc.onmessage = (e) => {
    if (!isCurrentPeer(viewerId, peer) || peer.fc !== fc) return;
    if (typeof e.data !== 'string') return fileChunk(viewerId, peer, e.data);
    let ev;
    try {
      ev = JSON.parse(e.data);
    } catch {
      return;
    }
    if (!ev || typeof ev !== 'object') return;
    if (ev.t === 'file') {
      // 文件连接上只能下载（协议文档 4.10）：发文件存好后要把路径粘贴进正在看的窗口，只走画面连接
      if (!peer.link) fileBegin(viewerId, peer, ev);
      else if (typeof ev.id === 'string' && FILE_ID.test(ev.id)) replyFile(peer, { t: 'err', code: 'bad-request', id: ev.id });
    } else if (ev.t === 'file-end') fileEnd(viewerId, peer, ev);
    else if (ev.t === 'file-cancel') fileCancel(viewerId, peer, ev);
    else if (ev.t === 'get') getBegin(viewerId, peer, ev);
    else if (ev.t === 'get-cancel') getCancel(viewerId, peer, ev);
  };
  fc.onclose = () => {
    if (peer.fc !== fc) return;
    peer.fc = null;
    dropFile(viewerId, peer);
    dropGet(viewerId, peer);
  };
}

function replyFile(peer, msg) {
  if (peer.fc && peer.fc.readyState === 'open') peer.fc.send(JSON.stringify(msg));
}

/** 不收这个文件了（取消、超时、连接断开、来了新的）：主进程删掉临时文件 */
function dropFile(viewerId, peer) {
  const up = peer.file;
  if (!up) return;
  clearTimeout(up.timer);
  peer.file = null;
  bridge.fileAbort(viewerId);
}

/** 控制端不发了；之后还在路上的数据块对不上正在收的文件，会被忽略 */
function fileCancel(viewerId, peer, ev) {
  if (!peer.file || ev.id !== peer.file.id) return;
  log(`控制端 ${viewerId} 取消了文件「${peer.file.name}」`);
  dropFile(viewerId, peer);
}

function failFile(viewerId, peer, code) {
  const up = peer.file;
  if (!up) return;
  log(`控制端 ${viewerId} 的文件「${up.name}」没收成: ${code}`);
  dropFile(viewerId, peer);
  replyFile(peer, { t: 'err', code, id: up.id });
}

function armFileTimer(viewerId, peer) {
  const up = peer.file;
  clearTimeout(up.timer);
  up.timer = setTimeout(() => {
    if (peer.file === up) failFile(viewerId, peer, 'file-timeout');
  }, FILE_TIMEOUT_MS);
}

function fileBegin(viewerId, peer, ev) {
  if (typeof ev.id !== 'string' || !FILE_ID.test(ev.id)) return;
  dropFile(viewerId, peer); // 上一个没传完就来了新的：丢掉上一个
  const size = ev.size;
  if (!Number.isSafeInteger(size) || size < 0 || typeof ev.name !== 'string') {
    return replyFile(peer, { t: 'err', code: 'file-bad', id: ev.id });
  }
  if (size > cfg.fileMax) return replyFile(peer, { t: 'err', code: 'file-too-large', id: ev.id });
  const up = { id: ev.id, name: ev.name, size, received: 0, pending: [], pendingBytes: 0, timer: 0,
    binding: peer.binding, target: peer.target };
  peer.file = up;
  armFileTimer(viewerId, peer);
  log(`控制端 ${viewerId} 开始发文件「${ev.name}」（${sizeText(size)}）`);
  bridge.fileBegin(viewerId, ev.id, ev.name, size).then((code) => {
    // 电脑这边收不了（磁盘不够等）：马上告诉控制端，它就不用把整个文件传完
    if (code && peer.file === up) failFile(viewerId, peer, code);
  });
}

function flushFile(viewerId, up) {
  if (!up.pendingBytes) return;
  const bytes = new Uint8Array(up.pendingBytes);
  let offset = 0;
  for (const c of up.pending) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  up.pending = [];
  up.pendingBytes = 0;
  bridge.fileData(viewerId, up.id, bytes);
}

function fileChunk(viewerId, peer, data) {
  const up = peer.file;
  if (!up || !(data instanceof ArrayBuffer)) return;
  up.received += data.byteLength;
  if (up.received > up.size) return failFile(viewerId, peer, 'file-bad');
  up.pending.push(new Uint8Array(data));
  up.pendingBytes += data.byteLength;
  if (up.pendingBytes >= FILE_FLUSH_BYTES) flushFile(viewerId, up);
  armFileTimer(viewerId, peer);
}

function fileEnd(viewerId, peer, ev) {
  const up = peer.file;
  if (!up || ev.id !== up.id) return;
  clearTimeout(up.timer);
  peer.file = null;
  if (up.received !== up.size) {
    bridge.fileAbort(viewerId);
    log(`控制端 ${viewerId} 的文件「${up.name}」字节数不对`);
    return replyFile(peer, { t: 'err', code: 'file-bad', id: up.id });
  }
  flushFile(viewerId, up);
  // 目标已变时仍保存文件，仅取消路径粘贴。
  const target = uploadMoved(up, peer) ? null : peer.target;
  bridge.fileEnd(viewerId, up.id, typeof ev.sha256 === 'string' ? ev.sha256 : '', target, peer.binding).then(
    (r) => {
      if (!r || !r.path) {
        log(`控制端 ${viewerId} 的文件「${up.name}」没存成: ${(r && r.code) || 'file-failed'}`);
        return replyFile(peer, { t: 'err', code: (r && r.code) || 'file-failed', id: up.id });
      }
      log(`收到控制端 ${viewerId} 的文件 ${r.path}（${sizeText(up.size)}）${r.pasted ? '，已粘贴路径' : `，路径没能粘贴: ${r.code}`}`);
      const msg = { t: 'file-ok', id: up.id, path: r.path, name: r.name, pasted: !!r.pasted };
      if (!r.pasted) msg.code = r.code || 'failed';
      replyFile(peer, msg);
    },
    () => replyFile(peer, { t: 'err', code: 'file-failed', id: up.id })
  );
}

function sizeText(bytes) {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

// ---------------------------------------------------------------- 控制端下载电脑上的文件（协议文档 4.10）
//
// 方向和上面相反：控制端在 file 通道上发 get（带电脑上的路径），这里从主进程一块一块读出来，切成 16 KB 发回去。
// 通道里排着的超过 1 MB 就等它发出去一些再读，大文件不会撑爆通道的缓冲；排着的 30 秒一点都没发出去算卡住了，放弃。

const GET_CHUNK = 16 * 1024;
const GET_MAX_BUFFERED = 1024 * 1024;
const GET_LOW = 256 * 1024;
const GET_STALL_MS = 30000;

/** 不发这个文件了（取消、通道断开、来了新的请求）：主进程关掉文件 */
function dropGet(viewerId, peer) {
  if (!peer.get) return;
  peer.get = null;
  bridge.getAbort(viewerId);
}

function getCancel(viewerId, peer, ev) {
  if (!peer.get || ev.id !== peer.get.id) return;
  log(`控制端 ${viewerId} 取消了下载「${peer.get.name || peer.get.path}」`);
  dropGet(viewerId, peer);
}

/** 等通道里排着的数据发出去一些；卡住了返回 false */
function waitDrain(fc, g, peer) {
  return new Promise((resolve) => {
    let last = fc.bufferedAmount;
    let lastAt = Date.now();
    const done = (ok) => {
      clearInterval(timer);
      fc.removeEventListener('bufferedamountlow', onLow);
      resolve(ok);
    };
    const onLow = () => done(true);
    const timer = setInterval(() => {
      if (peer.get !== g || fc.readyState !== 'open') return done(true); // 外面再看要不要接着发
      const now = Date.now();
      if (fc.bufferedAmount < last) {
        last = fc.bufferedAmount;
        lastAt = now;
      } else if (now - lastAt > GET_STALL_MS) {
        done(false);
      }
      if (fc.bufferedAmount <= GET_LOW) done(true);
    }, 200);
    fc.bufferedAmountLowThreshold = GET_LOW;
    fc.addEventListener('bufferedamountlow', onLow);
  });
}

async function getBegin(viewerId, peer, ev) {
  if (typeof ev.id !== 'string' || !FILE_ID.test(ev.id)) return;
  dropGet(viewerId, peer); // 上一个没发完就来了新的：丢掉上一个
  // 画面连接、文件连接合起来同一时间只发一个：另一条上没发完的也停掉（不回执）。主进程按控制端只管一个文件，
  // 下面的 getOpen 会把那个关掉；这里只摘掉它的记号，免得它的循环发现读不到时反过来把新的这个 abort 掉
  const other = (peer.link ? peers : fileLinks).get(viewerId);
  if (other && other.get) other.get = null;
  const fc = peer.fc;
  if (!fc) return;
  if (typeof ev.path !== 'string' || !ev.path) return replyFile(peer, { t: 'err', code: 'bad-request', id: ev.id });
  const g = { id: ev.id, path: ev.path, name: '' };
  peer.get = g;
  const fail = (code) => {
    if (peer.get === g) dropGet(viewerId, peer);
    if (code !== 'aborted') {
      log(`控制端 ${viewerId} 下载「${g.name || g.path}」没有成功: ${code}`);
      if (peer.fc === fc) replyFile(peer, { t: 'err', code, id: g.id });
    }
  };
  const r = await bridge.getOpen(viewerId, g.id, g.path);
  if (peer.get !== g) return;
  if (!r || r.code || typeof r.size !== 'number') return fail((r && r.code) || 'file-failed');
  g.name = r.name;
  log(`控制端 ${viewerId} 开始下载「${r.name}」（${sizeText(r.size)}）`);
  replyFile(peer, { t: 'get-begin', id: g.id, name: r.name, size: r.size, mtime: r.mtime });
  try {
    for (;;) {
      if (peer.get !== g || peer.fc !== fc || fc.readyState !== 'open') return;
      if (peer.link) touchFileLink(viewerId, peer);
      if (fc.bufferedAmount > GET_MAX_BUFFERED) {
        if (!(await waitDrain(fc, g, peer))) return fail('file-timeout');
        continue;
      }
      const block = await bridge.getRead(viewerId, g.id);
      if (peer.get !== g || peer.fc !== fc || fc.readyState !== 'open') return;
      if (!block || block.code) return fail((block && block.code) || 'file-failed');
      if (block.end) {
        peer.get = null;
        fc.send(JSON.stringify({ t: 'get-end', id: g.id, sha256: block.sha256 }));
        log(`控制端 ${viewerId} 下载完了「${g.name}」`);
        return;
      }
      const bytes = block.bytes;
      for (let off = 0; off < bytes.byteLength; off += GET_CHUNK) fc.send(bytes.subarray(off, Math.min(off + GET_CHUNK, bytes.byteLength)));
    }
  } catch (err) {
    // 通道在发的时候关了
    fail('file-failed');
  }
}

// ---------------------------------------------------------------- 文件连接（协议文档 4.10"不连画面下载"）
//
// 控制端停在会话列表、没有画面连接时下载文件用（docs/05 的 2.72）。控制端发 host-cmd 的 file-link，这里给它另建一条
// 不带视频的连接：这边建的 input 通道只发 file-caps、只认 get-cancel，控制端建的 file 通道只认下载（上面的 getBegin）。
// 信令上它的 offer、answer、ice、stop 都带 link: "file"，和画面连接各走各的。不进 peers：不算有人看画面。

/** 连续这么久没有正在发的文件（控制端崩了、忘了发 stop）就关掉 */
const FILE_LINK_IDLE_MS = 120000;
/** 有文件在发时，隔这么久算一次控制端的操作：大文件下到一半电脑不会休眠（docs/11 第 4.2 节） */
const FILE_LINK_ACTIVITY_MS = 30000;

/** peer 还是不是这个控制端现在的那条连接：画面连接看 peers，文件连接看 fileLinks */
function isCurrentPeer(viewerId, peer) {
  return (peer.link ? fileLinks : peers).get(viewerId) === peer;
}

/**
 * 给控制端建一条文件连接并发出 offer；它原来那条（有的话）先关掉。
 * 成了返回 { get }（能下载的单个文件上限），没成返回错误码
 */
async function openFileLink(viewerId, req) {
  if (!cfg.getMax) return cfg.platform === 'darwin' ? 'mac-unsupported' : 'download-off';
  closeFileLink(viewerId);
  const pc = new RTCPeerConnection({ iceServers });
  const link = { link: true, pc, dc: null, fc: null, file: null, get: null, pendingIce: [], idleTimer: 0, busyAt: Date.now(), activityAt: 0 };
  fileLinks.set(viewerId, link);
  pc.ondatachannel = (e) => {
    if (e.channel.label === 'file') setupFileChannel(viewerId, link, e.channel);
  };
  // 和画面连接一样由这边建 input 通道：offer 里要有数据通道，控制端也是等它打开、收到 file-caps 才开始下
  const dc = pc.createDataChannel('input', { ordered: true });
  link.dc = dc;
  dc.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    let ev;
    try {
      ev = JSON.parse(e.data);
    } catch {
      return;
    }
    // 取消下载走这条通道，不用排在 file 通道里还没发完的数据后面；别的输入一概不理（这条连接没有要操作的窗口）
    if (ev && typeof ev === 'object' && ev.t === 'get-cancel') getCancel(viewerId, link, ev);
  };
  dc.onopen = () => sendToViewer(link, { t: 'file-caps', max: cfg.fileMax, get: cfg.getMax || 0 });
  pc.onicecandidate = (e) => {
    if (e.candidate && fileLinks.get(viewerId) === link) send({ type: 'ice', to: viewerId, link: 'file', candidate: e.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (fileLinks.get(viewerId) !== link) return;
    log(`控制端 ${viewerId} 的文件连接状态: ${pc.connectionState}`);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') closeFileLink(viewerId);
    else renderViewers();
  };
  link.idleTimer = setInterval(() => {
    if (fileLinks.get(viewerId) !== link || link.get) return;
    if (Date.now() - link.busyAt < FILE_LINK_IDLE_MS) return;
    log(`控制端 ${viewerId} 的文件连接 ${FILE_LINK_IDLE_MS / 60000} 分钟没有在下载，关掉`);
    closeFileLink(viewerId);
  }, 10000);
  renderViewers();
  try {
    await pc.setLocalDescription(await pc.createOffer());
  } catch (err) {
    log(`给控制端 ${viewerId} 建文件连接失败:`, err.message);
    if (fileLinks.get(viewerId) === link) closeFileLink(viewerId);
    return 'failed';
  }
  // 等 offer 的时候被关掉了（控制端断开、又来了一次 file-link）
  if (fileLinks.get(viewerId) !== link) return 'failed';
  // 带上 file-link 的 req：控制端取消了又重来时，靠它认出迟到的 offer 是上一次的
  send({ type: 'offer', to: viewerId, link: 'file', req, sdp: pc.localDescription });
  log(`控制端 ${viewerId} 建了文件连接（不连画面下载）`);
  return { get: cfg.getMax };
}

async function fileLinkAnswer(msg) {
  const link = fileLinks.get(msg.from);
  if (!link || !msg.sdp) return;
  await link.pc.setRemoteDescription(msg.sdp);
  const pending = link.pendingIce;
  link.pendingIce = [];
  for (const c of pending) await link.pc.addIceCandidate(c).catch(() => {});
}

async function fileLinkIce(msg) {
  const link = fileLinks.get(msg.from);
  if (!link || !msg.candidate) return;
  if (link.pc.remoteDescription) await link.pc.addIceCandidate(msg.candidate).catch(() => {});
  else link.pendingIce.push(msg.candidate);
}

/** 文件连接上有文件在发：记下时间（空闲计时从这里重新算），隔一阵算一次控制端的操作 */
function touchFileLink(viewerId, link) {
  const now = Date.now();
  link.busyAt = now;
  if (now - link.activityAt >= FILE_LINK_ACTIVITY_MS) {
    link.activityAt = now;
    bridge.controlActivity(viewerId);
  }
}

function closeFileLink(viewerId) {
  const link = fileLinks.get(viewerId);
  if (!link) return;
  fileLinks.delete(viewerId);
  clearInterval(link.idleTimer);
  dropGet(viewerId, link);
  try {
    link.pc.close();
  } catch {
    /* ignore */
  }
  log(`控制端 ${viewerId} 的文件连接已关闭`);
  renderViewers();
}

/**
 * 采集的画面停了：窗口真关了就通知控制端；窗口还在（多半是电脑锁屏了）就保留连接，
 * 数据通道还能用来解锁，解锁后重新采集。
 */
async function onTrackEnded(viewerId, stream, title) {
  const p = peers.get(viewerId);
  if (!p || p.stream !== stream || reportedClosed.has(stream)) return;
  cancelCodexDraft(viewerId);
  const state = await bridge.windowState(p.target);
  if (peers.get(viewerId) !== p || p.stream !== stream) return;
  if (state && state.alive) {
    p.videoLost = true;
    log(`「${title}」的画面停了${state.locked ? '（电脑锁屏了），解锁后自动恢复' : '，重新采集'}`);
    if (!state.locked) restartVideo(viewerId, p);
    return;
  }
  log(p.screen ? `「${title}」没有了（显示器拔掉或关了）` : `窗口「${title}」已关闭`);
  send({ type: 'window-closed', to: viewerId });
}

function restartVideo(viewerId, p) {
  if (!p.videoLost) return;
  p.videoLost = false;
  startCapture(viewerId, p.screen ? { screen: p.screen } : { hwnd: p.hwnd });
}

function closePeer(viewerId, replacing = false) {
  // startCapture 重建同一控制端的连接时保留本次选择，其他断开连待匹配的打开请求一起清除。
  if (!replacing) {
    composerIntents.delete(viewerId);
    selections.delete(viewerId);
  }
  const p = peers.get(viewerId);
  if (!p) return;
  cancelCodexDraft(viewerId);
  peers.delete(viewerId);
  stopStreamLog(viewerId, p);
  dropImage(p);
  dropFile(viewerId, p);
  dropGet(viewerId, p);
  pendingIce.delete(viewerId);
  bridge.release(viewerId);
  if (p.screen) bridge.screenView(viewerId, false);
  RcCodexView.stop(p.stream);
  try {
    p.pc.close();
  } catch {
    /* ignore */
  }
  renderViewers();
}

// ---------------------------------------------------------------- 锁定与解锁（协议文档 4.6）

function lockMessage() {
  const msg = { t: 'lock', locked: lockState.locked, unlock: lockState.unlock };
  if (lockState.untrusted) msg.untrusted = true; // 只在是 true 时带，旧控制端不认这个字段
  // 有记下的解锁密码（docs/06"记住解锁密码"）：手机点"解锁"时先用它，不弹输入框
  if (lockState.saved && lockState.unlock) msg.saved = true;
  return msg;
}

// 主进程要和服务器存、取、删记下的解锁密码的密文
bridge.onSecretSend((msg) => send({ type: 'unlock-secret', ...msg }));

bridge.getLockState().then((s) => {
  if (s) lockState = s;
  broadcastHostState();
  // "从手机解锁"那一栏要看服务在不在，拿到锁屏状态以后再显示，免得刚打开时闪一下"没装"
  refreshUnlockService();
});

bridge.onLockState((s) => {
  const wasLocked = lockState.locked;
  const wasUntrusted = lockState.untrusted;
  const wasDetached = !!lockState.detached;
  lockState = s;
  if (s.locked || s.detached) clearComposers();
  if (s.untrusted && !wasUntrusted) log('解锁服务要重新安装：管道那头的服务核实不过（多半是旧版），手机上解不了锁。在上面"从手机解锁"那一栏点"重新安装"');
  if (s.detached !== wasDetached || s.locked !== wasLocked) {
    if (s.detached) {
      log('远程桌面已断开，没有画面' + (s.unlock ? '（可以从控制端接回电脑的显示器）' : s.untrusted ? '（解锁服务要重新安装）' : '（解锁服务不能接回）'));
    } else {
      const how = s.unlock ? '（可以从控制端解锁）' : s.untrusted ? '（解锁服务要重新安装）' : '（没装解锁服务）';
      log(s.locked ? '电脑已锁屏' + how : '电脑已解锁');
    }
  }
  const msg = lockMessage();
  for (const p of peers.values()) sendToViewer(p, msg);
  broadcastHostState();
  // 远程桌面断开期间的画面不一定会报"停了"（可能只是不再更新），分辨率也换了：接回后一律重新采集
  if (wasDetached && !s.detached) {
    for (const p of peers.values()) p.videoLost = true;
  }
  // 解锁了：锁屏期间停掉的画面重新采集
  if (wasLocked && !s.locked) {
    for (const [id, p] of peers) restartVideo(id, p);
  }
  refreshUnlockService();
});

// ---------------------------------------------------------------- 安装、更新解锁服务（docs/06）

/** 主进程给的 { source, installing, input }，source 见 unlockinstall.js 的 sourceState，input 见 inputState，还没问到时为 null */
let unlockService = null;
let newVersionLogged = false;

/** 那一栏显示什么：[状态, 鼠标停留时的说明, 按钮上的字] */
function unlockServiceView() {
  const s = unlockService;
  if (s.installing) return ['正在安装…', '请在弹出的确认框里允许管理员权限；出错时 PowerShell 窗口会停着，看完原因按回车关掉', '安装中…'];
  if (lockState.untrusted) return ['要重新安装', '电脑上的解锁服务没通过核实（多半是旧版），手机上解不了锁', '重新安装'];
  if (lockState.unlock) {
    if (s.source === 'outdated') return ['有新版本', '被控端带了新版的解锁服务，更新后才用得上', '更新'];
    return ['已装好', '电脑锁屏时可以从手机输入 Windows 密码或 PIN 解锁', '重新安装'];
  }
  if (s.source === 'missing') return ['没装', '装好后电脑锁屏时可以从手机输入 Windows 密码或 PIN 解锁', '安装'];
  return ['没有响应', '解锁服务好像装过，但没在运行，重新安装试试', '重新安装'];
}

function renderUnlockService() {
  const card = $('unlockCard');
  // 被控端里没有自带的安装文件（不该出现），就不显示这一栏
  card.hidden = !unlockService || unlockService.source === 'no-bundle';
  if (card.hidden) {
    renderElevatedInput();
    return;
  }
  const [status, hint, action] = unlockServiceView();
  $('unlockStatus').textContent = status;
  $('unlockInfo').title = hint;
  $('installUnlock').textContent = action;
  $('installUnlock').disabled = unlockService.installing;
  renderElevatedInput();
}

/**
 * "操作管理员窗口"那一栏（docs/06"替被控端操作管理员窗口"）：手机看电脑桌面时能不能操作任务管理器、安装程序这类
 * 以管理员身份运行的窗口。要装着解锁服务；开关在只有管理员能改的地方，开、关都要过管理员确认
 */
function elevatedInputOn() {
  const input = unlockService && unlockService.input;
  return !!input && input.supported && input.enabled;
}

function renderElevatedInput() {
  const card = $('elevatedCard');
  card.hidden = $('unlockCard').hidden;
  if (card.hidden) return;
  const on = elevatedInputOn();
  $('elevatedStatus').textContent = unlockService.installing ? '请稍候…' : on ? '已打开' : '没打开';
  $('elevatedInfo').title = on
    ? '手机看电脑桌面时可以操作任务管理器、安装程序这类以管理员身份运行的窗口'
    : '没打开时，手机操作不了以管理员身份运行的窗口（比如任务管理器）；它在最前面时，点别的窗口会把它最小化。打开要管理员确认';
  $('toggleElevated').textContent = on ? '关闭' : '打开';
  $('toggleElevated').disabled = unlockService.installing;
}

const ELEVATED_INPUT_RESULT = {
  declined: '',
  canceled: '没有改"操作管理员窗口"：没能以管理员身份运行（多半是在确认框里点了"否"）',
  'not-applied': '安装脚本说好了，但"操作管理员窗口"的开关没有变，原因见弹出的窗口或被控端日志 host.log',
  untrusted: '解锁服务更新了，但没通过核实，原因见被控端日志 host.log',
  'no-response': '解锁服务更新了，但没有回应，看看 C:\\ProgramData\\RemoteClaude\\unlock.log',
  busy: '正在安装解锁服务，等它结束再试',
  'no-bundle': '被控端里缺少解锁服务的安装文件，没法打开',
};

$('toggleElevated').addEventListener('click', async () => {
  if (!unlockService || unlockService.installing) return;
  const on = !elevatedInputOn();
  unlockService = { ...unlockService, installing: true };
  renderUnlockService();
  try {
    const r = await bridge.setElevatedInput(on);
    if (!r) return;
    if (r.result === 'ok') {
      log(on ? '已打开：手机看电脑桌面时可以操作以管理员身份运行的窗口' : '已关闭：手机不能操作以管理员身份运行的窗口');
      newVersionLogged = false;
    } else if (ELEVATED_INPUT_RESULT[r.result] !== undefined) {
      if (ELEVATED_INPUT_RESULT[r.result]) log(ELEVATED_INPUT_RESULT[r.result]);
    } else {
      log(r.exitCode === undefined ? '启动不了解锁服务的安装脚本，原因见被控端日志 host.log' : `没有改成（安装脚本退出码 ${r.exitCode}），原因见弹出的窗口`);
    }
  } finally {
    await refreshUnlockService();
  }
});

/**
 * "系统弹窗提醒"那一栏（docs/09 第 11 节）：电脑上别的程序弹的确认框（防火墙的"是否允许访问网络"、消息框、
 * "是否运行此文件"……）提醒到手机，能按的在手机上直接选。只有 Windows 版有；开关记在电脑上，随时能关
 */
let popupNotice = null;

function renderPopupNotice() {
  const card = $('popupCard');
  card.hidden = !popupNotice || !popupNotice.supported;
  if (card.hidden) return;
  $('popupStatus').textContent = popupNotice.on ? '已打开' : '没打开';
  $('popupInfo').title = popupNotice.on
    ? '电脑上弹出确认框（防火墙、是否运行此文件、报错框……）几秒没人点，就提醒到手机，能按的可以在手机上直接选。带输入框、密码框的只提醒'
    : '没打开时，电脑上弹出的确认框不会提醒到手机，要在手机上看电脑桌面才看得到';
  $('togglePopup').textContent = popupNotice.on ? '关闭' : '打开';
}

async function refreshPopupNotice() {
  const s = await bridge.getPopupNotice();
  if (!s) return;
  popupNotice = s;
  renderPopupNotice();
}

$('togglePopup').addEventListener('click', async () => {
  if (!popupNotice) return;
  const s = await bridge.setPopupNotice(!popupNotice.on);
  if (!s) return;
  popupNotice = s;
  renderPopupNotice();
  log(s.on ? '已打开：电脑上的弹窗会提醒到手机，能按的可以在手机上直接选' : '已关闭：电脑上的弹窗不再提醒到手机');
});

refreshPopupNotice();

async function refreshUnlockService() {
  const s = await bridge.getUnlockService();
  if (!s) return;
  unlockService = s;
  if (s.source === 'outdated' && lockState.unlock && !newVersionLogged) {
    newVersionLogged = true;
    log('被控端带了新版的解锁服务，在上面"从手机解锁"那一栏点"更新"');
  }
  renderUnlockService();
}

const UNLOCK_INSTALL_RESULT = {
  ok: '解锁服务装好了，电脑锁屏时可以从手机解锁',
  canceled: '没有安装解锁服务：没能以管理员身份运行（多半是在确认框里点了"否"）',
  untrusted: '安装脚本说装好了，但解锁服务没通过核实，原因见被控端日志 host.log',
  'no-response': '安装脚本说装好了，但解锁服务没有回应，看看 C:\\ProgramData\\RemoteClaude\\unlock.log',
  busy: '已经在安装解锁服务了',
  'no-bundle': '被控端里缺少解锁服务的安装文件，没法安装',
};

function unlockInstallMessage(r) {
  if (UNLOCK_INSTALL_RESULT[r.result]) return UNLOCK_INSTALL_RESULT[r.result];
  // 'failed'：有退出码是脚本自己报错，窗口里写着原因；没有是连 PowerShell 都没启动起来
  if (r.exitCode === undefined) return '启动不了解锁服务的安装脚本，原因见被控端日志 host.log';
  return `解锁服务没装好（安装脚本退出码 ${r.exitCode}），原因见弹出的窗口`;
}

$('installUnlock').addEventListener('click', async () => {
  if (!unlockService || unlockService.installing) return;
  unlockService = { ...unlockService, installing: true };
  renderUnlockService();
  log('正在安装解锁服务，请在弹出的窗口里确认管理员权限');
  try {
    const r = await bridge.installUnlockService();
    if (r) {
      log(unlockInstallMessage(r));
      if (r.result === 'ok') newVersionLogged = false;
    }
  } finally {
    await refreshUnlockService();
  }
});

// ---------------------------------------------------------------- 手机审批插件（docs/09 第 8 节）

/** 主进程给的插件状态（pluginauto.js 的 state），还没问到时为 null */
let claudePlugin = null;
/** 点了按钮、还在等主进程装完：这期间切回窗口问到的状态作废（可能是点按钮之前问的，会把按钮又变成能点） */
let pluginBusy = false;
/** 日志里已经提醒过的状态，免得每次切回窗口都说一遍 */
let pluginNoticeLogged = '';

const PLUGIN_NOTICE = {
  missing: '这台电脑没装手机审批插件，Claude 要审批或提问时手机收不到。在上面"手机审批插件"那一栏点"安装"',
  disabled: '手机审批插件在 Claude Code 里被停用了，手机收不到审批。在上面"手机审批插件"那一栏点"启用"',
  outdated: '被控端带了新版的手机审批插件，在上面"手机审批插件"那一栏点"更新"',
  damaged: '手机审批插件的文件不全（拷出来的那份没了或者不对），在上面"手机审批插件"那一栏点"修复"',
  'no-node': '电脑上没有 Node.js，手机审批插件的钩子跑不起来：先到 https://nodejs.org 装 LTS 版，再重启 Claude 桌面端',
  'no-cli': '找不到 Claude Code 命令行，没法装手机审批插件：装好 Claude 桌面端、在里面开过一次 Claude Code 会话后再试',
};

/** 那一栏显示什么：{ status, hint（鼠标停留时的说明）, action（按钮上的字，空串是不显示按钮）, enabled（按钮能不能点） } */
function claudePluginView() {
  const s = claudePlugin;
  if (s.installing) return { status: '正在安装…', hint: '正在用 Claude Code 命令行安装，要十几秒到一分钟', action: '安装中…', enabled: false };
  const later = '插件只对新开的 Claude 会话生效，已经开着的会话不受影响';
  switch (s.state) {
    case 'no-node':
      return {
        status: s.installed ? `已装 ${s.installed}，但没有 Node.js` : '要先装 Node.js',
        hint: '插件的钩子用 Node.js 运行，没有它手机收不到审批。先到 https://nodejs.org 装 LTS 版，再重启 Claude 桌面端',
        action: '安装',
        enabled: false,
      };
    case 'no-cli':
      return {
        status: '找不到 Claude Code',
        hint: '没有 claude 命令，也没找到 Claude 桌面端自带的 Claude Code。装好 Claude 桌面端、在里面开过一次 Claude Code 会话后再试',
        action: '安装',
        enabled: false,
      };
    case 'missing':
      return { status: '没装', hint: `装好后 Claude Code 要审批或提问时推到手机上作答。${later}`, action: '安装', enabled: true };
    case 'disabled':
      return { status: `已装 ${s.installed}，但停用了`, hint: `插件在 Claude Code 里被停用了，手机收不到审批。${later}`, action: '启用', enabled: true };
    case 'outdated':
      return { status: `有新版本 ${s.available}`, hint: `现在装的是 ${s.installed}。${later}`, action: '更新', enabled: true };
    case 'damaged':
      return {
        status: '插件文件不全',
        hint: '拷到 %LOCALAPPDATA%\\RemoteClaude\\claude-plugin 的插件没了或者不对（比如这个目录被清过），点"修复"重新拷一份',
        action: '修复',
        enabled: true,
      };
    case 'current':
      return { status: `已装好 ${s.installed}`, hint: `Claude Code 要审批或提问时会推到手机。${later}`, action: '', enabled: false };
    default:
      return { status: '看不出装没装', hint: '读 Claude Code 的插件记录出错了，原因见被控端日志 host.log', action: '安装', enabled: true };
  }
}

function renderClaudePlugin() {
  const card = $('pluginCard');
  // 被控端里没有自带的插件（不该出现），就不显示这一栏
  card.hidden = !claudePlugin || claudePlugin.state === 'no-bundle';
  if (card.hidden) return;
  const v = claudePluginView();
  let { status, hint } = v;
  // 插件市场指向别处（比如开发机上指向仓库目录）：安装、更新都从那里拿，不改这个设置
  if (claudePlugin.from && !claudePlugin.installing) {
    status += ' · 从别处装的';
    hint +=
      `\n插件市场 remoteclaude-local 指向 ${claudePlugin.from}，不是被控端带的那份（${claudePlugin.bundled}），安装、更新都从那里拿。` +
      '要改用被控端带的，先在命令行运行 claude plugin marketplace remove remoteclaude-local（会卸掉插件），再点"安装"';
  }
  // 多账号启动器打开的 Claude 用的不是默认的 ~\.claude：说明看的、装的是哪个目录
  if (claudePlugin.configDir) hint += `\nClaude 用的配置目录是 ${claudePlugin.configDir}`;
  $('pluginStatus').textContent = status;
  $('pluginInfo').title = hint;
  $('installPlugin').hidden = !v.action;
  $('installPlugin').textContent = v.action;
  $('installPlugin').disabled = !v.enabled;
}

async function refreshClaudePlugin() {
  const s = await bridge.getClaudePlugin();
  if (!s || pluginBusy) return;
  claudePlugin = s;
  if (!s.installing && s.state !== pluginNoticeLogged) {
    pluginNoticeLogged = s.state;
    if (PLUGIN_NOTICE[s.state]) log(PLUGIN_NOTICE[s.state]);
  }
  renderClaudePlugin();
}

$('installPlugin').addEventListener('click', async () => {
  if (!claudePlugin || claudePlugin.installing || pluginBusy) return;
  pluginBusy = true;
  claudePlugin = { ...claudePlugin, installing: true };
  renderClaudePlugin();
  log('正在安装手机审批插件');
  try {
    const r = await bridge.installClaudePlugin();
    if (r) log(r.message);
  } finally {
    pluginBusy = false;
    await refreshClaudePlugin();
  }
});

// 打开时问一次；切回窗口时再问（比如刚装好 Node.js、在命令行里改过插件）
refreshClaudePlugin();
window.addEventListener('focus', refreshClaudePlugin);

// ---------------------------------------------------------------- macOS 的系统权限（docs/12 第 2 节）

/** 主进程给的 { screen, accessibility }；Windows 上是 null，不显示这一栏 */
let permState = null;

function permMissing() {
  if (!permState) return [];
  const out = [];
  if (permState.screen !== 'granted') out.push('screen');
  if (!permState.accessibility) out.push('accessibility');
  return out;
}

const PERM_NAME = { screen: '屏幕录制', accessibility: '辅助功能' };

function renderPermissions() {
  const card = $('permCard');
  card.hidden = !permState;
  if (!permState) return;
  const missing = permMissing();
  $('permStatus').textContent = missing.length ? `缺${missing.map((w) => PERM_NAME[w]).join('、')}` : '已授权';
  $('permInfo').title = missing.length
    ? '在"系统设置 > 隐私与安全性"里打开 RemoteClaude 被控端的"屏幕录制"（看画面）和"辅助功能"（远程点击、打字）。授权屏幕录制后要重新打开被控端'
    : '屏幕录制、辅助功能都已授权';
  $('permRequest').hidden = !missing.length;
  $('permRequest').textContent = missing.length ? `去授权${PERM_NAME[missing[0]]}` : '';
}

let permLogged = '';
async function refreshPermissions() {
  permState = await bridge.getPermissions();
  renderPermissions();
  const missing = permMissing().join(',');
  if (permState && missing !== permLogged) {
    permLogged = missing;
    if (missing) log(`系统权限还缺：${permMissing().map((w) => PERM_NAME[w]).join('、')}。点上面"系统权限"那一栏的按钮去授权`);
  }
}

$('permRequest').addEventListener('click', async () => {
  const which = permMissing()[0];
  if (!which) return;
  permState = await bridge.requestPermission(which);
  renderPermissions();
  if (which === 'screen') log('授权屏幕录制以后，要退出被控端（托盘菜单"退出"）再打开才生效');
});

refreshPermissions();
window.addEventListener('focus', refreshPermissions);
// 在系统设置里打开开关时被控端窗口不在前台，定时再看一下
setInterval(() => {
  if (permState && permMissing().length) refreshPermissions();
}, 3000);

// ---------------------------------------------------------------- 第一次运行时自动安装（host/firstsetup.js）

// 主进程自动装解锁服务（这台电脑第一次运行被控端时）和手机审批插件（每次启动都查），这里显示进度和结果，和点按钮装的一样
bridge.onFirstSetup(async (ev) => {
  if (!ev) return;
  if (ev.what === 'unlock') {
    if (ev.phase === 'start') {
      unlockService = { ...(unlockService || { source: 'missing' }), installing: true };
      renderUnlockService();
      log('第一次运行，自动安装解锁服务（电脑锁屏时从手机解锁要用）：请在弹出的确认框里允许管理员权限，不想装就点"否"');
    } else if (ev.phase === 'done' && ev.result) {
      const r = ev.result;
      log(unlockInstallMessage(r) + (r.result === 'canceled' ? '。以后要装，在上面"从手机解锁"那一栏点"安装"' : ''));
      if (r.result === 'ok') newVersionLogged = false;
      await refreshUnlockService();
    }
  } else if (ev.what === 'plugin') {
    if (ev.phase === 'start') {
      pluginBusy = true;
      claudePlugin = { ...(claudePlugin || {}), installing: true };
      renderClaudePlugin();
      log('自动安装手机审批插件');
    } else if (ev.phase === 'done') {
      pluginBusy = false;
      if (ev.result && ev.result.message) log(ev.result.message);
      await refreshClaudePlugin();
    }
  }
});

// ---------------------------------------------------------------- 剪贴板回传（协议文档 4.9）

// 主进程发现电脑上新复制了文字，整理成 clip 消息交过来，这里发给每个连着数据通道的控制端。
// 内容不写进页面日志
bridge.onClipboard((msgs) => {
  if (!Array.isArray(msgs)) return;
  for (const p of peers.values()) {
    for (const m of msgs) sendToViewer(p, m);
  }
});

// ---------------------------------------------------------------- 窗口平铺（协议文档 4.7）

function tileMessage() {
  return { t: 'tile-state', available: tileState.available, paused: tileState.paused };
}

bridge.getTileState().then((s) => {
  if (s) tileState = s;
  renderHideMain();
  broadcastHostState();
});

bridge.onTileState((s) => {
  tileState = s;
  renderHideMain();
  const msg = tileMessage();
  for (const p of peers.values()) sendToViewer(p, msg);
  broadcastHostState();
});

/**
 * "自动隐藏主窗口"那一栏：自动平铺排好新开的会话窗口以后，要不要把 Claude 主窗口收到托盘。
 * 平铺没在运行（Mac 版没有、旧的平铺插件占着）时不显示
 */
function renderHideMain() {
  $('hideMainCard').hidden = !tileState.available;
  $('hideMainStatus').textContent = tileState.hideMain ? '已打开' : '没打开';
  $('hideMainInfo').title = tileState.hideMain
    ? '每次新开会话窗口、自动排好以后，把 Claude 主窗口收到托盘；要用它时点托盘里的 Claude 图标。Claude 设置里关掉了托盘图标时不会收'
    : '排布窗口时不动 Claude 主窗口';
  $('toggleHideMain').textContent = tileState.hideMain ? '关闭' : '打开';
}

$('toggleHideMain').addEventListener('click', async () => {
  const s = await bridge.setHideMain(!tileState.hideMain);
  if (!s) return;
  tileState = { available: s.available, paused: s.paused, hideMain: s.hideMain };
  renderHideMain();
  if (!s.ok) log('"自动隐藏主窗口"没改成，多半是平铺配置文件里有写错的地方，原因见被控端日志 host.log');
  else log(s.hideMain ? '已打开：新开会话窗口、排好以后，把 Claude 主窗口收到托盘' : '已关闭：排布窗口时不再收起 Claude 主窗口');
});

const TILE_OPS = RcHostCmd.TILE_OPS;

function tile(viewerId, ev) {
  if (!Object.prototype.hasOwnProperty.call(TILE_OPS, ev.op)) return;
  log(`控制端 ${viewerId} 要求${TILE_OPS[ev.op]}`);
  bridge.tile(ev.op);
}

// ---------------------------------------------------------------- 电脑状态、不连画面的命令（协议文档 2.9）
//
// 上面两节的锁屏、平铺状态只发给正在看画面的控制端（数据通道）。这里再经信令通道推给账号下所有连着的控制端，
// 它们停在会话列表时也知道电脑锁没锁、平铺开没开；命令 host-cmd 的处理在 hostcmd.js。

/** 解锁密码用的公钥（主进程每次启动生成），还没生成好时为 null */
let hostKey = null;

function sendHostState(viewerId) {
  send(RcHostCmd.stateMessage(viewerId, lockState, tileState, hostKey, privacyOn));
}

function broadcastHostState() {
  for (const id of viewers) sendHostState(id);
}

/** 隐私屏记下的开关是开是关（docs/11 第 4.4 节，0.9.33 起不再是黑幕此刻在不在），放进 host-state 推给控制端 */
let privacyOn = false;
bridge.getPrivacyState().then((on) => {
  privacyOn = !!on;
  broadcastHostState();
});
bridge.onPrivacyState((on) => {
  privacyOn = !!on;
  broadcastHostState();
});

bridge.getHostKey().then((k) => {
  if (!k) return;
  hostKey = k;
  broadcastHostState();
});

bridge.onHostKey((k) => {
  hostKey = k;
  broadcastHostState();
});

// ---------------------------------------------------------------- 手机审批（协议文档 2.7，说明见 docs/09）

/** 账号下连着的控制端（不只是在看画面的），审批要推给它们 */
const viewers = new Set();
let approvalList = [];

function sendApprovals(viewerId) {
  send({ type: 'approvals', to: viewerId, list: approvalList });
}

bridge.getApprovals().then((list) => {
  approvalList = Array.isArray(list) ? list : [];
  for (const id of viewers) sendApprovals(id);
});

bridge.onApprovals((list) => {
  const added = list.filter((x) => !approvalList.some((y) => y.id === x.id));
  approvalList = list;
  for (const x of added) log(`新的${x.kind === 'ask' ? '提问' : '审批'}：「${x.title}」${x.kind === 'ask' ? '' : x.tool}`);
  for (const id of viewers) sendApprovals(id);
});

async function answerApproval(msg) {
  const id = typeof msg.id === 'string' ? msg.id : '';
  const req = typeof msg.req === 'string' ? msg.req.slice(0, 40) : '';
  const r = (await bridge.answerApproval(id, { choice: msg.choice, text: msg.text, answers: msg.answers })) || { ok: false, code: 'failed' };
  if (!r.ok) log(`控制端 ${msg.from} 的审批答案没生效: ${r.code}`);
  send({ type: 'approval-result', to: msg.from, id, req, ok: !!r.ok, code: r.code || '',
    ...(r.notSent === true ? { notSent: true } : {}) });
}

// ---------------------------------------------------------------- 被控端升级（协议文档 2.6）

/** 问过升级状态的控制端；状态有变化时推给它们 */
const updateWatchers = new Set();

function updateMessage(to, s) {
  return { type: 'host-update-state', to, version: s.version, status: s.status, newVersion: s.newVersion, percent: s.percent };
}

async function hostUpdate(msg) {
  const op = ['status', 'check', 'install'].includes(msg.op) ? msg.op : 'status';
  if (op !== 'status') log(`控制端 ${msg.from} 要${op === 'install' ? '马上升级被控端' : '检查被控端更新'}`);
  const s = op === 'status' ? await bridge.getUpdateState() : await bridge.update(op);
  if (!s) return;
  updateWatchers.add(msg.from);
  send(updateMessage(msg.from, s));
}

bridge.onUpdateState((s) => {
  for (const id of updateWatchers) send(updateMessage(id, s));
});

// ---------------------------------------------------------------- 打开、新建 Claude 会话（协议文档 2.5）

/** 控制端要打开一个会话或新建一个：在电脑上把它开成单独窗口，回 session-opened，控制端再 select 这个窗口 */
async function openSession(msg) {
  cancelComposer(msg.from);
  const req = typeof msg.req === 'string' ? msg.req.slice(0, 40) : '';
  const isNew = msg.type === 'new-session';
  log(`控制端 ${msg.from} 要${isNew ? '新建' : '打开'}会话`);
  const id = isNew ? msg.env : msg.session;
  const intent = {};
  if (typeof id === 'string' && id.startsWith('codex:') && !lockState.locked && !lockState.detached) composerIntents.set(msg.from, intent);
  let r;
  try {
    r = isNew ? await bridge.newSession(id) : await bridge.openSession(id);
  } finally {
    if (composerIntents.get(msg.from) === intent) {
      if (r?.ok && r.hwnd) Object.assign(intent, { opened: r.hwnd, codexSession: r.codexSession, codexDraft: r.codexDraft,
        until: performance.now() + COMPOSER_INTENT_MS, followUntil: performance.now() + FOLLOW_INTENT_MS });
      else composerIntents.delete(msg.from);
    }
  }
  if (r && r.ok) {
    log(`会话窗口「${r.title}」${isNew ? '已新建' : r.created ? '已打开' : '本来就开着'}`);
    send({
      type: 'session-opened',
      ...(r.codexSession ? { codexSession: r.codexSession } : {}),
      to: msg.from,
      req,
      hwnd: r.hwnd,
      title: r.title,
      created: isNew || !!r.created,
      envOk: isNew ? !!r.envOk : true,
    });
  } else {
    const code = (r && r.code) || 'failed';
    log(`${isNew ? '新建' : '打开'}会话失败: ${code}`);
    send({ type: 'session-failed', to: msg.from, req, code });
  }
}

/** 已经因为"控制端关了窗口"通知过 window-closed 的画面，采集随后停了也不再通知一次 */
const reportedClosed = new WeakSet();

/**
 * 控制端要关掉一个会话窗口（协议文档 2.8）：回 close-window-result，成功时再给它新的窗口列表。
 * 别的控制端正在看这个窗口的，通知它们 window-closed：Claude 只是把窗口藏起来，采集不一定会自己停。
 */
async function closeWindow(msg) {
  const req = typeof msg.req === 'string' ? msg.req.slice(0, 40) : '';
  const hwnd = Number(msg.hwnd);
  const title = typeof msg.title === 'string' ? msg.title : null;
  log(`控制端 ${msg.from} 要关闭窗口「${title || hwnd}」`);
  const r = (await bridge.closeWindow(hwnd, title)) || { ok: false, code: 'failed' };
  if (r.ok) {
    log(`窗口「${r.title}」已关闭`);
    for (const [id, p] of peers) {
      if (id === msg.from || p.screen || p.hwnd !== hwnd) continue;
      if (p.stream) reportedClosed.add(p.stream);
      send({ type: 'window-closed', to: id });
    }
  } else {
    log(`关闭窗口没有成功: ${r.code}`);
  }
  const reply = { type: 'close-window-result', to: msg.from, req, hwnd, ok: !!r.ok };
  if (!r.ok) reply.code = r.code || 'failed';
  send(reply);
  // 关掉了、本来就没了、句柄换了别的会话：列表都变了，直接给新的
  if (r.ok || r.code === 'gone' || r.code === 'changed') send({ type: 'windows', to: msg.from, list: await bridge.listWindows() });
}

function lockNow(viewerId) {
  log(`控制端 ${viewerId} 锁定了电脑`);
  bridge.lockNow();
}

function unlock(viewerId, peer, ev) {
  const id = typeof ev.id === 'string' && IMAGE_ID.test(ev.id) ? ev.id : null;
  const password = typeof ev.p === 'string' ? ev.p : '';
  ev.p = null; // 密码只交给主进程，不留在这里
  if (!id) return;
  // saved：用记下的密码（docs/06"记住解锁密码"），不带密码
  if (!password && ev.saved !== true) return sendToViewer(peer, { t: 'unlock-result', id, ok: false, code: 'failed' });
  log(`控制端 ${viewerId} 请求${password ? '' : '用记下的密码'}解锁`);
  // privacy：旧版 App 带的设置"解锁时打开隐私屏"（新 App 不带，隐私屏按电脑上记下的开关）；save：解开以后记不记住这次的密码。主进程只认 true、false
  const done = password ? bridge.unlock(password, ev.privacy, ev.save) : bridge.unlockSaved(ev.privacy);
  done.then((code) => {
    log(code ? `解锁没有成功: ${code}` : '已从控制端解锁');
    sendToViewer(peer, code ? { t: 'unlock-result', id, ok: false, code } : { t: 'unlock-result', id, ok: true });
  });
}

// 主进程拒绝了某次输入（窗口切不到前台、被挡住、已关闭），告诉对应的控制端
bridge.onInputError((viewerId, code) => {
  const p = peers.get(viewerId);
  if (p && p.dc && p.dc.readyState === 'open') p.dc.send(JSON.stringify({ t: 'err', code }));
});

// ---------------------------------------------------------------- 登录与界面切换

function showCodex() {
  const hooks = cfg.codexHooks;
  $('codexStatus').textContent = cfg.codexDesktop ? '已打开' : '未打开';
  $('toggleCodex').textContent = cfg.codexDesktop ? '关闭' : '打开';
  $('codexHookCard').hidden = !cfg.codexDesktop;
  $('codexFocusCard').hidden = !cfg.codexDesktop || cfg.platform !== 'win32';
  $('codexFocusStatus').textContent = cfg.codexFocus ? '已打开' : '未打开';
  $('toggleCodexFocus').textContent = cfg.codexFocus ? '关闭' : '打开';
  $('codexReminderCard').hidden = !cfg.codexDesktop;
  $('codexReminderStatus').textContent = cfg.codexReminders ? '已打开' : '未打开';
  $('toggleCodexReminders').textContent = cfg.codexReminders ? '关闭' : '打开';
  $('codexHookStatus').textContent = hooks.current ? '已配置' : hooks.installed ? '需更新' : '未配置';
  $('toggleCodexHooks').textContent = hooks.current ? '移除' : hooks.installed ? '更新' : '安装';
  $('codexHint').textContent = hooks.error || (hooks.current
    ? '请在 Codex 设置的 Hooks 中审查并信任这两项，再新开聊天。'
    : '将请求参数和提问转发到手机。需要 Node.js，安装会合并用户 hooks.json。');
}

async function setCodex(setting, on) {
  const buttons = ['toggleCodex', 'toggleCodexHooks', 'toggleCodexFocus', 'toggleCodexReminders'].map((id) => $(id));
  buttons.forEach((button) => { button.disabled = true; });
  $('codexError').hidden = true;
  try {
    const r = await bridge.setCodex(setting, on);
    if (!r || r.error) throw new Error(r?.error || '操作失败');
    Object.assign(cfg, r);
    showServer();
    if (!cfg.codexDesktop) {
      for (const [id, peer] of peers) {
        if (!peer.codex && !peer.switchingCodex) continue;
        send({ type: 'window-closed', to: id });
        closePeer(id);
      }
    }
    if (setting === 'focus' || setting === 'reminders') return;
    log(setting === 'desktop' ? (on ? 'Codex 已打开，请在手机上刷新会话列表' : '已关闭 Codex 远控和审批转发')
      : (on ? '已配置 Codex 钩子，请在 Codex 中审查并信任' : '已移除 Codex 钩子'));
  } catch (err) {
    $('codexError').textContent = err.message;
    $('codexError').hidden = false;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}
$('toggleCodex').addEventListener('click', () => setCodex('desktop', !cfg.codexDesktop));
$('toggleCodexFocus').addEventListener('click', () => setCodex('focus', !cfg.codexFocus));
$('toggleCodexReminders').addEventListener('click', () => setCodex('reminders', !cfg.codexReminders));
$('toggleCodexHooks').addEventListener('click', () => setCodex('hooks', !cfg.codexHooks.current));

const SERVER_HINT = $('serverHint').textContent;

/** 页面上显示的服务器地址跟着主进程的设置走（启动时、换了服务器后） */
function showServer() {
  showCodex();
  $('server').textContent = `${cfg.serverDisplay || '未设置服务器'} · 可远控进程: ${cfg.targets.join(', ')}${cfg.codexDesktop ? ', Codex' : ''}`;
  $('serverName').textContent = cfg.serverDisplay || '未设置';
  $('serverInput').value = cfg.serverInput || '';
  const missing = !cfg.server;
  $('serverHint').textContent = missing ? `还没有设置服务器地址。${SERVER_HINT}` : SERVER_HINT;
  $('serverHint').classList.toggle('warn', missing);
}

function showLogin(message) {
  disconnect();
  setStatus('off', cfg && cfg.server ? '未登录，请在窗口里登录' : '未设置服务器，请在窗口里填写服务器地址');
  $('mainView').hidden = true;
  $('loginView').hidden = false;
  $('loginError').hidden = !message;
  $('loginError').textContent = message || '';
  $('password').value = '';
  (cfg && cfg.server ? $('email') : $('serverInput')).focus();
}

function showMain(acct) {
  $('loginView').hidden = true;
  $('mainView').hidden = false;
  $('serverForm').hidden = true;
  $('accountEmail').textContent = acct.email || '';
  $('deviceName').textContent = acct.deviceName || '';
  $('reconnect').hidden = true;
  renderViewers();
  stopped = false;
  backoff = 1000;
  connect();
}

/**
 * 把填的地址交给主进程（它负责整理、检查、写进配置文件，换了服务器时退出旧服务器上的登录）。
 * 返回 { server, changed } 或 { error }；换成功后刷新页面上用到的配置
 */
async function applyServer(input) {
  const res = (await bridge.setServer(input)) || { error: '参数不对' };
  if (res.error) return res;
  cfg = await bridge.getConfig();
  showServer();
  if (res.changed) log(`服务器地址改为 ${res.server}`);
  return res;
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('loginBtn');
  btn.disabled = true;
  btn.textContent = '正在登录…';
  $('loginError').hidden = true;
  try {
    const srv = await applyServer($('serverInput').value);
    if (srv.error) {
      $('loginError').textContent = srv.error;
      $('loginError').hidden = false;
      $('serverInput').focus();
      return;
    }
    const res = await bridge.login($('email').value, $('password').value);
    if (res && res.error) {
      $('loginError').textContent = res.error;
      $('loginError').hidden = false;
      return;
    }
    log(`已登录 ${res.email}`);
    showMain(await bridge.getAccount());
  } finally {
    btn.disabled = false;
    btn.textContent = '登录';
  }
});

/** 注册和找回密码在服务器的网页上，先按地址框里填的服务器设置好再打开 */
async function openAccountPage(which) {
  $('loginError').hidden = true;
  const srv = await applyServer($('serverInput').value);
  if (srv.error) {
    $('loginError').textContent = srv.error;
    $('loginError').hidden = false;
    $('serverInput').focus();
    return;
  }
  bridge.openAccountPage(which);
}

$('toRegister').addEventListener('click', (e) => {
  e.preventDefault();
  openAccountPage('register');
});
$('toForgot').addEventListener('click', (e) => {
  e.preventDefault();
  openAccountPage('forgot');
});

// ---------------------------------------------------------------- 更换服务器（登录后）

function openServerForm() {
  if ($('mainView').hidden) {
    // 还没登录：登录页上就有地址框
    $('serverInput').focus();
    $('serverInput').select();
    return;
  }
  $('serverForm').hidden = false;
  $('serverError').hidden = true;
  $('newServer').value = cfg.serverDisplay || '';
  $('newServer').focus();
  $('newServer').select();
}

$('changeServer').addEventListener('click', openServerForm);
$('cancelServer').addEventListener('click', () => {
  $('serverForm').hidden = true;
});
bridge.onEditServer(openServerForm);

$('serverForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('serverForm').querySelector('button[type="submit"]');
  btn.disabled = true;
  $('serverError').hidden = true;
  // 先断开旧服务器，免得主进程作废旧令牌时页面又收到"登录已失效"去重连
  const wasRunning = !stopped;
  disconnect();
  try {
    const res = await applyServer($('newServer').value);
    if (res.error || !res.changed) {
      if (wasRunning) {
        stopped = false;
        backoff = 1000;
        connect();
      }
      if (res.error) {
        $('serverError').textContent = res.error;
        $('serverError').hidden = false;
        $('newServer').focus();
      } else {
        $('serverForm').hidden = true;
      }
      return;
    }
    $('serverForm').hidden = true;
    log('已退出旧服务器上的登录');
    showLogin(`已换到 ${res.server}，请用这个服务器上的账号登录`);
    $('email').focus();
  } finally {
    btn.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  disconnect();
  await bridge.logout();
  log('已退出登录');
  showLogin('');
});

$('reconnect').addEventListener('click', () => {
  $('reconnect').hidden = true;
  stopped = false;
  backoff = 1000;
  connect();
});

(async () => {
  cfg = await bridge.getConfig();
  const acct = await bridge.getAccount();
  showServer();
  if (acct.loggedIn && cfg.server) showMain(acct);
  else showLogin(cfg.serverNotice || '');
})();
