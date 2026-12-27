'use strict';
/**
 * "已打开"和"全部会话"页签（协议文档 2.4、2.5）：先选应用，再列窗口或按环境分组。
 * 只管画列表；收发消息（list-sessions、open-session、new-session）在 app.js。
 *
 * window.RcSessions.ago(at, now)          刚刚、5 分钟前、3 小时前、昨天、11月12日、2025年3月4日（同安卓 ui/TimeText.kt）
 * window.RcSessions.createOpenList(opts)  opts: { box, drawCards(windows) }
 *   list.render(state)                    state: { hostId, windows, currentHwnd, emptyHint }
 * window.RcSessions.managedPrompt(s)      开、关一个会话的托管时确认框里写什么：{ title, text, ok, on }（docs/09 第 12 节）
 * window.RcSessions.createList(opts)      opts: { box, onOpen(session, group), onNew(group), onManage(session), load(key), save(key, value) }
 *   list.render(state)                    state: { loading, error, available, groups }
 */
(() => {
  /** 每组先列几个，多的点"显示全部 N 个" */
  const FIRST = 5;
  const isCodex = (g) => typeof g.key === 'string' && g.key.startsWith('codex:');
  const projectName = (g) => isCodex(g) ? String(g.name || '').replace(/^Codex · /, '') : g.name;
  const newSessionText = (g) => isCodex(g)
    ? 'Codex 可能会在当前窗口切换到新聊天。发送前请确认聊天和项目。'
    : '电脑上会在这个环境下开一个新会话窗口，你在画面里输入第一句话就开始了。';
  /** 折叠起来的环境最多记多少个（环境删掉以后它的记录留着也没关系） */
  const MAX_COLLAPSED = 200;
  const COLLAPSED_KEY = 'rc.collapsed';
  const MINUTE = 60000;
  const HOUR = 3600000;

  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

  function ago(at, now) {
    if (!(at > 0)) return '';
    const diff = now - at;
    if (diff < MINUTE) return '刚刚'; // 电脑和这里的时钟差一点时 diff 可能是负的
    if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`;
    const then = new Date(at);
    const today = new Date(now);
    if (sameDay(then, today)) return `${Math.floor(diff / HOUR)} 小时前`;
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (sameDay(then, yesterday)) return '昨天';
    const md = `${then.getMonth() + 1}月${then.getDate()}日`;
    return then.getFullYear() === today.getFullYear() ? md : `${then.getFullYear()}年${md}`;
  }

  function h(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** 会话现在没托管就问要不要开，托管着就问要不要关。关的是它和它的子会话，不影响父会话（被控端 managed.js 的 set） */
  function managedPrompt(s) {
    const name = `「${s.title || '（没有标题）'}」`;
    if (!s.managed) {
      return {
        title: `让${name}进入托管？`,
        text: '它和它的子会话里，等你回答的提问过 10 分钟没人答，就自动选推荐的第一项；没标推荐的，让 Claude 自己判断。'
          + '启动子会话的请求过 10 分钟没人处理，就自动允许。跑命令、控制电脑、批准计划仍然等你。一直开着，直到你关掉。',
        ok: '开始托管',
        on: true,
      };
    }
    const parent = s.managedBy ? `「${s.managedBy}」` : '它的父会话';
    return {
      title: `关掉${name}的托管？`,
      text: s.managed === 'parent'
        ? `只关它和它自己的子会话，${parent}照样托管。关掉以后，它的提问会一直等你回答。`
        : '它的子会话也一起关掉。关掉以后，提问会一直等你回答。',
      ok: '关掉托管',
      on: false,
    };
  }

  /** 旧版窗口列表没有 codex 字段。只有不可关闭的 Codex 主窗口才按旧标题识别。 */
  function isCodexWindow(w) {
    if (w.codex !== undefined) return w.codex === true;
    return w.closable !== true && typeof w.title === 'string' && (w.title === 'Codex' || w.title.startsWith('Codex · '));
  }

  /** Codex 只给电脑核验过的独立窗口显示关闭按钮。旧版 Claude 保留升级入口。 */
  function showCloseButton(w) {
    return w.closable === true || (w.closable === undefined && !isCodexWindow(w));
  }

  function closeResultText(ok, code, title, codex) {
    const name = title || '这个窗口';
    if (ok && codex) return `已关闭「${name}」的独立窗口，聊天记录已保留`;
    if (ok) return `已关闭「${name}」，会话还在「全部会话」里`;
    switch (code) {
      case 'gone': return `「${name}」已经关掉了`;
      case 'changed': return '这个窗口刚换成了别的会话，没有关，列表已刷新';
      case 'codex-changed': return '无法核对当前 Codex 聊天，窗口未关闭';
      case 'not-closable': return codex ? '只能关闭已核对的 Codex 独立窗口' : '主窗口不能从这里关';
      case 'locked': return '电脑锁屏了，解锁后再试';
      case 'still-open': return `电脑上的「${name}」没有关掉，请在电脑上看看`;
      default: return `没能关掉「${name}」（${code}）`;
    }
  }

  /** 只有从历史会话打开且经电脑核验的窗口才携带聊天编号。手选窗口只按窗口句柄操作。 */
  function windowSelect(hwnd, byUser, codexSession) {
    const msg = { type: 'select', hwnd };
    if (byUser) msg.unlock = true;
    else if (typeof codexSession === 'string' && codexSession.startsWith('codex:')) msg.codexSession = codexSession;
    return msg;
  }

  /** null 表示没有可用目录。窗口数量为 0 时仍可选中，方便保持刷新前的页签。 */
  function appTabs(provider, counts, onSelect) {
    const tabs = h('div', 'catalog-apps');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', '选择应用');
    for (const app of [false, true]) {
      const count = counts[app ? 1 : 0];
      const btn = h('button', '', (app ? 'Codex' : 'Claude Code') + '  ' + (count ?? 0));
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(app === provider));
      btn.disabled = count === null;
      btn.addEventListener('click', () => {
        if (provider !== app) onSelect(app);
      });
      tabs.append(btn);
    }
    return tabs;
  }

  function createOpenList({ box, drawCards }) {
    let host;
    let provider = null;
    const scroll = new Map();
    function render(state) {
      if (host !== state.hostId) {
        host = state.hostId;
        provider = null;
        scroll.clear();
        box.scrollTop = 0;
      }
      const { windows, currentHwnd, emptyHint } = state;
      // 列表先到、缩略图后补。只在第一次收到窗口时自动选择，刷新和关窗不改用户的选择。
      if (provider === null && windows.length) {
        provider = isCodexWindow(windows.find((w) => w.hwnd === currentHwnd) || windows[0]);
      }
      const active = provider === true;
      const claude = [], codex = [];
      for (const w of windows) (isCodexWindow(w) ? codex : claude).push(w);
      const top = box.scrollTop;
      box.textContent = '';
      box.append(appTabs(active, [claude.length, codex.length], (app) => {
        scroll.set(active, box.scrollTop);
        provider = app;
        render(state);
        box.scrollTop = scroll.get(app) || 0;
        box.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
      }));
      const visible = active ? codex : claude;
      if (visible.length) drawCards(visible);
      else box.append(h('div', 'empty', emptyHint || (active ? '没有打开的 Codex 窗口' : '没有打开的 Claude Code 窗口')));
      box.scrollTop = top;
    }
    return { render };
  }

  function createList({ box, onOpen, onNew, onManage, load, save }) {
    /** 折叠着的组（按组的 key），记在本浏览器里 */
    let collapsed = new Set();
    try {
      const arr = JSON.parse(load(COLLAPSED_KEY) || '[]');
      if (Array.isArray(arr)) collapsed = new Set(arr.filter((k) => typeof k === 'string'));
    } catch { /* 记坏了就当没有 */ }
    /** 点过"显示全部"的组，只在这次打开页面期间有效 */
    const expanded = new Set();
    let last = null;
    let provider = null;
    const scroll = new Map();

    function saveCollapsed() {
      save(COLLAPSED_KEY, JSON.stringify([...collapsed].slice(-MAX_COLLAPSED)));
    }

    function empty(text) {
      box.textContent = '';
      box.append(h('div', 'empty', text));
    }

    function render(state) {
      if (last?.hostId !== state.hostId) {
        provider = null;
        scroll.clear();
        box.scrollTop = 0;
      }
      last = state;
      if (state.error) return empty(state.error);
      const groups = Array.isArray(state.groups) ? state.groups : null;
      if (!groups) return empty(state.loading ? '正在读取电脑上的会话…' : '');
      if (state.available === false) return empty('电脑上没找到 Claude 桌面端的会话记录');
      if (!groups.length) return empty('电脑上还没有会话');
      const now = Date.now();
      const codex = groups.filter(isCodex);
      const claude = groups.filter((g) => !isCodex(g));
      const prev = provider;
      if (!codex.length) provider = false;
      else if (!claude.length) provider = true;
      else if (provider === null) provider = isCodex(groups[0]);
      const top = prev === provider ? box.scrollTop : scroll.get(provider) || 0;
      box.textContent = '';
      if (codex.length) {
        const counts = [claude, codex].map((items) => items.length
          ? items.reduce((n, g) => n + (Array.isArray(g.sessions) ? g.sessions.length : 0), 0)
          : null);
        box.append(appTabs(provider, counts, (app) => {
          scroll.set(provider, box.scrollTop);
          provider = app;
          render(last);
          box.scrollTop = scroll.get(app) || 0;
          box.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
        }));
      }
      for (const g of provider ? codex : claude) box.append(group(g, now));
      box.scrollTop = top;
    }

    function group(g, now) {
      const key = typeof g.key === 'string' ? g.key : String(g.name);
      const sessions = Array.isArray(g.sessions) ? g.sessions : [];
      const folded = collapsed.has(key);
      const card = h('div', 'grp');
      const head = h('div', 'grp-head');
      head.setAttribute('role', 'button');
      head.setAttribute('aria-expanded', String(!folded));
      head.append(h('span', 'grp-arrow', folded ? '▸' : '▾'));
      const title = h('div', 'grp-title');
      const name = h('span', 'grp-name', projectName(g) || '（无名）');
      name.append(h('span', 'muted', String(sessions.length)));
      title.append(name);
      if (g.folder) title.append(h('span', 'grp-folder', g.folder));
      head.append(title);
      // 保存过的环境才能在下面新建；按目录分出来的组、"无文件夹"组没有 env（协议文档 2.5）。折叠着也能点
      if (typeof g.env === 'string' && g.env) {
        const b = h('button', 'link', '新建');
        b.type = 'button';
        b.title = `在「${g.name}」新建会话`;
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          onNew(g);
        });
        head.append(b);
      }
      head.addEventListener('click', () => {
        if (collapsed.has(key)) collapsed.delete(key);
        else collapsed.add(key);
        saveCollapsed();
        if (last) render(last);
      });
      card.append(head);
      if (folded) return card;
      const all = expanded.has(key);
      for (const s of all ? sessions : sessions.slice(0, FIRST)) {
        const row = h('button', 'sess');
        row.type = 'button';
        row.append(h('span', 'sess-title', s.title || '（没有标题）'));
        if (s.managed) row.append(h('span', 'sess-managed', '托管'));
        if (s.open) row.append(h('span', 'sess-open', '已打开'));
        row.append(h('span', 'sess-meta', ago(Number(s.at) || 0, now)));
        row.addEventListener('click', () => onOpen(s, g));
        if (isCodex(g)) { // 托管只管 Claude 的会话
          card.append(row);
          continue;
        }
        const line = h('div', 'sess-line');
        const more = h('button', 'sess-more', '⋯');
        more.type = 'button';
        more.title = s.managed ? '关掉托管' : '托管';
        more.setAttribute('aria-label', `「${s.title || '（没有标题）'}」${more.title}`);
        more.addEventListener('click', () => onManage(s));
        line.append(row, more);
        card.append(line);
      }
      if (!all && sessions.length > FIRST) {
        const more = h('button', 'grp-more', `显示全部 ${sessions.length} 个`);
        more.type = 'button';
        more.addEventListener('click', () => {
          expanded.add(key);
          if (last) render(last);
        });
        card.append(more);
      }
      return card;
    }

    return { render };
  }

  window.RcSessions = { ago, managedPrompt, isCodexWindow, windowSelect, newSessionText, createOpenList, createList,
    showCloseButton, closeResultText };
})();
