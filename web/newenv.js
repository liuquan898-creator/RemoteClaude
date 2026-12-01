'use strict';
/**
 * 新建环境（协议文档 2.9 的 list-dirs、mkdir、new-env，被控端 0.9.36 起；和安卓端 ui/NewEnvScreen.kt、envs/NewEnv.kt 一样）：
 * 浏览电脑上的文件夹、可以建一个新文件夹，选好后确认（没被 Claude 信任过的文件夹先给用户看 Claude 自己的信任提醒），
 * 电脑在 Claude 里建好环境并开一个新会话窗口。这里只管界面和名字的规矩；发命令、等电脑新建、进画面在 app.js。
 *
 * window.RcNewEnv.create(opts)   opts: {
 *     layer,                              整块盖住界面的容器（#newEnv）
 *     cmd(op, params) -> Promise<{ code, msg }>   发 host-cmd、等回执；code 为 'ok' 成功，null 是没等到
 *     onCreate(folder, name, trust)       用户在确认框里点了"新建"；app.js 去新建，成功后调 close()
 *     envNames() -> string[]              已有环境的名字（查重名）
 *     toast(text)
 *   }
 *   ui.open() / ui.close() / ui.isOpen() / ui.escape()（Esc：关掉最上面的框，或者回上一级，最上一层时关掉）
 */
