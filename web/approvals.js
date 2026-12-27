'use strict';
/**
 * 审批面板（协议文档 2.7，docs/09 第 6 节）处理工具审批、Claude Code 提问和 Codex 桌面提问卡片。
 * 和安卓端 ui/ApprovalsSheet.kt、ui/CodeSpans.kt 的做法一致。
 *
 * 只管画卡片和收集答案；消息的收发、按电脑合并列表在 app.js。卡片按 id 复用：电脑推来新列表时，
 * 还在的卡片原样保留（正在填的文字、选中的选项不会丢），没了的拿掉，新的插进来。
 *
 * window.RcApprovals.normalize(raw)        把被控端推来的一条整理成固定的字段，格式不对返回 null
 * window.RcApprovals.autoText(auto)        托管的会话里，这一条到几点没人处理就怎么自动处理（docs/09 第 12 节）
 * window.RcApprovals.splitCode(text)       按 Markdown 反引号拆成 [{ code: bool, text }]
 * window.RcApprovals.createPanel(opts)     opts: { list, onAnswer(hostId, id, choice, text, answers), copy(text) }
 *   panel.update(entries, { manyHosts, answering })   entries: [{ hostId, hostName, item }]，answering: 已提交、等回执的 id 集合
 *   panel.focus(id)                                  滚到这一条并闪一下；没有这一条返回 false
 */
