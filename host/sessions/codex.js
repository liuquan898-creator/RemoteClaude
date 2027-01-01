'use strict';
// 只读本机桌面会话的元数据。用 Codex 自己的链接切换聊天，不启动第二个 app-server，也不读对话正文或登录凭据。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { MAX_SESSIONS } = require('./catalog');
const { uniqueTitle } = require('./codex-windows');
const { createNewChat } = require('./codex-new');

const homeDir = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const threadId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const isCodexId = (s) => typeof s === 'string' && s.startsWith('codex:');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readThreads(home = homeDir(), { reminders = false, verifyId, createdSince } = {}) {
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
    // 列表有条数限制。输入前单独查目标及所有本机未归档记录中的重名项，避免漏掉列表外的同名聊天。
    if (verifyId !== undefined) {
      if (!threadId.test(verifyId)) return [];
      return db.prepare("SELECT id, substr(" + title + ",1,200) AS title FROM threads WHERE archived = 0 AND " +
        title + " = (SELECT " + title + " FROM threads WHERE id = ? AND archived = 0 AND " + source + " " + user + ") LIMIT 2")
        .all(verifyId);
    }
    // 跟踪手机刚新建的聊天只看创建时间。已有聊天收到回复也会刷新 updated_at。
    if (createdSince !== undefined) {
      if (!Number.isSafeInteger(createdSince) || !columns.has('originator') || !user) return [];
      const ms = columns.has('created_at_ms');
      if (!ms && !columns.has('created_at')) return [];
      // 旧库只有秒级时间。升级后部分记录的毫秒列为空或仍存秒，靠新建前的编号快照排除同秒旧记录。
      const seconds = columns.has('created_at') ? 'created_at' : 'created_at_ms';
      const since = ms ? '(created_at_ms >= ? OR ((created_at_ms IS NULL OR created_at_ms < 10000000000) AND ' +
        seconds + ' >= ?))' : 'created_at >= ?';
      const sec = Math.floor(createdSince / 1000);
      return db.prepare("SELECT id, substr(" + title + ",1,200) AS title, cwd FROM threads " +
        "WHERE archived = 0 AND " + source + " " + user + " AND " + since).all(...(ms ? [createdSince, sec] : [sec]));
    }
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

function createCodex({ enabled, native, openUrl, log, read = readThreads, isDir = (p) => fs.statSync(p).isDirectory(),
  wait = sleep, answerView, bindings, closures, pendingRestore, prepareNavigation, now = Date.now }) {
  let busy = false;
  let generation = 0;
  function groups() {
    try {
      return buildGroups(read());
    } catch (err) {
      log('无法读取 Codex 会话索引：' + err.message);
      return buildGroups([]);
    }
  }
  function list(claude, openIds) {
    if (!enabled()) return claude;
    const local = groups();
    if (bindings) {
      for (const group of local) for (const session of group.sessions) {
        session.open = openIds?.has(session.id) ?? !!bindings.lookup(session.id)?.separate;
      }
    }
    const merged = [...claude.groups, ...local];
    merged.sort((a, b) => (b.sessions[0]?.at || 0) - (a.sessions[0]?.at || 0));
    return { available: true, groups: merged };
  }
  function windows() {
    if (!enabled()) return [];
    return native.enumCodexWindows().map((w) => {
      const popup = bindings?.forWindow(w.hwnd, w.pid);
      // 使用列表快照时，等所有副本都排好序、编好号，再按最终展示的名称决定能否关窗。
      return { ...w, codex: true, title: popup?.title || windowTitle(w.title), closable: !closures && !!popup && !w.minimized };
    });
  }
  function accepts(hwnd) {
    return enabled() && Number.isSafeInteger(hwnd) && hwnd > 0 && native.isCodexWindow(hwnd);
  }
  function titleFor(sid) {
    if (!enabled() || !threadId.test(sid)) return '';
    const row = read().find((r) => r.id === sid);
    return row?.title ? 'Codex · ' + row.title : '';
  }
  function identity(id) {
    const uuid = id.slice('codex:'.length);
    return uniqueTitle(read(undefined, { verifyId: uuid }), uuid);
  }
  function windowContext(id, valid) {
    return {
      valid,
      identity: () => {
        try { return identity(id); } catch { return ''; }
      },
      // 首次发言到子窗加载完成之间，Codex 可能把首句改成摘要。只按原会话编号取当前唯一标题。
      currentSession() {
        try {
          const uuid = id.slice(6);
          const rows = read(undefined, { verifyId: uuid });
          if (!uniqueTitle(rows, uuid)) return null;
          return { id, title: rows.find((r) => r.id === uuid).title };
        } catch { return null; }
      },
    };
  }
  const newChat = createNewChat({
    native, bindings, enabled, wait, now, identity,
    recent: (createdSince) => buildGroups(read(undefined, { createdSince })),
    async open(session, hash, source, valid) {
      // 等第一条消息和标题落库期间不占用导航锁，确认要操作桌面时才加锁。
      if (busy) return null;
      busy = true;
      generation++;
      try { return await bindings.opened(session, hash, source, windowContext(session.id, valid)); }
      finally { busy = false; }
    },
  });
  // 控制端仅传会话编号。输入时从本机重新确认标题没有变成重名或已归档。
  async function verify(hwnd, binding, requireFront = true, allowPreview = false) {
    if (!binding) return true;
    if (busy || !bindings || !accepts(hwnd) || !isCodexId(binding.id) ||
        !threadId.test(binding.id.slice(6)) || !Number.isSafeInteger(binding.pid)) return false;
    try {
      const before = generation;
      const hash = identity(binding.id);
      return !!hash && await bindings.check(hwnd, binding.pid, hash, requireFront, allowPreview) &&
        before === generation && !busy && accepts(hwnd);
    } catch { return false; }
  }
  // 关闭与导航共用同一把锁。使用列表快照时不能退回旧的手机登记，改名或撤销后需要重新列出。
  async function closeWindow(hwnd, title) {
    const refused = { ok: false, code: 'not-closable' };
    const changed = { ok: false, code: 'changed' };
    if (busy || !bindings || !accepts(hwnd)) return refused;
    const pid = native.windowPid(hwnd);
    const registry = closures || bindings;
    const popup = registry.forWindow(hwnd, pid);
    if (!popup) return refused;
    const minimized = native.isIconic(hwnd);
    if (!closures && minimized) return refused;
    if (title !== popup.title || (closures && minimized !== popup.minimized)) return changed;
    newChat.cancel();
    busy = true;
    generation++;
    try {
      const hash = identity(popup.id);
      if (!hash || hash !== popup.hash) return changed;
      // 最小化窗口不还原、不激活。关窗时重新读取当前状态对应的页头或文档。
      const matches = await bindings.checkWindow(hwnd, pid, hash, minimized);
      if (!matches || hash !== identity(popup.id) || registry.forWindow(hwnd, pid) !== popup ||
          native.isIconic(hwnd) !== minimized || !accepts(hwnd)) return changed;
      if (!native.postClose(hwnd)) return { ok: false, code: 'failed' };
      for (let i = 0; i < 60; i++) {
        await wait(50);
        if (!native.isCodexWindow(hwnd) || native.windowPid(hwnd) !== pid) {
          closures?.destroyed(hwnd);
          bindings.lookup(popup.id);
          return { ok: true, title };
        }
      }
      return { ok: false, code: 'still-open' };
    } catch { return { ok: false, code: 'failed' }; }
    finally { busy = false; }
  }
  async function navigate(id, isNew, onReady) {
    const missing = { ok: false, code: 'not-found' };
    if (!enabled() || !isCodexId(id)) return missing;
    if (busy) return { ok: false, code: 'busy' };
    newChat.cancel();
    busy = true;
    generation++;
    try {
      // 升级交接期间旧子窗的身份可能仍在核对，等候时也保留导航锁，避免连点新开多份。
      if (!onReady && bindings) {
        const restoring = pendingRestore?.();
        if (restoring) await restoring;
        if (!enabled()) return missing;
      }
      const all = groups();
      const sessions = all.flatMap((g) => g.sessions);
      let session, hash;
      let url;
      if (isNew) {
        const g = all.find((g) => g.env === id);
        if (!g) return missing;
        if (g.folder) {
          try { if (!isDir(g.folder)) return missing; } catch { return missing; }
        }
        url = 'codex://threads/new' + (g.folder ? '?path=' + encodeURIComponent(g.folder) : '');
      } else {
        session = sessions.find((s) => s.id === id);
        if (!session) return missing;
        if (bindings) {
          hash = uniqueTitle(sessions, id);
          if (hash && identity(id) !== hash) hash = '';
          if (!onReady) {
            if (!hash) return { ok: false, code: 'codex-changed' };
            const reused = await bindings.reuse(session, hash, windowContext(id));
            if (reused) return reused;
          }
        }
        url = 'codex://threads/' + id.slice('codex:'.length);
      }
      // 只有答题需要临时导航。「打开会话」与「新建」仍按用户要求停在目的页。
      const view = onReady && !isNew && answerView
        ? await answerView.remember(id, sessions, { bindings, hash }) : null;
      if (view?.interrupted || !enabled()) return { ok: false, code: 'no-codex' };
      // Codex 把链接交给最近激活的窗口。复用未命中时先切回主窗，避免改掉另一个子窗的聊天。
      // 临时答题有单独的前台保护、切换和返回流程。
      if (!onReady && prepareNavigation && (!await prepareNavigation() || !enabled())) {
        return { ok: false, code: 'codex-changed' };
      }
      const startedAt = now();
      if (!view?.current) await openUrl(url);
      // 链接通常复用主窗口。多窗口时等桌面端自己选中目标，不能按相同标题猜一个。
      let triedFocus = false;
      let previousPopup;
      const deadline = performance.now() + 5000;
      for (let i = 0; i < (onReady ? 24 : 60) && enabled(); i++) {
        if (!view?.current) await wait(i ? 200 : 500);
        const fg = native.foreground();
        const candidates = windows();
        const w = candidates.find((w) => w.hwnd === fg && !w.minimized);
        if (view?.current && (w?.hwnd !== view.current || (view.pid && w.pid !== view.pid))) break;
        if (w && onReady) {
          // 深链激活和页面渲染不同步。等待目标页头，不把旧前台的“没有题卡”当成原题过期。
          // 无唯一标题时沿用逐字核对原题的路径。只重试只读的定位，绝不重复准备或提交。
          const stillHere = async () => !hash || (await bindings.check(w.hwnd, w.pid, hash, true) &&
            enabled() && identity(id) === hash);
          if (!await stillHere()) {
            if (view?.current || performance.now() >= deadline) break;
            continue;
          }
          const started = performance.now();
          try {
            return await onReady(w.hwnd, stillHere);
          } finally {
            // 恢复失败不能让已经提交的答案被当作可重试。保留导航锁，避免覆盖下一次手动切换。
            try { await view?.finish?.(w.hwnd, started, openUrl); } catch { log('答题后未能恢复原窗口'); }
          }
        }
        if (w && bindings && session) {
          const result = await bindings.opened(session, hash, w, windowContext(id));
          if (result) return result;
        }
        if (w) {
          if (isNew && bindings) {
            // 新建链接可能复用上次弹出的窗口。仍停在旧页时等深链完成，连续两次旧页头消失后
            // 仅清除同一个登记，避免选窗时把新草稿错误绑定到上一条聊天。
            const popup = bindings.forWindow(w.hwnd, w.pid);
            if (popup) {
              if (performance.now() >= deadline) break;
              if (await bindings.check(w.hwnd, w.pid, popup.hash, true, true) || !enabled() ||
                  native.foreground() !== w.hwnd || native.windowPid(w.hwnd) !== w.pid || native.isIconic(w.hwnd)) {
                previousPopup = null;
                continue;
              }
              if (previousPopup !== popup) { previousPopup = popup; continue; }
              if (!bindings.release(popup)) continue;
              w.title = windowTitle(native.windowTitle(w.hwnd));
            }
            newChat.remember(w, id, sessions, startedAt);
          }
          return { ok: true, hwnd: w.hwnd, title: w.title, envOk: true, created: !!isNew };
        }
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
  return { accepts, windows, titleFor, list, navigate, verify, closeWindow, navigating: () => busy,
    afterSend: newChat.afterSend, cancelNew: newChat.cancel, hasPendingNew: newChat.pending };
}

module.exports = { createCodex, readThreads, buildGroups, localFolder, isCodexId, windowTitle, homeDir, threadId };
