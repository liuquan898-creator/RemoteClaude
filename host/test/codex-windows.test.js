'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createCodex } = require('../sessions/codex');
const { createWindowSessions, createProbe } = require('../sessions/codex-windows');
const { titleHash } = require('../sessions/codex-return');

const a = '01234567-1234-1234-1234-000000000001';
const b = '01234567-1234-1234-1234-000000000002';
const id = 'codex:' + a;
const rows = [{ id: a, title: '原来的 A' }, { id: b, title: '其他 B' }];
const hash = titleHash(rows[0]);
const other = titleHash(rows[1]);
const changed = { ok: false, code: 'codex-changed' };

function fixture() {
  const state = { fg: 10, enabled: true, rows: structuredClone(rows), invoked: 0, headers: 0, urls: [],
    restored: [], activated: [], hints: [], posted: [], popouts: [], now: 0, logs: [],
    windows: new Map([[10, { pid: 42, hash }]]) };
  const native = {
    foreground: () => state.fg,
    enumCodexWindows: () => [...state.windows].map(([hwnd, w]) => ({ hwnd, pid: w.pid, title: 'ChatGPT', minimized: !!w.minimized })),
    windowPid: (h) => state.windows.get(h)?.pid,
    isCodexWindow: (h) => state.windows.has(h),
    isIconic: (h) => !!state.windows.get(h)?.minimized,
    bringToFront(h, allowAlt) {
      state.activated.push([h, allowAlt]);
      if (state.activate) return state.activate(h);
      state.fg = h;
    },
    restoreIfMinimized(h) {
      if (!state.windows.get(h)?.minimized) return false;
      state.restored.push(h);
      state.windows.get(h).minimized = false;
      return true;
    },
    postClose(h) {
      state.posted.push(h);
      return state.postClose ? state.postClose(h) : state.windows.delete(h);
    },
  };
  const wait = async (ms) => { state.now += ms; await state.tick?.(ms); };
  const enabled = () => state.enabled;
  const bindings = createWindowSessions({
    enabled, native, wait, now: () => state.now, log: (msg) => state.logs.push(msg),
    isIndependent: (h, pid) => state.windows.get(h)?.pid === pid && !!state.windows.get(h)?.independent,
    titleFor: (h) => state.windows.get(h)?.title || '',
    locateMinimized: async (h, pid) => {
      state.hints.push([h, pid]);
      return state.windows.get(h)?.hint || '';
    },
    onPopout: (h) => state.popouts.push(h),
    probe: { close() {}, header: async (h, allowPreview = false) => {
      state.headers++;
      if (state.header) return state.header(h, allowPreview);
      const w = state.windows.get(h);
      return w?.hash || (allowPreview === true && w?.previewHash) || '';
    } },
    invoke: async (h, pid, title, signal) => {
      state.invoked++;
      assert.deepEqual([h, pid, title, signal.aborted], [10, 42, state.expectedHash || hash, false]);
      return state.invoke?.(signal) || false;
    },
  });
  const api = createCodex({ native, enabled, bindings, wait, read: () => state.rows,
    openUrl: async (url) => { state.urls.push(url); state.fg = 10; state.onUrl?.(); }, log() {} });
  const open = () => api.navigate(id, false);
  const list = () => api.list({ groups: [] }).groups.flatMap((g) => g.sessions);
  return { state, api, bindings, open, list };
}

async function verifiedPopout() {
  const f = fixture();
  f.state.invoke = () => {
    f.state.windows.set(11, { pid: 42, hash });
    f.state.fg = 11;
    return true;
  };
  const popup = await f.open();
  assert.equal(popup.hwnd, 11);
  const close = () => f.api.closeWindow(popup.hwnd, popup.title);
  return { ...f, popup, close };
}

const manual = (extra) => ({ independent: true, hash, pid: 42, ...extra });
const reused = (hwnd) => ({ ok: true, hwnd, title: 'Codex · ' + rows[0].title, codexSession: id, created: false, envOk: true });

test('同一聊天已有主窗和两扇手动独立窗，反复打开复用当前独立窗，不登记关窗权限', async () => {
  const { state, api, bindings, open } = fixture();
  state.windows.set(11, manual());
  state.windows.set(12, manual());
  state.fg = 12;
  const probed = [];
  state.header = (h) => { probed.push(h); return hash; };
  for (let i = 0; i < 3; i++) assert.deepEqual(await open(), reused(12));
  assert.deepEqual([...new Set(probed)], [12]);
  assert.deepEqual(state.activated, []);
  assert.deepEqual(state.urls, []);
  assert.deepEqual(state.popouts, []);
  assert.equal(state.invoked, 0);
  assert.equal(bindings.lookup(id), undefined);
  assert.equal(bindings.forWindow(12, 42), undefined);
  assert.ok(api.windows().every((w) => !w.closable));
  assert.deepEqual(await api.closeWindow(12, reused(12).title), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, []);
  assert.ok(await api.verify(12, { id, pid: 42 }));
});

test('忽略主窗和其他聊天，暂时读不到的窗口不阻断可见匹配，异步激活只请求一次', async () => {
  const { state, open } = fixture();
  state.windows.set(11, manual({ minimized: true, hint: hash }));
  state.windows.set(12, manual({ hash: other }));
  state.windows.set(13, manual({ hash: '' }));
  state.windows.set(14, manual());
  const probed = [];
  state.header = (h) => { probed.push(h); return state.windows.get(h).hash; };
  state.activate = () => false;
  state.tick = () => { if (state.now >= 550) state.fg = 14; };
  assert.deepEqual(await open(), reused(14));
  assert.deepEqual(state.activated, [[14, false]]);
  assert.deepEqual(probed, [12, 13, 14, 14]);
  assert.deepEqual(state.hints, []);
  assert.deepEqual(state.restored, []);
  assert.deepEqual(state.urls, []);
});

