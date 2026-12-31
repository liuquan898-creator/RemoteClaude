/**
 * 与信令服务器、被控端之间的消息格式。全部约定见 docs/03-protocol.md（协议版本 2）。
 * 对照安卓端 android/.../protocol/Protocol.kt 移植。
 *
 * 这个文件是普通 TypeScript，不依赖鸿蒙的接口，可以在电脑上用 node 跑单元测试（harmony-native/test）。
 * 解析动态 JSON 在 ArkTS 里很别扭（不允许 any），所以放在 .ts 里，ArkTS 页面只拿解析好的强类型结果。
 */
import { NewEnv } from '../logic/NewEnv';
import type { DirListing, NewEnvResult } from '../logic/NewEnv';

export const PROTOCOL_VERSION = 2;

export interface IceServerSpec {
  urls: string[];
  username?: string;
  credential?: string;
}

/** ICE 候选，字段名和 W3C 的 RTCIceCandidateInit 一致 */
export interface IceCandidateSpec {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number;
}

/** 账号下的一台电脑（被控端） */
export interface HostInfo {
  id: string;
  name: string;
  online: boolean;
  /**
   * 能远程开机（协议 2.12）：服务器知道它的网卡地址、账号下有开机器在线。旧服务器不带这个字段，当作 false。
   * 电脑在线时也可能为 true，只在不在线时用
   */
  wake: boolean;
}

/** 账号下配对过的一台开机器（协议 2.12，docs/14） */
export interface WakerInfo {
  id: string;
  name: string;
  online: boolean;
}

export interface RemoteWindow {
  hwnd: number;
  title: string;
  codex: boolean;
  minimized: boolean;
  width: number;
  height: number;
  /** JPEG 缩略图的 data URL，取不到时为 null */
  thumb: string | null;
  /** 能不能从手机关掉这个窗口（协议 2.8）。为 null 表示被控端是旧版本，不认关闭窗口 */
  closable: boolean | null;
}

/**
 * 电脑上的一块显示器（协议 2.11，被控端 0.9.35 起）。screen 是 Windows 的显示器编号（\\.\DISPLAY3 的 3），
 * name 是显示器型号，guarded 表示被防录屏（ScreenCheat）盖着：整屏采集是黑的，要看得先在手机上同意关掉它。
 * 被盖着的屏没有缩略图
 */
export interface RemoteScreen {
  screen: number;
  title: string;
  name: string;
  primary: boolean;
  width: number;
  height: number;
  guarded: boolean;
  /** 缩略图的 data URL；先回的那份（thumbs 是 pending）和被盖着的屏是 null */
  thumb: string | null;
}

/** 电脑上 Claude 桌面端的一个会话（协议 2.5）；open 表示已经开成了单独窗口 */
export interface SessionEntry {
  id: string;
  title: string;
  at: number;
  open: boolean;
  /** 托管（docs/09 第 12 节）：self 是它自己开的，parent 是跟着父会话的，空串是没托管 */
  managed: string;
  /** 跟着哪个父会话托管的（标题）；不是跟着的、读不到标题时是空串 */
  managedBy: string;
}

/** 一组会话：一个环境，或者一个没有对应环境的工作目录（env 为 null，不能在这组里新建） */
export interface SessionGroup {
  key: string;
  name: string;
  folder: string;
  env: string | null;
  sessions: SessionEntry[];
}

/** 电脑被控端的版本和升级状态（协议 2.6） */
export interface HostUpdateState {
  version: string;
  status: string;
  newVersion: string;
  percent: number;
}

export interface ApprovalParam {
  key: string;
  value: string;
}

export interface ApprovalOption {
  label: string;
  description: string;
}

export interface ApprovalQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: ApprovalOption[];
}

/** 托管的会话里，一条审批到 at（毫秒时间戳）还没人处理就自动处理；text 是怎么处理，比如"自动选「甲（推荐）」" */
export interface AutoAnswer {
  at: number;
  text: string;
}

/** 电脑上等手机作答的一条审批或提问（协议 2.7，docs/09） */
export interface Approval {
  id: string;
  provider?: string;
  /** Codex 桌面原生问题卡片，默认仅支持选择原选项。 */
  codexCard?: boolean;
  /** 被控端明确支持向 Codex 原卡片提交自填回答。 */
  codexFreeText?: boolean;
  /** 仅提醒。旧版被控端没有这个字段。 */
  codexNotice?: boolean | null;
  /** permission 表示审批工具调用，ask 表示提问。 */
  kind: string;
  title: string;
  cwd: string;
  agent: string;
  tool: string;
  description: string;
  params: ApprovalParam[];
  /** 为 false 表示有参数太长被截掉了 */
  complete: boolean;
  questions: ApprovalQuestion[];
  createdAt: number;
  /** 会话没托管、或者这一条不归托管管时是 null */
  auto: AutoAnswer | null;
}

export interface LockState {
  locked: boolean;
  /** 电脑上装了解锁服务 */
  unlockAvailable: boolean;
  /** 电脑上有解锁服务，但被控端核实不过它（多半是旧版服务，要在电脑上重新安装）；unlockAvailable 为 true 时总是 false */
  unlockUntrusted: boolean;
  /** 电脑记着上次解锁的密码（被控端 0.9.32 起，协议 2.9"记住解锁密码"）；解锁服务不能用时总是 false */
  saved: boolean;
}

