'use strict';
/**
 * 控制端从电脑上下载文件（协议文档 4.10）：按控制端给的路径打开文件，一块一块读出来交给页面进程，
 * 页面进程经 file 数据通道发给控制端；读的同时算 SHA-256，读完交给控制端核对。
 *
 * 纯 Node，不依赖 Electron，方便测试。主进程按控制端（key）各管一个正在读的文件。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { normalize } = require('./sessions/dirs');

/** 单个文件的上限，默认 200 MB（用户定的，2026-12-04）。被控端配置 downloadMaxMB 可以改 */
const DOWNLOAD_MAX = 200 * 1024 * 1024;
/** 每次读这么多交给页面进程，页面再切成 16 KB 的块发出去 */
const READ_BLOCK = 256 * 1024;

/** 打开、读文件出错时给控制端的错误码 */
function codeOf(err) {
  const c = err && err.code;
  if (c === 'ENOENT' || c === 'ENOTDIR') return 'not-found';
  if (c === 'EACCES' || c === 'EPERM') return 'denied';
  // 别的程序独占着（比如正在写的 Office 文档、数据库文件）
  if (c === 'EBUSY') return 'in-use';
  if (c === 'EISDIR') return 'not-file';
  return 'file-failed';
}

class FileSender {
  /** @param {{ maxBytes?: number, block?: number }} [opts] */
  constructor(opts = {}) {
    this.maxBytes = opts.maxBytes || DOWNLOAD_MAX;
    this.block = opts.block || READ_BLOCK;
    /** key（控制端编号）-> 正在读的文件 */
    this.transfers = new Map();
    /** key -> 正在打开的那一次的记号：打开到一半取消了、又来了新的请求，记号就变了，打开的作废 */
    this.opening = new Map();
  }

  /**
   * 打开 [p] 准备发给控制端。这个控制端还有没读完的，先关掉。
   * 成功返回 `{ name, size, mtime, path }`，否则返回 `{ code }`。
   */
  async open(key, id, p) {
    this.abort(key);
    const token = {};
    this.opening.set(key, token);
    const stale = () => this.opening.get(key) !== token;
    const result = await this._open(key, id, p, stale);
    if (!stale()) this.opening.delete(key);
    return result;
  }

  async _open(key, id, p, stale) {
    if (typeof id !== 'string' || !id) return { code: 'bad-request' };
    const file = normalize(p);
    // 只认本地磁盘上的绝对路径，和浏览目录（list-dirs）一样
    if (!file || file.length <= 3) return { code: 'bad-request' };
    let st;
    try {
      st = await fsp.stat(file);
    } catch (err) {
      return { code: codeOf(err) };
    }
    if (!st.isFile()) return { code: 'not-file' };
    if (st.size > this.maxBytes) return { code: 'file-too-large' };
    let fh;
    try {
      fh = await fsp.open(file, 'r');
    } catch (err) {
      return { code: codeOf(err) };
    }
    // 打开的这一会儿取消了，或者又来了新的请求：这一个就不要了
    if (stale()) {
      await fh.close().catch(() => {});
      return { code: 'aborted' };
    }
    const t = { id, path: file, size: st.size, pos: 0, fh, hash: crypto.createHash('sha256'), busy: null };
    this.transfers.set(key, t);
    return { name: path.win32.basename(file), size: st.size, mtime: Math.round(st.mtimeMs), path: file };
  }

  /**
   * 读下一块。返回 `{ bytes }`（Uint8Array），读完了返回 `{ end: true, sha256 }` 并关掉文件，出错返回 `{ code }`。
   * 只读到打开时的大小：文件后来变长了不管，变短了算 file-changed。
   */
  async read(key, id) {
    const t = this.transfers.get(key);
    if (!t || t.id !== id) return { code: 'aborted' };
    if (t.busy) return { code: 'bad-request' };
    if (t.pos >= t.size) {
      this.transfers.delete(key);
      await t.fh.close().catch(() => {});
      return { end: true, sha256: t.hash.digest('hex') };
    }
    const want = Math.min(this.block, t.size - t.pos);
    const buf = Buffer.allocUnsafe(want);
    let got = 0;
    t.busy = (async () => {
      while (got < want) {
        const { bytesRead } = await t.fh.read(buf, got, want - got, t.pos + got);
        if (!bytesRead) break;
        got += bytesRead;
      }
    })();
    try {
      await t.busy;
    } catch (err) {
      if (this.transfers.get(key) === t) this._drop(key, t);
      return { code: codeOf(err) };
    } finally {
      t.busy = null;
    }
    // 读的时候被取消了：文件已经在 abort 里关掉
    if (this.transfers.get(key) !== t) return { code: 'aborted' };
    if (got < want) {
      this._drop(key, t);
      return { code: 'file-changed' };
    }
    t.pos += got;
    t.hash.update(buf);
    return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, got) };
  }

  /** 不发了（控制端取消、通道断开、来了新的请求）：关掉文件；还在打开的那一个打开后作废 */
  abort(key) {
    this.opening.delete(key);
    const t = this.transfers.get(key);
    if (!t) return;
    this._drop(key, t);
  }

  _drop(key, t) {
    this.transfers.delete(key);
    // 正在读时等它读完再关，免得关掉的句柄还在用
    Promise.resolve(t.busy)
      .catch(() => {})
      .then(() => t.fh.close())
      .catch(() => {});
  }
}

module.exports = { FileSender, DOWNLOAD_MAX, READ_BLOCK, codeOf };