test('优先已登记的手机弹窗，重启后同一窗口只供选择，不恢复关窗权限', async () => {
  const { state, bindings, open, close } = await verifiedPopout();
  state.windows.set(12, manual());
  state.fg = 12;
  assert.deepEqual(await open(), reused(11));
  assert.ok(bindings.forWindow(11, 42));
  state.windows.get(11).independent = true;
  bindings.forget();
  assert.deepEqual(await open(), reused(11));
  assert.equal(bindings.forWindow(11, 42), undefined);
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.equal(state.urls.length, 1);
  assert.deepEqual(state.popouts, [11]);
});

test('旧手机弹窗已切到其他聊天时继续查手动窗，手动复用也不沿用别的会话绑定', async () => {
  const { state, api, bindings, open } = await verifiedPopout();
  state.windows.set(11, manual({ hash: other }));
  state.windows.set(12, manual());
  assert.deepEqual(await open(), reused(12));
  assert.equal(bindings.lookup(id), undefined);
  const second = await verifiedPopout();
  second.state.windows.set(11, manual({ hash: other }));
  const result = await second.api.navigate('codex:' + b, false);
  assert.equal(result.hwnd, 11);
  assert.equal(result.created, false);
  assert.equal(second.bindings.lookup(id), undefined);
  assert.equal(second.bindings.forWindow(11, 42), undefined);
  assert.equal(api.windows().find((w) => w.hwnd === 12).closable, false);
});

test('最小化提示命中才还原，仍须核对可见页头或严格预览，失败后不重复弹窗', async () => {
  for (const mode of ['ok', 'wrong', 'preview', 'other-preview', 'switched', 'pid', 'gone']) {
    const { state, open } = fixture();
    state.windows.set(11, manual({ minimized: true, hint: other }));
    state.windows.set(12, manual({ minimized: true }));
    const target = manual({ minimized: true, hint: hash });
    state.windows.set(13, target);
    state.tick = (ms) => {
      if (ms !== 400) return;
      if (mode === 'wrong') target.hash = other;
      if (mode === 'preview') { target.hash = ''; target.previewHash = hash; }
      if (mode === 'other-preview') { target.hash = ''; target.previewHash = other; }
      if (mode === 'switched') state.fg = 11;
      if (mode === 'pid') target.pid = 77;
      if (mode === 'gone') state.windows.delete(13);
    };
    const success = mode === 'ok' || mode === 'preview';
    assert.deepEqual(await open(), success ? reused(13) : changed, mode);
    assert.deepEqual(state.hints, [[11, 42], [12, 42], [13, 42]]);
    assert.deepEqual(state.restored, [13]);
    assert.deepEqual(state.activated, success ? [[13, false]] : []);
    assert.deepEqual(state.urls, []);
    assert.equal(state.invoked, 0);
  }
});

test('严格图片预览可复用已确认的独立窗，不能授权输入或关闭', async () => {
  const { state, api, open } = fixture();
  state.windows.set(11, manual({ hash: '', previewHash: hash }));
  assert.deepEqual(await open(), reused(11));
  assert.equal(await api.verify(11, { id, pid: 42 }), false);
  assert.equal(await api.verify(11, { id, pid: 42 }, false, true), true);
  assert.deepEqual(await api.closeWindow(11, reused(11).title), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.urls, []);
  assert.equal(state.invoked, 0);
});

test('缓存中匹配但页头暂不可读时复查，只有实时匹配能选中，未确认不再弹窗', async () => {
  for (const mode of ['blank', 'error', 'recovered', 'alternative', 'changed']) {
    const { state, open } = fixture();
    state.windows.set(11, manual({ title: reused(11).title }));
    if (mode === 'alternative') state.windows.set(12, manual());
    state.header = (hwnd) => {
      if (hwnd !== 11) return hash;
      if (mode === 'error') throw new Error('模拟 UIA 读取失败');
      if (state.now < 120) return '';
      if (mode === 'changed') return other;
      return mode === 'recovered' ? hash : '';
    };
    const result = await open();
    if (mode === 'changed') {
      assert.equal(result.hwnd, 10);
      assert.equal(state.urls.length, 1);
      assert.equal(state.invoked, 1);
    } else {
      assert.deepEqual(result, mode === 'recovered' ? reused(11) : mode === 'alternative' ? reused(12) : changed);
      assert.deepEqual(state.urls, []);
      assert.equal(state.invoked, 0);
    }
  }
});

test('已匹配的手动窗激活后换页、切出、丢失独立资格或无法激活，不重发深链', async () => {
  for (const mode of ['timeout', 'third', 'changed', 'hidden', 'flag', 'pid', 'identity', 'off', 'abort', 'recycled']) {
    const { state, bindings, open } = fixture();
    const w = manual();
    state.windows.set(11, w);
    if (mode === 'timeout') state.activate = () => false;
    state.tick = () => {
      if (mode === 'third') state.fg = 99;
      if (mode === 'changed') w.hash = other;
      if (mode === 'hidden') w.minimized = true;
      if (mode === 'flag') w.independent = false;
      if (mode === 'pid') w.pid = 43;
      if (mode === 'identity') state.rows[1].title = rows[0].title;
      if (mode === 'off') state.enabled = false;
      if (mode === 'abort') bindings.forget();
      if (mode === 'recycled') { bindings.destroyed(11); state.windows.set(11, manual()); }
    };
    assert.deepEqual(await open(), changed, mode);
    assert.deepEqual(state.activated, [[11, false]]);
    assert.deepEqual(state.urls, []);
    assert.equal(state.invoked, 0);
    assert.equal(bindings.lookup(id), undefined);
  }
});

test('两次打开并发时只做一次独立窗核对，核对中关开共享不沿用旧结果', async () => {
  const { state, bindings, open } = fixture();
  state.windows.set(11, manual());
  const probe = Promise.withResolvers();
  state.header = () => probe.promise;
  const pending = open();
  assert.deepEqual(await open(), { ok: false, code: 'busy' });
  bindings.forget();
  probe.resolve(hash);
  assert.deepEqual(await pending, changed);
  assert.deepEqual(state.activated, []);
  assert.deepEqual(state.urls, []);
});

