'use strict';
/**
 * RemoteClaude 插件的公共部分（说明见仓库 docs/09-approvals.md）：
 *   - 审批目录和文件交接：pending 由钩子写、done 由先作答的一方写（硬链接发布，只有第一个生效）
 *   - 被控端心跳：被控端没在运行时钩子什么都不做
 *   - 读钩子输入、读会话记录（会话标题、某次工具调用有没有结果、"下一步"框之后会话走到哪了、一轮结束时这一轮的情况、从头逐行读）
 *   - 找 Claude 桌面端给这个会话记的文件（里面有它画在答复下面的提问框）
 * 钩子绝不能因为这里出错而挡住 Claude Code，调用方都要兜住异常。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

/**
 * 审批目录，和被控端（host/approvals/index.js 的 defaultDir）用同一个算法，两边一起改：
 *   Windows %LOCALAPPDATA%\RemoteClaude\approvals；macOS ~/Library/Application Support/RemoteClaude/approvals。
 * 设了 RC_APPROVALS_DIR 就用它
 */
function approvalsDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.RC_APPROVALS_DIR) return env.RC_APPROVALS_DIR;
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'RemoteClaude', 'approvals');
  return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'RemoteClaude', 'approvals');
}

const DIR = approvalsDir();
/** 被控端每 5 秒写一次 host.json，超过这么久没更新就当它没在运行 */
const HOST_ALIVE_MS = 20000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TAIL_BYTES = 2 * 1024 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asObj = (v) => (isObj(v) ? v : {});

/** 审批目录存在 = 被控端在这台电脑上跑过、这个功能装好了 */
function installed() {
  try {
    return fs.statSync(DIR).isDirectory();
  } catch {
    return false;
  }
}

function hostAlive(now = Date.now()) {
  try {
    return now - fs.statSync(path.join(DIR, 'host.json')).mtimeMs < HOST_ALIVE_MS;
  } catch {
    return false;
  }
}

/** 只在功能装好时记日志，不在用户电脑上凭空建目录 */
function log(msg) {
  if (!installed()) return;
  try {
    fs.appendFileSync(path.join(DIR, 'hooks.log'), `${new Date().toISOString()} [${process.pid}] ${msg}\n`);
  } catch {}
}

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    const data = raw ? JSON.parse(raw) : {};
    return isObj(data) ? data : {};
  } catch {
    return {};
  }
}

/** 往 stdout 写一行 JSON；非 ASCII 字符转义，免得控制台编码出问题 */
function writeJson(obj) {
  const text = JSON.stringify(obj).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  process.stdout.write(text);
}

const newId = () => crypto.randomBytes(8).toString('hex');
const safeId = (id) => typeof id === 'string' && SAFE_ID.test(id);
const file = (name) => path.join(DIR, name);

function readJson(p) {
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return isObj(data) ? data : null;
  } catch {
    return null;
  }
}

/** 先写临时文件再改名；Windows 上别的进程正读着时改名会失败，重试一会儿 */
function writeJsonAtomic(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(tmp, p);
      return;
    } catch (err) {
      if (i >= 20 || (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'EBUSY')) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
        throw err;
      }
      const until = Date.now() + 10 * i;
      while (Date.now() < until) {} // 同步等一小会儿
    }
  }
}

/**
 * 发布结果，已有结果就不覆盖；返回这次是否生效。
 * 用硬链接：目标已存在时一定失败，所以只有第一个写的生效，而且一出现就是完整的。
 */