export interface TileState {
  available: boolean;
  paused: boolean;
}

/**
 * 电脑经信令通道推来的状态（协议 2.9）；key 是不连画面解锁时加密密码用的公钥（DER 的 Base64）。
 * privacy 是隐私屏开着没有（docs/11 第 4.4 节）：0.9.33 起是记在电脑上的开关，0.9.32 是黑幕此刻盖没盖着，
 * 更旧的没有这个字段，当作没开。
 * canRemember 是被控端认"记住解锁密码"（0.9.32 起的 host-state 总带布尔的 privacy，拿它认版本；旧版不认 save）
 */
export interface HostState {
  lock: LockState;
  tile: TileState;
  key: string | null;
  privacy: boolean;
  canRemember: boolean;
}

/** 被控端对一张图片的回执；code 为 null 表示已经粘贴进去 */
export interface ImageReply {
  id: string;
  code: string | null;
}

/**
 * 被控端对一个文件的回执。path 不为 null 表示文件已经存到电脑上（name 是实际存的文件名），
 * 这时 pasted 说明路径粘贴上没有，没粘贴上时 code 是原因；path 为 null 表示没存下，code 是错误码
 */
export interface FileReply {
  id: string;
  path: string | null;
  name: string | null;
  pasted: boolean;
  code: string | null;
}

export interface UnlockResult {
  id: string;
  code: string | null;
}

/** 电脑上新复制的一段文字的其中一块（协议 4.9） */
export interface ClipChunk {
  id: string;
  index: number;
  count: number;
  text: string;
}

/** 服务器上发布的最新安装包（协议 1.7） */
export interface AppUpdateInfo {
  packageName: string;
  versionCode: number;
  versionName: string;
  notes: string;
  size: number;
  sha256: string;
  url: string;
}

/** 窗口列表分两次回时的标记（协议 2.4） */
export const THUMBS_PENDING = 'pending';
export const THUMBS_DONE = 'done';

/** 从信令通道收到的消息。电脑发来的消息都带 host，表示来自哪台电脑 */
export type Incoming =
  /** wakers：账号下的开机器（协议 2.12），旧服务器不带，是空数组 */
  | { type: 'auth-ok'; id: string; email: string; iceServers: IceServerSpec[]; hosts: HostInfo[]; wakers: WakerInfo[] }
  | { type: 'auth-fail'; reason: string }
  | { type: 'hosts'; hosts: HostInfo[] }
  /** 开机器上线、下线、配对、被移除后服务器发来的新列表（协议 2.12） */
  | { type: 'wakers'; wakers: WakerInfo[] }
  /** 要配对码的回话（协议 2.12）：ok 时 code 是 XXXX-XXXX、expiresIn 是有效秒数，否则 error 是原因 */
  | { type: 'waker-code'; ok: boolean; code: string; expiresIn: number; error: string }
  /** 开机的回执（协议 2.12）：ok 只说明开机信号发出去了；不 ok 时 code 是原因，没带时是空串 */
  | { type: 'wake-result'; host: string; req: string; ok: boolean; code: string }
  /**
   * desktop、screens：要了显示器列表（listMessage 的 screens）时被控端带回的（协议 2.11）。desktop 是 "on" 能看桌面、
   * "off" 电脑上关了；为 null 是没带（没要，或者被控端是 0.9.35 以前的版本）
   */
  | { type: 'windows'; host: string; list: RemoteWindow[]; thumbs: string | null; desktop: string | null; screens: RemoteScreen[] }
  /** screen 不为 0 时看的是这块显示器（协议 2.11），hwnd 是 0 */
  | { type: 'offer'; host: string; sdp: string; hwnd: number; title: string; screen: number; codex: boolean | null }
  | { type: 'ice'; host: string; candidate: IceCandidateSpec }
  | { type: 'selected'; host: string; hwnd: number; title: string; screen: number; codex: boolean | null;
      previousHwnd?: number; codexSession?: string }
  | { type: 'window-closed'; host: string }
  /** screen：看显示器出的错（guard-on 等，协议 2.11）是哪块屏，别的错误是 0 */
  | { type: 'error'; host: string; code: string; screen: number }
  | { type: 'sessions'; host: string; available: boolean; reason: string | null; groups: SessionGroup[] }
  | { type: 'session-opened'; host: string; req: string; hwnd: number; title: string; created: boolean; envOk: boolean; codexSession: string | null }
  | { type: 'session-failed'; host: string; req: string; code: string }
  | { type: 'close-window-result'; host: string; req: string; hwnd: number; ok: boolean; code: string }
  | { type: 'host-update-state'; host: string; state: HostUpdateState }
  | { type: 'approvals'; host: string; list: Approval[] }
  | { type: 'approval-result'; host: string; id: string; req: string; ok: boolean; code: string }
  | { type: 'host-state'; host: string; state: HostState }
  /**
   * 新建环境的几条命令把结果放在回执里（协议 2.9，见 logic/NewEnv.ts），成功时按 op 解析好：
   * list-dirs 的目录内容 listing、mkdir 建好的路径 mkdirPath、new-env 的结果 newEnv；别的回执这三项都是 null
   */
  | {
    type: 'host-cmd-result'; host: string; req: string; op: string; ok: boolean; code: string;
    listing: DirListing | null; mkdirPath: string | null; newEnv: NewEnvResult | null
  }
  | { type: 'push-register-result'; ok: boolean; code: string };

