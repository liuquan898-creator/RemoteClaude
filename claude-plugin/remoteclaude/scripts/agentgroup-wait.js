'use strict';
/**
 * Claude Code Stop 钩子（async + asyncRewake，timeout 7 天，在后台运行）：会话停下来以后替它在 AgentGroup 的群里待命，
 * 群里有人找它时把会话叫醒（说明见仓库 docs/13-agentgroup-wake.md）。
 *   1. 没有 mcpServers.agentgroup 配置、这个会话没有负责的群（sessions/<会话>.json）：立即退出 0。
 *   2. 写锁文件接管这个会话（sessions/<会话>.lock：进程号加随机标识）。之前的等待进程发现标识不是自己就退出，
 *      所以每个会话同时只有一个在等。每一轮结束都会起一个新的，最新的那个说了算。
 *   3. 循环调用 Hub 的 POST /agent/wait（每次最多等 50 秒）：
 *      - wakes：把这些群的 after_id 更新为 latest_id、写回文件，叫醒文字写到 stderr，退出码 2。
 *        latest_id 不比 after_id 新的不算（Hub 按约定不会这样回；万一回了，不拿同一批消息反复叫醒）；
 *        Claude Code 把它作为钩子消息交给 Claude，会话空闲时也会被叫醒；
 *      - gone：这些群从会话文件里移除，一个群都不剩就退出 0；
 *      - 401/403（令牌无效、账号停用）：退出 0，不重试；别的 3xx/4xx（比如 Hub 还没有这个接口）同样退出；
 *      - 网络错误、5xx、408、429：退避重试，从 2 秒起翻倍，最长 60 秒，不退出。不到 1 秒就回了、又没有 wakes 和 gone
 *        （按约定 Hub 会挂到超时）也一样退避，免得 Hub 出错时原地空转。
 *   4. 每秒看一次锁文件和 Claude Code 进程：被接管了、会话进程没了，就放弃这次等待，退出 0。
 * 令牌只在内存里用，不写文件、不进日志。出任何错都退出码 0。
 */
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
/** Hub 不到这么久就回了、又没有要处理的（没有 wakes、gone）：不正常，按出错退避 */
const QUICK_MS = Number(process.env.RC_AGENTGROUP_QUICK_MS || 1000);

class Lost extends Error {}

/**
 * POST 一次，返回 { status, body }；网络出错、超时时抛异常。stillMine() 每 CHECK_MS 看一次，
 * 返回 false（被接管、会话进程没了）就断开请求，抛 Lost
 */
function post(url, authorization, payload, stillMine) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload));
    const mod = url.startsWith('https:') ? https : http;
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(deadline);
      fn(v);
    };
    const req = mod.request(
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
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => done(resolve, { status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (err) => done(reject, err));
      },
    );
    const abort = (err) => {
      done(reject, err);
      req.destroy();
    };
    const timer = setInterval(() => {
      if (!stillMine()) abort(new Lost('lost'));
    }, CHECK_MS);
    const deadline = setTimeout(() => abort(new Error('Hub 没有按时回应')), REQUEST_TIMEOUT_MS);
    req.on('error', (err) => done(reject, err));
    req.end(data);
  });
}

/** 等 ms；期间 stillMine() 返回 false 就提前返回 false */
async function pause(ms, stillMine) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!stillMine()) return false;
    await lib.sleep(Math.min(CHECK_MS, end - Date.now()));
  }
  return stillMine();
}

const parseJson = (text) => {
  try {
    const v = JSON.parse(text);
    return lib.isObj(v) ? v : null;
  } catch {
    return null;
  }
};