function finish(id, outcome) {
  if (!safeId(id)) throw new Error('bad id');
  const final = file(`${id}.done.json`);
  const tmp = `${final}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ ...outcome, at: Date.now() }));
  try {
    fs.linkSync(tmp, final);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// ---------------------------------------------------------------- 会话记录

/** 文件末尾一段里的完整记录行 */
function readTail(p, bytes = TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // 第一行可能被截断
    const out = [];
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        if (isObj(e)) out.push(e);
      } catch {}
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * 从头逐行读一个文件，不整个读进内存（会话记录能有几十 MB，单行能上 MB）；读不了就抛异常。
 * 返回读过的完整行到哪个字节为止（最后一个换行之后），接着增量读的从那里开始。
 * partial 为 false 时末尾没写完换行的那一行不读（正在写的会话记录，那一行可能还不完整）
 */
function eachLine(p, fn, { partial = true } = {}) {
  const fd = fs.openSync(p, 'r');
  try {
    const chunk = Buffer.alloc(1 << 20);
    let parts = []; // 跨块的那一行已经读到的部分
    let pos = 0; // 这一块在文件里的位置
    let consumed = 0;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      const view = chunk.subarray(0, n);
      let start = 0;
      for (let nl = view.indexOf(10); nl >= 0; nl = view.indexOf(10, start)) {
        const piece = view.subarray(start, nl);
        fn(parts.length ? Buffer.concat([...parts, piece]).toString('utf8') : piece.toString('utf8'));
        parts = [];
        start = nl + 1;
        consumed = pos + start;
      }
      if (start < n) parts.push(Buffer.from(view.subarray(start)));
      pos += n;
    }
    if (parts.length && partial) fn(Buffer.concat(parts).toString('utf8'));
    return consumed;
  } finally {
    fs.closeSync(fd);
  }
}

/** 会话标题：自定义标题、子代理名、最后一句提问，都没有就空串（被控端会再用桌面端的标题） */
function sessionTitle(transcriptPath) {
  if (!transcriptPath) return '';
  const side = path.join(transcriptPath.replace(/\.jsonl$/i, ''), 'custom-title.json');
  const custom = readJson(side);
  if (custom && custom.customTitle) return String(custom.customTitle);
  const entries = readTail(transcriptPath, 512 * 1024);
  for (const [type, field] of [
    ['custom-title', 'customTitle'],
    ['agent-name', 'agentName'],
    ['last-prompt', 'lastPrompt'],
  ]) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].type === type && entries[i][field]) return String(entries[i][field]);
    }
  }
  return '';
}

/**
 * 增量读一个会话记录文件：第一次从末尾一段读起（给了 offset 就从那里读起），之后只读新增的完整行；
 * 读不了就抛异常，由调用方兜住
 */
class TailReader {
  constructor(p, offset = -1) {
    this.path = p;
    this.offset = offset;
    this.rest = '';
  }

  read() {
    const size = fs.statSync(this.path).size;
    const start = this.offset < 0 ? Math.max(0, size - TAIL_BYTES) : this.offset;
    if (size < start) return []; // 文件被截短了，不管
    const buf = Buffer.alloc(size - start);
    const fd = fs.openSync(this.path, 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const lines = (this.rest + buf.toString('utf8')).split('\n');
    this.offset = size;
    this.rest = lines.pop();
    const out = [];
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        if (isObj(e)) out.push(e);
      } catch {}
    }
    return out;
  }
}

/** 参数比较用的形式：路径只比文件名（Claude Code 会把相对路径改成绝对、/ 改成 \），提问只比问题原文 */
const PATH_KEYS = new Set(['file_path', 'path', 'notebook_path']);
function normalized(input) {
  const out = {};
  for (const [k, v] of Object.entries(asObj(input))) {
    if (PATH_KEYS.has(k) && typeof v === 'string') out[k] = v.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop().toLowerCase();
    else if (k === 'questions' && Array.isArray(v)) out[k] = JSON.stringify(v.map((q) => asObj(q).question));
    else out[k] = stableJson(v);
  }
  return out;
}

function stableJson(v) {
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  if (isObj(v)) return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * 看出这次审批的工具调用是不是已经在别处答了（思路来自飞书插件，认候选的规则插件 1.0.16 起改了）。
 * 钩子输入里没有调用编号，所以看会话记录（含子代理的记录）里所有同名、参数一致的调用，挑出可能是这次的（候选）；
 * 候选都有了结果，就说明用户在电脑上点了（或被打断了）。
 *
 * 看的是记录自己的 timestamp，不是钩子什么时候读到它：Claude 在一条消息里发几个调用时，每一块收完就去问权限、启动钩子，
 * 但这条消息的各条记录要等整条消息收完才一起落盘，可能晚好几秒（2026-12-24 用户遇到：原来只认启动后 2 秒内读到的，
 * 一个候选都没有，电脑上答了也认不出来，手机上一直挂着）。timestamp 是这一块收完的时刻，总在钩子启动之前。规则：
 *   - timestamp 不晚于启动后 freezeMs 的算候选，读到得再晚也算；晚于的是之后又发的同样调用，不算，免得白等它的结果
 *   - 钩子启动前就有了结果的不算，那是以前答过的同样调用。看结果的时间，不看"读到调用时有没有结果"：
 *     整条消息还没收完用户就答了的话，调用和结果会一起落盘、一次读到
 *   - 只看对话记录（type 是 assistant / user）。api-request-blob 是发给 API 的历史消息又抄了一份（没有 timestamp），
 *     里面全是以前的调用，它们的结果可能已经在末尾 2 MB 之外，当成候选就永远等不到结果
 *   - 对话记录没有 timestamp 时（现在的 Claude Code 都有，防以后变）：第一次读到的当作启动前就有，之后读到的按读到的时刻算；
 *     窗口过了才读到、又一个候选都没有的也算：这次的调用总会写进记录，窗口里没等到，之后出现的第一批就是它
 */
class ToolUseWatch {
  constructor(transcriptPath, toolName, toolInput, startedAt, freezeMs = 2000) {
    this.transcriptPath = transcriptPath || '';
    this.toolName = toolName;
    this.input = normalized(toolInput);
    this.startedAt = startedAt;
    this.freezeMs = freezeMs;
    this.files = new Map(); // 路径 -> TailReader
    this.candidates = new Set();
    this.results = new Map(); // 调用编号 -> 有结果的时间
  }

  paths() {
    if (!this.transcriptPath) return [];
    const out = [this.transcriptPath];
    const sub = path.join(this.transcriptPath.replace(/\.jsonl$/i, ''), 'subagents');
    const walk = (d) => {
      let names = [];
      try {
        names = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const n of names) {
        const p = path.join(d, n.name);
        if (n.isDirectory()) walk(p);
        else if (n.name.endsWith('.jsonl')) out.push(p);
      }
    };
    walk(sub);
    return out;
  }

  sameCall(input) {
    if (!isObj(input)) return false;
    const theirs = normalized(input);
    return Object.keys(theirs).every((k) => k in this.input && this.input[k] === theirs[k]);
  }

  readFile(p, now) {
    let reader = this.files.get(p);
    if (!reader) this.files.set(p, (reader = new TailReader(p)));
    const first = reader.offset < 0;
    this.ingest(reader.read(), first ? 0 : now);
  }

  /** @param {number} readAt 没有 timestamp 的记录当作什么时候写的 */
  ingest(entries, readAt) {
    const calls = [];
    for (const e of entries) {
      if (e.type !== 'assistant' && e.type !== 'user') continue;
      const stamp = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
      const stamped = Number.isFinite(stamp);
      const at = stamped ? stamp : readAt;
      const content = asObj(e.message).content;
      for (const b of Array.isArray(content) ? content : []) {
        const block = asObj(b);
        if (block.type === 'tool_use' && block.name === this.toolName && block.id && this.sameCall(block.input)) calls.push({ id: String(block.id), at, stamped });
        else if (block.type === 'tool_result') {
          const id = String(block.tool_use_id);
          if (!this.results.has(id)) this.results.set(id, at);
        }
      }
    }
    const none = !this.candidates.size;
    for (const { id, at, stamped } of calls) {
      if (this.results.get(id) < this.startedAt) continue; // 以前答过的（还没有结果时是 undefined，比较不成立）
      if (at <= this.startedAt + this.freezeMs || (!stamped && none)) this.candidates.add(id);
    }
  }

  /** 这次的工具调用已经有了结果 */
  resolved(now = Date.now()) {
    try {
      for (const p of this.paths()) {
        if (fs.existsSync(p)) this.readFile(p, now);
      }
    } catch (err) {
      log(`读会话记录失败，稍后再试: ${err.message}`);
      return false;
    }
    // 窗口没过完不下结论：可能还有同样的调用没读到
    if (now - this.startedAt < this.freezeMs || !this.candidates.size) return false;
    for (const id of this.candidates) if (!this.results.has(id)) return false;
    return true;
  }
}

/**
 * 斜杠命令留下的记录（`<command-name>/model</command-name>…`、`<local-command-stdout>…`）不算用户接着说话：
 * /model 这类本地命令不交给 Claude、不开新的一轮，"下一步"框也还在。而且一轮进行中切换模型时，桌面端要等这一轮
 * 结束才把这几条写进会话记录（时间戳还是切换的那一刻），正好落在"这一轮结束之后"（2026-11-25 用户遇到：
 * 叫醒钩子当成用户在电脑上接着做了，没叫醒，手机上没有通知）。斜杠命令要是真开了新的一轮，后面会有 Claude 的回复。
 */
const COMMAND_RECORD = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/;
const isCommandRecord = (text) => typeof text === 'string' && COMMAND_RECORD.test(text);

/**
 * 一次工具调用之后，会话走到哪了（nextstep.js 用来盯"下一步"框）。顺着会话记录往后读：
 *   - 先认出这次的调用（isMine 说了算；同样的调用再出现就以后一次为准）
 *   - 之后出现 stop_reason 不是 tool_use 的助手消息，或 Stop 钩子的摘要：这一轮结束了（ended）
 *   - 之后出现用户输入（不是工具结果、不是附带信息、不是斜杠命令的记录）、又一次同名调用，或结束后又有新的助手消息：
 *     会话已经接着往下走了（superseded）
 * 助手的一条消息在记录里按内容块拆成几行，message.id 相同。
 * 钩子叫醒会话的消息在记录里也是一条用户输入（内容是字符串），所以 turnInput 能看出这一轮是不是被叫醒的。
 */
class TurnWatch {
  /** @param {(block: object, entry: object) => boolean} isMine */
  constructor(transcriptPath, toolName, isMine) {
    this.reader = transcriptPath ? new TailReader(transcriptPath) : null;
    this.toolName = toolName;
    this.isMine = isMine;
    this.found = false;
    this.status = 'waiting';
    this.endId = '';
    this.warned = false;
    this.lastInput = '';
    /** 这次调用所在的这一轮是由什么输入开始的（用户的话，或叫醒会话的钩子消息） */
    this.turnInput = '';
  }

  ingest(e) {
    if (e.isSidechain === true) return;
    const message = asObj(e.message);
    const blocks = Array.isArray(message.content) ? message.content.map(asObj) : [];
    if (e.type === 'assistant') {
      const calls = blocks.filter((b) => b.type === 'tool_use' && b.name === this.toolName);
      if (calls.some((b) => this.isMine(b, e))) {
        this.found = true;
        this.status = 'waiting';
        this.endId = '';
        this.turnInput = this.lastInput;
      } else if (!this.found) {
        return;
      } else if (calls.length) {
        this.status = 'superseded';
      } else if (this.status === 'ended') {
        if (!this.endId || String(message.id || '') !== this.endId) this.status = 'superseded';
      } else if (this.status === 'waiting' && message.stop_reason && message.stop_reason !== 'tool_use' && message.stop_reason !== 'pause_turn') {
        this.status = 'ended';
        this.endId = String(message.id || '');
      }
    } else if (e.type === 'user') {
      if (e.isMeta === true) return; // 附带信息，不是输入
      const typed = typeof message.content === 'string' && message.content.trim() !== '';
      const blocksIn = blocks.length > 0 && !blocks.some((b) => b.type === 'tool_result');
      if (!typed && !blocksIn) return;
      const text = typed ? message.content : blocks.map((b) => (b.type === 'text' ? String(b.text || '') : '')).join('\n');
      if (isCommandRecord(text)) return;
      this.lastInput = text;
      if (this.found) this.status = 'superseded';
    } else if (this.found && e.type === 'system' && e.subtype === 'stop_hook_summary' && this.status === 'waiting') {
      this.status = 'ended';
    }
  }

  /** 'waiting'（这一轮还没完，或还没认出这次调用）、'ended'、'superseded' */
  state() {
    if (!this.reader) return this.status;
    try {
      for (const e of this.reader.read()) this.ingest(e);
    } catch (err) {
      if (!this.warned) log(`读会话记录失败，稍后再试: ${err.message}`);
      this.warned = true;
    }
    return this.status;
  }
}

/** 提问的结果里有这些话 = 用户没有回答（手机上超时或拒绝、发了条消息、在电脑上按了 Esc） */
const NO_ANSWER = /没有回答这个问题|did not answer|doesn't want to proceed|tool use was rejected/i;

const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => String(asObj(b).text || '')).join('\n') : '';

/** 助手消息停下来的原因是这一轮结束了（不是要调工具、也不是暂停） */
const endsTurn = (message) => Boolean(message.stop_reason) && message.stop_reason !== 'tool_use' && message.stop_reason !== 'pause_turn';

/**
 * 一轮结束时（Stop 钩子）看这一轮和之后的情况（nextstep.js 等桌面端画的提问框用）。start() 从头读一遍会话记录，
 * 之后 poll() 只读新增的：
 *   - lastAssistant：主会话最后一条助手记录的 uuid（桌面端的框记着它画在哪条消息下面，afterUuid）；
 *     助手的一条消息在记录里按内容块拆成几行，message.id 相同、uuid 各不相同
 *   - ended：认出了这一轮结尾的那条消息（stop_reason 不是 tool_use）。Stop 钩子启动时它一般已经写进记录了，
 *     没写进去的话 poll() 等它
 *   - input：这一轮由什么输入开始（用户的话，或叫醒会话的钩子消息）；tools：这一轮调过的工具；
 *     answered：这一轮里 AskUserQuestion 拿到了回答
 *   - movedOn：开始盯以后会话接着往下走了：出现了用户输入（在电脑上点了框里的按钮、打了字，或别的东西开了新的一轮），
 *     或者结尾那条消息之后又有新的助手消息（比如别的 Stop 钩子没让这一轮结束）
 * 不读子代理（isSidechain），不算附带信息（isMeta）和斜杠命令的记录。
 */
class LastTurn {
  constructor(transcriptPath) {
    this.path = transcriptPath;
    this.reader = null;
    this.watching = false;
    this.warned = false;
    this.lastAssistant = '';
    this.lastText = '';
    this.endId = '';
    this.movedOn = false;
    this.newTurn('');
  }

  newTurn(input) {
    this.input = input;
    this.tools = new Set();
    this.asks = new Set();
    this.answered = false;
    this.endId = '';
  }

  get ended() {
    return this.endId !== '';
  }

  ingest(e) {
    if (!isObj(e) || e.isSidechain === true) return;
    const message = asObj(e.message);
    const blocks = Array.isArray(message.content) ? message.content.map(asObj) : [];
    if (e.type === 'assistant') {
      const id = String(message.id || '');
      if (this.ended && id !== this.endId) {
        if (this.watching) this.movedOn = true;
        this.endId = ''; // 开始盯之前：别的 Stop 钩子让这一轮接着做了，以后面的结尾为准
      }
      this.lastAssistant = String(e.uuid || '');
      for (const b of blocks) {
        if (b.type === 'text' && String(b.text || '').trim()) this.lastText = String(b.text);
        if (b.type !== 'tool_use') continue;
        this.tools.add(String(b.name || ''));
        if (b.name === 'AskUserQuestion') this.asks.add(String(b.id));
      }
      if (!this.ended && endsTurn(message)) this.endId = id || '?';
    } else if (e.type === 'user') {
      if (e.isMeta === true) return; // 附带信息，不是输入
      for (const b of blocks) {
        if (b.type === 'tool_result' && this.asks.has(String(b.tool_use_id)) && !NO_ANSWER.test(textOf(b.content))) this.answered = true;
      }
      const typed = typeof message.content === 'string' && message.content.trim() !== '';
      const blocksIn = blocks.length > 0 && !blocks.some((b) => b.type === 'tool_result');
      if (!typed && !blocksIn) return;
      const text = typed ? message.content : blocks.map((b) => (b.type === 'text' ? String(b.text || '') : '')).join('\n');
      if (isCommandRecord(text)) return;
      if (this.watching) this.movedOn = true;
      this.newTurn(text);
    }
  }

  /** 从头读一遍；读不了就抛异常 */
  start() {
    const offset = eachLine(
      this.path,
      (line) => {
        if (!line.includes('"assistant"') && !line.includes('"user"')) return;
        try {
          this.ingest(JSON.parse(line));
        } catch {}
      },
      { partial: false },
    );
    this.reader = new TailReader(this.path, offset);
    this.watching = true;
  }

  /** 读新增的记录 */
  poll() {
    if (!this.reader) return;
    try {
      for (const e of this.reader.read()) this.ingest(e);
    } catch (err) {
      if (!this.warned) log(`读会话记录失败，稍后再试: ${err.message}`);
      this.warned = true;
    }
  }
}

// ---------------------------------------------------------------- Claude 桌面端的会话

const HOST_SESSION_ID = /^local_[A-Za-z0-9-]{1,80}$/;

/**
 * Claude 桌面端给这个会话记的文件（<数据目录>/claude-code-sessions/<账号>/<组织>/local_….json），
 * 里面的 answerBox 是它画在答复下面的提问框。不是桌面端开的会话、找不到都返回空串。
 * 桌面端开的 Claude Code 进程（钩子也一样）带着 CLAUDE_CODE_HOST_SESSION_ID、CLAUDE_CODE_ACCOUNT_UUID、
 * CLAUDE_CODE_ORGANIZATION_UUID，还有 CLAUDE_CODE_EXECPATH（<数据目录>/claude-code/<版本>/<哈希>/claude.exe，
 * 数据目录就从它往上找）。找不到时再试常见的数据目录：安装包版 %APPDATA%\Claude，商店版 %LOCALAPPDATA%\Claude-Data\claude_<包名>，
 * macOS ~/Library/Application Support/Claude（2026-12-05 桌面端 18.35363 实测）
 */
function desktopSessionFile(env = process.env, platform = process.platform, home = os.homedir()) {
  const id = String(env.CLAUDE_CODE_HOST_SESSION_ID || '');
  const account = String(env.CLAUDE_CODE_ACCOUNT_UUID || '');
  const org = String(env.CLAUDE_CODE_ORGANIZATION_UUID || '');
  if (!HOST_SESSION_ID.test(id) || !safeId(account) || !safeId(org)) return '';
  const roots = [];
  const parts = String(env.CLAUDE_CODE_EXECPATH || '').split(/[\\/]/);
  const at = parts.lastIndexOf('claude-code');
  if (at > 0) roots.push(parts.slice(0, at).join(platform === 'win32' ? '\\' : '/'));
  if (platform === 'darwin') roots.push(path.join(home, 'Library', 'Application Support', 'Claude'));
  else if (platform === 'win32') {
    roots.push(path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude'));
    const data = path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Claude-Data');
    try {
      for (const n of fs.readdirSync(data)) roots.push(path.join(data, n));
    } catch {}
  }
  for (const root of roots) {
    const p = path.join(root, 'claude-code-sessions', account, org, `${id}.json`);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return '';
}

module.exports = {
  DIR,
  approvalsDir,
  installed,
  hostAlive,
  log,
  readPayload,
  writeJson,
  newId,
  safeId,
  file,
  readJson,
  writeJsonAtomic,
  finish,
  processAlive,
  sleep,
  asObj,
  isObj,
  readTail,
  eachLine,
  sessionTitle,
  ToolUseWatch,
  isCommandRecord,
  TurnWatch,
  NO_ANSWER,
  textOf,
  LastTurn,
  desktopSessionFile,
};
