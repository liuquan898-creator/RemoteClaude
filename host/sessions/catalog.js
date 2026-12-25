'use strict';
/**
 * Claude 桌面端的环境和会话目录（协议文档 2.5，说明见 docs/07-claude-sessions.md）。
 *
 * 读的是 Claude 桌面端自己的本地记录，不是公开接口，Claude 升级后格式可能变：
 *   - 数据目录：%LOCALAPPDATA%\Claude-Data\claude_<包名>（商店版），或 %APPDATA%\Claude（安装包版），
 *     或者正在运行的 Claude 另外指定的（多账号启动器，claudehomes.js）；
 *     macOS 上是 ~/Library/Application Support/Claude，或者 Claude 启动参数里的 --user-data-dir（platform/darwin/claude.js）
 *   - ccd-session-presets.json：保存的环境（名字、工作目录）
 *   - claude-code-sessions\<账号>\<组织>\local_*.json：每个会话一个文件（标题、目录、所属环境、最后活动时间、是否归档）
 *   - session-popouts.json：哪些会话开成了单独窗口（两种格式，见 readPopouts）
 * 读不到或格式不对时当作没有，不抛错。
 */
const fs = require('fs');
const path = require('path');

/** 一次最多发给控制端的会话数，免得消息太大 */
const MAX_SESSIONS = 400;
const MAX_TITLE = 200;

/** 可能的数据目录，只留下里面有会话记录的 */
function candidateDataDirs(env = process.env, platform = process.platform) {
  const dirs = [];
  if (platform === 'darwin') dirs.push(...require('../platform/darwin/claude').dataDirs());
  else if (env.LOCALAPPDATA) {
    const base = path.join(env.LOCALAPPDATA, 'Claude-Data');
    let names = [];
    try {
      names = fs.readdirSync(base);
    } catch {}
    for (const n of names) if (n.startsWith('claude_')) dirs.push(path.join(base, n));
  }
  if (platform !== 'darwin' && env.APPDATA) dirs.push(path.join(env.APPDATA, 'Claude'));
  return dirs.filter((d) => isDir(path.join(d, 'claude-code-sessions')));
}

/**
 * 找 Claude 桌面端的数据目录；有几个时取最近用过的那个，找不到返回 null。
 * running 是正在运行的 Claude 用的数据目录：里面有不在平常位置的，就只在这几个里找——平常位置的是以前留下的
 */
function findDataDir(env = process.env, platform = process.platform, running = []) {
  const usual = candidateDataDirs(env, platform);
  const live = running.filter((d) => isDir(path.join(d, 'claude-code-sessions')));
  const moved = live.some((d) => !usual.some((u) => u.toLowerCase() === d.toLowerCase()));
  let best = null;
  let bestAt = -1;
  for (const d of moved ? live : usual) {
    const at = Math.max(mtime(path.join(d, 'session-popouts.json')), mtime(path.join(d, 'claude-code-sessions')));
    if (at > bestAt) {
      best = d;
      bestAt = at;
    }
  }
  return best;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function mtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return -1;
  }
}

/** 按修改时间缓存解析结果：会话文件有一百多个，每次都重新解析太慢 */
const jsonCache = new Map(); // file -> { mtimeMs, size, data }

function readJson(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    jsonCache.delete(file);
    return null;
  }
  const hit = jsonCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  jsonCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}

const str = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (Number.isFinite(v) ? v : 0);

/**
 * session-popouts.json 里开成单独窗口的会话：[{ sessionId, title }]。两种格式：
 *   - 第 1 版（Claude 6.x）：popouts[] 的 sessionId、title；
 *   - 第 2 版（Claude 18.35363 上 2026-12-04 发现，Claude 自己读到第 1 版会转成它）：windows[]，会话窗口那一项
 *     kind 是 "session"、key 是会话编号、view 是一段 JSON 字符串，标题是它的 title。同一个列表里还有
 *     kind 为 "pane"（会话里的分栏开成的窗口）、"project" 的，不是会话窗口，不要。
 * 第 2 版是 Claude 下次启动时恢复窗口用的（读程序包看到的）：窗口有变化后约 1 秒写一次，没有窗口时删掉文件；
 * Claude 刚启动的一阵里像是还会带着上次没恢复的窗口。所以这里只说明"可能开着"，认窗口时还要看屏幕上有没有。
 */
function readPopouts(pop) {
  if (Array.isArray(pop.popouts)) {
    return pop.popouts.filter((p) => p && str(p.sessionId)).map((p) => ({ sessionId: str(p.sessionId), title: str(p.title) }));
  }
  if (Array.isArray(pop.windows)) {
    return pop.windows
      .filter((w) => w && w.kind === 'session' && str(w.key))
      .map((w) => ({ sessionId: str(w.key), title: viewTitle(w.view) }));
  }
  return [];
}

