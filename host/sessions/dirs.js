'use strict';
/**
 * 手机上"新建环境"时浏览电脑上的文件夹（协议文档 2.9 的 list-dirs、mkdir，说明见 docs/07 第 9 节）。
 *
 *   - list('')：最上一层，不列内容，给"常用位置"（已有环境所在的上一级目录）、用户目录、桌面、文档和各个磁盘；
 *   - list(目录)：列出它下面的子文件夹（只列文件夹，不列文件），并告诉手机这个目录 Claude 信任过没有、
 *     已经是哪些环境的工作目录；
 *   - mkdir(目录, 名字)：在目录下建一个空文件夹。
 *
 * "信任过"读的是 Claude Code 的 ~/.claude.json：projects 里这个目录（或它的某一级上级目录）的 hasTrustDialogAccepted。
 * Claude 桌面端点"信任工作区"时写的也是这里（docs/07 第 9 节）。只读，不改。
 * 纯 Node，fs、用户目录、环境列表都能换掉，有单元测试（test/sessions-dirs.test.js）。
 */
const fsDefault = require('fs');
const os = require('os');
const path = require('path');

/** 一个目录最多列这么多个子文件夹，免得消息太大 */
const MAX_DIRS = 1000;
/** 文件夹名字最长多少字 */
const MAX_NAME = 100;
/** 常用位置最多几个 */
const MAX_RECENT = 8;
/** 不列出来的系统文件夹 */
const HIDDEN = new Set(['system volume information', '$recycle.bin', 'config.msi', 'recovery']);
/** Windows 不让用的文件名 */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const win = path.win32;

/** 规范成"盘符:\..."的绝对路径；不是本地磁盘上的绝对路径（比如网络路径 \\server\share、相对路径）返回 null */
function normalize(p) {
  if (typeof p !== 'string' || !p || p.length > 1000 || p.includes('\0')) return null;
  // 只认"盘符:\"开头的；"F:"（不带斜杠）在 Windows 上指 F 盘的"当前目录"，不收
  if (!/^[A-Za-z]:[\\/]/.test(p)) return null;
  let r = win.resolve(p);
  if (!/^[A-Za-z]:\\/.test(r)) return null;
  r = r[0].toUpperCase() + r.slice(1);
  // 盘符根目录保留结尾的反斜杠（F:\），其它去掉
  return r.length > 3 ? r.replace(/\\+$/, '') : r;
}

/** 上一级目录；盘符根目录的上一级是最上一层（''） */
function parentOf(p) {
  if (p.length <= 3) return '';
  return normalize(win.dirname(p));
}

