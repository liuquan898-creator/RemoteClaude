'use strict';

// 平铺日志能证明被控端曾登记某个 HWND。若慢加载等原因使子窗从未登记，
// 则需整次启动的开关窗记录、当前所有页头和本地会话索引互相吻合才能恢复。
const fs = require('node:fs/promises');
const path = require('node:path');
const { readThreads } = require('./codex');
const { uniqueTitle } = require('./codex-windows');
const { createWindowIndex, createLaunchHistory, confirmedThread, directory } = require('./codex-manual-log');

const DAY = 86400000;
const MAX_BYTES = 16 * 1024 * 1024;
const tilerEvent = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) INFO (?:发现新窗口：(\d+)「(.*)」|窗口关闭\/隐藏：(\d+))$/;

async function scan(file, limit, accept) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size > limit) throw new Error('log too large');
    if (!size) return 0;
    const data = Buffer.alloc(size);
    if ((await handle.read(data, 0, size, 0)).bytesRead !== size) throw new Error('log gap');
    for (const line of data.toString('utf8').split(/\r?\n/)) accept(line);
    return size;
  } finally { await handle.close(); }
}

async function previousWindows(logPath, windows, now) {
  const titles = new Map(windows.map((w) => [w.hwnd, w.title]));
  const opened = new Map();
  function accept(line) {
    const m = tilerEvent.exec(line);
    if (!m) return;
    const hwnd = Number(m[2] || m[4]);
    if (!titles.has(hwnd)) return;
    const at = Date.parse(m[1].replace(' ', 'T')); // tiler.log 写本机时间，精度为秒
    if (!m[2] || (m[3] !== 'ChatGPT' && m[3] !== 'Codex') || m[3] !== titles.get(hwnd) || !(at < now)) {
      opened.delete(hwnd);
    } else if (!opened.has(hwnd)) opened.set(hwnd, at);
  }
  // tiler.log 达到 512 KiB 后轮转，最多保留上一份。
  try { await scan(logPath + '.1', 1024 * 1024, accept); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  await scan(logPath, 1024 * 1024, accept);
  return opened;
}

async function sessions(root, pid, started, now, count) {
  const { targets, accept } = createWindowIndex(started, now);
  const history = createLaunchHistory(started, now);
  const pattern = new RegExp('^codex-desktop-([a-f0-9-]{36})-' + pid + '-t0-i(\\d+)-\\d{6}-(\\d+)\\.log$');
  let remaining = MAX_BYTES;
  let launch, instance, complete = true;
  // 按 UTC 日期轮转。只读本进程主线程日志，缺天、启动批次冲突或日志过多均放弃。
  for (let day = Math.floor(started / DAY); day <= Math.floor(now / DAY); day++) {
    const dir = path.join(root, new Date(day * DAY).toISOString().slice(0, 10).replaceAll('-', '/'));
    const files = (await fs.readdir(dir)).filter((name) => pattern.test(name));
    if (!files.length || files.length > 6) return;
    let part = 0;
    for (const file of files.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
      const [, run, index, chunk] = pattern.exec(file);
      if (launch && launch !== run) return;
      launch = run;
      instance ??= index;
      if (index !== instance || Number(chunk) !== part++) complete = false;
      const bytes = await scan(path.join(dir, file), remaining, (line) => {
        accept(line);
        history.accept(line);
      });
      if (!bytes) complete = false;
      remaining -= bytes;
    }
  }
  const main = targets.get('1');
  const live = [...targets.values()].filter((t) => !t.closed);
  if (!main || main.closed || live.length !== count) return;
  return {
    original: live.filter((t) => confirmedThread(t) && t.at > main.at && t.first - t.at <= 160000),
    latest: complete ? history.live(count) : [],
  };
}

async function header(probe, hwnd, deadline) {
  const left = deadline - performance.now();
  if (left <= 0) return;
  let timer;
  try {
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, left); });
    return await Promise.race([probe.header(hwnd, false, { allowPanel: true }), timeout]);
  } finally { clearTimeout(timer); }
}

