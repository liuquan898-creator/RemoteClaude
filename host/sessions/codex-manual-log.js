'use strict';

// Codex 的主窗口和独立窗口都叫 primary，且都可能在启动时恢复上次聊天。
// 只跟踪新出现的窗口，核对首个本地聊天的来源，或确认这是首次载入该聊天的窗口。
const fs = require('node:fs/promises');
const path = require('node:path');

const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const route = new RegExp('^/local/(' + uuid + ')$');
const ready = /^\[window-manager\] window ready-to-show appearance=primary hostId=local startupElapsedMs=\d+ webContentsId=(\d+) windowId=(\d+)$/;
const sync = /^\[electron-message-handler\] IAB_LIFECYCLE received browser sidebar owner sync browserTabId=\S+ conversationId=\S+ originWebContentsId=(\d+) ownerRoutePath=(\S+) windowId=(\d+)$/;
const transfer = /^\[browser-session-registry\] IAB_LIFECYCLE rebound captured session route conversationId=(\S+) ownerWebContentsId=(\d+) previousOwnerWebContentsId=(\d+) previousWindowId=(\d+) windowId=(\d+)$/;
const capture = /^\[browser-session-registry\] IAB_LIFECYCLE captured session route conversationId=(\S+) disposeAfterSessionActivity=false ownerWebContentsId=(\d+) windowId=(\d+)$/;
const removed = /^\[browser-session-registry\] IAB_LIFECYCLE removed browser session window windowId=(\d+)$/;
const MAX_LINE = 4096;
const EARLY_MS = 2500;
const LATE_MS = 1000;
const MIN_LEAD_MS = 300;

// 实时 SHOW 与升级后的旧日志回放复用同一套首路由、转移和关闭检查。
function createWindowIndex(from, until) {
  const targets = new Map();
  function accept(line) {
    if (line.length > MAX_LINE || line.slice(24, 30) !== ' info ') return;
    const time = Date.parse(line.slice(0, 24));
    if (!Number.isFinite(time) || time < from) return;
    const event = line.slice(30);
    const start = ready.exec(event);
    if (start && time <= until) {
      const [, web, id] = start;
      const prior = targets.get(id);
      if (prior) prior.invalid = true;
      else targets.set(id, { web, id, at: time, invalid: Number(id) <= 1 });
      return;
    }
    if (!targets.size) return;
    if (event.startsWith('[electron-message-handler] client.performance.span ')) {
      if (!event.includes(' name=app_start ') || !event.includes(' outcome=success ') ||
          !event.includes(' rendererWindowAppearance=primary ')) return;
      const target = targets.get(/ rendererWindowId=(\d+)\b/.exec(event)?.[1]);
      if (target && time >= target.at && / rendererWebContentsId=(\d+)\b/.exec(event)?.[1] === target.web) {
        if (event.includes(' initialSurface=thread ')) target.startedOnThread = true;
        else target.invalid = true;
      }
      return;
    }
    const owner = sync.exec(event);
    const move = transfer.exec(event);
    const first = capture.exec(event);
    const target = targets.get(owner?.[3] || move?.[5] || first?.[3] || removed.exec(event)?.[1]);
    if (!target || time < target.at) return;
    if (!owner && !move && !first) {
      target.closed = target.invalid = true;
      return;
    }
    if (target.invalid) return;
    if (owner) {
      const thread = route.exec(owner[2])?.[1];
      if (!thread || owner[1] !== target.web || (target.thread && target.thread !== thread)) target.invalid = true;
      else if (!target.thread) Object.assign(target, { thread, first: time });
    } else {
      const record = move || first;
      if (!target.thread || record[2] !== target.web || record[1] !== target.thread ||
          time < target.first || time - target.first > 1000) return;
      if (first) target.captured = true;
      else if (Number(move[4]) > 0 && Number(move[4]) < Number(target.id) &&
          Number(move[3]) > 0 && move[3] !== target.web) target.transferred = true;
    }
  }
  return { accept, targets };
}

function confirmedThread(target) {
  // 本次启动后从没访问过的聊天没有来源路由。额外要求同窗同渲染器的启动页就是聊天。
  return !target.invalid && (target.transferred || (target.captured && target.startedOnThread));
}

function createProof(shownAt) {
  // 连续打开多个聊天时，先找与这次 SHOW 对应的窗口，再看它有没有转移证据。
  const { accept, targets } = createWindowIndex(shownAt - EARLY_MS, shownAt + LATE_MS);
  function check(now) {
    if (now < shownAt + LATE_MS) return null;
    for (const t of targets.values()) t.distance = Math.abs(t.at - shownAt);
    const [target, other] = [...targets.values()].sort((a, b) => a.distance - b.distance);
    if (!target || target.distance > 1200) return now > shownAt + 5000 ? false : null;
    // 最近的一条是主窗、空白窗或与另一条太接近时，不借用邻窗的证据。
    if (target.invalid || (other && other.distance - target.distance < MIN_LEAD_MS)) return false;
    if (!confirmedThread(target)) return null;
    if (now - target.first < 1500) return null;
    return target.thread;
  }
  return { accept, check };
}

const MAX_BYTES = 512 * 1024;
const directory = () => process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Packages',
  'OpenAI.Codex_2p2nqsd0c76g0', 'LocalCache', 'Local', 'Codex', 'Logs');

// 只在收到新窗口通知后按该 PID 查主线程日志。初读最多取末尾 512 KiB，
// 之后只读新写入的部分，既不缓存完整日志，也不把路径或内容传给控制端。
function createLogReader(pid, shownAt, root = directory(), io = fs) {
  const proof = createProof(shownAt);
  const filename = new RegExp('^codex-desktop-' + uuid + '-' + pid + '-t0-i\\d+-\\d{6}-\\d+\\.log$');
  const day = (time) => new Date(time).toISOString().slice(0, 10).replaceAll('-', '/');
  const cursors = new Map();
  async function read(file) {
    const handle = await io.open(file, 'r');
    try {
      const { size } = await handle.stat();
      const from = Math.max(0, size - MAX_BYTES);
      const cursor = cursors.get(file) || { offset: from, partial: from ? null : '' };
      // 中途被截断或错过了部分增量，不能证明当前路由是第一个。
      if (cursor.offset < from || cursor.offset > size) throw new Error('log gap');
      if (cursor.offset === size) return;
      const data = Buffer.alloc(size - cursor.offset);
      const { bytesRead } = await handle.read(data, 0, data.length, cursor.offset);
      const lines = data.toString('utf8', 0, bytesRead).split(/\r?\n/);
      if (cursor.partial === null) lines.shift();
      else lines[0] = cursor.partial + lines[0];
      const last = lines.pop();
      cursor.partial = last != null && last.length <= MAX_LINE ? last : null;
      cursor.offset += bytesRead;
      cursors.set(file, cursor);
      for (const line of lines) proof.accept(line.replace(/\r$/, ''));
    } finally { await handle.close(); }
  }
  return async (now) => {
    if (!root || !Number.isSafeInteger(pid) || pid <= 0) return false;
    const paths = [];
    for (const date of new Set([day(shownAt - EARLY_MS), day(now)])) {
      const dir = path.join(root, date);
      let names;
      try { names = await io.readdir(dir); }
      catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      for (const name of names) if (filename.test(name)) paths.push(path.join(dir, name));
    }
    if (paths.length > 6) return false;
    for (const file of paths.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) await read(file);
    return proof.check(now);
  };
}

module.exports = { createProof, createLogReader, createWindowIndex, confirmedThread, directory };