type Json = Record<string, unknown>;

// ------------------------------------------------------------------ 解析辅助

export function parseObject(text: string): Json | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

function str(o: Json, key: string): string | null {
  const v = o[key];
  return typeof v === 'string' ? v : null;
}

function bool(o: Json, key: string): boolean | null {
  const v = o[key];
  return typeof v === 'boolean' ? v : null;
}

function num(o: Json, key: string): number | null {
  const v = o[key];
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
}

function obj(o: Json, key: string): Json | null {
  const v = o[key];
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
}

function arr(o: Json, key: string): unknown[] {
  const v = o[key];
  return Array.isArray(v) ? v : [];
}

/** 协议 2.9 host-state 的 lock、4.6 的 lock 消息 */
function lockStateOf(o: Json | null): LockState {
  const unlock = o !== null && bool(o, 'unlock') === true;
  return {
    locked: o !== null && bool(o, 'locked') === true,
    unlockAvailable: unlock,
    unlockUntrusted: !unlock && o !== null && bool(o, 'untrusted') === true,
    saved: unlock && o !== null && bool(o, 'saved') === true,
  };
}

function asObj(v: unknown): Json | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
}

function mapObjects<T>(items: unknown[], fn: (o: Json) => T | null): T[] {
  const out: T[] = [];
  for (const item of items) {
    const o = asObj(item);
    if (o === null) continue;
    const r = fn(o);
    if (r !== null) out.push(r);
  }
  return out;
}

function parseHosts(items: unknown[]): HostInfo[] {
  return mapObjects(items, (o) => {
    const id = str(o, 'id');
    if (id === null) return null;
    return { id, name: str(o, 'name') || '电脑', online: bool(o, 'online') === true, wake: bool(o, 'wake') === true };
  });
}

function parseWakers(items: unknown[]): WakerInfo[] {
  return mapObjects(items, (o): WakerInfo | null => {
    const id = str(o, 'id');
    if (id === null || id.length === 0) return null;
    return { id, name: str(o, 'name') || '开机器', online: bool(o, 'online') === true };
  });
}

function parseIceServers(items: unknown[]): IceServerSpec[] {
  return mapObjects(items, (o) => {
    const u = o['urls'];
    let urls: string[] = [];
    if (typeof u === 'string') urls = [u];
    else if (Array.isArray(u)) urls = u.filter((x): x is string => typeof x === 'string');
    if (urls.length === 0) return null;
    const spec: IceServerSpec = { urls };
    const username = str(o, 'username');
    const credential = str(o, 'credential');
    if (username !== null) spec.username = username;
    if (credential !== null) spec.credential = credential;
    return spec;
  });
}

function parseCandidate(o: Json | null): IceCandidateSpec | null {
  if (o === null) return null;
  const candidate = str(o, 'candidate');
  if (candidate === null) return null;
  return { candidate, sdpMid: str(o, 'sdpMid'), sdpMLineIndex: num(o, 'sdpMLineIndex') ?? 0 };
}

function parseWindow(o: Json): RemoteWindow | null {
  const hwnd = num(o, 'hwnd');
  if (hwnd === null) return null;
  const thumb = str(o, 'thumb');
  const title = str(o, 'title') ?? '';
  const closable = bool(o, 'closable');
  // 旧版的 Codex 主窗口不能关闭，避免把标题恰好为 Codex 的可关闭 Claude 会话分错组。
  const codex = bool(o, 'codex') ?? (closable === true ? false : null);
  return {
    hwnd,
    title,
    codex: isCodexWindow(hwnd, title, 0, codex),
    minimized: bool(o, 'minimized') === true,
    width: num(o, 'width') ?? 0,
    height: num(o, 'height') ?? 0,
    thumb: thumb !== null && thumb.startsWith('data:image/') ? thumb : null,
    closable,
  };
}

function parseScreen(o: Json): RemoteScreen | null {
  const n = num(o, 'screen');
  if (n === null || n <= 0) return null;
  const thumb = str(o, 'thumb');
  return {
    screen: n,
    title: str(o, 'title') ?? `屏幕 ${n}`,
    name: str(o, 'name') ?? '',
    primary: bool(o, 'primary') === true,
    width: num(o, 'width') ?? 0,
    height: num(o, 'height') ?? 0,
    guarded: bool(o, 'guarded') === true,
    thumb: thumb !== null && thumb.startsWith('data:image/') ? thumb : null,
  };
}

/** offer、selected、error 里的显示器编号，没有时 0 */
function screenNo(o: Json): number {
  const n = num(o, 'screen');
  return n !== null && n > 0 ? n : 0;
}

