'use strict';
/**
 * 下载电脑上的文件（协议文档 4.10，被控端 0.9.43 起；和安卓端 files/FileDownloads.kt、ui/DownloadScreen.kt 一样）：
 * 浏览电脑上的文件夹和文件（host-cmd 的 list-dirs 带 files: true），点一个文件，电脑经画面连接的 file 通道把它发过来，
 * 收齐、核对后交给浏览器保存（进"下载"）。
 *
 * window.RcDownloads.createBrowser(opts) -> ui
 *   opts: {
 *     layer,                                  整块盖住界面的容器（#downloads）
 *     cmd(op, params) -> Promise<{ code, msg }>   发 host-cmd、等回执（同 newenv.js）
 *     onPick({ path, name, size })            用户点了一个文件；app.js 去下载
 *     maxBytes() -> number                    能下载的单个文件上限（file-caps 的 get）
 *   }
 *   ui.open() / ui.close() / ui.isOpen() / ui.escape()
 *
 * window.RcDownloads.receive(opts) -> Promise<{ blob, name, size } | { text }>
 *   opts: { pc, input, path, onProgress({ got, total, name }), isCancelled(), stillLive() }
 * window.RcDownloads.save(blob, name)        交给浏览器保存
 * window.RcDownloads.errorText(code, max)
 */
