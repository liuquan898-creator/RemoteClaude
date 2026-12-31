'use strict';
/**
 * 把 Claude Code 的审批和提问转给手机（说明见 docs/09-approvals.md）。
 *
 * RemoteClaude 插件的审批钩子把等待中的审批写成审批目录里的 <id>.pending.json（每 2 秒更新修改时间当心跳），
 * 这里每秒扫一遍，把还活着、还没结果的整理成列表交给页面推给手机；手机作答后写 <id>.done.json
 * （硬链接发布，已有结果就失败，所以电脑上、手机上谁先答算谁）。
 * 同时每 5 秒写一次 host.json，钩子据此判断被控端在不在运行，不在就不等手机。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { decide, AUTO_MS } = require('../managed');

const SCAN_MS = 1000;
const HEARTBEAT_MS = 5000;
/** pending 超过这么久没更新心跳，就当钩子已经不在了 */
const STALE_MS = 15000;
/** 结果文件、残留文件保留几天 */
const KEEP_DAYS = 7;
const SAFE_ID = /^[a-f0-9]{16}$/;
const MAX_TEXT = 1000;
const MAX_ANSWER = 2000;

/**
 * 审批目录。插件的钩子（claude-plugin/remoteclaude/scripts/lib.js 的 approvalsDir）用的是同一个算法，两边一起改，
 * test/approvals.test.js 核对两边算出来一样：
 *   Windows %LOCALAPPDATA%\RemoteClaude\approvals；macOS ~/Library/Application Support/RemoteClaude/approvals（docs/12）。
 * 设了 RC_APPROVALS_DIR 就用它（测试、排查用）
 */
function defaultDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.RC_APPROVALS_DIR) return env.RC_APPROVALS_DIR;
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'RemoteClaude', 'approvals');
  return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'RemoteClaude', 'approvals');
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = 100000) => (typeof v === 'string' ? v.slice(0, max) : '');

/** 发给手机的一条审批（只留手机要显示的字段） */
function toItem(req, title) {
  return {
    id: req.id,
    ...(req.provider === 'codex' ? { provider: 'codex' } : {}),
    kind: req.kind === 'ask' ? 'ask' : 'permission',
    title: title || str(req.title, 200) || path.basename(str(req.cwd)) || 'Claude Code',
    cwd: str(req.cwd, 500),
    agent: str(req.agent, 60),
    tool: str(req.tool, 200),
    description: str(req.description, 2000),
    params: Array.isArray(req.params)
      ? req.params.filter(isObj).map((p) => ({ key: str(p.key, 100), value: str(p.value, 8000) }))
      : [],
    complete: req.complete !== false,
    questions: Array.isArray(req.questions)
      ? req.questions.filter(isObj).map((q) => ({
          question: str(q.question, 2000),
          header: str(q.header, 100),
          multiSelect: q.multiSelect === true,
          options: Array.isArray(q.options)
            ? q.options.filter(isObj).map((o) => ({ label: str(o.label, 500), description: str(o.description, 1000) }))
            : [],
        }))
      : [],
    createdAt: Number(req.createdAt) || 0,
  };
}

/** 这条审批问的是什么（一句话），重启作废时写进给手机的提醒 */
function aboutOf(req) {
  const item = toItem(req);
  if (item.kind === 'ask') {
    const n = item.questions.length;
    return (n ? item.questions[0].question : '') + (n > 1 ? `（一共 ${n} 个问题）` : '');
  }
  const detail = item.description || (item.params[0] && item.params[0].value) || '';
  return item.tool + (detail ? '：' + detail.slice(0, 300) : '');
}

/**
 * 检查手机的答案；对的话返回要写进 done 的内容，不对返回 null。
 * 提问要每个问题都答：单选是一个选项、多选是选项数组，也可以是自己填的文字。
 */
