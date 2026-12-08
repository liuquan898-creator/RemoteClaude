'use strict';
/**
 * Claude Code Stop 钩子（async + asyncRewake，timeout 7 天，在后台运行）：会话停下来以后替它在 AgentGroup 的群里待命，
 * 群里有人找它时把会话叫醒（说明见仓库 docs/13-agentgroup-wake.md）。
 *   1. 没有 mcpServers.agentgroup 配置、这个会话没有负责的群（sessions/<会话>.json）：立即退出 0。
 *   2. 写锁文件接管这个会话（sessions/<会话>.lock：进程号加随机标识）。之前的等待进程发现标识不是自己就退出，
 *      所以每个会话同时只有一个在等。每一轮结束都会起一个新的，最新的那个说了算。
 *      会话结束、被清空（/clear）时 SessionEnd 钩子（agentgroup-end.js）删掉锁文件，等待进程同样一秒内退出。
 *   3. 循环调用 Hub 的 POST /agent/wait（每次最多等 50 秒）：
 *      - wakes：在会话文件的互斥锁里再确认锁还是自己的，读 after_id、比较、写回 latest_id；文件里的 after_id
 *        已经不小于 latest_id 的（别的进程为这批消息叫醒过了）不算。剩下的写成叫醒文字到 stderr，退出码 2。
 *        写回失败也照样叫醒（叫醒比记账重要）。Claude Code 把它作为钩子消息交给 Claude，会话空闲时也会被叫醒；
 *      - gone：这些群从会话文件里移除，一个群都不剩就退出 0；
 *      - 401/403（令牌无效、账号停用）：退出 0，不重试；别的 3xx/4xx（比如 Hub 还没有这个接口）同样退出；
 *      - 网络错误、5xx、408、429、回应不是 JSON 或超过 64 KB：退避重试，从 2 秒起翻倍，最长 60 秒，不退出；
 *        回应带 Retry-After 时不短于它（最多听 10 分钟）。空手回来（没有 wakes、gone，包括按超时返回）却等了不到
 *        请求时长的一半，也一样退避，免得 Hub 出错时原地空转；
 *      - 其他意外错误也退避重试，不静默退出：会话空闲时不会再有下一次 Stop，退出了就没人替它等。
 *      桌面端的会话、被控端在运行时，叫醒前先等这一轮结束满 15 秒，会话又忙起来了就等那一轮结束（settle()），
 *      免得抢在 nextstep.js 前面、让结尾的提问推不到手机上。
 *   4. 每秒看一次锁文件和 Claude Code 进程：被接管了、会话结束了、会话进程没了，就放弃这次等待，退出 0。
 * 令牌只在内存里用，不写文件、不进日志。
 */
const fs = require('fs');
const http = require('http');
const https = require('https');
const lib = require('./lib');
const ag = require('./agentgroup');

/** 每次请求让 Hub 最多挂起这么久（Hub 上限 55） */
const TIMEOUT_SECONDS = 50;
/** Hub 超过这么久还没回就当网络出错：比 TIMEOUT_SECONDS 多留一点 */
const REQUEST_TIMEOUT_MS = Number(process.env.RC_AGENTGROUP_REQUEST_TIMEOUT_MS || (TIMEOUT_SECONDS + 15) * 1000);
const BACKOFF_MS = Number(process.env.RC_AGENTGROUP_BACKOFF_MS || 2000);
const BACKOFF_MAX_MS = Number(process.env.RC_AGENTGROUP_BACKOFF_MAX_MS || 60000);
/** 多久看一次锁文件和 Claude Code 进程 */
const CHECK_MS = Number(process.env.RC_AGENTGROUP_CHECK_MS || 1000);
/** 空手回来（没有 wakes、gone）却等了不到这么久（请求时长的一半）：不正常，按出错退避 */
const MIN_WAIT_MS = Number(process.env.RC_AGENTGROUP_MIN_WAIT_MS || TIMEOUT_SECONDS * 500);
/**
 * 桌面端的会话、被控端在运行时，叫醒前等这一轮结束满这么久：让 nextstep.js 先决定要不要把结尾的提问推到手机上
 * （它在一轮结束后约 8 秒决定，等桌面端的框最多 30 秒）。见 settle()
 */