test('历史会话深链和手机首次发送落在已有独立窗时都就地复用，不从子窗再开副本', async () => {
  const { state, open, bindings } = fixture();
  state.windows.set(11, manual({ hash: other }));
  state.onUrl = () => { state.fg = 11; state.windows.get(11).hash = hash; };
  assert.deepEqual(await open(), reused(11));
  assert.equal(state.urls.length, 1);
  assert.equal(state.invoked, 0);
  assert.equal(bindings.forWindow(11, 42), undefined);
  state.fg = 10;
  state.windows.get(10).independent = true;
  state.invoke = () => { state.fg = 12; state.windows.set(12, { hash, pid: 42 }); return true; };
  const result = await bindings.opened({ id, title: rows[0].title }, hash, { hwnd: 10, pid: 42 },
    { valid: () => true, identity: () => hash });
  assert.deepEqual(result, reused(10));
  assert.equal(state.invoked, 0);
  assert.deepEqual(state.popouts, []);
  assert.equal(bindings.lookup(id), undefined);
});

test('子窗首次发送只核对真实聊天页头，复用前重查草稿有效性和索引，失败也不再弹窗', async () => {
  for (const mode of ['preview', 'draft', 'index', 'mark', 'title']) {
    const { state, bindings } = fixture();
    state.windows.get(10).independent = true;
    state.header = (_, allowPreview) => {
      assert.equal(allowPreview, false);
      if (mode === 'preview') return '';
      if (state.headers > 1 && mode === 'mark') state.windows.get(10).independent = false;
      return state.headers > 1 && mode === 'title' ? other : hash;
    };
    const result = await bindings.opened({ id, title: rows[0].title }, hash, { hwnd: 10, pid: 42 }, {
      valid: () => mode !== 'draft' || state.headers < 2,
      identity: () => mode === 'index' && state.headers >= 2 ? '' : hash,
    });
    assert.deepEqual(result, changed, mode);
    assert.equal(state.invoked, 0);
    assert.deepEqual(state.popouts, []);
  }
});

test('深链后核验期间独立窗销毁并由同一进程复用句柄，或失去标记，不复用也不弹窗', async () => {
  for (const mode of ['recycled', 'flag', 'wrong']) {
    const { state, bindings, open } = fixture();
    state.onUrl = () => {
      state.fg = 11;
      state.windows.set(11, manual());
      state.header = () => {
        if (mode === 'recycled') { bindings.destroyed(11); state.windows.set(11, manual()); }
        if (mode === 'flag') state.windows.get(11).independent = false;
        return mode === 'wrong' && state.headers > 1 ? other : hash;
      };
    };
    assert.deepEqual(await open(), changed, mode);
    assert.equal(bindings.lookup(id), undefined);
    assert.equal(state.invoked, 0);
    assert.equal(state.urls.length, 1);
  }
});

test('历史会话要等页头切换到目标，前台持续显示别的聊天时拒绝成功回执', async () => {
  const { state, open } = fixture();
  state.windows.get(10).hash = other;
  assert.deepEqual(await open(), changed);
  assert.equal(state.invoked, 0);
  state.tick = (ms) => { if (ms === 180) state.windows.get(10).hash = hash; };
  assert.equal((await open()).codexSession, id);
  assert.equal(state.invoked, 1);
});

test('无页头、重名、无标题和截断标题时均不猜测或弹出窗口', async () => {
  const { state, open } = fixture();
  state.windows.get(10).hash = '';
  assert.deepEqual(await open(), changed);
  state.windows.get(10).hash = hash;
  for (const title of ['', rows[1].title, 'a'.repeat(200)]) {
    state.rows[0].title = title;
    assert.deepEqual(await open(), changed);
  }
  assert.equal(state.invoked, 0);
});

test('预览文档不能代替正常页头发起弹出、登记新窗口或确认回退到原窗口', async () => {
  for (const phase of ['source', 'popout', 'fallback']) {
    const { state, open, bindings } = fixture();
    const preview = { pid: 42, hash: '', previewHash: hash };
    if (phase === 'source') state.windows.set(10, preview);
    state.invoke = () => {
      state.fg = phase === 'popout' ? 11 : 10;
      state.windows.set(state.fg, preview);
      return phase === 'popout';
    };
    assert.deepEqual(await open(), changed, phase);
    assert.equal(state.invoked, phase === 'source' ? 0 : 1);
    assert.equal(bindings.lookup(id), undefined);
    assert.deepEqual(state.popouts, []);
  }
});

test('开启 Codex 后自动弹出独立窗口，确认进程和标题才标为已打开，再次打开复用，消失后清理', async () => {
  const { state, list, open, bindings } = fixture();
  state.invoke = () => { state.windows.set(11, { hash, pid: 42 }); state.fg = 11; return true; };
  const first = await open();
  assert.deepEqual(first, { ok: true, hwnd: 11, title: 'Codex · 原来的 A', codexSession: id, created: true, envOk: true });
  assert.deepEqual(list().map((s) => s.open), [true, false]);
  state.fg = 10;
  assert.deepEqual(await open(), { ...first, created: false });
  assert.equal(state.urls.length, 1);
  assert.equal(state.invoked, 1);
  assert.equal(state.fg, 11);
  state.windows.delete(11);
  assert.equal(list()[0].open, false);
  bindings.forget();
});