/** 明确的窗口来源优先。只有旧被控端省略来源时才根据窗口标题兼容识别。 */
export function isCodexWindow(hwnd: number, title: string, screen: number, codex: boolean | null): boolean {
  return screen === 0 && hwnd > 0 && (codex ?? (title === 'Codex' || title.startsWith('Codex · ')));
}

const CODEX_CHAT = /^codex:[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/;

/** 只有打开已有 Codex 聊天可能需要等待独立窗口加载。新建、Claude 和新建环境沿用一分钟。 */
export function sessionOpenTimeoutMs(sessionId: string | null): number {
  return sessionId !== null && CODEX_CHAT.test(sessionId) ? 190000 : 60000;
}

/** 自动换轨只跟随当前画面。历史聊天此前有绑定时仍须是同一聊天。 */
export function followsCodex(msg: Incoming, currentHwnd: number, wantHwnd: number, wantSession: string | null): boolean {
  return msg.type === 'selected' && msg.previousHwnd === currentHwnd && currentHwnd === wantHwnd &&
    msg.codexSession !== undefined && (wantSession === null || wantSession === msg.codexSession);
}

function parseGroup(o: Json): SessionGroup | null {
  const key = str(o, 'key');
  if (key === null) return null;
  const sessions = mapObjects(arr(o, 'sessions'), (s): SessionEntry | null => {
    const id = str(s, 'id');
    if (id === null) return null;
    return {
      id,
      title: str(s, 'title') ?? '',
      at: num(s, 'at') ?? 0,
      open: bool(s, 'open') === true,
      managed: str(s, 'managed') ?? '',
      managedBy: str(s, 'managedBy') ?? '',
    };
  });
  const env = str(o, 'env');
  return { key, name: str(o, 'name') ?? '', folder: str(o, 'folder') ?? '', env: env ? env : null, sessions };
}

function parseAuto(o: Json | null): AutoAnswer | null {
  if (o === null) return null;
  const at = num(o, 'at');
  const text = str(o, 'text');
  return at !== null && at > 0 && text ? { at, text } : null;
}

function parseApproval(o: Json): Approval | null {
  const id = str(o, 'id');
  if (id === null) return null;
  return {
    id,
    kind: str(o, 'kind') === 'ask' ? 'ask' : 'permission',
    title: str(o, 'title') ?? '',
    cwd: str(o, 'cwd') ?? '',
    agent: str(o, 'agent') ?? '',
    provider: str(o, 'provider') ?? 'claude',
    codexCard: bool(o, 'codexCard') === true,
    codexFreeText: bool(o, 'codexFreeText') === true,
    codexNotice: bool(o, 'codexNotice'),
    tool: str(o, 'tool') ?? '',
    description: str(o, 'description') ?? '',
    params: mapObjects(arr(o, 'params'), (p): ApprovalParam => ({ key: str(p, 'key') ?? '', value: str(p, 'value') ?? '' })),
    complete: bool(o, 'complete') !== false,
    questions: mapObjects(arr(o, 'questions'), (q): ApprovalQuestion => ({
      question: str(q, 'question') ?? '',
      header: str(q, 'header') ?? '',
      multiSelect: bool(q, 'multiSelect') === true,
      options: mapObjects(arr(q, 'options'), (op): ApprovalOption => ({
        label: str(op, 'label') ?? '',
        description: str(op, 'description') ?? '',
      })),
    })),
    createdAt: num(o, 'createdAt') ?? 0,
    auto: parseAuto(obj(o, 'auto')),
  };
}

/** 解析一条信令消息；格式不对或类型未知时返回 null */
export function parseIncoming(text: string): Incoming | null {
  const o = parseObject(text);
  if (o === null) return null;
  const host = str(o, 'host') ?? '';
  switch (str(o, 'type')) {
    case 'auth-ok':
      return {
        type: 'auth-ok',
        id: str(o, 'id') ?? '',
        email: str(o, 'email') ?? '',
        iceServers: parseIceServers(arr(o, 'iceServers')),
        hosts: parseHosts(arr(o, 'hosts')),
        wakers: parseWakers(arr(o, 'wakers')),
      };
    case 'auth-fail':
      return { type: 'auth-fail', reason: str(o, 'reason') ?? 'unknown' };
    case 'hosts':
      return { type: 'hosts', hosts: parseHosts(arr(o, 'hosts')) };
    case 'wakers':
      return { type: 'wakers', wakers: parseWakers(arr(o, 'wakers')) };
    case 'waker-code': {
      const ok = bool(o, 'ok') === true;
      const code = ok ? str(o, 'code') ?? '' : '';
      return {
        type: 'waker-code',
        // 说成功却没给配对码，按失败处理
        ok: ok && code.length > 0,
        code,
        expiresIn: num(o, 'expiresIn') ?? 0,
        error: ok ? (code.length > 0 ? '' : 'failed') : str(o, 'error') ?? 'failed',
      };
    }
    case 'wake-result': {
      const ok = bool(o, 'ok') === true;
      return { type: 'wake-result', host, req: str(o, 'req') ?? '', ok, code: ok ? '' : str(o, 'code') ?? '' };
    }
    case 'windows':
      return {
        type: 'windows',
        host,
        list: mapObjects(arr(o, 'list'), parseWindow),
        thumbs: str(o, 'thumbs'),
        desktop: str(o, 'desktop'),
        screens: mapObjects(arr(o, 'screens'), parseScreen),
      };
    case 'offer': {
      const sdpObj = obj(o, 'sdp');
      const sdp = sdpObj === null ? null : str(sdpObj, 'sdp');
      if (sdp === null) return null;
      return { type: 'offer', host, sdp, hwnd: num(o, 'hwnd') ?? 0, title: str(o, 'title') ?? '', screen: screenNo(o), codex: bool(o, 'codex') };
    }
    case 'ice': {
      const candidate = parseCandidate(obj(o, 'candidate'));
      return candidate === null ? null : { type: 'ice', host, candidate };
    }
    case 'selected': {
      const hwnd = num(o, 'hwnd') ?? 0;
      const title = str(o, 'title') ?? '';
      const screen = screenNo(o);
      const codex = bool(o, 'codex');
      if (!('previousHwnd' in o)) return { type: 'selected', host, hwnd, title, screen, codex };
      const previousHwnd = o['previousHwnd'];
      const codexSession = str(o, 'codexSession');
      if (typeof previousHwnd !== 'number' || !Number.isSafeInteger(previousHwnd) || previousHwnd <= 0 ||
          !Number.isSafeInteger(o['hwnd']) || hwnd <= 0 || hwnd === previousHwnd || screen !== 0 || !codex ||
          !codexSession || !CODEX_CHAT.test(codexSession)) return null;
      return { type: 'selected', host, hwnd, title, screen, codex, previousHwnd, codexSession };
    }
    case 'window-closed':
      return { type: 'window-closed', host };
    case 'error':
      return { type: 'error', host, code: str(o, 'code') ?? 'unknown', screen: screenNo(o) };
    case 'sessions':
      return {
        type: 'sessions',
        host,
        available: bool(o, 'available') === true,
        reason: str(o, 'reason'),
        groups: mapObjects(arr(o, 'groups'), parseGroup),
      };
    case 'session-opened': {
      const hwnd = num(o, 'hwnd');
      if (hwnd === null) return null;
      const session = str(o, 'codexSession');
      return {
        type: 'session-opened',
        host,
        req: str(o, 'req') ?? '',
        hwnd,
        title: str(o, 'title') ?? '',
        created: bool(o, 'created') === true,
        envOk: bool(o, 'envOk') !== false,
        codexSession: session?.startsWith('codex:') ? session : null,
      };
    }
    case 'session-failed':
      return { type: 'session-failed', host, req: str(o, 'req') ?? '', code: str(o, 'code') ?? 'failed' };
    case 'close-window-result': {
      const ok = bool(o, 'ok') === true;
      return {
        type: 'close-window-result',
        host,
        req: str(o, 'req') ?? '',
        hwnd: num(o, 'hwnd') ?? 0,
        ok,
        code: ok ? '' : str(o, 'code') ?? 'failed',
      };
    }
    case 'approvals':
      return { type: 'approvals', host, list: mapObjects(arr(o, 'list'), parseApproval) };
    case 'approval-result':
      return {
        type: 'approval-result',
        host,
        id: str(o, 'id') ?? '',
        req: str(o, 'req') ?? '',
        ok: bool(o, 'ok') === true,
        code: str(o, 'code') ?? '',
      };
    case 'host-update-state':
      return {
        type: 'host-update-state',
        host,
        state: {
          version: str(o, 'version') ?? '',
          status: str(o, 'status') ?? 'idle',
          newVersion: str(o, 'newVersion') ?? '',
          percent: Math.min(100, Math.max(0, num(o, 'percent') ?? 0)),
        },
      };
    case 'host-state': {
      const lock = obj(o, 'lock');
      const tile = obj(o, 'tile');
      const key = str(o, 'key');
      const privacy = bool(o, 'privacy');
      return {
        type: 'host-state',
        host,
        state: {
          lock: lockStateOf(lock),
          tile: {
            available: tile !== null && bool(tile, 'available') === true,
            paused: tile !== null && bool(tile, 'paused') === true,
          },
          key: key ? key : null,
          privacy: privacy === true,
          canRemember: privacy !== null,
        },
      };
    }
    case 'host-cmd-result': {
      const ok = bool(o, 'ok') === true;
      const op = str(o, 'op') ?? '';
      return {
        type: 'host-cmd-result',
        host,
        req: str(o, 'req') ?? '',
        op,
        ok,
        code: ok ? '' : str(o, 'code') ?? 'failed',
        listing: ok && op === 'list-dirs' ? NewEnv.parseListing(o) : null,
        mkdirPath: ok && op === 'mkdir' ? str(o, 'path') : null,
        newEnv: ok && op === 'new-env' ? NewEnv.parseResult(o) : null,
      };
    }
    case 'push-register-result': {
      const ok = bool(o, 'ok') === true;
      // 协议 2.10：失败原因在 error 字段
      return { type: 'push-register-result', ok, code: ok ? '' : str(o, 'error') ?? str(o, 'code') ?? 'failed' };
    }
    default:
      return null;
  }
}

// ------------------------------------------------------------------ 数据通道上被控端发来的消息（协议第 4、5 节）

/** 数据通道 input 上收到的一条消息，解析成哪一种 */
export type ChannelMessage =
  | { t: 'clip'; chunk: ClipChunk }
  | { t: 'clip-skip'; code: string }
  | { t: 'lock'; state: LockState }
  | { t: 'tile-state'; state: TileState }
  | { t: 'unlock-result'; result: UnlockResult }
  | { t: 'image-reply'; reply: ImageReply }
  | { t: 'file-caps'; max: number }
  | { t: 'err'; code: string };

/** 剪贴板分块的上限，见 ClipAssembler */
export const CLIP_MAX_CHUNKS = 256;

/** 解析 input 通道上被控端发来的一条消息；不认识的返回 null */
export function parseChannelMessage(text: string): ChannelMessage | null {
  const o = parseObject(text);
  if (o === null) return null;
  const t = str(o, 't');
  switch (t) {
    case 'clip': {
      const id = str(o, 'id');
      const count = num(o, 'n');
      const index = num(o, 'i');
      const s = str(o, 's');
      if (id === null || id.length === 0 || id.length > 32 || count === null || index === null || s === null) return null;
      if (count < 1 || count > CLIP_MAX_CHUNKS || index < 0 || index >= count) return null;
      return { t: 'clip', chunk: { id, index, count, text: s } };
    }
    case 'clip-skip':
      return { t: 'clip-skip', code: str(o, 'code') ?? 'unknown' };
    case 'lock':
      return { t: 'lock', state: lockStateOf(o) };
    case 'tile-state':
      return { t: 'tile-state', state: { available: bool(o, 'available') === true, paused: bool(o, 'paused') === true } };
    case 'unlock-result': {
      const id = str(o, 'id');
      if (id === null) return null;
      return { t: 'unlock-result', result: { id, code: bool(o, 'ok') === true ? null : str(o, 'code') ?? 'failed' } };
    }
    case 'img-ok': {
      const id = str(o, 'id');
      return id === null ? null : { t: 'image-reply', reply: { id, code: null } };
    }
    case 'file-caps': {
      const max = num(o, 'max');
      return max !== null && max > 0 ? { t: 'file-caps', max } : null;
    }
    case 'err': {
      const code = str(o, 'code') ?? 'unknown';
      const id = str(o, 'id');
      // 带 id 的是图片的错误回执（协议 4.5），不带的是一般的输入错误（第 5 节）
      return id !== null ? { t: 'image-reply', reply: { id, code } } : { t: 'err', code };
    }
    default:
      return null;
  }
}

/** file 通道上被控端对一个文件的回执（协议 4.8）；不是文件回执时返回 null */
export function parseFileReply(text: string): FileReply | null {
  const o = parseObject(text);
  if (o === null) return null;
  const id = str(o, 'id');
  if (id === null) return null;
  switch (str(o, 't')) {
    case 'file-ok': {
      const path = str(o, 'path');
      if (path === null) return null;
      const pasted = bool(o, 'pasted') === true;
      return { id, path, name: str(o, 'name'), pasted, code: pasted ? null : str(o, 'code') ?? 'failed' };
    }
    case 'err':
      return { id, path: null, name: null, pasted: false, code: str(o, 'code') ?? 'unknown' };
    default:
      return null;
  }
}

/** 解析 GET /api/update/... 的回复；格式不对返回 null */
export function parseAppUpdate(text: string): AppUpdateInfo | null {
  const o = parseObject(text);
  if (o === null) return null;
  const versionCode = num(o, 'versionCode');
  const url = str(o, 'url');
  const sha = (str(o, 'sha256') ?? '').toLowerCase();
  const pkg = str(o, 'package');
  if (versionCode === null || url === null || !url.startsWith('/download/') || !/^[0-9a-f]{64}$/.test(sha) || pkg === null) {
    return null;
  }
  return {
    packageName: pkg,
    versionCode,
    versionName: str(o, 'versionName') ?? '',
    notes: str(o, 'notes') ?? '',
    size: num(o, 'size') ?? 0,
    sha256: sha,
    url,
  };
}

// ------------------------------------------------------------------ 控制端发出的信令（协议 2.3 起）

export function authMessage(token: string, client: string): string {
  return JSON.stringify({ type: 'auth', role: 'viewer', token, proto: PROTOCOL_VERSION, client });
}

/**
 * 要窗口列表。带 thumbs: "later"，0.9.7 起的被控端先回不带图的列表、再补带图的（协议 2.4）。
 * screens：连显示器列表一起要（"电脑桌面"页签、正在看某块屏，协议 2.11）；旧版被控端不认，回的列表里没有 screens
 */
export function listMessage(host: string, screens: boolean = false): string {
  const m: Json = { type: 'list', host, thumbs: 'later' };
  if (screens) m['screens'] = true;
  return JSON.stringify(m);
}

/**
 * unlock：用户亲手点了这个窗口。电脑锁着、记着解锁密码时被控端 0.9.33 起先用它解开（docs/06"记住解锁密码"）。
 * 重连、回到前台时自己发的不带，免得没人操作时把电脑解开。
 * screen 不为 0 时看的是这块显示器（协议 2.11），不带 hwnd；guardOff 是用户同意了先关掉电脑上的防录屏，只在看显示器时带
 */
export function selectMessage(host: string, hwnd: number, unlock: boolean = false, screen: number = 0,
  guardOff: boolean = false, codexSession: string | null = null): string {
  const m: Json = { type: 'select', host };
  if (screen > 0) m['screen'] = screen;
  else m['hwnd'] = hwnd;
  if (screen === 0 && !unlock && codexSession !== null) m['codexSession'] = codexSession;
  if (unlock) m['unlock'] = true;
  if (screen > 0 && guardOff) m['guardOff'] = true;
  return JSON.stringify(m);
}

export function answerMessage(host: string, sdp: string): string {
  return JSON.stringify({ type: 'answer', host, sdp: { type: 'answer', sdp } });
}

export function iceMessage(host: string, c: IceCandidateSpec): string {
  return JSON.stringify({
    type: 'ice',
    host,
    candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex },
  });
}