(() => {
  const MAX_ENV_NAME = 60;
  const MAX_FOLDER_NAME = 100;
  const TRUST_TITLE = '信任此工作区？';
  const TRUST_TEXT = 'Claude Code 可能会读取、写入或执行此文件夹中的文件。请仅在您信任此工作区时继续。';
  const UNSUPPORTED_TEXT = '新建环境要电脑上的被控端 0.9.36 或更新的版本，请先升级被控端';

  const BAD_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;
  const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

  function folderNameError(name) {
    const n = name.trim();
    if (!n) return '请输入文件夹名';
    if (n.length > MAX_FOLDER_NAME) return `名字太长了（最多 ${MAX_FOLDER_NAME} 个字）`;
    if (n === '.' || n === '..') return '不能用这个名字';
    if (BAD_CHARS.test(n)) return '不能含有 \\ / : * ? " < > |';
    if (n.endsWith('.') || n.endsWith(' ')) return '不能以点或空格结尾';
    if (RESERVED.test(n)) return '这是 Windows 保留的名字，换一个';
    return null;
  }

  function envNameError(name, taken) {
    const n = name.trim();
    if (!n) return '请输入环境名';
    if (n.length > MAX_ENV_NAME) return `名字太长了（最多 ${MAX_ENV_NAME} 个字）`;
    if ([...n].some((c) => c.charCodeAt(0) < 0x20)) return '不能含有控制字符';
    const lower = n.toLowerCase();
    if (taken.some((t) => String(t).toLowerCase() === lower)) return `已经有叫「${n}」的环境了，换个名字`;
    return null;
  }

  const join = (dir, name) => (dir.endsWith('\\') ? dir + name : `${dir}\\${name}`);
  const leafName = (path) => {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1].replace(/:$/, '') : path;
  };
  /** 能不能拿这个目录建环境：最上一层、盘符根目录不行 */
  const canUse = (path) => path.length > 3;

  function listErrorText(code) {
    if (code === null) return '电脑没有回应';
    if (code === 'bad-op') return UNSUPPORTED_TEXT;
    if (code === 'not-found') return '这个文件夹不在了';
    if (code === 'denied') return '没有权限打开这个文件夹';
    if (code === 'closed') return '连接断开了';
    return `没能打开这个文件夹（${code}）`;
  }

  function mkdirErrorText(code) {
    if (code === null) return '电脑没有回应，不知道建好没有，刷新看看';
    if (code === 'bad-op') return UNSUPPORTED_TEXT;
    if (code === 'exists') return '已经有同名的文件夹了';
    if (code === 'bad-name') return '这个名字不能用';
    if (code === 'not-found') return '上一级文件夹不在了';
    if (code === 'denied') return '没有权限在这里新建文件夹';
    if (code === 'closed') return '连接断开了，不知道建好没有';
    return `没能新建文件夹（${code}）`;
  }

  /** 新建环境失败的提示 */
  function createErrorText(code) {
    return {
      'bad-op': UNSUPPORTED_TEXT,
      'name-taken': 'Claude 里已经有同名的环境了，换个名字',
      'bad-folder': '不能用这个文件夹建环境（盘符根目录不行）',
      'not-found': '这个文件夹不在了',
      'bad-name': '这个环境名不能用',
      'no-claude': '电脑上没找到 Claude 桌面端',
      'busy': '电脑正在打开另一个会话，稍等再试',
      'locked': '电脑锁屏了，解锁后再试',
      'no-main': 'Claude 主窗口没有出来，请确认 Claude 在运行',
      'ui-missing': '没在 Claude 界面里找到要点的菜单（可能 Claude 升级了），请在电脑上操作',
      'no-window': '电脑上没等到新窗口出来，请在电脑上看看',
      'timeout': '电脑上的操作超时了',
      'closed': '连接断开了，不知道建好没有',
    }[code] || `没能新建环境（${code}）`;
  }

  /** 解析 list-dirs 的回执；格式不对返回 null */
  function parseListing(o) {
    if (!o || typeof o.path !== 'string') return null;
    const strs = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    const places = (Array.isArray(o.places) ? o.places : [])
      .filter((p) => p && typeof p.path === 'string' && p.path)
      .map((p) => ({ label: typeof p.label === 'string' && p.label ? p.label : p.path, path: p.path, kind: typeof p.kind === 'string' ? p.kind : '' }));
    return {
      path: o.path,
      parent: o.path === '' ? null : typeof o.parent === 'string' ? o.parent : '',
      dirs: strs(o.dirs),
      more: o.more === true,
      trusted: o.trusted === true,
      envs: strs(o.envs),
      places,
    };
  }

  function h(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function btn(text, cls, onClick) {
    const b = h('button', cls, text);
    b.type = 'button';
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }

  function create({ layer, cmd, onCreate, envNames, toast }) {
    let opened = false;
    /** 当前显示的目录内容；null 是正在读或者读失败 */
    let listing = null;
    /** 正在读的目录（'' 是最上一层）；读完置 null */
    let loadingPath = null;
    let error = null;
    /** 出错时"重试"要读的目录 */
    let lastPath = '';
    let seq = 0;
    /** 最上面开着的小框（新建文件夹、确认）的关闭函数 */
    let dialogClose = null;

    const sheet = h('div', 'sheet');
    const head = h('div', 'sheet-head');
    const back = btn('‹ 上一级', '', () => up());
    const title = h('strong', '', '新建环境');
    const close = btn('关闭', '', () => ui.close());
    head.append(back, title, close);
    const pathLine = h('div', 'ne-path');
    const body = h('div', 'ne-body');
    const foot = h('div', 'ne-foot');
    sheet.append(head, pathLine, body, foot);
    layer.append(sheet);
    layer.addEventListener('click', (e) => {
      if (e.target === layer) ui.close();
    });

    async function browse(path) {
      const my = ++seq;
      loadingPath = path;
      lastPath = path;
      error = null;
      render();
      const r = await cmd('list-dirs', { path });
      if (my !== seq || !opened) return;
      loadingPath = null;
      const parsed = r.code === 'ok' ? parseListing(r.msg) : null;
      if (parsed) {
        listing = parsed;
        body.scrollTop = 0;
      } else {
        error = listErrorText(r.code === 'ok' ? 'failed' : r.code);
      }
      render();
    }

    function up() {
      if (dialogClose) return;
      // 打不开的文件夹、正在读的：回到上一个读出来的（还停在那儿），不再往上走
      if ((error || loadingPath !== null) && listing) {
        seq++;
        error = null;
        loadingPath = null;
        render();
        return;
      }
      if (!listing || listing.parent === null) {
        ui.close();
        return;
      }
      browse(listing.parent);
    }

    function render() {
      body.textContent = '';
      foot.textContent = '';
      const cur = listing;
      const atTop = !cur || cur.path === '';
      back.textContent = atTop ? '' : '‹ 上一级';
      back.hidden = atTop;
      const shownPath = loadingPath !== null ? loadingPath : error ? lastPath : cur ? cur.path : '';
      pathLine.textContent = shownPath || '选一个电脑上的文件夹';
      if (loadingPath !== null) {
        const row = h('div', 'ne-empty');
        row.append(h('span', 'spinner'));
        body.append(row);
        return;
      }
      if (error) {
        body.append(h('div', 'ne-empty', error));
        const retry = btn('重试', '', () => browse(lastPath));
        const wrap = h('div', 'ne-empty');
        wrap.append(retry);
        body.append(wrap);
        return;
      }
      if (!cur) return;
      if (cur.path === '') {
        renderTop(cur);
        return;
      }
      if (cur.envs.length) {
        body.append(h('p', 'ne-note', `这个文件夹已经是环境「${cur.envs.join('」「')}」了，也可以在“全部会话”里直接在它下面新建会话`));
      }
      for (const name of cur.dirs) body.append(item('📁', name, '', () => browse(join(cur.path, name))));
      if (!cur.dirs.length) body.append(h('div', 'ne-empty', '这里没有子文件夹'));
      if (cur.more) body.append(h('p', 'ne-note', '子文件夹太多，只显示了前面一部分'));
      if (!canUse(cur.path)) foot.append(h('div', 'fine', '磁盘的根目录不能作环境，进到某个文件夹里再选'));
      const row = h('div', 'row');
      row.append(btn('新建文件夹', '', () => askFolder(cur.path)));
      const use = btn('用这个文件夹', 'primary', () => askCreate(cur));
      use.disabled = !canUse(cur.path);
      row.append(use);
      foot.append(row);
    }

    function renderTop(cur) {
      const sections = [['recent', '常用位置'], ['home', '用户文件夹'], ['drive', '磁盘']];
      let any = false;
      for (const [kind, label] of sections) {
        const places = cur.places.filter((p) => p.kind === kind);
        if (!places.length) continue;
        any = true;
        body.append(h('div', 'ne-section', label));
        for (const p of places) {
          body.append(item(kind === 'drive' ? '💽' : '📁', p.label, p.label === p.path ? '' : p.path, () => browse(p.path)));
        }
      }
      // 不认识的 kind 也列出来，免得以后被控端加了新的一类看不到
      const others = cur.places.filter((p) => !sections.some(([k]) => k === p.kind));
      if (others.length) {
        any = true;
        body.append(h('div', 'ne-section', '其它'));
        for (const p of others) body.append(item('📁', p.label, p.path, () => browse(p.path)));
      }
      if (!any) body.append(h('div', 'ne-empty', '电脑上没有能列出来的位置'));
    }

    function item(icon, label, sub, onClick) {
      const b = h('button', 'ne-item');
      b.type = 'button';
      b.append(h('span', '', icon));
      const text = h('span', 'ne-label');
      text.append(h('span', '', label));
      if (sub) text.append(h('small', '', sub));
      b.append(text);
      b.addEventListener('click', onClick);
      return b;
    }

    /** 在 layer 里弹一个小框；返回 { box, close } */
    function dialog(titleText) {
      const ov = h('div', 'overlay center');
      const box = h('div', 'dialog');
      box.setAttribute('role', 'dialog');
      box.append(h('strong', '', titleText));
      ov.append(box);
      const closeIt = () => {
        ov.remove();
        if (dialogClose === closeIt) dialogClose = null;
      };
      ov.addEventListener('click', (e) => {
        if (e.target === ov) closeIt();
      });
      layer.append(ov);
      dialogClose = closeIt;
      return { box, close: closeIt };
    }

    function askFolder(parent) {
      const d = dialog('新建文件夹');
      d.box.append(h('p', 'muted path', `建在 ${parent} 下`));
      const input = h('input');
      input.type = 'text';
      input.placeholder = '文件夹名';
      input.maxLength = MAX_FOLDER_NAME + 20;
      input.autocomplete = 'off';
      const err = h('p', 'field-error');
      err.hidden = true;
      const actions = h('div', 'dialog-actions');
      const ok = btn('新建', 'primary');
      actions.append(btn('取消', '', d.close), ok);
      d.box.append(input, err, actions);
      const submit = async () => {
        const name = input.value.trim();
        const bad = folderNameError(name);
        if (bad) {
          err.textContent = bad;
          err.hidden = false;
          return;
        }
        ok.disabled = true;
        ok.textContent = '正在新建…';
        const r = await cmd('mkdir', { path: parent, name });
        if (!opened) return;
        ok.disabled = false;
        ok.textContent = '新建';
        if (r.code === 'ok') {
          d.close();
          browse(r.msg && typeof r.msg.path === 'string' && r.msg.path ? r.msg.path : join(parent, name));
          return;
        }
        err.textContent = mkdirErrorText(r.code);
        err.hidden = false;
      };
      ok.addEventListener('click', submit);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          submit();
        }
      });
      input.addEventListener('input', () => { err.hidden = true; });
      input.focus();
    }

    function askCreate(cur) {
      const d = dialog('新建环境');
      d.box.append(h('p', 'path', `文件夹：${cur.path}`));
      d.box.append(h('span', 'field-label', '环境名'));
      const input = h('input');
      input.type = 'text';
      input.value = leafName(cur.path);
      input.maxLength = MAX_ENV_NAME + 20;
      input.autocomplete = 'off';
      const err = h('p', 'field-error');
      err.hidden = true;
      d.box.append(input, err);
      if (!cur.trusted) {
        const trust = h('div', 'trust');
        trust.append(h('strong', '', TRUST_TITLE), h('span', '', TRUST_TEXT), h('br'), h('span', 'muted', '确认后电脑会替你在 Claude 里点“信任工作区”。'));
        d.box.append(trust);
      }
      d.box.append(h('p', 'muted', '电脑上会在 Claude 里建好这个环境，开一个新会话窗口，你在画面里输入第一句话就开始了。'));
      const actions = h('div', 'dialog-actions');
      const ok = btn(cur.trusted ? '新建' : '信任并新建', 'primary');
      actions.append(btn('取消', '', d.close), ok);
      d.box.append(actions);
      const check = () => {
        const bad = envNameError(input.value, envNames());
        err.textContent = bad || '';
        err.hidden = !bad;
        return !bad;
      };
      const submit = () => {
        if (!check()) return;
        d.close();
        onCreate(cur.path, input.value.trim(), !cur.trusted);
      };
      ok.addEventListener('click', submit);
      input.addEventListener('input', check);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          submit();
        }
      });
      check();
      input.focus();
      input.select();
    }

    const ui = {
      open() {
        opened = true;
        listing = null;
        error = null;
        layer.hidden = false;
        browse('');
      },
      close() {
        opened = false;
        seq++;
        if (dialogClose) dialogClose();
        layer.hidden = true;
      },
      isOpen: () => opened,
      escape() {
        if (dialogClose) dialogClose();
        else up();
      },
    };
    return ui;
  }

  window.RcNewEnv = { create, createErrorText, folderNameError, envNameError, leafName };
})();