test('关闭 Codex 共享时清除已登记的独立窗口，重新开启不会恢复旧窗口关闭权限', async () => {
  const { state, api, bindings, list, close, open } = await verifiedPopout();
  assert.equal(bindings.isPopout(11, 42), true);
  state.enabled = false;
  bindings.forget(); // 对应主进程关闭 Codex 共享时的清理
  assert.deepEqual(api.windows(), []);
  assert.deepEqual(list(), []);
  assert.deepEqual(await open(), { ok: false, code: 'not-found' });
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.equal(state.invoked, 1);

  state.enabled = true;
  assert.equal(bindings.lookup(id), undefined);
  assert.equal(list()[0].open, false);
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, []);
  state.invoke = () => { state.windows.set(12, { hash, pid: 42 }); state.fg = 12; return true; };
  assert.equal((await open()).hwnd, 12);
  assert.equal(state.invoked, 2);
  assert.deepEqual(api.windows().filter((w) => w.closable).map((w) => w.hwnd), [12]);
});

test('弹出过程中关闭并重新开启总开关，旧操作不能跨过停用期登记独立窗口', async () => {
  const { state, api, bindings, open, list } = fixture();
  state.invoke = (signal) => {
    state.enabled = false;
    bindings.forget();
    state.enabled = true;
    assert.equal(signal.aborted, true);
    state.windows.set(11, { hash, pid: 42 });
    state.fg = 11;
    return true;
  };
  assert.deepEqual(await open(), changed);
  assert.equal(state.invoked, 1);
  assert.deepEqual(state.popouts, []);
  assert.equal(list()[0].open, false);
  assert.ok(api.windows().every((w) => !w.closable));
});

test('高缩放屏幕上新窗口先出现，超过两秒才挂上目标页头，核对后只登记一次', async () => {
  const { state, open } = fixture();
  state.invoke = () => { state.windows.set(11, { hash: '', pid: 42 }); state.fg = 11; return true; };
  let elapsed = 0;
  state.tick = (ms) => {
    if (state.fg === 11 && (elapsed += ms) >= 2500) state.windows.get(11).hash = hash;
  };
  assert.equal((await open()).hwnd, 11);
  assert.deepEqual(state.popouts, [11]);
});

function slowPopup(t) {
  const f = fixture();
  t.after(() => f.bindings.forget());
  const { state } = f;
  state.invoke = () => {
    state.windows.set(11, { hash: '', pid: 42 });
    state.fg = 11;
    return true;
  };
  const advance = async (ms = 1000) => {
    state.now += ms;
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  return { ...f, advance };
}

const short = { id, title: '精简短标题' };
const shortHash = titleHash(short);
function renamePopup(t) {
  const f = slowPopup(t);
  const { state, bindings } = f;
  const original = { id, title: rows[0].title };
  state.latest = original;
  const context = {
    valid: () => !state.invoked, // 完成菜单操作后，不能依赖旧页继续停留在原草稿和原名
    identity: () => state.latest ? titleHash(state.latest) : '',
    currentSession: () => state.latest,
  };
  const start = () => bindings.opened(original, hash, { hwnd: 10, pid: 42 }, context);
  return { ...f, start, context };
}

test('弹出后才改名，页头和索引先后更新两种顺序都只登记原会话一次', async (t) => {
  for (const mode of ['together', 'index-first', 'header-first']) {
    const { state, start, bindings } = renamePopup(t);
    state.invoke = () => {
      state.windows.set(11, { hash: mode === 'index-first' ? hash : shortHash, pid: 42 });
      state.fg = 11;
      if (mode !== 'header-first') state.latest = short;
      return true;
    };
    state.tick = () => {
      if (state.now < 550) return;
      state.latest = short;
      state.windows.get(11).hash = shortHash;
    };
    const result = await start();
    assert.equal(result.created, true, mode);
    assert.equal(result.title, 'Codex · ' + short.title);
    assert.equal(result.codexSession, id);
    assert.equal(bindings.lookup(id).hash, shortHash);
    assert.deepEqual(state.popouts, [11]);
    assert.equal(state.invoked, 1);
  }
});

test('改名复查期间来源或候选窗口销毁，即便同进程重用句柄及标题也不登记', async (t) => {
  for (const recycled of [10, 11]) {
    const { state, start, bindings } = renamePopup(t);
    state.invoke = () => {
      state.windows.set(11, { hash: shortHash, pid: 42 });
      state.fg = 11;
      return true;
    };
    state.tick = (ms) => {
      if (ms !== 200) return;
      bindings.destroyed(recycled);
      state.windows.set(recycled, { hash: shortHash, pid: 42 });
      state.latest = short;
    };
    assert.deepEqual(await start(), changed);
    assert.equal(bindings.lookup(id), undefined);
    assert.deepEqual(state.popouts, []);
  }
});

test('等待慢弹窗期间改名并再次点击，同一请求可交还新标题的来源，最终复用原句柄', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, start, context, bindings, advance } = renamePopup(t);
  const waiting = await start();
  state.latest = short;
  state.windows.get(11).hash = hash;
  state.windows.get(10).hash = shortHash;
  await advance();
  assert.equal(bindings.lookup(id), undefined);
  const again = await bindings.reuse(short, shortHash, context);
  assert.equal(again.pendingResult, waiting.pendingResult);
  assert.equal(again.hwnd, 10);
  assert.equal(again.title, 'Codex · ' + short.title);
  state.windows.get(11).hash = shortHash;
  state.fg = 123;
  await advance();
  const result = await waiting.pendingResult;
  assert.equal(result.hwnd, 11);
  assert.equal(result.title, again.title);
  assert.equal(bindings.lookup(id).hash, shortHash);
  assert.equal(state.invoked, 1);
  assert.deepEqual(state.popouts, [11]);
  assert.equal(state.fg, 123);
});

test('延迟核验遇到错误编号、同名、错页或改名时再次切页均放弃，日志不含标题和编号', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['id', 'duplicate', 'wrong', 'change']) {
    const { state, start, bindings, advance } = renamePopup(t);
    const waiting = await start();
    if (mode === 'id') state.latest = { ...short, id: 'codex:' + b };
    if (mode === 'duplicate') state.latest = null;
    state.windows.get(11).hash = shortHash;
    if (mode === 'change') state.tick = () => { state.windows.get(11).hash = hash; };
    await advance();
    assert.equal(await waiting.pendingResult, null);
    assert.equal(bindings.lookup(id), undefined);
    assert.deepEqual(state.popouts, []);
    assert.match(state.logs.at(-1), /取消（.+）/);
    assert.ok(state.logs.every((l) => ![id, a, b, short.title, rows[0].title].some((s) => l.includes(s))));
  }
});