// 只需确定哪些 HWND 属于子窗，无需猜同一会话的多个副本分别对应哪个 Electron 窗口号。
async function matchLive({ native, pid, started, group, latest, probe, valid, read, deadline }) {
  if (latest.length !== group.length || !native.enumCodexWindows || !native.isCodexTiled) return [];
  const marked = new Set(group.filter((w) => native.isCodexTiled(w.hwnd, pid)).map((w) => w.hwnd));
  if (group.length - marked.size < 2) return [];
  const unchanged = () => {
    if (performance.now() >= deadline || native.processStartedAt(pid) !== started) return false;
    const handles = new Set(native.enumCodexWindows().filter((w) => w.pid === pid).map((w) => w.hwnd));
    return handles.size === group.length && group.every(({ hwnd }) => handles.has(hwnd) && !native.isIconic(hwnd) &&
      (marked.has(hwnd) ? native.isCodexTiled(hwnd, pid) : valid(hwnd, pid) && !native.isCodexTiled(hwnd, pid)));
  };
  if (!unchanged()) return [];
  const lookup = (id) => uniqueTitle(read(undefined, { verifyId: id }), id);
  const hashes = new Map();
  const remaining = new Map();
  for (const id of latest) {
    if (!hashes.has(id)) {
      const hash = lookup(id);
      if (!hash || remaining.has(hash)) return [];
      hashes.set(id, hash);
    }
    const hash = hashes.get(id);
    remaining.set(hash, (remaining.get(hash) || 0) + 1);
  }
  const main = hashes.get(latest[0]);
  const found = [], observed = new Map();
  for (const w of group) {
    const hash = await header(probe, w.hwnd, deadline);
    if (!remaining.get(hash) || (hash === main && marked.has(w.hwnd))) return [];
    remaining.set(hash, remaining.get(hash) - 1);
    observed.set(w.hwnd, hash);
    if (hash !== main && !marked.has(w.hwnd)) found.push(w);
  }
  // 核验跨越多个窗口，期间可能切页、改名、归档、销毁或发生新弹窗。
  if (!unchanged()) return [];
  for (const [hwnd, hash] of observed) if (await header(probe, hwnd, deadline) !== hash) return [];
  for (const [id, hash] of hashes) if (lookup(id) !== hash) return [];
  return unchanged() ? found : [];
}

async function findPreviousPopouts({ native, windows, logPath, probe, valid, root = directory(),
  read = readThreads, now = Date.now(), timeoutMs = 4000 }) {
  if (!root || windows.length < 2) return [];
  const deadline = performance.now() + timeoutMs;
  const current = ({ hwnd, pid }) => valid(hwnd, pid) && !native.isIconic(hwnd);
  const groups = new Map();
  for (const w of windows) {
    if (!groups.has(w.pid)) groups.set(w.pid, []);
    groups.get(w.pid).push(w);
  }
  const result = [];
  let opened = new Map();
  if (logPath) {
    try { opened = await previousWindows(logPath, windows, now); }
    catch { /* 未有平铺记录时仍可核验完整的 Codex 窗口历史。 */ }
  }
  for (const [pid, group] of groups) {
    try {
      if (performance.now() >= deadline) break;
      if (group.length < 2 || !group.some(current)) continue;
      const started = native.processStartedAt(pid);
      if (!(started > 0 && started < now && now - started <= 7 * DAY)) continue;
      const candidates = group.filter((w) => opened.get(w.hwnd) >= started);
      const history = await sessions(root, pid, started, now, group.length);
      if (!history) continue;
      // 先尝试全量配对，标记已恢复的窗口只参与计数，绝不重复登记。
      const recovered = await matchLive({ native, pid, started, group, latest: history.latest, probe, valid, read, deadline });
      if (recovered.length) {
        result.push(...recovered);
        continue;
      }
      // 沿用原有的旧版登记核对。至少留下一个未被登记的主窗。
      if (!candidates.length || candidates.length === group.length) continue;
      const matches = new Map();
      for (const w of candidates) {
        const at = opened.get(w.hwnd);
        // 旧版是在页头核验通过时才记录 HWND。慢启动可能耗时 95 秒，按首路由而非 ready 对时。
        const close = history.original.filter((t) => t.first <= at + 999 && at - t.first <= 15000);
        if (!close.length || !current(w)) continue;
        // 多窗共用恢复时限。核验期间可能关窗、切换共享状态或被手机认领。
        const hash = await header(probe, w.hwnd, deadline);
        if (!hash || performance.now() >= deadline || !current(w)) continue;
        const found = close.filter(({ thread }) => uniqueTitle(read(undefined, { verifyId: thread }), thread) === hash);
        if (found.length !== 1) continue;
        const [target] = found;
        // 同一条 Electron 记录不能给两个 HWND 作证。
        matches.set(target, matches.has(target) ? null : w);
      }
      for (const w of matches.values()) if (w && current(w)) result.push(w);
    } catch { /* 没有完整证据时保留原位，不影响实时开窗。 */ }
  }
  return result.filter(current).sort((a, b) => (opened.get(a.hwnd) ?? now) - (opened.get(b.hwnd) ?? now))
    .map(({ hwnd, pid }) => ({ hwnd, pid }));
}

module.exports = { findPreviousPopouts };