(() => {
  /** 这么久一点数据都没收到，算卡住了 */
  const STALL_MS = 30000;
  const CLOSED = '画面连接断开了，文件没有下完';
  const UNSUPPORTED_TEXT = '下载电脑上的文件要电脑上的被控端 0.9.43 或更新的版本，请先升级被控端';
  const SORT_KEY = 'rc.dlSort';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function sizeText(bytes) {
    return window.RcFiles ? RcFiles.sizeText(bytes) : `${bytes} B`;
  }

  function errorText(code, max) {
    return {
      'not-found': '电脑上找不到这个文件了',
      'denied': '没有权限读这个文件',
      'in-use': '这个文件正被电脑上别的程序占着，读不了',
      'not-file': '这不是一个文件',
      'file-too-large': `文件太大了${max ? `，最大 ${RcFiles.limitText(max)}` : ''}`,
      'file-changed': '文件在下载过程中变了，没有下完',
      'file-failed': '电脑上读文件出错了',
      'file-timeout': '传输卡住了，文件没有下完',
      'file-bad': '收到的数据不对，文件没有保存',
      'download-off': '电脑上关了下载文件（被控端配置里的 download）',
      'mac-unsupported': 'Mac 版被控端还不能下载文件',
      'bad-request': '电脑不认这个路径',
      'bad-op': UNSUPPORTED_TEXT,
      'closed': CLOSED,
    }[code] || `没能下载（${code}）`;
  }

  function listErrorText(code) {
    if (code === null) return '电脑没有回应';
    if (code === 'bad-op') return UNSUPPORTED_TEXT;
    if (code === 'not-found') return '这个文件夹不在了';
    if (code === 'denied') return '没有权限打开这个文件夹';
    if (code === 'closed') return '连接断开了';
    if (code === 'download-off' || code === 'mac-unsupported') return errorText(code);
    return `没能打开这个文件夹（${code}）`;
  }

  // ---------------------------------------------------------------- SHA-256（边收边算，几百 MB 的文件不用整块放进一个数组）

  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  class Sha256 {
    constructor() {
      this.h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
      this.buf = new Uint8Array(64);
      this.bufLen = 0;
      this.total = 0;
      this.w = new Uint32Array(64);
    }

    update(bytes) {
      let i = 0;
      this.total += bytes.length;
      if (this.bufLen) {
        const n = Math.min(64 - this.bufLen, bytes.length);
        this.buf.set(bytes.subarray(0, n), this.bufLen);
        this.bufLen += n;
        i = n;
        if (this.bufLen < 64) return;
        this.block(this.buf, 0);
        this.bufLen = 0;
      }
      for (; i + 64 <= bytes.length; i += 64) this.block(bytes, i);
      if (i < bytes.length) {
        this.buf.set(bytes.subarray(i), 0);
        this.bufLen = bytes.length - i;
      }
    }

    block(b, o) {
      const w = this.w;
      for (let t = 0; t < 16; t++) w[t] = (b[o + t * 4] << 24) | (b[o + t * 4 + 1] << 16) | (b[o + t * 4 + 2] << 8) | b[o + t * 4 + 3];
      for (let t = 16; t < 64; t++) {
        const x = w[t - 15];
        const y = w[t - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }
      const h = this.h;
      let a = h[0], bb = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (let t = 0; t < 64; t++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (hh + S1 + ch + K[t] + w[t]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & bb) ^ (a & c) ^ (bb & c);
        const t2 = (S0 + maj) | 0;
        hh = g;
        g = f;
        f = e;
        e = (d + t1) | 0;
        d = c;
        c = bb;
        bb = a;
        a = (t1 + t2) | 0;
      }
      h[0] += a; h[1] += bb; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }

    hex() {
      const bits = this.total * 8;
      const pad = new Uint8Array(((this.bufLen < 56 ? 56 : 120) - this.bufLen) + 8);
      pad[0] = 0x80;
      const hi = Math.floor(bits / 0x100000000);
      const lo = bits >>> 0;
      const n = pad.length;
      pad[n - 8] = hi >>> 24; pad[n - 7] = hi >>> 16; pad[n - 6] = hi >>> 8; pad[n - 5] = hi;
      pad[n - 4] = lo >>> 24; pad[n - 3] = lo >>> 16; pad[n - 2] = lo >>> 8; pad[n - 1] = lo;
      const total = this.total;
      this.update(pad);
      this.total = total;
      return [...this.h].map((x) => x.toString(16).padStart(8, '0')).join('');
    }
  }

  // ---------------------------------------------------------------- 传输

  function newId() {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return 'g' + [...bytes].map((b) => (b % 36).toString(36)).join('');
  }

  async function receive({ pc, input, path, onProgress, isCancelled, stillLive }) {
    const ch = await RcFiles.channel(pc);
    if (!ch) return { text: stillLive() ? '没能和电脑建立传文件的通道' : CLOSED };
    const id = newId();
    let meta = null;
    let got = 0;
    let parts = [];
    const hash = new Sha256();
    let end = null;
    let error = null;
    let lastAt = Date.now();
    let closed = false;
    const onMessage = (e) => {
      if (typeof e.data !== 'string') {
        // 电脑只在发文件给这里时才在 file 通道上发二进制帧
        if (!meta || end || error) return;
        const bytes = new Uint8Array(e.data);
        got += bytes.byteLength;
        lastAt = Date.now();
        if (got > meta.size) {
          error = 'file-bad';
          return;
        }
        parts.push(bytes);
        hash.update(bytes);
        return;
      }
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (!m || m.id !== id) return;
      lastAt = Date.now();
      if (m.t === 'get-begin' && !meta) {
        const size = Number(m.size);
        if (!Number.isSafeInteger(size) || size < 0) {
          error = 'file-bad';
          return;
        }
        meta = { name: safeName(m.name), size };
      } else if (m.t === 'get-end') {
        end = m;
      } else if (m.t === 'err') {
        error = typeof m.code === 'string' && m.code ? m.code : 'file-failed';
      }
    };
    const onClose = () => { closed = true; };
    ch.addEventListener('message', onMessage);
    ch.addEventListener('close', onClose);
    let finished = false;
    try {
      ch.send(JSON.stringify({ t: 'get', id, path }));
      onProgress({ got: 0, total: 0, name: '' });
      let shownAt = 0;
      for (;;) {
        if (error) {
          finished = true;
          return { text: errorText(error) };
        }
        if (end) break;
        if (isCancelled()) return { text: '已取消下载' };
        if (closed || ch.readyState !== 'open' || !stillLive()) return { text: CLOSED };
        if (Date.now() - lastAt > STALL_MS) return { text: meta ? '传输卡住了，文件没有下完' : '电脑没有回应，电脑上的被控端可能需要更新' };
        const now = Date.now();
        if (meta && now - shownAt > 100) {
          shownAt = now;
          onProgress({ got, total: meta.size, name: meta.name });
        }
        await sleep(50);
      }
      finished = true;
      if (!meta || got !== meta.size) return { text: errorText('file-bad') };
      if (typeof end.sha256 === 'string' && end.sha256 && hash.hex() !== end.sha256.toLowerCase()) return { text: errorText('file-bad') };
      onProgress({ got, total: meta.size, name: meta.name });
      const blob = new Blob(parts, { type: 'application/octet-stream' });
      parts = [];
      return { blob, name: meta.name, size: meta.size };
    } catch {
      return { text: CLOSED };
    } finally {
      ch.removeEventListener('message', onMessage);
      ch.removeEventListener('close', onClose);
      // 走输入通道：电脑可能还在往 file 通道里塞数据，取消排在那后面要等它们都到了才生效
      if (!finished && input && input.readyState === 'open') {
        try { input.send(JSON.stringify({ t: 'get-cancel', id })); } catch { /* 连接已断 */ }
      }
    }
  }

  /** 电脑给的文件名只取最后一段，去掉控制字符；浏览器保存时还会自己再整理一遍 */
  function safeName(raw) {
    const s = String(raw == null ? '' : raw).split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return s || 'file';
  }

  /** 交给浏览器保存（进"下载"），文件名用电脑上的 */
  function save(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  // ---------------------------------------------------------------- 浏览电脑上的文件（界面同 newenv.js）

  function parseListing(o) {
    if (!o || typeof o.path !== 'string') return null;
    const strs = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    const places = (Array.isArray(o.places) ? o.places : [])
      .filter((p) => p && typeof p.path === 'string' && p.path)
      .map((p) => ({ label: typeof p.label === 'string' && p.label ? p.label : p.path, path: p.path, kind: typeof p.kind === 'string' ? p.kind : '' }));
    // 旧版被控端不认 files，回的是只有文件夹的列表：据此提示升级
    if (!Array.isArray(o.files)) return { old: true };
    const files = o.files
      .filter((f) => f && typeof f.name === 'string' && f.name)
      .map((f) => ({ name: f.name, size: Number(f.size) || 0, mtime: Number(f.mtime) || 0 }));
    return {
      path: o.path,
      parent: o.path === '' ? null : typeof o.parent === 'string' ? o.parent : '',
      dirs: strs(o.dirs),
      more: o.more === true,
      files,
      moreFiles: o.moreFiles === true,
      places,
    };
  }

  const join = (dir, name) => (dir.endsWith('\\') ? dir + name : `${dir}\\${name}`);

  function timeText(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
    const md = `${d.getMonth() + 1}-${d.getDate()}`;
    return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}-${md}`;
  }

  function fileIcon(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (/^(png|jpe?g|gif|webp|bmp|svg|heic|ico)$/.test(ext)) return '🖼️';
    if (/^(mp4|mov|avi|mkv|webm|mp3|wav|flac|m4a|ogg)$/.test(ext)) return '🎞️';
    if (/^(zip|rar|7z|tar|gz|tgz|bz2|xz)$/.test(ext)) return '🗜️';
    if (/^(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf)$/.test(ext)) return '📄';
    return '📃';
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

  function createBrowser({ layer, cmd, onPick, maxBytes }) {
    let opened = false;
    let listing = null;
    let loadingPath = null;
    let error = null;
    let lastPath = '';
    /** 上次看到的目录：再打开时直接回到那里 */
    let remembered = '';
    let seq = 0;
    let byTime = (() => {
      try { return localStorage.getItem(SORT_KEY) === 'time'; } catch { return false; }
    })();

    const sheet = h('div', 'sheet');
    const head = h('div', 'sheet-head');
    const back = btn('‹ 上一级', '', () => up());
    const title = h('strong', '', '下载电脑上的文件');
    const sort = btn('', '', () => {
      byTime = !byTime;
      try { localStorage.setItem(SORT_KEY, byTime ? 'time' : 'name'); } catch { /* ignore */ }
      render();
    });
    const close = btn('关闭', '', () => ui.close());
    head.append(back, title, sort, close);
    const pathLine = h('div', 'ne-path');
    const body = h('div', 'ne-body');
    sheet.append(head, pathLine, body);
    layer.append(sheet);
    layer.addEventListener('click', (e) => {
      if (e.target === layer) ui.close();
    });

    async function browse(path, fallbackTop) {
      const my = ++seq;
      loadingPath = path;
      lastPath = path;
      error = null;
      render();
      const r = await cmd('list-dirs', { path, files: true });
      if (my !== seq || !opened) return;
      loadingPath = null;
      const parsed = r.code === 'ok' ? parseListing(r.msg) : null;
      if (parsed && !parsed.old) {
        listing = parsed;
        remembered = parsed.path;
        body.scrollTop = 0;
      } else if (fallbackTop && r.code !== 'bad-op' && !(parsed && parsed.old)) {
        // 上次看的文件夹打不开了（删掉了、换了电脑）：从最上一层开始
        browse('');
        return;
      } else {
        error = parsed && parsed.old ? UNSUPPORTED_TEXT : listErrorText(r.code === 'ok' ? 'failed' : r.code);
      }
      render();
    }

    function up() {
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
      const cur = listing;
      const atTop = !cur || cur.path === '';
      back.hidden = atTop && loadingPath === null && !error;
      sort.textContent = byTime ? '按名字排' : '按时间排';
      sort.hidden = atTop;
      const shownPath = loadingPath !== null ? loadingPath : error ? lastPath : cur ? cur.path : '';
      pathLine.textContent = shownPath || '选电脑上的一个文件，下载到这里';
      if (loadingPath !== null) {
        const row = h('div', 'ne-empty');
        row.append(h('span', 'spinner'));
        body.append(row);
        return;
      }
      if (error) {
        body.append(h('div', 'ne-empty', error));
        const wrap = h('div', 'ne-empty');
        wrap.append(btn('重试', '', () => browse(lastPath)));
        body.append(wrap);
        return;
      }
      if (!cur) return;
      if (cur.path === '') return renderTop(cur);
      for (const name of cur.dirs) body.append(item('📁', name, '', () => browse(join(cur.path, name))));
      if (cur.more) body.append(h('p', 'ne-note', '子文件夹太多，只显示了前面一部分'));
      const max = maxBytes();
      const files = byTime ? [...cur.files].sort((a, b) => b.mtime - a.mtime) : cur.files;
      for (const f of files) {
        const big = max > 0 && f.size > max;
        const sub = [sizeText(f.size), timeText(f.mtime), big ? `超过 ${RcFiles.limitText(max)}，下载不了` : ''].filter(Boolean).join(' · ');
        const b = item(fileIcon(f.name), f.name, sub, () => {
          ui.close();
          onPick({ path: join(cur.path, f.name), name: f.name, size: f.size });
        });
        b.disabled = big;
        body.append(b);
      }
      if (cur.moreFiles) body.append(h('p', 'ne-note', '文件太多，只显示了前面一部分'));
      if (!cur.dirs.length && !cur.files.length) body.append(h('div', 'ne-empty', '这个文件夹是空的'));
    }

    function renderTop(cur) {
      const sections = [['env', '环境的文件夹'], ['home', '用户文件夹'], ['drive', '磁盘']];
      let any = false;
      for (const [kind, label] of sections) {
        const places = cur.places.filter((p) => p.kind === kind);
        if (!places.length) continue;
        any = true;
        body.append(h('div', 'ne-section', label));
        for (const p of places) body.append(item(kind === 'drive' ? '💽' : '📁', p.label, p.label === p.path || kind === 'drive' ? '' : p.path, () => browse(p.path)));
      }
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

    const ui = {
      open() {
        opened = true;
        listing = null;
        error = null;
        layer.hidden = false;
        browse(remembered, !!remembered);
      },
      close() {
        opened = false;
        seq++;
        layer.hidden = true;
      },
      /** 换了电脑：上次看的目录不算了 */
      forget() {
        remembered = '';
      },
      isOpen: () => opened,
      escape: () => up(),
    };
    return ui;
  }

  window.RcDownloads = { createBrowser, receive, save, errorText, Sha256, parseListing };
})();