test('来源页头五秒才更新也能打开，弹出前新建请求或索引已失效时立即停止', async () => {
  const { state, open } = fixture();
  state.windows.get(10).hash = other;
  state.tick = () => { if (state.now >= 5500) state.windows.get(10).hash = hash; };
  assert.equal((await open()).hwnd, 10);
  assert.equal(state.invoked, 1);
  for (const context of [{ valid: () => false }, { identity: () => '' }]) {
    const f = fixture();
    assert.deepEqual(await f.bindings.opened({ id, title: rows[0].title }, hash, { hwnd: 10 }, context), changed);
    assert.equal(f.state.invoked, 0);
  }
});

test('空白独立窗等到第 95 秒出现页头，只登记、通知平铺一次，保留用户当前前台', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, bindings, open, list, api, advance } = slowPopup(t);
  const waiting = await open();
  assert.equal(waiting.pending, true);
  assert.equal(waiting.hwnd, 10);
  assert.equal(bindings.isPending(11, 42), true);
  assert.equal(bindings.isPending(11, 43), false);
  assert.equal(bindings.isPending(10, 42), false);
  assert.equal(api.navigating(), false);
  assert.equal(list()[0].open, false);
  assert.ok(api.windows().every((w) => !w.closable));
  state.fg = 999;
  state.windows.set(12, { hash, pid: 42 }); // 用户另开的同名窗口
  await advance(90000 - state.now);
  assert.equal(bindings.lookup(id), undefined);
  state.windows.get(11).hash = hash;
  await advance(5000);
  assert.equal((await waiting.pendingResult).hwnd, 11);
  assert.equal(bindings.isPending(11, 42), false);
  assert.equal(list()[0].open, true);
  assert.deepEqual(api.windows().filter((w) => w.closable).map((w) => w.hwnd), [11]);
  await advance();
  assert.deepEqual(state.popouts, [11]);
  assert.equal(state.fg, 999);
  assert.equal(state.logs.length, 2);
  assert.ok(state.logs.every((s) => !s.includes(id) && !s.includes(rows[0].title)));
});

test('平铺收到销毁事件时立即撤销延迟核验，句柄被同一进程重用也不接管或授权关闭', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, bindings, open, advance } = slowPopup(t);
  const waiting = await open();
  bindings.destroyed(11);
  state.windows.set(11, { hash, pid: 42 });
  await advance();
  assert.equal(await waiting.pendingResult, null);
  assert.equal(bindings.isPending(11, 42), false);
  assert.deepEqual(state.popouts, []);
  const next = await verifiedPopout();
  next.bindings.destroyed(10);
  assert.equal(next.bindings.isPopout(11, 42), false);
  assert.equal((await next.close()).code, 'not-closable');
});

test('主窗切到其他聊天，重开等待同一候选，不混入其他窗口，也不重复发链接或弹窗', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, open, advance } = slowPopup(t);
  state.tick = () => { if (state.fg === 11) state.windows.get(10).hash = other; };
  const first = await open();
  const again = await open();
  assert.deepEqual(first, { ...changed, pending: true, pendingResult: first.pendingResult });
  assert.equal(first.pendingResult, again.pendingResult);
  state.windows.get(11).hash = hash;
  const ready = await open();
  assert.equal(ready.hwnd, 11);
  assert.deepEqual(await first.pendingResult, ready);
  assert.equal(state.invoked, 1);
  assert.equal(state.urls.length, 1);
  await advance();
  assert.deepEqual(state.popouts, [11]);
});

test('新窗曾在前台后用户切回旧窗口，前后台反复切换且新窗只有预览时不登记', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, open, bindings, advance } = slowPopup(t);
  state.windows.set(21, { hash, pid: 42 });
  state.tick = () => { if (state.now > 1500) state.fg = 21; };
  const first = await open();
  assert.equal(first.hwnd, 10);
  state.windows.get(11).previewHash = hash;
  for (const hwnd of [11, 10, 999, 21]) {
    state.fg = hwnd;
    await advance();
    assert.deepEqual(state.popouts, []);
    assert.equal(bindings.lookup(id), undefined);
  }
  state.windows.get(11).hash = hash;
  await advance();
  assert.equal((await first.pendingResult).hwnd, 11);
  assert.deepEqual(state.popouts, [11]);
  assert.equal(state.fg, 21);
});

test('两个不同聊天的慢窗口可按相反顺序加载，各自只认最初的句柄', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, api, open, advance } = slowPopup(t);
  const first = await open();
  state.windows.get(10).hash = state.expectedHash = other;
  state.invoke = () => { state.windows.set(12, { pid: 42, hash: '' }); state.fg = 12; return true; };
  const second = await api.navigate('codex:' + b, false);
  state.windows.get(12).hash = other;
  await advance();
  assert.equal((await second.pendingResult).hwnd, 12);
  state.windows.get(11).hash = hash;
  await advance();
  assert.equal((await first.pendingResult).hwnd, 11);
  assert.deepEqual(state.popouts, [12, 11]);
});