/** 第 2 版窗口记录里 view 的标题：view 是 JSON 字符串（也认直接是对象的），读不出来是空串 */
function viewTitle(view) {
  let v = view;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return '';
    }
  }
  return v && typeof v === 'object' ? str(v.title) : '';
}

/** 读出原始记录：{ account, presets, sessions, popouts }；数据目录不对时各项为空 */
function loadRecords(dataDir) {
  const out = { account: '', presets: [], sessions: [], popouts: [] };
  if (!dataDir) return out;
  const sessRoot = path.join(dataDir, 'claude-code-sessions');
  const pop = readJson(path.join(dataDir, 'session-popouts.json'));
  let accounts = [];
  try {
    accounts = fs.readdirSync(sessRoot).filter((n) => isDir(path.join(sessRoot, n)));
  } catch {}
  // 当前登录的账号：窗口记录里写着；没有时取最近有变动的那个
  let account = pop && accounts.includes(str(pop.accountUuid)) ? str(pop.accountUuid) : '';
  if (!account) {
    account = accounts.map((a) => [a, mtime(path.join(sessRoot, a))]).sort((x, y) => y[1] - x[1])[0]?.[0] || '';
  }
  if (!account) return out;
  out.account = account;

  // 第 2 版里账号是可选的（Claude 拿不到当前账号时不写）
  if (pop && (str(pop.accountUuid) === account || !pop.accountUuid)) out.popouts = readPopouts(pop);

  const presetsFile = readJson(path.join(dataDir, 'ccd-session-presets.json'));
  const mine = presetsFile && presetsFile.byAccount && presetsFile.byAccount[account];
  if (mine && Array.isArray(mine.presets)) {
    out.presets = mine.presets
      .filter((p) => p && str(p.id) && str(p.name))
      .map((p) => ({
        id: str(p.id),
        name: str(p.name),
        folder: str(p.target && p.target.cwd),
        kind: str(p.target && p.target.kind),
        lastUsedAt: num(p.lastUsedAt),
      }));
  }

  const acctDir = path.join(sessRoot, account);
  let orgs = [];
  try {
    orgs = fs.readdirSync(acctDir).filter((n) => isDir(path.join(acctDir, n)));
  } catch {}
  for (const org of orgs) {
    const dir = path.join(acctDir, org);
    let files = [];
    try {
      files = fs.readdirSync(dir);
    } catch {}
    for (const f of files) {
      if (!/^local_[A-Za-z0-9-]+\.json$/.test(f)) continue;
      const j = readJson(path.join(dir, f));
      if (!j || typeof j !== 'object' || str(j.sessionId) !== f.slice(0, -5)) continue;
      out.sessions.push({
        id: str(j.sessionId),
        // Claude Code 自己的会话编号（钩子收到的 session_id），审批要靠它找到桌面端的会话标题
        cli: str(j.cliSessionId),
        title: str(j.title).slice(0, MAX_TITLE),
        folder: str(j.originCwd) || str(j.cwd),
        env: str(j.startedFromEnvironmentId),
        archived: j.isArchived === true,
        parent: parentOf(j),
        at: num(j.lastActivityAt) || num(j.createdAt),
      });
    }
  }
  return out;
}

/**
 * 哪个会话派生了它：桌面端在会话记录的 spawnedFrom 里写着（Claude 启动的子会话、从卡片启动的、旁支对话都有）。
 * 用户自己分叉出来的（userFork）不算子会话。没有返回空串
 */
function parentOf(j) {
  const from = j.spawnedFrom;
  return from && typeof from === 'object' && from.userFork !== true ? str(from.sessionId) : '';
}

/**
 * 会话编号 -> [它自己, 父会话, 再上一级……]。父会话的记录没了也列出它的编号，再往上就断了
 * @param {{ id: string, parent: string }[]} sessions loadRecords 读出来的会话（含已归档的）
 * @returns {(id: string) => string[]}
 */
function lineageOf(sessions) {
  const parents = new Map(sessions.map((s) => [s.id, s.parent]));
  return (id) => {
    const out = [];
    for (let cur = id; cur && !out.includes(cur); cur = parents.get(cur)) out.push(cur);
    return out;
  };
}

/** 一个会话的记录文件的内容，没有返回 null */
function readSession(dataDir, sessionId) {
  if (!dataDir || !/^local_[A-Za-z0-9-]+$/.test(sessionId)) return null;
  const root = path.join(dataDir, 'claude-code-sessions');
  const subdirs = (dir) => {
    try {
      return fs.readdirSync(dir).map((n) => path.join(dir, n)).filter(isDir);
    } catch {
      return [];
    }
  };
  for (const org of subdirs(root).flatMap(subdirs)) {
    const j = readJson(path.join(org, sessionId + '.json'));
    if (j && typeof j === 'object' && j.sessionId === sessionId) return j;
  }
  return null;
}

