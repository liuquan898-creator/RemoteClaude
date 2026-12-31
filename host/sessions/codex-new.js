'use strict';
const { uniqueTitle } = require('./codex-windows');

// 新建链接最初只有草稿。收到手机的发送按键或轻点后短暂等待索引，绝不代发消息。
const DRAFT_MS = 15 * 60 * 1000;
const POLL_MS = 650; // 桌面菜单操作要求最近 500 ms 没有输入。
const POLLS = 70;

function createNewChat({ native, bindings, enabled, wait, now, identity, recent, open }) {
  let draft;
  function cancel(hwnd) {
    if (hwnd === undefined || draft?.source.hwnd === hwnd) draft = null;
  }
  function remember(source, env, sessions, startedAt) {
    if (!Number.isSafeInteger(source.pid) || source.pid <= 0 || bindings.forWindow(source.hwnd, source.pid)) return;
    draft = { source, env, startedAt, before: new Set(sessions.map((s) => s.id)) };
  }
  function pending(hwnd) {
    return !!draft && draft.source.hwnd === hwnd && !draft.identified && now() - draft.startedAt < DRAFT_MS;
  }
  function candidate(d) {
    // 无项目时目录由桌面端决定，此时所有项目合计也只能有一个新增聊天。
    const fresh = recent(d.startedAt)
      .filter((g) => d.env === 'codex:new' || g.env === d.env)
      .flatMap((g) => g.sessions).filter((s) => !d.before.has(s.id));
    const session = fresh[0];
    if (fresh.length > 1 || (d.id && session?.id !== d.id)) {
      cancel(d.source.hwnd);
      return null;
    }
    if (session) d.id = session.id;
    return session;
  }
  async function afterSend(hwnd, stillCurrent = () => true, onIdentified) {
    if (!pending(hwnd)) return null;
    const d = draft;
    // 点击也可能只是聚焦输入框。合并同一草稿的连续触发，没看到新记录时仍可再次等待。
    d.left = POLLS;
    d.input = Symbol();
    if (d.polling) return null;
    d.polling = true;
    const { pid } = d.source;
    const current = () => draft === d && enabled() && stillCurrent() && now() - d.startedAt < DRAFT_MS &&
      native.foreground() === hwnd && native.isCodexWindow(hwnd) && native.windowPid(hwnd) === pid &&
      !native.isIconic(hwnd) && !bindings.forWindow(hwnd, pid);
    try {
      while (d.left-- > 0) {
        const input = d.input;
        await wait(POLL_MS);
        if (!current()) break;
        if (input !== d.input) continue;
        const session = candidate(d);
        if (draft !== d) break;
        if (session) {
          const hash = uniqueTitle([session], session.id);
          if (hash && identity(session.id) === hash && await bindings.check(hwnd, pid, hash, true)) {
            if (input !== d.input) continue;
            // 标题探测和菜单操作都跨异步边界。核对期间切页、换进程、归档或新增重名均不弹窗。
            const valid = () => current() && candidate(d)?.id === session.id && identity(session.id) === hash;
            if (!valid() || bindings.lookup(session.id)?.separate) break;
            d.identified = true;
            onIdentified?.({ id: session.id, pid });
            if (!current()) break;
            return await open(session, hash, d.source, valid);
          }
        }
      }
      if (draft === d && !d.id && current()) d.polling = false;
    } finally {
      if (draft === d && d.polling) draft = null;
    }
    return null;
  }
  return { remember, pending, afterSend, cancel };
}

module.exports = { createNewChat };