test('慢窗消失、换进程、错页、来源消失、标题重名、超时或停用时放弃，不接管手动打开的窗口', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const invalidate of [
    (s) => s.windows.delete(11),
    (s) => { s.windows.get(11).pid++; },
    (s) => { s.windows.get(11).hash = other; },
    (s) => s.windows.delete(10),
    (s) => { s.windows.get(10).pid++; },
    (s) => { s.rows[1].title = s.rows[0].title; },
    (s) => { s.now += 150000; },
    (s) => { s.enabled = false; },
    (s, bindings) => { s.header = () => { bindings.forget(); return hash; }; },
  ]) {
    const { state, open, advance, bindings } = slowPopup(t);
    const waiting = await open();
    state.windows.set(12, { hash, pid: 42 });
    state.windows.get(11).hash = hash;
    invalidate(state, bindings);
    await advance();
    assert.equal(await waiting.pendingResult, null, invalidate.toString());
    assert.equal(bindings.lookup(id), undefined);
    assert.deepEqual(state.popouts, []);
  }
});

test('候选从未到过前台，或快路径等待时句柄已被替换，不后台登记', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const neverFront of [true, false]) {
    const { state, open, advance } = slowPopup(t);
    state.tick = () => {
      if (!state.windows.has(11)) return;
      if (neverFront) state.fg = 10;
      else if (state.now >= 2000) {
        state.windows.delete(11);
        state.windows.set(12, { hash, pid: 42 });
        state.fg = 12;
      }
    };
    assert.ok(!(await open()).pending);
    await advance(96000);
    assert.deepEqual(state.popouts, []);
  }
});

test('核对新窗口页头期间又冒出另一窗口时，不登记关闭权限', async () => {
  const { state, open, api } = fixture();
  state.invoke = () => { state.windows.set(11, { hash, pid: 42 }); state.fg = 11; return true; };
  state.header = (hwnd) => {
    if (hwnd === 11) state.windows.set(12, { hash, pid: 42 });
    return hash;
  };
  assert.deepEqual(await open(), changed);
  assert.ok(api.windows().every((w) => !w.closable));
});

test('弹出时出现同名的其他进程、多窗口、错误聊天、用户切走或中途关闭都不能误绑定', async () => {
  for (const problem of ['wrong-pid', 'multiple', 'wrong-title', 'lost-focus', 'cancelled']) {
    const { state, open, bindings, list } = fixture();
    state.invoke = (signal) => {
      state.windows.set(11, { pid: problem === 'wrong-pid' ? 17 : 42, hash: problem === 'wrong-title' ? other : hash });
      if (problem === 'multiple') state.windows.set(12, { pid: 42, hash });
      if (problem === 'cancelled') { bindings.forget(); assert.ok(signal.aborted); }
      state.fg = problem === 'lost-focus' ? 999 : 11;
      return true;
    };
    assert.deepEqual(await open(), changed, problem);
    assert.equal(list()[0].open, false);
  }
});

test('最小化的独立窗口不能直接关闭，再次打开时还原、核对并复用，不再次弹出或触发平铺', async () => {
  const { state, api, open, popup, close } = await verifiedPopout();
  state.fg = 10;
  state.windows.get(11).minimized = true;
  assert.equal(api.windows().find((w) => w.hwnd === 11).closable, false);
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, []);
  assert.deepEqual(state.restored, []);
  assert.deepEqual(await open(), { ...popup, created: false });
  assert.deepEqual(state.restored, [11]);
  assert.equal(state.fg, 11);
  assert.equal(state.urls.length, 1);
  assert.equal(state.invoked, 1);
  assert.deepEqual(state.popouts, [11]);
  assert.equal(api.windows().find((w) => w.hwnd === 11).closable, true);
});

test('预览遮住页头时可凭同一聊天的文档摘要重连和复用，不能授权普通输入和关窗', async () => {
  const { state, api, open, close, popup } = await verifiedPopout();
  const binding = { id, pid: 42 };
  const w = state.windows.get(11);
  w.hash = '';
  w.previewHash = hash;
  assert.equal(await api.verify(11, binding, true, true), true);
  assert.equal(await api.verify(11, binding), false);
  assert.deepEqual(await close(), { ok: false, code: 'changed' });
  assert.deepEqual(state.posted, []);
  state.fg = 10;
  assert.equal(await api.verify(11, binding, true, true), false);
  assert.equal(await api.verify(11, binding, false), false);
  assert.equal(await api.verify(11, binding, false, true), true);
  assert.equal(state.fg, 10);
  assert.deepEqual(await open(), { ...popup, created: false });
  assert.equal(state.fg, 11);
  assert.equal(state.urls.length, 1);
  assert.equal(state.invoked, 1);
  assert.deepEqual(state.popouts, [11]);
  assert.equal(await api.verify(11, binding), false);
  w.hash = hash;
  assert.equal(await api.verify(11, binding), true);
});

test('允许预览时仍须核对聊天、进程、前台和索引，不能覆盖不同的正常页头', async () => {
  const { state, api, open } = await verifiedPopout();
  const binding = { id, pid: 42 };
  const w = state.windows.get(11);
  const verify = () => api.verify(11, binding, true, true);
  w.hash = '';
  w.previewHash = other;
  assert.equal(await verify(), false);
  w.previewHash = hash;
  w.hash = other;
  assert.equal(await verify(), false);
  w.hash = '';
  assert.equal(await api.verify(11, { id, pid: 99 }, false, true), false);
  w.minimized = true;
  assert.equal(await api.verify(11, binding, false, true), false);
  w.minimized = false;
  state.rows[1].title = state.rows[0].title;
  assert.equal(await verify(), false);
  assert.deepEqual(await open(), changed);
  assert.equal(state.urls.length, 1);
  state.rows.pop();
  assert.equal(await verify(), true);
  state.header = () => { state.fg = 10; return hash; };
  assert.equal(await verify(), false);
  state.fg = 11;
  state.header = () => { w.pid++; return hash; };
  assert.equal(await api.verify(11, binding, false, true), false);
});