/** 返回要交给 Claude 的叫醒文字；不用叫醒时返回空串 */
async function run(payload, parent = process.ppid) {
  if (payload.agent_id) return '';
  const session = String(payload.session_id || '');
  if (!lib.safeId(session)) return '';
  // 先看会话文件（多数会话没有，一读就知道），再读 .claude.json（可能有好几 MB）
  if (!Object.keys(ag.readGroups(session)).length) return '';
  const config = ag.readConfig();
  if (!config) return '';
  const token = ag.takeLock(session);
  const stillMine = () => ag.ownsLock(session, token) && lib.processAlive(parent);
  let backoff = 0;
  let failing = 0;
  let turn = 0;
  try {
    for (;;) {
      if (!stillMine()) return '';
      const groups = ag.readGroups(session);
      let ids = Object.keys(groups);
      if (!ids.length) return '';
      if (ids.length > ag.MAX_GROUPS) {
        // 一次只能带 20 个群：轮流带，每个群迟早都会被问到（Hub 对已有的未读消息立即返回）
        const start = (turn++ * ag.MAX_GROUPS) % ids.length;
        ids = [...ids.slice(start), ...ids.slice(0, start)].slice(0, ag.MAX_GROUPS);
      }
      const body = { groups: ids.map((id) => ({ group_id: id, after_id: groups[id].after_id })), timeout_seconds: TIMEOUT_SECONDS };
      let res = null;
      let problem = '';
      const sentAt = Date.now();
      try {
        res = await post(config.url, config.authorization, body, stillMine);
      } catch (err) {
        if (err instanceof Lost) return '';
        problem = `连不上 Hub（${err.code || err.message}）`;
      }
      if (res && (res.status === 401 || res.status === 403)) {
        lib.log(`AgentGroup：Hub 回了 ${res.status}（令牌无效或账号停用），不再待命`);
        return '';
      }
      const reply = res && res.status === 200 ? parseJson(res.body) : null;
      if (reply) {
        const gone = (Array.isArray(reply.gone) ? reply.gone : []).map(String).filter((id) => id in groups);
        // 只认问过的群、而且 latest_id 比 after_id 新的：Hub 出错时不至于拿同一批消息反复叫醒
        const wakes = (Array.isArray(reply.wakes) ? reply.wakes : [])
          .map(lib.asObj)
          .filter((w) => ids.includes(String(w.group_id)) && Number.isSafeInteger(Number(w.latest_id)) && Number(w.latest_id) > groups[w.group_id].after_id);
        if (!stillMine()) return ''; // 等的时候被接管了：交给新的那个
        // 按约定 Hub 要么挂到超时，要么有事才回。很快就回来、又没有要处理的，当出错退避，免得原地空转
        if (gone.length || wakes.length || Date.now() - sentAt >= QUICK_MS) {
          if (failing) lib.log(`AgentGroup：Hub 恢复了（之前连着失败 ${failing} 次）`);
          backoff = 0;
          failing = 0;
        } else problem = 'Hub 很快就回了，却没有要处理的消息';
        if (gone.length || wakes.length) {
          const now = ag.updateGroups(session, (g) => {
            for (const id of gone) delete g[id];
            for (const w of wakes) if (g[w.group_id] && Number(w.latest_id) > g[w.group_id].after_id) g[w.group_id].after_id = Number(w.latest_id);
          });
          if (gone.length) lib.log(`AgentGroup：${gone.length} 个群已经不在了（退了群或群没了），不再为它们待命`);
          if (wakes.length) {
            lib.log(`AgentGroup：${wakes.length} 个群里有人找这个会话，叫醒会话`);
            return ag.wakeText(wakes, groups);
          }
          if (!Object.keys(now).length) return '';
        }
        if (!problem) continue;
      } else if (res && res.status !== 200 && res.status !== 408 && res.status !== 429 && res.status < 500) {
        lib.log(`AgentGroup：Hub 回了 ${res.status}，不再待命`);
        return '';
      }
      if (!problem) problem = res.status === 200 ? 'Hub 的回应不是 JSON' : `Hub 回了 ${res.status}`;
      backoff = backoff ? Math.min(backoff * 2, BACKOFF_MAX_MS) : BACKOFF_MS;
      if (failing++ === 0) lib.log(`AgentGroup：${problem}，${backoff / 1000} 秒后再试（之后每次加倍，最长 ${BACKOFF_MAX_MS / 1000} 秒）`);
      if (!(await pause(backoff, stillMine))) return '';
    }
  } finally {
    ag.releaseLock(session, token);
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

module.exports = { run };