const HOLD_MS = Number(process.env.RC_AGENTGROUP_HOLD_MS || 15000);
/** 等的时候会话一直是这一轮还没完、会话记录却这么久没动（比如这一轮被用户按 Esc 打断了）：当它空着 */
const QUIET_MS = Number(process.env.RC_AGENTGROUP_QUIET_MS || 300000);
/** Retry-After 最多听这么久 */
const RETRY_AFTER_MAX_MS = 600000;
/** 回应体超过这么大就断开，按出错处理 */
const MAX_BODY = 64 * 1024;

class Lost extends Error {}

/** Retry-After（秒数或 HTTP 日期）换成毫秒；没有、看不懂时是 0 */
function retryAfterMs(value, now = Date.now()) {
  const v = String(value == null ? '' : value).trim();
  if (!v) return 0;
  const ms = /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(0, ms), RETRY_AFTER_MAX_MS) : 0;
}

/**
 * POST 一次，返回 { status, retryAfter, body }；网络出错、超时、回应太大时抛异常。stillMine() 每 CHECK_MS 看一次，
 * 返回 false（被接管、会话结束、会话进程没了）就断开请求，抛 Lost
 */
function post(url, authorization, payload, stillMine) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload));
    const mod = url.startsWith('https:') ? https : http;
    let settled = false;
    let req = null;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(deadline);
      fn(v);
    };
    const abort = (err) => {
      done(reject, err);
      if (req) req.destroy();
    };
    const tooBig = () => abort(new Error(`Hub 的回应超过 ${MAX_BODY / 1024} KB`));
    const timer = setInterval(() => {
      if (!stillMine()) abort(new Lost('lost'));
    }, CHECK_MS);
    const deadline = setTimeout(() => abort(new Error('Hub 没有按时回应')), REQUEST_TIMEOUT_MS);
    req = mod.request(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: authorization,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Content-Length': data.length,
          'User-Agent': 'RemoteClaude-plugin',
        },
      },
      (res) => {
        if (Number(res.headers['content-length']) > MAX_BODY) return tooBig();
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY) tooBig();
          else chunks.push(c);
        });
        res.on('end', () =>
          done(resolve, { status: res.statusCode, retryAfter: res.headers['retry-after'], body: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', (err) => done(reject, err));
      },
    );
    req.on('error', (err) => done(reject, err));
    req.end(data);
  });
}

/** 等 ms；期间 ok() 返回 false 就提前返回 false */
async function pause(ms, ok) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!ok()) return false;
    await lib.sleep(Math.min(CHECK_MS, end - Date.now()));
  }
  return ok();
}

const parseJson = (text) => {
  try {
    const v = JSON.parse(text);
    return lib.isObj(v) ? v : null;
  } catch {
    return null;
  }
};

/**
 * 叫醒前先让 nextstep.js 做完（docs/13-agentgroup-wake.md 第 4.4 节）。它在一轮结束后约 8 秒决定要不要叫醒会话、
 * 把结尾的提问推到手机上；这期间会话要是先被这里叫醒、开了新的一轮，它会以为用户在电脑上接着做了，不再推送。
 * 只在桌面端的会话、被控端在运行时等（nextstep.js 只在这时管事）：
 *   - 这一轮结束（这个进程起来的时候）满 HOLD_MS 再叫醒；
 *   - 会话又忙起来了（nextstep.js 叫醒了它、用户打了字）：等那一轮结束再满 HOLD_MS。一般等不到：那一轮结束时会起新的
 *     等待进程接管，这个进程不动 after_id 就退出，新的进程从 Hub 再拿到同一批消息；
 *   - 一直忙、会话记录却 QUIET_MS 没动（这一轮被打断了，不会有 Stop）：不再等。
 * 读不了会话记录时不等。返回 false：等的时候被接管了、会话结束了
 */
