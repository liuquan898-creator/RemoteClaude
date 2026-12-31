'use strict';

// 只有发起打开、并实际选中来源窗口的连接可以跟随弹窗。标识仅在本机主进程和采集页面之间传递。
function createFollow({ codex, enabled, notify, log, later = setTimeout }) {
  const intents = new Map();
  const watching = new Map();
  let sequence = 0;
  let draft;
  let generation = 0;

  function remove(intent) {
    if (!intent || !intents.delete(intent.token)) return;
    clearTimeout(intent.timer);
    if (watching.get(intent.viewer) === intent) watching.delete(intent.viewer);
    if (draft === intent) {
      draft = null;
      codex.cancelNew(intent.hwnd);
    }
  }
  function expire(intent, ms) {
    clearTimeout(intent.timer);
    intent.timer = later(() => remove(intent), ms);
    intent.timer.unref?.();
  }
  function reset() {
    generation++;
    for (const intent of intents.values()) remove(intent);
    codex.cancelNew();
  }
  function current(intent) {
    return !!intent && watching.get(intent.viewer) === intent && enabled();
  }
  function deliver(intent, result) {
    if (intents.get(intent.token) !== intent) return;
    if (!result?.ok || !result.created || result.hwnd === intent.hwnd ||
        !intent.binding || result.codexSession !== intent.binding.id) {
      remove(intent);
      return;
    }
    // 历史聊天可能在手机还在协商画面时加载完成。等同一次 select 确认后再切换。
    if (!intent.viewer) {
      intent.ready = result;
      return;
    }
    if (current(intent)) notify('opened', intent.viewer, intent.token, result);
    remove(intent);
  }
  async function navigate(id, isNew) {
    const before = generation;
    const result = await codex.navigate(id, isNew);
    if (before !== generation) return { ok: false, code: 'codex-changed' };
    // 不能把 Promise 交给 Electron IPC。原页已离开目标聊天时，在导航锁外等新窗口。
    const { pendingResult, pending, ...reply } = result;
    if (pending && !reply.ok) {
      const target = await pendingResult;
      return before === generation && enabled() && target?.codexSession === id
        ? target : { ok: false, code: 'codex-changed' };
    }
    if (!reply.ok || !enabled() || !(isNew ? codex.hasPendingNew(reply.hwnd) : pending)) return reply;
    const intent = { token: String(++sequence), hwnd: reply.hwnd };
    if (isNew) {
      // 新草稿已替代旧草稿，旧连接稍后发来的取消不能清空同一窗口的新草稿。
      const old = draft;
      draft = intent;
      remove(old);
    } else {
      intent.binding = { id };
    }
    intents.set(intent.token, intent);
    expire(intent, 30000);
    if (pending) pendingResult.then((r) => deliver(intent, r)).catch(() => remove(intent));
    return { ...reply, codexDraft: intent.token };
  }
  function watch(viewer, hwnd, token) {
    const intent = intents.get(token);
    if (!intent || intent.hwnd !== hwnd || intent.viewer || typeof viewer !== 'string' || !viewer || !enabled()) return;
    remove(watching.get(viewer));
    intent.viewer = viewer;
    watching.set(viewer, intent);
    expire(intent, intent === draft ? 15 * 60 * 1000 : 180000);
    if (intent.ready) deliver(intent, intent.ready);
  }
  function cancel(viewer, token) {
    const intent = watching.get(viewer);
    if (intent && intent.token === token) remove(intent);
  }
  // 排队时记住本次草稿。轮到输入时可能已经识别出聊天，补上绑定后再走原来的输入核对。
  function input(viewer, hwnd) {
    const intent = watching.get(viewer);
    return intent && intent === draft && intent.hwnd === hwnd ? intent : null;
  }
  async function sent(intent) {
    if (!current(intent) || intent.binding) return;
    try {
      const result = await codex.afterSend(intent.hwnd, () => current(intent), (binding) => {
        if (!current(intent)) return;
        intent.binding = binding;
        notify('bind', intent.viewer, intent.token, binding);
      });
      if (!result) return; // 普通轻点可能只是聚焦，还可继续等待首次发送。
      deliver(intent, result.pending ? await result.pendingResult : result);
    } catch {
      remove(intent);
      log('新建聊天后无法核对独立窗口，保留原画面');
    }
  }
  return { navigate, watch, cancel, reset, input, sent };
}

module.exports = { createFollow };