/** 文件夹名字合不合法（Windows 的规矩），合法返回去掉首尾空白的名字，否则 null */
function validName(name) {
  if (typeof name !== 'string') return null;
  const n = name.trim();
  if (!n || n.length > MAX_NAME || n === '.' || n === '..') return null;
  if (/[<>:"/\\|?*\x00-\x1f]/.test(n)) return null;
  if (/[. ]$/.test(n)) return null;
  if (RESERVED.test(n)) return null;
  return n;
}

/** 比较目录用：统一成反斜杠、不分大小写、去掉结尾斜杠 */
const key = (p) => String(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/**
 * @param {object} [opts]
 * @param {typeof import('fs')} [opts.fs]
 * @param {string} [opts.home] 用户目录
 * @param {() => {name: string, folder: string, lastUsedAt?: number}[]} [opts.presets] Claude 里已有的环境
 * @param {string} [opts.claudeJson] Claude Code 的全局配置（记着哪些目录信任过）
 * @param {string[]|(() => string[])} [opts.driveLetters] 要列的盘符（被控端给的是 win32.localDrives：只要本地磁盘，
 *   不碰断开的网络盘）；不给时 C 到 Z 都试一遍
 */
function createDirs({ fs = fsDefault, home = os.homedir(), presets = () => [], claudeJson = path.join(home, '.claude.json'), driveLetters } = {}) {
  const isDir = (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };

  let trustCache = null; // { mtimeMs, size, keys: Set<string> }
  /** ~/.claude.json 里信任过的目录（规范成 key） */
  function trustedKeys() {
    let st;
    try {
      st = fs.statSync(claudeJson);
    } catch {
      trustCache = null;
      return new Set();
    }
    if (trustCache && trustCache.mtimeMs === st.mtimeMs && trustCache.size === st.size) return trustCache.keys;
    const keys = new Set();
    try {
      const j = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
      const projects = j && typeof j.projects === 'object' && j.projects ? j.projects : {};
      for (const [k, v] of Object.entries(projects)) if (v && v.hasTrustDialogAccepted === true) keys.add(key(k));
    } catch {}
    trustCache = { mtimeMs: st.mtimeMs, size: st.size, keys };
    return keys;
  }

  /** 这个目录或它的某一级上级目录在 Claude Code 里信任过 */
  function isTrusted(folder) {
    const p = normalize(folder);
    if (!p) return false;
    const keys = trustedKeys();
    for (let q = p; q; q = parentOf(q)) {
      if (keys.has(key(q))) return true;
    }
    return false;
  }

  function envList() {
    try {
      const list = presets();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  /** 最上一层：常用位置、用户目录、桌面、文档、磁盘。{ label, path, kind } */
  function places() {
    const out = [];
    const seen = new Set();
    const add = (label, p, kind) => {
      const n = normalize(p);
      if (!n || seen.has(key(n)) || !isDir(n)) return;
      seen.add(key(n));
      out.push({ label, path: n, kind });
    };
    // 已有环境的上一级目录，按最近用过排：新项目多半和老项目放在一起
    const envs = envList()
      .filter((e) => normalize(e.folder))
      .sort((a, b) => (Number(b.lastUsedAt) || 0) - (Number(a.lastUsedAt) || 0));
    let recent = 0;
    for (const e of envs) {
      const up = parentOf(normalize(e.folder));
      if (!up || seen.has(key(up))) continue;
      add(up, up, 'recent');
      if (++recent >= MAX_RECENT) break;
    }
    add('用户目录', home, 'home');
    add('桌面', win.join(home, 'Desktop'), 'home');
    add('文档', win.join(home, 'Documents'), 'home');
    let letters = null;
    try {
      letters = typeof driveLetters === 'function' ? driveLetters() : driveLetters;
    } catch {}
    for (const l of letters || 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('')) add(`${l}:`, `${l}:\\`, 'drive');
    return out;
  }

  /**
   * 列一个目录：{ ok: true, path, parent, dirs, more, trusted, envs } 或 { ok: false, code }。
   * path 为空串时是最上一层：{ ok: true, path: '', parent: null, dirs: [], places }
   */
  function list(p) {
    if (p === '' || p === undefined || p === null) return { ok: true, path: '', parent: null, dirs: [], places: places() };
    const dir = normalize(p);
    if (!dir) return { ok: false, code: 'bad-request' };
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return { ok: false, code: errCode(err) };
    }
    const names = [];
    for (const e of entries) {
      // 只列真的文件夹：跳过文件和链接（用户目录里有一堆"Application Data"之类打不开的旧式链接）
      if (!e.isDirectory() || (typeof e.isSymbolicLink === 'function' && e.isSymbolicLink())) continue;
      if (e.name.startsWith('$') || HIDDEN.has(e.name.toLowerCase())) continue;
      names.push(e.name);
    }
    // 以点开头的（.git、.vscode、Temp 里成百个 .tmpXXXX 之类，一般是隐藏的）排在最后，免得把要找的挤到很后面
    names.sort((a, b) => (a[0] === '.') - (b[0] === '.') || a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' }));
    const envs = envList()
      .filter((e) => key(e.folder) === key(dir))
      .map((e) => e.name);
    return {
      ok: true,
      path: dir,
      parent: parentOf(dir),
      dirs: names.slice(0, MAX_DIRS),
      more: names.length > MAX_DIRS,
      trusted: isTrusted(dir),
      envs,
    };
  }

  /** 在 parent 下建一个空文件夹：{ ok: true, path } 或 { ok: false, code } */
  function mkdir(parent, name) {
    const dir = normalize(parent);
    const n = validName(name);
    if (!dir) return { ok: false, code: 'bad-request' };
    if (!n) return { ok: false, code: 'bad-name' };
    if (!isDir(dir)) return { ok: false, code: 'not-found' };
    const target = win.join(dir, n);
    try {
      fs.mkdirSync(target);
    } catch (err) {
      return { ok: false, code: errCode(err) };
    }
    return { ok: true, path: target };
  }

  return { list, mkdir, isTrusted, places };
}

function errCode(err) {
  const c = err && err.code;
  if (c === 'ENOENT' || c === 'ENOTDIR') return 'not-found';
  if (c === 'EACCES' || c === 'EPERM') return 'denied';
  if (c === 'EEXIST') return 'exists';
  return 'failed';
}

module.exports = { createDirs, normalize, parentOf, validName, MAX_DIRS, MAX_NAME };