export function stopMessage(host: string): string {
  return JSON.stringify({ type: 'stop', host });
}

/**
 * 回答一条审批（协议 2.7）：choice 是 allow 或 deny；拒绝时 text 是说明；
 * 回答提问时 answers 是 问题原文 -> 选项（单选、自己填的文字）或选项列表（多选）
 */
export function approvalAnswerMessage(
  host: string,
  id: string,
  req: string,
  choice: string,
  text: string,
  answers: Record<string, string | string[]> | null,
): string {
  const m: Json = { type: 'approval-answer', host, id, req, choice, text };
  if (answers !== null) m['answers'] = answers;
  return JSON.stringify(m);
}

/** 电脑被控端升级：status、check、install（协议 2.6） */
export function hostUpdateMessage(host: string, op: string): string {
  return JSON.stringify({ type: 'host-update', host, op });
}

/**
 * host-cmd 的附加字段（协议 2.9，被控端 0.9.32 起；旧版被控端忽略）。没给的不带。
 * 解锁不带 privacy：盖不盖隐私屏由被控端记下的开关定（docs/11 第 4.4 节，0.9.33 起；0.9.32 没收到时按它自己的配置）
 */
export interface HostCmdExtra {
  /** 解锁：解开以后记不记住这个密码；false 还会删掉原来记下的 */
  save?: boolean;
  /** 解锁：用电脑记下的密码，这时不带 enc */
  saved?: boolean;
  /** privacy 命令：开还是关隐私屏；managed 命令：开还是关托管 */
  on?: boolean;
  /** managed 命令：哪个会话 */
  session?: string;
}