/**
 * 会话里的一张"建议的任务"卡片（Claude 提议新开一个会话）：{ state, title, tldr, cli, sessionTitle, same }，会话记录没了是 null。
 * 还挂着的在 backgroundTaskSuggestions 里，了结的只在 resolvedBackgroundTaskSuggestions 里留一个结局
 * （Claude 19.58133 实测：started、started_notified、dismissed、expired）。
 * state：open 还挂着、started 启动了、dismissed 忽略了或者在原会话里做了、expired 过期了、missing 没有这张、archived 会话归档了
 * same：还挂着的卡片里和它同名的有几张（含它自己）
 */
function readProposal(dataDir, sessionId, taskId) {
  const j = readSession(dataDir, sessionId);
  if (!j) return null;
  const hanging = (Array.isArray(j.backgroundTaskSuggestions) ? j.backgroundTaskSuggestions : []).filter((x) => x && x.id);
  const open = hanging.find((x) => x.id === taskId);
  const end = str(j.resolvedBackgroundTaskSuggestions && j.resolvedBackgroundTaskSuggestions[taskId]);
  let state = open ? 'open' : end.startsWith('started') ? 'started' : end || 'missing';
  if (open && j.isArchived === true) state = 'archived';
  return {
    state,
    title: str(open && open.title),
    tldr: str(open && open.tldr),
    cli: str(j.cliSessionId),
    sessionTitle: str(j.title).slice(0, MAX_TITLE),
    same: open ? hanging.filter((x) => str(x.title).trim() === str(open.title).trim()).length : 0,
  };
}

/** 比较目录用：去掉结尾的斜杠，不分大小写（Windows 的路径不分大小写） */
function folderKey(p) {
  return str(p).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

function baseName(p) {
  const parts = str(p).split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : str(p);
}

/** Claude 给"无文件夹"会话建的临时目录 */
const isScratch = (folder) => /[\\/]scratch-workspaces[\\/]/i.test(folder);

/**
 * 把会话按环境分组，给控制端显示。规则：
 *   1. 会话记着从哪个环境开的，就归到那个环境；
 *   2. 没记（或那个环境已删）的，工作目录和某个环境相同就归到它；
 *   3. 都不是的按工作目录分组（不能在这组里新建），Claude 的临时目录归到"无文件夹"。
 * 已归档的会话不列。组按最近活动排，没有会话的环境排在最后；组内按最近活动排。
 *
 * mark：给一个会话多带几个字段（托管的标记，被控端的 main.js 给），没有要带的返回空对象。
 *
 * @returns {{ key: string, name: string, folder: string, env: string|null, sessions: {id,title,at,open}[] }[]}
 */
function buildGroups({ presets = [], sessions = [], popouts = [] }, mark = () => ({})) {
  const open = new Set(popouts.map((p) => p.sessionId));
  const envById = new Map(presets.map((p) => [p.id, p]));
  // 同一个目录有几个环境时，归到最近用过的那个
  const envByFolder = new Map();
  for (const p of [...presets].sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
    const k = folderKey(p.folder);
    if (k && !envByFolder.has(k)) envByFolder.set(k, p);
  }

  const groups = new Map();
  for (const p of presets) {
    groups.set('env:' + p.id, { key: 'env:' + p.id, name: p.name, folder: p.folder, env: p.id, sessions: [], usedAt: p.lastUsedAt });
  }
  const live = sessions.filter((s) => !s.archived).sort((a, b) => b.at - a.at).slice(0, MAX_SESSIONS);
  for (const s of live) {
    let key = envById.has(s.env) ? 'env:' + s.env : '';
    if (!key && envByFolder.has(folderKey(s.folder))) key = 'env:' + envByFolder.get(folderKey(s.folder)).id;
    if (!key) {
      if (!s.folder || isScratch(s.folder)) {
        key = 'scratch';
        if (!groups.has(key)) groups.set(key, { key, name: '无文件夹', folder: '', env: null, sessions: [], usedAt: 0 });
      } else {
        key = 'dir:' + folderKey(s.folder);
        if (!groups.has(key)) groups.set(key, { key, name: baseName(s.folder), folder: s.folder, env: null, sessions: [], usedAt: 0 });
      }
    }
    groups.get(key).sessions.push({ id: s.id, title: s.title, at: s.at, open: open.has(s.id), ...mark(s) });
  }

  const latest = (g) => (g.sessions.length ? g.sessions[0].at : 0);
  return [...groups.values()]
    .sort((a, b) => {
      const la = latest(a);
      const lb = latest(b);
      if (!la !== !lb) return la ? -1 : 1;
      return la || lb ? lb - la : b.usedAt - a.usedAt;
    })
    .map(({ usedAt, ...g }) => g);
}

module.exports = { findDataDir, loadRecords, readProposal, buildGroups, lineageOf, folderKey, MAX_SESSIONS };