(() => {
  const str = (v) => (typeof v === 'string' ? v : '');
  const arr = (v) => (Array.isArray(v) ? v : []);
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

  /** 计划审批（插件把 ExitPlanMode 显示成"计划"，docs/09 第 3 节） */
  const isPlan = (item) => item.tool === '计划' || item.tool === 'ExitPlanMode';
  const CODEX_ANSWER_LIMIT = 2000;

  // 旧版被控端只能点击原选项，只有明确支持自填的完整单选卡才打开输入区。
  function allowsCodexFreeText(item) {
    if (item.kind !== 'ask' || item.provider !== 'codex' || !item.codexCard ||
        item.codexFreeText !== true || !item.complete || item.questions.length !== 1) return false;
    const [q] = item.questions;
    const labels = q.options.map((o) => o.label);
    return !q.multiSelect && !!q.question.trim() && q.question !== '__proto__' &&
      labels.length >= 2 && labels.every((s) => s.trim()) && new Set(labels).size === labels.length;
  }

  // 手机软键盘展开后，可用高度会再次变化；卡片滚动区要跟着露出正在填写的框。
  window.visualViewport?.addEventListener('resize', () => {
    const field = document.activeElement;
    if (field?.matches('.appr-custom textarea')) field.scrollIntoView({ block: 'nearest' });
  });

  function normalize(raw) {
    if (!isObj(raw) || typeof raw.id !== 'string' || !raw.id) return null;
    return {
      id: raw.id,
      kind: raw.kind === 'ask' ? 'ask' : 'permission',
      title: str(raw.title),
      cwd: str(raw.cwd),
      agent: str(raw.agent),
      provider: raw.provider === 'codex' ? 'codex' : 'claude',
      codexCard: raw.provider === 'codex' && raw.codexCard === true,
      // 旧版没有 codexNotice，桌面卡片和仅提醒共用工具名。
      codexNotice: raw.kind === 'ask' && raw.provider === 'codex' && raw.codexCard !== true &&
        (typeof raw.codexNotice === 'boolean' ? raw.codexNotice : raw.tool === '会话提醒'),
      codexFreeText: raw.codexFreeText === true,
      tool: raw.tool === 'ExitPlanMode' ? '计划' : str(raw.tool),
      description: str(raw.description),
      params: arr(raw.params).filter(isObj).map((p) => ({ key: str(p.key), value: str(p.value) })),
      complete: raw.complete !== false,
      questions: arr(raw.questions).filter(isObj).map((q) => ({
        question: str(q.question),
        header: str(q.header),
        multiSelect: q.multiSelect === true,
        options: arr(q.options).filter(isObj).map((o) => ({ label: str(o.label), description: str(o.description) })),
      })),
      createdAt: Number(raw.createdAt) || 0,
      auto: isObj(raw.auto) && Number(raw.auto.at) > 0 && str(raw.auto.text) ? { at: Number(raw.auto.at), text: raw.auto.text } : null,
    };
  }

  function autoText(auto) {
    const t = new Date(auto.at);
    const two = (n) => String(n).padStart(2, '0');
    return `托管中：到 ${two(t.getHours())}:${two(t.getMinutes())} 没人处理就${auto.text}`;
  }

  // ---------------------------------------------------------------- 反引号括起来的命令（CodeSpans.kt 的移植）

  function runLength(s, from) {
    let n = 0;
    while (from + n < s.length && s[from + n] === '`') n++;
    return n;
  }

  /** 找长度正好是 n 的一串反引号；更长或更短的串跳过 */
  function findClose(s, from, n) {
    let j = from;
    while (j < s.length) {
      const k = s.indexOf('`', j);
      if (k < 0) return -1;
      const r = runLength(s, k);
      if (r === n) return k;
      j = k + r;
    }
    return -1;
  }

  /** 代码块：第一行是语言名（或空）就去掉，再去掉首尾换行 */
  function fencedBody(raw) {
    let body = raw;
    const nl = body.indexOf('\n');
    if (nl >= 0 && !/\s/.test(body.slice(0, nl).trim())) body = body.slice(nl + 1);
    return body.replace(/^[\r\n]+|[\r\n]+$/g, '');
  }

  /** 行内代码：两头各有一个空格时各去掉一个（和 Markdown 一样） */
  function inlineBody(raw) {
    return raw.length >= 2 && raw.startsWith(' ') && raw.endsWith(' ') && raw.trim() ? raw.slice(1, -1) : raw;
  }

  function splitCode(s) {
    const out = [];
    let plain = '';
    const flush = () => {
      if (plain) out.push({ code: false, text: plain });
      plain = '';
    };
    let i = 0;
    while (i < s.length) {
      if (s[i] !== '`') {
        plain += s[i];
        i++;
        continue;
      }
      const n = runLength(s, i);
      const close = findClose(s, i + n, n);
      if (close < 0) {
        plain += s.slice(i, i + n);
        i += n;
        continue;
      }
      const inner = s.slice(i + n, close);
      const body = n >= 3 ? fencedBody(inner) : inlineBody(inner);
      if (!body.trim()) {
        plain += s.slice(i, close + n);
      } else {
        flush();
        out.push({ code: true, text: body });
      }
      i = close + n;
    }
    flush();
    return out;
  }

  // ---------------------------------------------------------------- 小工具

  function h(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function button(text, cls, onClick) {
    const b = h('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  /** 刚刚、5 分钟前、3 小时前、昨天、11月12日（同安卓 TimeText.ago） */
  function ago(at, now) {
    if (!at) return '';
    const diff = now - at;
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    const then = new Date(at);
    const today = new Date(now);
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(then, today)) return `${Math.floor(diff / 3600000)} 小时前`;
    const y = new Date(now);
    y.setDate(y.getDate() - 1);
    if (sameDay(then, y)) return '昨天';
    const md = `${then.getMonth() + 1}月${then.getDate()}日`;
    return then.getFullYear() === today.getFullYear() ? md : `${then.getFullYear()}年${md}`;
  }

  // ---------------------------------------------------------------- 面板

  function createPanel({ list, onAnswer, copy }) {
    /** id -> { el, item, hostId, sig, setBusy, setHead } */
    const cards = new Map();

    /** 参数：等宽字体，旁边"复制"；长的先折起来 */
    function paramView(key, value, plan) {
      const box = h('div', 'appr-param');
      const head = h('div', 'appr-param-head');
      head.append(h('span', 'appr-key', key), button('复制', 'link', () => copy(value)));
      const pre = h('pre', plan ? 'appr-value plan' : 'appr-value', value);
      box.append(head, pre);
      const lines = value.split('\n').length;
      const long = plan ? value.length > 1200 || lines > 20 : value.length > 400 || lines > 8;
      if (long) {
        pre.classList.add('folded');
        const more = button('展开全部', 'link appr-more', () => {
          const folded = pre.classList.toggle('folded');
          more.textContent = folded ? '展开全部' : '收起';
        });
        box.append(more);
      }
      return box;
    }

    /** 问题原文：反引号括起来的部分单独一块，带"复制"（docs/09 第 6 节） */
    function textWithCode(text) {
      const box = h('div', 'appr-question');
      for (const part of splitCode(text)) {
        if (!part.code) {
          const t = part.text.trim();
          if (t) box.append(h('p', 'appr-qtext', t));
          continue;
        }
        const row = h('div', 'appr-code');
        row.append(h('pre', null, part.text), button('复制', 'link', () => copy(part.text)));
        box.append(row);
      }
      return box;
    }

    function actionsRow(...buttons) {
      const row = h('div', 'appr-actions');
      row.append(...buttons);
      return row;
    }

    function permissionBody(card, entry) {
      const { item } = entry;
      const plan = isPlan(item);
      const body = h('div', 'appr-body');
      body.append(h('div', 'appr-tool', item.tool || '工具'));
      if (item.description) body.append(h('p', 'appr-desc', item.description));
      for (const p of item.params) body.append(paramView(p.key, p.value, plan));
      if (!item.complete) body.append(h('p', 'appr-warn', '有参数太长，手机上没有显示全'));

      const answer = (choice, text) => onAnswer(entry.hostId, item.id, choice, text, null);
      const buttons = actionsRow(
        button(plan ? '批准' : '允许', 'primary', () => answer('allow', '')),
        button('拒绝', '', () => answer('deny', '')),
        button('拒绝并说明', 'link', () => {
          buttons.hidden = true;
          note.hidden = false;
          noteText.focus();
        }),
      );
      // 拒绝并说明：就地展开输入框，说明原样转给 Claude
      const note = h('div', 'appr-note');
      note.hidden = true;
      const noteText = h('textarea');
      noteText.rows = 3;
      noteText.placeholder = plan ? '说明计划要怎么改' : '说明拒绝原因和建议做法';
      note.append(noteText, actionsRow(
        button('拒绝', 'primary', () => answer('deny', noteText.value.trim())),
        button('取消', '', () => {
          note.hidden = true;
          buttons.hidden = false;
        }),
      ));
      card.actions = [buttons, note];
      body.append(buttons, note);
      return body;
    }

    function noticeBody(card, entry) {
      const { item } = entry;
      const body = h('div', 'appr-body');
      body.append(h('div', 'appr-tool small', '仅提醒'));
      for (const q of item.questions) {
        body.append(textWithCode(q.question));
        const row = actionsRow();
        for (const option of q.options) {
          row.append(button(option.label, 'link', () =>
            onAnswer(entry.hostId, item.id, 'allow', '', { [q.question]: option.label })));
          if (option.description) body.append(h('div', 'muted small', option.description));
        }
        card.actions.push(row);
        body.append(row);
      }
      return body;
    }

    function askBody(card, entry) {
      if (entry.item.codexNotice) return noticeBody(card, entry);
      const { item } = entry;
      const body = h('div', 'appr-body');
      const canWrite = allowsCodexFreeText(item);
      const counter = canWrite ? h('span', 'muted small') : null;
      /** 每个问题：{ q, picked: Set, custom: textarea } */
      const state = item.questions.map((q, qi) => {
        const qb = h('div', 'appr-q');
        if (q.header) qb.append(h('div', 'appr-tool small', q.header));
        qb.append(textWithCode(q.question));
        const picked = new Set();
        const inputs = [];
        const custom = h('textarea');
        custom.rows = 1;
        custom.placeholder = q.multiSelect ? '另外补充（可不填）' : '或者自己填';
        q.options.forEach((o) => {
          const label = h('label', 'appr-opt');
          const input = h('input');
          input.type = q.multiSelect ? 'checkbox' : 'radio';
          input.name = `appr-${item.id}-${qi}`;
          input.addEventListener('change', () => {
            if (q.multiSelect) {
              if (input.checked) picked.add(o.label);
              else picked.delete(o.label);
            } else {
              picked.clear();
              picked.add(o.label);
              custom.value = '';
            }
            refresh();
          });
          inputs.push(input);
          const txt = h('span', 'appr-opt-text');
          txt.append(h('span', null, o.label));
          if (o.description) txt.append(h('span', 'muted small', o.description));
          label.append(input, txt);
          qb.append(label);
        });
        function clearSelection() {
          picked.clear();
          for (const i of inputs) i.checked = false;
        }
        custom.addEventListener('input', () => {
          if (!q.multiSelect && custom.value) clearSelection();
          refresh();
        });
        if (canWrite) {
          const label = h('label', 'appr-custom');
          custom.rows = 3;
          custom.placeholder = '输入你的回答，可换行';
          custom.setAttribute('aria-label', '自己填写');
          label.append(h('span', null, '自己填写'), counter, custom);
          qb.append(label);
          custom.addEventListener('focus', () => {
            clearSelection();
            refresh();
            custom.scrollIntoView({ block: 'nearest' });
          });
        } else if (!item.codexCard) {
          qb.append(custom);
        }
        if (item.codexCard) qb.append(h('div', 'muted small', '提交后会切换到电脑上的对应 Codex 会话，并发送你的回答。'));
        body.append(qb);
        return { q, picked, custom };
      });

      /** 问题原文 -> 选项（单选、自己填的文字）或选项列表（多选）；有问题没答时返回 null */
      function answers() {
        const out = {};
        for (const { q, picked, custom } of state) {
          const text = custom.value.trim();
          if (item.codexCard && text && (!canWrite || text.length > CODEX_ANSWER_LIMIT || picked.size)) return null;
          if (q.multiSelect && (picked.size || text)) {
            out[q.question] = q.options.map((o) => o.label).filter((l) => picked.has(l)).concat(text ? [text] : []);
          } else if (!q.multiSelect && text) {
            out[q.question] = text;
          } else if (!q.multiSelect && picked.size) {
            out[q.question] = [...picked][0];
          } else {
            return null;
          }
        }
        return out;
      }

      const submit = button('提交', 'primary', () => {
        const a = answers();
        if (a) onAnswer(entry.hostId, item.id, 'allow', '', a);
      });
      function refresh() {
        if (counter) {
          const custom = state[0].custom;
          const length = custom.value.trim().length;
          const invalid = length > CODEX_ANSWER_LIMIT;
          counter.textContent = (invalid ? '已超限 ' : '') + length + '/' + CODEX_ANSWER_LIMIT;
          counter.classList.toggle('over-limit', invalid);
          custom.setAttribute('aria-invalid', String(invalid));
        }
        submit.disabled = !answers();
      }
      refresh();
      const row = actionsRow(submit, button(item.codexCard ? '收起提醒' : '不回答', 'link', () => onAnswer(entry.hostId, item.id, 'deny', '', null)));
      card.actions = [row];
      body.append(row);
      return body;
    }

    function buildCard(entry) {
      const { item } = entry;
      const card = { hostId: entry.hostId, item, actions: [] };
      const el = h('article', 'appr-card');
      el.dataset.id = item.id;
      const title = h('div', 'appr-title');
      const sub = h('div', 'appr-sub muted');
      const auto = h('div', 'appr-auto');
      const busy = h('p', 'appr-busy muted', item.codexNotice ? '正在处理提醒…' : '已提交，等电脑确认…');
      busy.hidden = true;
      el.append(title, sub, auto, item.kind === 'ask' ? askBody(card, entry) : permissionBody(card, entry), busy);
      card.el = el;
      card.setHead = (manyHosts, now, { hostName, item: { auto: due } }) => {
        title.textContent = (manyHosts ? `${hostName} · ` : '') + (item.title || 'Claude');
        const parts = [item.cwd, ago(item.createdAt, now), item.agent ? `子代理 ${item.agent}` : ''].filter(Boolean);
        sub.textContent = parts.join(' · ');
        sub.hidden = !parts.length;
        auto.textContent = due ? autoText(due) : '';
        auto.hidden = !due;
      };
      let wasBusy = false;
      card.setBusy = (on) => {
        busy.hidden = !on;
        el.classList.toggle('busy', on);
        if (on && !wasBusy) {
          for (const a of card.actions) a.dataset.wasHidden = a.hidden ? '1' : '';
          for (const a of card.actions) a.hidden = true;
        } else if (!on && wasBusy) {
          // 回执说没成功：按钮回来，让用户再答一次
          for (const a of card.actions) a.hidden = a.dataset.wasHidden === '1';
        }
        wasBusy = on;
      };
      return card;
    }

    /** 同一个 id 的内容变了（电脑重新推了不一样的）就重画这张卡片。开、关托管只改标题下面那一行，不重画，正在填的不会丢 */
    const signature = (entry) => JSON.stringify({ ...entry.item, auto: null });

    function update(entries, { manyHosts = false, answering = new Set() } = {}) {
      const now = Date.now();
      const keep = new Set(entries.map((e) => e.item.id));
      for (const [id, card] of cards) {
        if (!keep.has(id)) {
          card.el.remove();
          cards.delete(id);
        }
      }
      let prev = null;
      for (const entry of entries) {
        const id = entry.item.id;
        const sig = signature(entry);
        let card = cards.get(id);
        if (card && card.sig !== sig) {
          card.el.remove();
          card = null;
        }
        if (!card) {
          card = buildCard(entry);
          card.sig = sig;
          cards.set(id, card);
        }
        card.setHead(manyHosts, now, entry);
        card.setBusy(answering.has(id));
        // 按顺序放好：只在位置不对时移动，免得打断正在输入的框
        const want = prev ? prev.nextSibling : list.firstChild;
        if (want !== card.el) list.insertBefore(card.el, want);
        prev = card.el;
      }
    }

    function focus(id) {
      const card = cards.get(id);
      if (!card) return false;
      card.el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      card.el.classList.remove('flash');
      void card.el.offsetWidth; // 重新触发动画
      card.el.classList.add('flash');
      return true;
    }

    return { update, focus };
  }

  window.RcApprovals = { normalize, autoText, splitCode, createPanel };
})();