/**
 * 不连画面的命令（协议 2.9）：arrange、raise、pause、resume、lock、unlock，
 * 被控端 0.9.32 起还有 privacy（开关隐私屏）、forget-password（忘掉记下的解锁密码）、release（结束控制，docs/11 第 4.2 节），
 * 0.9.49 起有 shutdown（关机，必须带 req），0.9.50 起有 restart（重启，必须带 req），
 * 0.9.72 起有 managed（开关一个会话的托管，必须带 req，docs/09 第 12 节）
 */
export function hostCmdMessage(
  host: string,
  op: string,
  req: string | null = null,
  enc: string | null = null,
  extra: HostCmdExtra = {},
): string {
  const m: Json = { type: 'host-cmd', host, op };
  if (req !== null) m['req'] = req;
  if (enc !== null) m['enc'] = enc;
  if (extra.save !== undefined) m['save'] = extra.save;
  if (extra.saved !== undefined) m['saved'] = extra.saved;
  if (extra.on !== undefined) m['on'] = extra.on;
  if (extra.session !== undefined) m['session'] = extra.session;
  return JSON.stringify(m);
}

/** 新建环境：列电脑上一个目录下的子文件夹，path 为空串是最上一层（常用位置和磁盘）。被控端 0.9.36 起 */
export function listDirsMessage(host: string, path: string, req: string): string {
  return JSON.stringify({ type: 'host-cmd', host, op: 'list-dirs', req, path });
}

