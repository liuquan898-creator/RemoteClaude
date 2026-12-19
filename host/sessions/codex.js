'use strict';
// 只读本机桌面会话的元数据。用 Codex 自己的链接切换聊天，不启动第二个 app-server，也不读对话正文或登录凭据。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { MAX_SESSIONS } = require('./catalog');

const homeDir = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const threadId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const isCodexId = (s) => typeof s === 'string' && s.startsWith('codex:');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readThreads(home = homeDir(), { reminders = false } = {}) {
  if (!fs.existsSync(home)) return [];
  const file = fs.readdirSync(home).filter((f) => /^state_\d+\.sqlite$/.test(f))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  if (!file) return [];
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(home, file), { readOnly: true });
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
    const title = columns.has('name') ? "coalesce(nullif(name,''),title)" : 'title';
    // 旧版桌面和 IDE 都写作 vscode。新库只取明确标作桌面端的，不把 CLI、子代理和自动化发给手机。
    const source = columns.has('originator') ? "originator = 'Codex Desktop'" : "source = 'vscode'";
    const user = columns.has('thread_source') ? "AND thread_source = 'user'" : '';
    // 提醒仅看明确标为桌面用户的近期会话。文件位置不能进入普通列表或发给控制端。
    if (reminders && (!columns.has('originator') || !user || !columns.has('rollout_path'))) return [];
    const extra = reminders ? 'rollout_path, ' : '';
    return db.prepare("SELECT id, " + extra + "substr(" + title + ",1,200) AS title, cwd, updated_at * 1000 AS at " +
      "FROM threads WHERE archived = 0 AND " + source + " " + user + " ORDER BY updated_at DESC LIMIT ?").all(reminders ? 24 : MAX_SESSIONS);
  } finally {
    db.close();
  }
}

// 链接只使用索引里已有的本地绝对路径；拒绝 UNC、设备路径和相对路径。
function localFolder(cwd, platform) {
  if (typeof cwd !== 'string' || /[\x00-\x1f]/.test(cwd)) return '';
  if (platform === 'win32') {
    const folder = cwd.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
    return /^[a-z]:[\\/]/i.test(folder) ? path.win32.normalize(folder) : '';
  }
  return /^\/[^/]/.test(cwd) ? path.posix.normalize(cwd) : '';
}

function buildGroups(rows, platform = process.platform) {
  const groups = new Map();
  function group(folder) {
    const key = platform === 'win32' ? folder.toLowerCase() : folder;
    if (!groups.has(key)) {
      const env = folder ? 'codex:project:' + createHash('sha256').update(key).digest('hex').slice(0, 32) : 'codex:new';
      const name = folder ? (folder.split(/[\\/]/).filter(Boolean).pop() || folder) : '新聊天';
      groups.set(key, { key: env, env, name: 'Codex · ' + name, folder, sessions: [] });
    }
    return groups.get(key);
  }
  for (const r of rows) {
    if (typeof r.id !== 'string' || !threadId.test(r.id)) continue;
    group(localFolder(r.cwd, platform)).sessions.push({
      id: 'codex:' + r.id, title: r.title || '未命名聊天', at: Number(r.at) || 0, open: false,
    });
  }
  group(''); // 没有历史记录时也能从手机开始
  return [...groups.values()];
}

function windowTitle(title) {
  return !title || /^(ChatGPT|Codex)$/i.test(title) ? 'Codex' : 'Codex · ' + title;
}

function createCodex({ enabled, native, openUrl, log, read = readThreads, isDir = (p) => fs.statSync(p).isDirectory(), wait = sleep, answerView }) {
  let busy = false;
  function groups() {
    try {
      return buildGroups(read());
    } catch (err) {
      log('无法读取 Codex 会话索引：' + err.message);
      return buildGroups([]);
    }
  }
  function list(claude) {
    if (!enabled()) return claude;
    const merged = [...claude.groups, ...groups()];
    merged.sort((a, b) => (b.sessions[0]?.at || 0) - (a.sessions[0]?.at || 0));
    return { available: true, groups: merged };
  }
  function windows() {
    if (!enabled()) return [];
    return native.enumCodexWindows().map((w) => ({ ...w, codex: true, title: windowTitle(w.title) }));
  }
  function accepts(hwnd) {
    return enabled() && Number.isSafeInteger(hwnd) && hwnd > 0 && native.isCodexWindow(hwnd);
  }
  function titleFor(sid) {
    if (!enabled() || !threadId.test(sid)) return '';
    const row = read().find((r) => r.id === sid);
    return row?.title ? 'Codex · ' + row.title : '';
  }
  async function navigate(id, isNew, onReady) {
    const missing = { ok: false, code: 'not-found' };
    if (!enabled() || !isCodexId(id)) return missing;
    if (busy) return { ok: false, code: 'busy' };
    busy = true;
    try {
      const all = groups();
      let url;
      if (isNew) {
        const g = all.find((g) => g.env === id);
        if (!g) return missing;
        if (g.folder) {
          try { if (!isDir(g.folder)) return missing; } catch { return missing; }
        }
        url = 'codex://threads/new' + (g.folder ? '?path=' + encodeURIComponent(g.folder) : '');
      } else {
        if (!all.some((g) => g.sessions.some((s) => s.id === id))) return missing;
        url = 'codex://threads/' + id.slice('codex:'.length);
      }
      // 只有答题需要临时导航。「打开会话」与「新建」仍按用户要求停在目的页。
      const view = onReady && !isNew && answerView
        ? await answerView.remember(id, all.flatMap((g) => g.sessions)) : null;
      if (view?.interrupted || !enabled()) return { ok: false, code: 'no-codex' };
      if (view?.current) return await onReady(view.current);
      await openUrl(url);
      // 链接通常复用主窗口。多窗口时等桌面端自己选中目标，不能按相同标题猜一个。
      let triedFocus = false;
      for (let i = 0; i < (onReady ? 24 : 60) && enabled(); i++) {
        await wait(i ? 200 : 500);
        const fg = native.foreground();
        const candidates = windows();
        const w = candidates.find((w) => w.hwnd === fg && !w.minimized);
        // 直到卡片提交完成前不接受第二次导航，防止操作过程中另一个控制端切换聊天。
        if (w && onReady) {
          const started = performance.now();
          try {
            return await onReady(w.hwnd);
          } finally {
            // 恢复失败不能让已经提交的答案被当作可重试。保留导航锁，避免覆盖下一次手动切换。
            try { await view?.finish(w.hwnd, started, openUrl); } catch { log('答题后未能恢复原窗口'); }
          }
        }
        if (w) return { ok: true, hwnd: w.hwnd, title: w.title, envOk: true, created: !!isNew };
        // Windows 可能处理了链接但没把应用切到前台。只剩唯一一个经核验的窗口时尝试一次，下一轮核实结果。
        if (!triedFocus && i >= 4 && candidates.length === 1 && accepts(candidates[0].hwnd)) {
          triedFocus = true;
          native.bringToFront(candidates[0].hwnd);
        }
      }
    } catch (err) {
      log('打开 Codex 失败：' + err.message);
    } finally {
      busy = false;
    }
    return { ok: false, code: 'no-codex' };
  }
  return { accepts, windows, titleFor, list, navigate, navigating: () => busy };
}

module.exports = { createCodex, readThreads, buildGroups, localFolder, isCodexId, windowTitle, homeDir, threadId };