test('已登记窗口暂时读不到任何摘要时保留原绑定，确认切到其他聊天后才重新导航', async () => {
  const { state, bindings, open, popup, list } = await verifiedPopout();
  const w = state.windows.get(11);
  w.hash = '';
  assert.deepEqual(await open(), changed);
  assert.equal(bindings.lookup(id)?.hwnd, 11);
  assert.equal(list()[0].open, true);
  assert.equal(state.urls.length, 1);
  assert.equal(state.invoked, 1);
  w.hash = hash;
  assert.deepEqual(await open(), { ...popup, created: false });
  w.hash = other;
  state.invoke = () => {
    state.windows.set(12, { pid: 42, hash });
    state.fg = 12;
    return true;
  };
  assert.deepEqual(await open(), { ...popup, hwnd: 12 });
  assert.equal(bindings.isPopout(11, 42), false);
  assert.equal(bindings.lookup(id)?.hwnd, 12);
  assert.equal(state.urls.length, 2);
  assert.deepEqual(state.popouts, [11, 12]);
});

test('复用预览窗口切回前台后再次核对，摘要暂时消失时不重复弹窗', async () => {
  const { state, bindings, open, popup } = await verifiedPopout();
  const w = state.windows.get(11);
  w.hash = '';
  w.previewHash = hash;
  state.fg = 10;
  state.tick = () => { if (state.fg === 11) w.previewHash = ''; };
  assert.deepEqual(await open(), changed);
  assert.equal(state.fg, 11);
  assert.equal(bindings.lookup(id)?.hwnd, 11);
  w.previewHash = hash;
  assert.deepEqual(await open(), { ...popup, created: false });
  assert.equal(state.urls.length, 1);
  assert.equal(state.invoked, 1);
});

test('只给本次核验的独立窗口开放关闭，关窗不抢焦点，会话仍在但已打开标记清除', async () => {
  const { state, api, bindings, list, popup, close } = await verifiedPopout();
  state.fg = 10;
  state.windows.set(12, { pid: 42, hash }); // 同进程同标题，未经本次弹出
  assert.deepEqual(api.windows().map((w) => [w.hwnd, w.title, w.closable]), [
    [10, 'Codex', false], [11, popup.title, true], [12, 'Codex', false],
  ]);
  for (const h of [10, 12, 99]) {
    assert.deepEqual(await api.closeWindow(h, popup.title), { ok: false, code: 'not-closable' });
  }
  for (const title of [null, '', rows[0].title, 'Codex · 其他 B']) {
    assert.deepEqual(await api.closeWindow(11, title), { ok: false, code: 'changed' });
  }
  assert.deepEqual(state.posted, []);
  assert.deepEqual(await close(), { ok: true, title: popup.title });
  assert.equal(state.fg, 10);
  assert.deepEqual([...state.windows.keys()], [10, 12]);
  assert.equal(bindings.lookup(id), undefined);
  assert.ok(list().some((s) => s.id === id && !s.open));
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, [11]);
});

test('退回主窗口、来源主窗口已消失、进程换代及共享关闭时只读，不向任何窗口发关闭消息', async () => {
  const fallback = fixture();
  const main = await fallback.open();
  assert.equal(main.hwnd, 10);
  assert.deepEqual(await fallback.api.closeWindow(main.hwnd, main.title), { ok: false, code: 'not-closable' });
  assert.deepEqual(fallback.state.posted, []);
  for (const invalidate of [
    (s) => s.windows.delete(10),
    (s) => { s.windows.get(10).pid = 123; },
    (s) => { s.windows.get(11).pid = 123; },
    (s) => { s.enabled = false; },
  ]) {
    const { state, api, close } = await verifiedPopout();
    invalidate(state);
    assert.ok(api.windows().every((w) => !w.closable));
    assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
    assert.deepEqual(state.posted, []);
  }
});

test('关窗前重新核对聊天，切页、存档、重名或索引和页头同步改名都保留窗口', async () => {
  for (const alter of [
    (s) => { s.windows.get(11).hash = other; },
    (s) => { s.rows.shift(); },
    (s) => { s.rows[1].title = s.rows[0].title; },
    (s) => { s.rows[0].title = '新的 A'; s.windows.get(11).hash = titleHash(s.rows[0]); },
  ]) {
    const { state, close } = await verifiedPopout();
    alter(state);
    assert.deepEqual(await close(), { ok: false, code: 'changed' }, alter.toString());
    assert.deepEqual(state.posted, []);
  }
});

test('关窗等待页头期间不能抢占导航、重复关闭或写入，期间身份发生变化时中止关闭', async () => {
  for (const intervene of [
    (s) => { s.windows.get(11).pid++; },
    (s) => { s.windows.delete(10); },
    (s) => { s.windows.get(11).minimized = true; },
    (s) => { s.rows[1].title = s.rows[0].title; },
    (s) => { s.enabled = false; },
    (s, bindings) => bindings.forget(),
  ]) {
    const { state, api, open, bindings, close } = await verifiedPopout();
    let release;
    state.header = () => new Promise((resolve) => { release = resolve; });
    const closing = close();
    assert.equal(api.navigating(), true);
    assert.deepEqual(await open(), { ok: false, code: 'busy' });
    assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
    assert.equal(await api.verify(11, { id, pid: 42 }), false);
    intervene(state, bindings);
    release(hash);
    assert.deepEqual(await closing, { ok: false, code: 'changed' });
    assert.equal(api.navigating(), false);
    assert.deepEqual(state.posted, []);
  }
});

test('关闭请求发送失败或窗口一直存在不报成功，超时后允许重试且不会重复关闭复用句柄的新进程', async () => {
  const { state, api, bindings, close, popup } = await verifiedPopout();
  state.postClose = () => false;
  assert.deepEqual(await close(), { ok: false, code: 'failed' });
  state.postClose = () => true;
  assert.deepEqual(await close(), { ok: false, code: 'still-open' });
  assert.equal(api.navigating(), false);
  assert.ok(bindings.isPopout(11, 42));
  state.tick = () => { state.windows.set(11, { hash, pid: 88 }); };
  assert.deepEqual(await close(), { ok: true, title: popup.title });
  assert.equal(bindings.lookup(id), undefined);
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, [11, 11, 11]);
});