function checkAnswer(item, ans) {
  if (!isObj(ans) || (ans.choice !== 'allow' && ans.choice !== 'deny')) return null;
  const text = typeof ans.text === 'string' ? ans.text.slice(0, MAX_TEXT) : '';
  if (ans.choice === 'deny' || item.kind === 'permission') return { kind: 'answer', choice: ans.choice, text, via: 'app' };
  if (!isObj(ans.answers)) return null;
  const answers = {};
  for (const q of item.questions) {
    const a = ans.answers[q.question];
    if (typeof a === 'string' && a.trim()) answers[q.question] = a.slice(0, MAX_ANSWER);
    else if (q.multiSelect && Array.isArray(a) && a.length && a.every((x) => typeof x === 'string' && x)) {
      answers[q.question] = a.slice(0, 50).map((x) => x.slice(0, MAX_ANSWER));
    } else return null;
  }
  return { kind: 'answer', choice: 'allow', text: '', answers, via: 'app' };
}

/**
 * @param {object} opts
 * @param {(msg: string) => void} opts.log
 * @param {string} [opts.dir] 审批目录
 * @param {(sessionId: string, provider: string) => string} [opts.titleFor] 会话编号、来源 -> 桌面端的会话标题
 * @param {(req: object) => string} [opts.describe] 给审批补一句说明（允许以后被控端还会接着做什么），没有返回空串
 * @param {(req: object) => void} [opts.onAllowed] 手机上允许了这条审批、或者托管到点自动允许了（插件写的 pending 内容）
 * @param {(sessionId: string) => number} [opts.managedSince] 这个 Claude 会话从什么时候开始托管的（managed.js），没托管是 0
 */
