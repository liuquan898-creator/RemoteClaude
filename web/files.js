'use strict';
/**
 * 发文件（协议文档 4.8，和安卓端 RemoteController.transferFile、files/FileUploads.kt 一样）：把这里选的任意文件存到电脑上，
 * 再把它在电脑上的路径粘贴进正在看的窗口的输入框。走单独的 file 数据通道（第一次发时由这里建），点击、打字不用排在文件后面。
 *
 * window.RcFiles.transfer(opts) -> Promise<{ text, fillPath }>
 *   opts: { pc, input, file, max, onProgress({ sent, total, pasting }), isCancelled(), stillLive(), errorText(code) }
 *   text 是给用户看的结果；fillPath 不为空时，路径没能粘贴进电脑上的输入框，调用方把它放进这里的输入框
 * window.RcFiles.sizeText(bytes) / limitText(bytes)
 */
(() => {
  const CHUNK = 16 * 1024;
  /** file 通道里排队超过这么多就等一等 */
  const MAX_BUFFERED = 1024 * 1024;
  /** 通道里的数据这么久一点都没送出去，算卡住了 */
  const STALL_MS = 30000;
  const OPEN_TIMEOUT_MS = 10000;
  /** 发完以后等电脑核对、存好、粘贴路径 */
  const REPLY_TIMEOUT_MS = 30000;
  const CLOSED = '画面连接断开了，文件没有发完';

  /** 每条画面连接只建一次 file 通道 */
  const channels = new WeakMap();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function sizeText(bytes) {
    return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
  }

  function limitText(bytes) {
    return bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MB` : sizeText(bytes);
  }

  function newId() {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return 'f' + [...bytes].map((b) => (b % 36).toString(36)).join('');
  }

  /** 有空白时加引号，末尾留一个空格（和电脑直接粘贴的一样，被控端 files.js 的 pasteTextFor） */
  const pathForInput = (path) => (/\s/.test(path) ? `"${path}"` : path) + ' ';

  function pasteFailureText(code) {
    if (code === 'locked') return '电脑锁屏了';
    if (code === 'front-failed') return '切不到那个窗口';
    if (code === 'elevated') return '最前面是管理员窗口';
    if (code === 'window-gone') return '窗口已关闭';
    return '出错了';
  }

  /** 拿到（第一次时建好）这条连接的 file 通道；建不好返回 null */
  async function fileChannel(pc) {
    let ch = channels.get(pc);
    if (!ch || ch.readyState === 'closing' || ch.readyState === 'closed') {
      try {
        ch = pc.createDataChannel('file', { ordered: true });
      } catch {
        return null;
      }
      ch.binaryType = 'arraybuffer';
      channels.set(pc, ch);
    }
    const by = Date.now() + OPEN_TIMEOUT_MS;
    while (ch.readyState === 'connecting') {
      if (Date.now() > by) return null;
      await sleep(20);
    }
    return ch.readyState === 'open' ? ch : null;
  }

  /** 整个文件的 SHA-256（64 位小写十六进制）。页面不是 https 打开时浏览器不给算，返回空串，电脑只核对字节数 */
  async function sha256Hex(bytes) {
    if (!(window.crypto && crypto.subtle)) return '';
    try {
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return '';
    }
  }

  async function transfer({ pc, input, file, onProgress, isCancelled, stillLive, errorText }) {
    const total = file.size;
    const name = (file.name || '').split(/[\\/]/).pop().trim() || 'file';
    onProgress({ sent: 0, total, pasting: false });
    const ch = await fileChannel(pc);
    if (!ch) return { text: stillLive() ? '没能和电脑建立传文件的通道' : CLOSED };

    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      return { text: '读取文件失败' };
    }
    if (bytes.length !== total) return { text: '文件在发送过程中变了，没有发完' };
    const sha = await sha256Hex(bytes);

    const id = newId();
    let reply = null;
    let replied;
    const replyPromise = new Promise((r) => { replied = r; });
    const onMessage = (e) => {
      if (typeof e.data !== 'string') return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.id !== id || (m.t !== 'file-ok' && m.t !== 'err')) return;
      reply = m;
      replied(m);
    };
    const onClose = () => replied({ t: 'err', code: 'closed' });
    ch.addEventListener('message', onMessage);
    ch.addEventListener('close', onClose);
    let ended = false;
    let lastShown = 0;
    let best = -1;
    let bestAt = Date.now();
    const delivered = (handed) => Math.max(0, Math.min(handed, handed - ch.bufferedAmount));
    const stalled = (d) => {
      const now = Date.now();
      if (d > best) {
        best = d;
        bestAt = now;
        return false;
      }
      return now - bestAt > STALL_MS;
    };
    const progress = (d, force) => {
      const now = Date.now();
      if (!force && now - lastShown < 100) return;
      lastShown = now;
      onProgress({ sent: d, total, pasting: false });
    };
    const alive = () => ch.readyState === 'open' && stillLive();
    try {
      ch.send(JSON.stringify({ t: 'file', id, name, size: total }));
      let handed = 0;
      while (handed < total) {
        if (isCancelled()) return { text: '已取消，文件没有发完' };
        if (!alive()) return { text: CLOSED };
        // 电脑可能中途就回了错误（比如磁盘不够），不用再发了
        if (reply) return replyText(reply);
        const d = delivered(handed);
        if (stalled(d)) return { text: '传输卡住了，文件没有发完' };
        if (ch.bufferedAmount > MAX_BUFFERED) {
          progress(d);
          await sleep(10);
          continue;
        }
        const end = Math.min(handed + CHUNK, total);
        ch.send(bytes.subarray(handed, end));
        handed = end;
        progress(delivered(handed));
      }
      ch.send(JSON.stringify({ t: 'file-end', id, sha256: sha }));
      ended = true;
      // 通道里排着的还在往外发，进度条跟着走到头
      while (!reply && ch.bufferedAmount > 0) {
        if (!alive()) return { text: CLOSED };
        const d = delivered(total);
        if (stalled(d)) return { text: '传输卡住了，文件没有发完' };
        progress(d);
        await sleep(20);
      }
      onProgress({ sent: total, total, pasting: true });
      const got = await Promise.race([replyPromise, sleep(REPLY_TIMEOUT_MS).then(() => null)]);
      if (!got) return { text: '电脑没有回应，不知道文件存好没有' };
      if (got.code === 'closed' && got.t === 'err') return { text: '画面连接断开了，没等到电脑确认文件存好没有' };
      return replyText(got);
    } catch {
      return { text: CLOSED };
    } finally {
      ch.removeEventListener('message', onMessage);
      ch.removeEventListener('close', onClose);
      // 走输入通道：file 通道里可能还排着上百 KB 的数据，取消排在后面要等它们发完才到
      if (!ended && input && input.readyState === 'open') {
        try { input.send(JSON.stringify({ t: 'file-cancel', id })); } catch { /* 连接已断 */ }
      }
    }

    function replyText(m) {
      if (m.t !== 'file-ok' || typeof m.path !== 'string') {
        return { text: m.code === 'closed' ? CLOSED : errorText(m.code || 'unknown') };
      }
      const shown = typeof m.name === 'string' && m.name ? m.name : m.path.split('\\').pop();
      if (m.pasted === true) return { text: `「${shown}」已存到电脑，路径已粘贴到输入框` };
      if (m.code === 'codex-changed') return { text: `「${shown}」已存到电脑，路径未粘贴。${errorText(m.code)}` };
      return {
        text: `「${shown}」已存到电脑，但路径没能粘贴（${pasteFailureText(m.code)}），已放进下面的输入框，接着写要说的话再点发送`,
        fillPath: pathForInput(m.path),
      };
    }
  }

  // channel：下载电脑上的文件（downloads.js，协议文档 4.10）也走这一条 file 通道
  window.RcFiles = { transfer, sizeText, limitText, channel: fileChannel };
})();