test('复用等待页头时清除绑定，迟到的核对结果不能重新登记原窗口', async () => {
  const { state, bindings, open } = await verifiedPopout();
  state.header = () => { bindings.forget(); return hash; };
  assert.deepEqual(await open(), changed);
  assert.equal(bindings.lookup(id), undefined);
  assert.equal(state.urls.length, 1);
});

test('还原动画期间句柄换了进程，不能激活新进程或继续弹窗', async () => {
  const { state, bindings, open } = await verifiedPopout();
  state.fg = 10;
  state.windows.get(11).minimized = true;
  state.tick = (ms) => { if (ms === 400) state.windows.set(11, { hash, pid: 88 }); };
  assert.deepEqual(await open(), changed);
  assert.equal(state.fg, 10);
  assert.equal(bindings.lookup(id), undefined);
  assert.equal(state.urls.length, 1);
});

test('关闭操作结束后才返回的旧输入核对结果作废，即使关闭失败且窗口未变', async () => {
  const { api, state, close } = await verifiedPopout();
  let release;
  state.header = () => new Promise((resolve) => { release = resolve; });
  const pending = api.verify(11, { id, pid: 42 });
  state.header = null;
  state.postClose = () => false;
  assert.deepEqual(await close(), { ok: false, code: 'failed' });
  release(hash);
  assert.equal(await pending, false);
  assert.equal(await api.verify(11, { id, pid: 42 }), true);
});

test('没有可用弹出控件时重新核对原页，下一次仍尝试弹出，不能把期间换到的其他聊天返回给手机', async () => {
  const { state, open, list } = fixture();
  assert.equal((await open()).hwnd, 10);
  assert.equal(state.invoked, 1);
  assert.equal(list()[0].open, false);
  state.invoke = () => { state.windows.get(10).hash = other; return false; };
  assert.deepEqual(await open(), changed);
  assert.equal(state.invoked, 2);
});

test('回退到原窗口核对页头时关闭再开启共享，迟到的核对结果不能恢复旧绑定', async () => {
  const { state, open, bindings } = fixture();
  state.invoke = () => {
    state.header = () => {
      state.enabled = false;
      bindings.forget();
      state.enabled = true;
      return hash;
    };
    return false;
  };
  assert.deepEqual(await open(), changed);
  assert.equal(state.invoked, 1);
  assert.equal(state.headers, 2);
  assert.equal(bindings.lookup(id), undefined);
});

test('输入重查前台、进程、索引、页头和授权，重连核对不抢前台，不接受伪造编号', async () => {
  const { api, state, open } = fixture();
  const binding = { id: (await open()).codexSession, pid: 42 };
  assert.ok(await api.verify(10, binding));
  assert.equal(await api.verify(10, { ...binding, id: 'codex:new' }), false);
  assert.equal(await api.verify(10, { ...binding, pid: 85 }), false);
  state.fg = 99;
  assert.equal(await api.verify(10, binding), false);
  assert.ok(await api.verify(10, binding, false));
  assert.equal(state.fg, 99);
  state.fg = 10;
  state.rows[1].title = state.rows[0].title;
  assert.equal(await api.verify(10, binding), false);
  state.rows.pop();
  state.windows.get(10).hash = other;
  assert.equal(await api.verify(10, binding), false);
  state.header = () => { state.fg = 99; return hash; };
  assert.equal(await api.verify(10, binding), false);
  state.header = () => { state.enabled = false; return hash; };
  state.fg = 10;
  assert.equal(await api.verify(10, binding), false);
});

test('桌面原卡临时导航和新建聊天不弹出或错误继承会话绑定', async () => {
  const { api, state } = fixture();
  const answer = await api.navigate(id, false, async (h) => ({ ok: true, hwnd: h }));
  assert.deepEqual(answer, { ok: true, hwnd: 10 });
  assert.equal((await api.navigate('codex:new', true)).codexSession, undefined);
  assert.equal(state.headers, 1); // 只核对已有题卡的目标窗口
  assert.equal(state.invoked, 0);
});

test('标题探测区分普通、预览和最小化定位，按顺序接收摘要或空行，意外输出和退出后可重启', async (t) => {
  const children = [];
  const probe = createProbe((shell, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      kill() { this.killed = true; } });
    children.push(child);
    assert.ok(options.windowsHide);
    assert.ok(args.at(-1).endsWith('codex-probe.ps1'));
    return child;
  });
  t.after(() => probe.close());
  assert.equal(await probe.header('10'), '');
  assert.equal(await probe.header('p11', true), '');
  assert.equal(await probe.minimized('m12'), '');
  const first = probe.header(10), second = probe.header(11, true), third = probe.header(11, false);
  const minimized = probe.minimized(12), ordinary = probe.header(13, 'm');
  assert.equal(children.length, 1);
  // 不同 Node 版本的无参 read() 可能只给出第一块。核对目前写入的全部字节。
  const input = children[0].stdin;
  assert.equal(String(input.read(input.readableLength)), '10\np11\n11\nm12\n13\n');
  children[0].stdout.write(hash + '\r\n' + other + '\r\n\r\n' + hash + '\r\n' + other + '\r\n');
  assert.deepEqual(await Promise.all([first, second, third, minimized, ordinary]), [hash, other, '', hash, other]);
  const panel = probe.header(15, false, { allowPanel: true });
  assert.equal(String(children[0].stdin.read()), 'w15\n');
  children[0].stdout.write(other + '\r\n');
  assert.equal(await panel, other);
  const blank = probe.header(11, true);
  children[0].stdout.write('\n');
  assert.equal(await blank, '');
  const bad = probe.header(12, true), pending = probe.header(13);
  children[0].stdout.write('p' + hash + '\n' + other + '\n');
  assert.deepEqual(await Promise.all([bad, pending]), ['', '']);
  assert.ok(children[0].killed);
  const next = probe.header(14);
  children[1].emit('exit');
  assert.equal(await next, '');
});