function createApprovals({ log, dir = defaultDir(), titleFor = () => '', describe = () => '', onAllowed = () => {}, managedSince = () => 0 }) {
  const listeners = new Set();
  const cache = new Map(); // id -> { req, title }
  /** 被控端自己发的提醒（比如 Claude 升级后自检没通过）：key -> 一条只有"知道了"的提问，手机上点了就收起 */
  const notices = new Map();
  /** 提醒被手机答了以后要做的事：提醒的 id -> (选了哪个选项) => void */
  const noticeAnswers = new Map();
  /** 会话托管时没人答就自动选一项的提醒：提醒的 id -> { sessionId, label } */
  const noticeAutos = new Map();
  // 提交异步卡片时只接受被控端保存的原选项。回调和进行中的状态不能传给控制端。
  const cardSubmits = new Map();
  const submitting = new Set();
  /** 插件正挂着的审批和提问（不含提醒）：{ id, sessionId, tool, createdAt, about } */
  let liveReqs = [];
  let items = [];
  let signature = '[]';
  let timers = [];
  let codex = false;

  function heartbeat() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const host = path.join(dir, 'host.json');
      fs.writeFileSync(host + '.tmp', JSON.stringify({ pid: process.pid, at: Date.now(), codex }));
      fs.renameSync(host + '.tmp', host);
    } catch (err) {
      log('写审批心跳失败: ' + err.message);
    }
  }

  function readReq(id, file) {
    const hit = cache.get(id);
    if (hit) return hit;
    try {
      const req = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isObj(req) || req.id !== id) return null;
      let title = '';
      try {
        title = titleFor(str(req.sessionId), req.provider === 'codex' ? 'codex' : 'claude');
      } catch {}
      const entry = { req, title };
      cache.set(id, entry);
      return entry;
    } catch {
      return null; // 可能正在写，下一轮再读
    }
  }

  /** 托管的会话里，这一条到什么时候没人处理就自动处理：{ at, text }；不是托管的、不归托管管的返回 null */
  function autoOf(sessionId, createdAt, text) {
    const since = text ? managedSince(sessionId) : 0;
    return since ? { at: Math.max(createdAt, since) + AUTO_MS, text } : null;
  }

  const withAuto = (item, auto) => (auto ? { ...item, auto } : item);

  function scan() {
    const now = Date.now();
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      names = [];
    }
    const done = new Set(names.filter((n) => n.endsWith('.done.json')).map((n) => n.slice(0, -10)));
    const live = [];
    const reqs = [];
    for (const n of names) {
      if (!n.endsWith('.pending.json')) continue;
      const id = n.slice(0, -13);
      if (!SAFE_ID.test(id) || done.has(id)) continue;
      const file = path.join(dir, n);
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (now - mtime > STALE_MS) continue;
      const entry = readReq(id, file);
      if (!entry) continue;
      // 插件 1.0.9 的"调用卡住"提醒（stalled.js）：改由被控端自己看桌面端日志来提醒（dialogwatch.js），
      // 还开着的旧会话写出来的不再转给手机，免得重复
      if (entry.req.notice === true) continue;
      if (entry.req.provider === 'codex' && !codex) continue;
      const extra = describe(entry.req);
      const item = toItem(extra ? { ...entry.req, description: extra } : entry.req, str(entry.title, 200));
      if (entry.req.provider === 'codex') {
        live.push(item);
        continue; // 不参与 Claude 的等待超时、对话框匹配和托管
      }
      live.push(withAuto(item, autoOf(str(entry.req.sessionId, 200), item.createdAt, decide(item)?.text)));
      reqs.push({ id, sessionId: str(entry.req.sessionId, 200), tool: str(entry.req.tool, 200), createdAt: Number(entry.req.createdAt) || 0, about: aboutOf(entry.req) });
    }
    liveReqs = reqs;
    for (const n of notices.values()) {
      const auto = noticeAutos.get(n.id);
      live.push(auto ? withAuto(n, autoOf(auto.sessionId, n.createdAt, `自动选「${auto.label}」`)) : n);
    }
    live.sort((a, b) => a.createdAt - b.createdAt);
    for (const id of cache.keys()) if (!live.some((x) => x.id === id)) cache.delete(id);
    const sig = JSON.stringify(live.map((x) => [x.id, x.auto]));
    if (sig === signature) return;
    signature = sig;
    items = live;
    for (const cb of listeners) {
      try {
        cb(items);
      } catch {}
    }
  }

  /** 把结果写成 <id>.done.json：{ ok } 或 { ok: false, code }。已经有结果（电脑上答了、别的手机先答了）是 gone */
  function writeOutcome(id, outcome) {
    const final = path.join(dir, `${id}.done.json`);
    const tmp = `${final}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...outcome, at: Date.now() }));
      fs.linkSync(tmp, final); // 已经有结果就失败
      return { ok: true };
    } catch (err) {
      if (err.code === 'EEXIST') return { ok: false, code: 'gone' };
      log('写审批结果失败: ' + err.message);
      return { ok: false, code: 'failed' };
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }

  /** 收起一条提醒，按选的那一项接着做（onAnswer）。label 是空串表示没选 */
  function closeNotice(key, n, label) {
    notices.delete(key);
    noticeAutos.delete(n.id);
    const cb = noticeAnswers.get(n.id);
    noticeAnswers.delete(n.id);
    if (!cb) return;
    try {
      cb(label);
    } catch (err) {
      log('处理提醒的回答出错: ' + err.message);
    }
  }

  /** 托管的会话里到点还没人处理的，替用户处理（managed.js 的 decide） */
  function settleDue() {
    // 要用的先取齐：处理前一条时，后面的可能已经从列表里没了
    const due = items
      .filter((x) => x.auto && x.auto.at <= Date.now())
      .map((item) => ({ item, req: cache.get(item.id)?.req, notice: [...notices].find(([, n]) => n.id === item.id), pick: noticeAutos.get(item.id)?.label }));
    for (const { item, req, notice, pick } of due) {
      if (notice) {
        log(`托管：没人处理「${item.title}」的提醒，${item.auto.text}`);
        closeNotice(...notice, pick);
        continue;
      }
      if (!writeOutcome(item.id, { ...checkAnswer(item, decide(item).answer), via: 'managed' }).ok) continue;
      log(`托管：没人处理「${item.title}」的${item.kind === 'ask' ? '提问' : item.tool}，${item.auto.text}`);
      onAllowed(req);
    }
    if (due.length) scan();
  }

  function tick() {
    scan();
    settleDue();
  }

  function cleanup() {
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n === 'host.json' || n === 'hooks.log') continue;
      const p = path.join(dir, n);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch {}
    }
  }

  return {
    dir,
    setCodex(on) {
      if (codex === (on === true)) return;
      codex = on === true;
      if (timers.length) heartbeat();
      scan();
    },
    start() {
      heartbeat();
      cleanup();
      tick();
      timers = [setInterval(heartbeat, HEARTBEAT_MS), setInterval(tick, SCAN_MS), setInterval(cleanup, 3600000)];
    },
    stop() {
      for (const t of timers) clearInterval(t);
      timers = [];
      // 退出时删掉心跳，钩子马上就知道不用再等手机
      try {
        fs.unlinkSync(path.join(dir, 'host.json'));
      } catch {}
    },
    get list() {
      return items;
    },
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    /** 插件正挂在手机上的审批和提问（不含提醒）：{ id, sessionId, tool, createdAt, about } */
    pending() {
      return liveReqs;
    },
    /** 马上扫一遍审批目录（平时每秒自动扫；没调 start() 的排查脚本、刚改了托管开关时用它） */
    refresh() {
      tick();
    },
    /**
     * 给手机发一条提醒（和提问走同一条路，手机上有通知）。同一个 key 再发就换掉上一条。
     * @param {string} key
     * @param {object} n
     * @param {string} n.title
     * @param {string} [n.text]
     * @param {object[]} [n.questions] 可回传的 Codex 单选题，按桌面顺序排列
     * @param {(reply: string|string[]) => Promise<object>} [n.onSubmit] 单题传字符串，多题按页序一次传入
     * @param {boolean} [n.codexFreeText] 仅单题支持自填
     * @param {string} [n.header]
     * @param {string} [n.tool]
     * @param {{ label: string, description?: string }[]} [n.options] 不给就只有"知道了"
     * @param {{ sessionId: string, label: string }} [n.auto] Claude Code 的会话编号和一个选项：这个会话是托管的，到点没人答就自动选它
     * @param {(label: string) => void} [n.onAnswer] 手机上选了哪个选项（拒绝、没选是空串）；选什么提醒都会收起
     */
    notify(key, n) {
      const old = notices.get(String(key));
      if (old) {
        noticeAnswers.delete(old.id);
        noticeAutos.delete(old.id);
        cardSubmits.delete(old.id);
      }
      const id = crypto.randomBytes(8).toString('hex');
      const options = Array.isArray(n.options) && n.options.length
        ? n.options.filter(isObj).map((o) => ({ label: str(o.label, 500), description: str(o.description, 1000) }))
        : [{ label: '知道了', description: '收起这条提醒' }];
      if (typeof n.onAnswer === 'function') noticeAnswers.set(id, n.onAnswer);
      if (n.auto) noticeAutos.set(id, n.auto);
      const card = n.provider === 'codex' && typeof n.onSubmit === 'function' &&
        Array.isArray(n.questions) && n.questions.length >= 1 && n.questions.length <= 5 &&
        n.questions.every((q) => isObj(q) && !q.multiSelect && typeof q.question === 'string' && q.question.trim()) &&
        new Set(n.questions.map((q) => q.question)).size === n.questions.length;
      if (card) cardSubmits.set(id, n.onSubmit);
      notices.set(String(key), {
        id,
        ...(n.provider === 'codex' ? { provider: 'codex', ...(!card ? { codexNotice: true } : {}) } : {}),
        ...(card ? { codexCard: true, ...(n.questions.length === 1 && n.codexFreeText === true ? { codexFreeText: true } : {}) } : {}),
        kind: 'ask',
        title: str(n.title, 200) || 'RemoteClaude',
        cwd: '',
        agent: '',
        tool: str(n.tool, 200) || '提醒',
        description: '',
        params: [],
        complete: true,
        questions: card ? toItem({ questions: n.questions }).questions : [
          {
            question: str(n.text, 2000),
            header: str(n.header, 100) || '提醒',
            multiSelect: false,
            options,
          },
        ],
        createdAt: Date.now(),
      });
      scan();
    },
    clearNotice(key) {
      const old = notices.get(String(key));
      if (!old) return;
      noticeAnswers.delete(old.id);
      noticeAutos.delete(old.id);
      cardSubmits.delete(old.id);
      notices.delete(String(key));
      scan();
    },
    /** 手机作答：{ ok } 或 { ok: false, code: 'gone' | 'bad' } */
    answer(id, ans) {
      scan();
      const item = items.find((x) => x.id === id);
      if (!item) return { ok: false, code: 'gone' };
      // 桌面卡片发送失败要保留原题供重试。普通提醒选择后直接收起。
      for (const [key, n] of notices) {
        if (n.id !== id) continue;
        if (n.codexCard) {
          if (submitting.has(id)) return { ok: false, code: 'busy' };
          if (ans?.choice !== 'deny') {
            // 手机按题目原文回传。先验证整张卡，按桌面页序排列，不能漏题、串题或仅取第一题。
            if (ans?.choice !== 'allow' || !isObj(ans.answers) ||
                Object.keys(ans.answers).length !== n.questions.length) return { ok: false, code: 'bad' };
            const replies = [];
            for (const q of n.questions) {
              const label = Object.hasOwn(ans.answers, q.question) ? ans.answers[q.question] : null;
              if (typeof label !== 'string' || label.length > MAX_ANSWER || !label.trim() ||
                  (!n.codexFreeText && !q.options.some((o) => o.label === label))) return { ok: false, code: 'bad' };
              replies.push(label);
            }
            const submit = cardSubmits.get(id);
            if (!submit) return { ok: false, code: 'gone' };
            submitting.add(id);
            return (async () => {
              try {
                const response = await submit(replies.length === 1 ? replies[0] : replies);
                if (!response?.ok) {
                  const code = response?.code || 'codex-unavailable';
                  return code === 'codex-unavailable' && response?.notSent === true
                    ? { ok: false, code, notSent: true } : { ok: false, code };
                }
                if (notices.get(key) === n) {
                  notices.delete(key);
                  cardSubmits.delete(id);
                  noticeAnswers.delete(id);
                  scan();
                }
                return { ok: true };
              } catch {
                return { ok: false, code: 'codex-unavailable' };
              } finally {
                submitting.delete(id);
              }
            })();
          }
          cardSubmits.delete(id);
        }
        const picked = isObj(ans) && ans.choice === 'allow' && isObj(ans.answers) ? ans.answers[n.questions[0].question] : '';
        // 旧客户端可能给仅提醒的项目显示自填框。不能把未发出的文字当成已处理。
        if (n.codexNotice && ans?.choice !== 'deny' && (ans?.choice !== 'allow' || !isObj(ans.answers) ||
            Object.keys(ans.answers).length !== 1 || !n.questions[0].options.some((o) => o.label === picked))) {
          return { ok: false, code: 'bad' };
        }
        notices.delete(key);
        const label = typeof picked === 'string' ? picked : '';
        log(`手机收起了提醒「${n.title}」${label ? `（${label.slice(0, 40)}）` : ''}`);
        closeNotice(key, n, label);
        scan();
        return { ok: true };
      }
      const outcome = checkAnswer(item, ans);
      if (!outcome) return { ok: false, code: 'bad' };
      const { req } = cache.get(id);
      const written = writeOutcome(id, outcome);
      if (!written.ok) return written;
      log(`手机${outcome.choice === 'allow' ? (item.kind === 'ask' ? '回答了' : '允许了') : '拒绝了'}「${item.title}」的${item.kind === 'ask' ? '提问' : item.tool}`);
      if (outcome.choice === 'allow') onAllowed(req);
      scan();
      return { ok: true };
    },
  };
}

module.exports = { createApprovals, checkAnswer, toItem, defaultDir };