/** 新建环境：在电脑上 path 下建一个空文件夹 name */
export function makeDirMessage(host: string, path: string, name: string, req: string): string {
  return JSON.stringify({ type: 'host-cmd', host, op: 'mkdir', req, path, name });
}

/**
 * 新建环境：用电脑上的 folder 在 Claude 里新建一个本地环境 name，并在它下面开一个新会话窗口。
 * trust：用户在手机上确认过信任这个文件夹，Claude 问"信任此工作区？"时电脑替用户点"信任工作区"；只在为真时带
 */
export function newEnvMessage(host: string, folder: string, name: string, trust: boolean, req: string): string {
  const m: Json = { type: 'host-cmd', host, op: 'new-env', req, folder, name };
  if (trust) m['trust'] = true;
  return JSON.stringify(m);
}

export function listSessionsMessage(host: string): string {
  return JSON.stringify({ type: 'list-sessions', host });
}

export function openSessionMessage(host: string, session: string, req: string): string {
  return JSON.stringify({ type: 'open-session', host, session, req });
}

export function newSessionMessage(host: string, env: string, req: string): string {
  return JSON.stringify({ type: 'new-session', host, env, req });
}

/** 关掉电脑上的一个会话窗口（协议 2.8），带上卡片上的标题，句柄换了会话时电脑不关 */
export function closeWindowMessage(host: string, hwnd: number, title: string, req: string): string {
  return JSON.stringify({ type: 'close-window', host, hwnd, title, req });
}

