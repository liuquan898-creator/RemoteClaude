'use strict';
/**
 * "全部会话"页签（协议文档 2.5，和安卓端 ui/SessionsScreen.kt 的"全部会话"一样）：电脑上 Claude 桌面端的全部会话，按环境分组。
 * 只管画列表；收发消息（list-sessions、open-session、new-session）在 app.js。
 *
 * window.RcSessions.ago(at, now)          刚刚、5 分钟前、3 小时前、昨天、11月12日、2025年3月4日（同安卓 ui/TimeText.kt）
 * window.RcSessions.createList(opts)      opts: { box, onOpen(session, group), onNew(group), load(key), save(key, value) }
 *   list.render(state)                    state: { loading, error, available, groups }
 */
(() => {
  /** 每组先列几个，多的点"显示全部 N 个" */
  const FIRST = 5;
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

  function createList({ box, onOpen, onNew, load, save }) {
    /** 折叠着的组（按组的 key），记在本浏览器里 */
    let collapsed = new Set();
    try {
      const arr = JSON.parse(load(COLLAPSED_KEY) || '[]');
      if (Array.isArray(arr)) collapsed = new Set(arr.filter((k) => typeof k === 'string'));
    } catch { /* 记坏了就当没有 */ }
    /** 点过"显示全部"的组，只在这次打开页面期间有效 */
    const expanded = new Set();
    let last = null;

    function saveCollapsed() {
      save(COLLAPSED_KEY, JSON.stringify([...collapsed].slice(-MAX_COLLAPSED)));
    }

    function empty(text) {
      box.textContent = '';
      box.append(h('div', 'empty', text));
    }

    function render(state) {
      last = state;
      if (state.error) return empty(state.error);
      const groups = Array.isArray(state.groups) ? state.groups : null;
      if (!groups) return empty(state.loading ? '正在读取电脑上的会话…' : '');
      if (state.available === false) return empty('电脑上没找到 Claude 桌面端的会话记录');
      if (!groups.length) return empty('电脑上还没有会话');
      const now = Date.now();
      const top = box.scrollTop;
      box.textContent = '';
      for (const g of groups) box.append(group(g, now));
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
      const name = h('span', 'grp-name', g.name || '（无名）');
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
        if (s.open) row.append(h('span', 'sess-open', '已打开'));
        row.append(h('span', 'sess-meta', ago(Number(s.at) || 0, now)));
        row.addEventListener('click', () => onOpen(s, g));
        card.append(row);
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

  window.RcSessions = { ago, createList };
})();