async function settle(st) {
  if (!HOLD_MS || !st.transcript || !lib.hostAlive() || !lib.desktopSessionFile()) return true;
  if (!st.lastTurn) {
    try {
      const turn = new lib.LastTurn(st.transcript);
      turn.start();
      st.lastTurn = turn;
    } catch {
      return true;
    }
    st.idleSince = st.lastTurn.ended ? st.startedAt : 0;
  }
  const turn = st.lastTurn;
  for (let logged = false; ; ) {
    if (!st.stillMine()) return false;
    turn.poll();
    if (!turn.ended) st.idleSince = 0;
    else if (!st.idleSince) st.idleSince = Date.now();
    if (st.idleSince && Date.now() - st.idleSince >= HOLD_MS) return true;
    if (!st.idleSince) {
      let quiet = 0;
      try {
        quiet = Date.now() - fs.statSync(st.transcript).mtimeMs;
      } catch {}
      if (quiet >= QUIET_MS) return true;
    }
    if (!logged && !st.idleSince) lib.log('AgentGroup：有人找这个会话，会话正忙，等这一轮结束再叫醒');
    logged = logged || !st.idleSince;
    await lib.sleep(Math.min(CHECK_MS, 300));
  }
}

/**
 * 等一次。返回 { result } 表示到此为止（result 是叫醒文字，空串是不叫醒）；{ problem, retryAfter } 表示要退避；
 * {} 表示马上接着等。st：{ session, parent, transcript, startedAt, token, config, round, stillMine }
 */
async function step(st) {
  const { session } = st;
  if (st.token ? !st.stillMine() : !lib.processAlive(st.parent)) return { result: '' };
  // 先看会话文件（多数会话没有，一读就知道），再读 .claude.json（可能有好几 MB）
  const groups = ag.readGroups(session);
  let ids = Object.keys(groups);
  if (!ids.length) return { result: '' };
  if (!st.config) {
    st.config = ag.readConfig();
    if (!st.config) return { result: '' };
  }
  if (!st.token) st.token = ag.takeLock(session);
  if (ids.length > ag.MAX_GROUPS) {
    // 一次只能带 20 个群：轮流带，每个群迟早都会被问到（Hub 对已有的未读消息立即返回）
    const start = (st.round++ * ag.MAX_GROUPS) % ids.length;
    ids = [...ids.slice(start), ...ids.slice(0, start)].slice(0, ag.MAX_GROUPS);
  }
  const body = { groups: ids.map((id) => ({ group_id: id, after_id: groups[id].after_id })), timeout_seconds: TIMEOUT_SECONDS };
  const sentAt = Date.now();
  let res;
  try {
    res = await post(st.config.url, st.config.authorization, body, st.stillMine);
  } catch (err) {
    if (err instanceof Lost) throw err;
    return { problem: `连不上 Hub（${err.code || err.message}）` };
  }
  const retryAfter = retryAfterMs(res.retryAfter);
  if (res.status === 401 || res.status === 403) {
    lib.log(`AgentGroup：Hub 回了 ${res.status}（令牌无效或账号停用），不再待命`);
    return { result: '' };
  }
  if (res.status !== 200) {
    // 429：Hub 上这个身份的等待已满；408、5xx：Hub 那边暂时不行
    if (res.status === 408 || res.status === 429 || res.status >= 500) return { problem: `Hub 回了 ${res.status}`, retryAfter };
    lib.log(`AgentGroup：Hub 回了 ${res.status}，不再待命`);
    return { result: '' };
  }
  const reply = parseJson(res.body);
  if (!reply) return { problem: 'Hub 的回应不是 JSON', retryAfter };
  const gone = [...new Set((Array.isArray(reply.gone) ? reply.gone : []).map(ag.normalizeGroupId))].filter((id) => id in groups);
  // 只认问过的群、而且 latest_id 比 after_id 新的：Hub 出错时不至于拿同一批消息反复叫醒
  const wakes = (Array.isArray(reply.wakes) ? reply.wakes : [])
    .map(lib.asObj)
    .map((w) => ({ ...w, group_id: ag.normalizeGroupId(w.group_id), latest_id: Number(w.latest_id) }))
    .filter((w) => ids.includes(w.group_id) && Number.isSafeInteger(w.latest_id) && w.latest_id > groups[w.group_id].after_id);
  if (!gone.length && !wakes.length) {
    // 按约定 Hub 要么挂到超时，要么有事才回：空手回来、又没等到请求时长的一半，当出错退避，免得 Hub 异常时原地空转
    if (Date.now() - sentAt < MIN_WAIT_MS) {
      return { problem: reply.timed_out === true ? 'Hub 按超时返回，实际却没等多久' : 'Hub 很快就回了，却没有要处理的消息', retryAfter };
    }
    return {};
  }
  if (wakes.length && !(await settle(st))) return { result: '' }; // 等的时候被接管了：不动 after_id，交给新的那个
  // 在会话文件的互斥锁里：再确认这个会话还归自己（没被接管、会话没结束），读 after_id、比较、写回。
  // 文件里的 after_id 已经不小于这次的 latest_id：别的进程为这批消息叫醒过了，这次不再叫醒
  let fresh = wakes;
  let mine = true;
  let left = -1;
  let failed = null;
  try {
    const now = ag.updateGroups(session, (g) => {
      if (!st.stillMine()) {
        mine = false;
        return false;
      }
      for (const id of gone) delete g[id];
      fresh = wakes.filter((w) => g[w.group_id] && w.latest_id > g[w.group_id].after_id);
      for (const w of fresh) g[w.group_id].after_id = w.latest_id;
      return true;
    });
    left = Object.keys(now).length;
  } catch (err) {
    failed = err;
    if (!st.stillMine()) mine = false;
  }
  if (!mine) return { result: '' }; // 被接管了、会话结束了：交给新的那个，或者不再待命
  if (gone.length && !failed) lib.log(`AgentGroup：${gone.length} 个群已经不在了（退了群或群没了），不再为它们待命`);
  if (fresh.length) {
    // 写不回 after_id 也照样叫醒：叫醒比记账重要（下次可能为同一批消息再叫醒一次）
    if (failed) lib.log(`AgentGroup：会话文件没写成（${failed.message}），照样叫醒`);
    lib.log(`AgentGroup：${fresh.length} 个群里有人找这个会话，叫醒会话`);
    return { result: ag.wakeText(fresh, groups) };
  }
  if (failed) return { problem: `会话文件没写成（${failed.message}）` };
  if (fresh.length < wakes.length) lib.log('AgentGroup：这批消息别的等待进程已经叫醒过了，不再叫醒');
  if (!left) return { result: '' };
  return {};
}