/** 让账号下在线的开机器把这台关着的电脑打开（协议 2.12）；req 原样带回 wake-result */
export function wakeMessage(host: string, req: string): string {
  return JSON.stringify({ type: 'wake', host, req });
}

/** 要一个给开机器配对用的配对码（协议 2.12） */
export function wakerCodeMessage(): string {
  return JSON.stringify({ type: 'waker-code' });
}

/** 移除一台开机器，它的令牌作废（协议 2.12） */
export function wakerRemoveMessage(id: string): string {
  return JSON.stringify({ type: 'waker-remove', id });
}

/** 登记华为 Push Kit 的推送令牌（协议 2.10）。每次鉴权成功后都发一次 */
export function pushRegisterMessage(token: string): string {
  return JSON.stringify({ type: 'push-register', platform: 'harmony', token });
}

export function pushUnregisterMessage(token: string): string {
  return JSON.stringify({ type: 'push-unregister', token });
}

// ------------------------------------------------------------------ 数据通道上发给被控端的输入事件（协议第 4 节）

export const BUTTON_LEFT = 0;
export const BUTTON_MIDDLE = 1;
export const BUTTON_RIGHT = 2;

export const MOD_CTRL = 1;
export const MOD_SHIFT = 2;
export const MOD_ALT = 4;
/** Win 键（被控端 0.9.35 起，协议 4.3），看整个桌面时用 */
export const MOD_WIN = 8;

/** 系统键的键名（被控端 0.9.35 起，协议 4.3）：单独敲一下 Win 键（开始菜单）、菜单键（等于右键菜单），看整个桌面时用 */
export const KEY_META = 'Meta';
export const KEY_CONTEXT_MENU = 'ContextMenu';

/** 坐标保留 5 位小数，足够区分 4K 窗口里的单个像素 */
function round5(v: number): number {
  return Math.round(v * 100000) / 100000;
}

export function moveEvent(x: number, y: number): string {
  return JSON.stringify({ t: 'm', x: round5(x), y: round5(y) });
}

export function downEvent(x: number, y: number, button: number): string {
  return JSON.stringify({ t: 'd', x: round5(x), y: round5(y), b: button });
}

export function upEvent(x: number, y: number, button: number): string {
  return JSON.stringify({ t: 'u', x: round5(x), y: round5(y), b: button });
}

export function wheelEvent(x: number, y: number, dx: number, dy: number): string {
  return JSON.stringify({ t: 'w', x: round5(x), y: round5(y), dx, dy });
}

export function keyEvent(key: string, mods: number, codexFont: boolean = false): string {
  if (codexFont && mods === MOD_CTRL && (key === '-' || key === '0' || key === '=')) {
    return JSON.stringify({ t: 'k', k: key, m: mods, font: true });
  }
  return JSON.stringify({ t: 'k', k: key, m: mods });
}

export function textEvent(s: string): string {
  return JSON.stringify({ t: 't', s });
}

export function imageBeginEvent(id: string, mime: string, size: number): string {
  return JSON.stringify({ t: 'img', id, mime, size });
}

export function imageEndEvent(id: string): string {
  return JSON.stringify({ t: 'img-end', id });
}

export function fileBeginEvent(id: string, name: string, size: number): string {
  return JSON.stringify({ t: 'file', id, name, size });
}

export function fileEndEvent(id: string, sha256: string): string {
  return JSON.stringify({ t: 'file-end', id, sha256 });
}

export function fileCancelEvent(id: string): string {
  return JSON.stringify({ t: 'file-cancel', id });
}

export function tileEvent(op: string): string {
  return JSON.stringify({ t: 'tile', op });
}

export function lockNowEvent(): string {
  return JSON.stringify({ t: 'lock-now' });
}

/**
 * 解锁：password 是用户这次输入的 Windows 密码或 PIN，手机不保存。
 * save：解开以后让电脑加密记下这个密码，false 时删掉原来记下的（被控端 0.9.32 起认，旧版忽略）；为 null 时不带、不动。
 * 不带 privacy：盖不盖隐私屏由被控端记下的开关定（docs/11 第 4.4 节，0.9.33 起）
 */
export function unlockEvent(id: string, password: string, save: boolean | null): string {
  const m: Json = { t: 'unlock', id, p: password };
  if (save !== null) m['save'] = save;
  return JSON.stringify(m);
}

/** 用电脑记下的密码解锁（协议 4.6，被控端 0.9.32 起），不带密码 */
export function savedUnlockEvent(id: string): string {
  return JSON.stringify({ t: 'unlock', id, saved: true });
}