/** 返回要交给 Claude 的叫醒文字；不用叫醒时返回空串 */
async function run(payload, parent = process.ppid) {
  if (payload.agent_id) return '';
  const session = String(payload.session_id || '');
  if (!lib.safeId(session)) return '';
  const st = { session, parent, transcript: String(payload.transcript_path || ''), startedAt: Date.now(), token: '', config: null, round: 0 };
  st.stillMine = () => Boolean(st.token) && ag.ownsLock(session, st.token) && lib.processAlive(parent);
  let backoff = 0;
  let failing = 0;
  try {
    for (;;) {
      let r;
      try {
        r = await step(st);
      } catch (err) {
        if (err instanceof Lost) return '';
        // 意外错误也退避重试：会话空闲时不会再有下一次 Stop，退出了就没人替它等
        r = { problem: `出错了（${err && err.message ? err.message : err}）` };
      }
      if (r.result !== undefined) return r.result;
      if (!r.problem) {
        if (failing) lib.log(`AgentGroup：Hub 恢复了（之前连着失败 ${failing} 次）`);
        backoff = 0;
        failing = 0;
        continue;
      }
      backoff = backoff ? Math.min(backoff * 2, BACKOFF_MAX_MS) : BACKOFF_MS;
      const wait = Math.max(backoff, r.retryAfter || 0);
      if (failing++ === 0) lib.log(`AgentGroup：${r.problem}，${wait / 1000} 秒后再试（之后每次加倍，最长 ${BACKOFF_MAX_MS / 1000} 秒）`);
      if (!(await pause(wait, () => (st.token ? st.stillMine() : lib.processAlive(parent))))) return '';
    }
  } finally {
    if (st.token) ag.releaseLock(session, st.token);
  }
}

if (require.main === module) {
  run(lib.readPayload())
    .catch((err) => {
      lib.log(`AgentGroup 待命钩子出错: ${err && err.stack ? err.stack : err}`);
      return '';
    })
    .then((message) => {
      if (!message) process.exit(0);
      // 退出码 2 + stderr：Claude Code 叫醒 Claude 并把这段话交给它；写完再退出，免得被截断
      process.stderr.write(message, () => process.exit(2));
    });
}

module.exports = { run, retryAfterMs };
