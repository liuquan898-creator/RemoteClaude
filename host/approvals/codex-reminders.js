'use strict';
// 用户开启后，仅检查近期桌面会话末尾的提问卡片和结束事件。只回传可核对的单选题原选项。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { homeDir, readThreads, localFolder, threadId } = require('../sessions/codex');
const { makeRequest } = require('./codex-hook.cjs');
const { displayQuestion, validReply } = require('../sessions/codex-question');

const MAX_TAIL = 256 * 1024;
const MAX_CHECK = 8 * MAX_TAIL; // 仅作答时追读，单次最多 2 MiB，不阻塞主进程去追无限增长的文件。
const TTL = 60 * 60 * 1000;
const HANDOFF_TTL = 5 * 60 * 1000;
const OPEN = '在电脑上打开会话';

function questionOf(message) {
  if (typeof message !== 'string') return '';
  const lines = message.trim().split(/\r?\n/);
  const last = lines.pop() || '';
  if (last.length > 1000 || /^\s*(?:>|\x60{3}|~~~)/.test(last) ||
      lines.filter((l) => /^\s*(?:\x60{3}|~~~)/.test(l)).length % 2) return '';
  const text = last.trim().replace(/^\s*[-+*]\s+/, '').replace(/\[([^\]]+)\]\([^)\n]*\)/g, '$1')
    .replace(/\*\*|__|\x60/g, '').trim();
  if (text.length > 280 || !/[?？]$/.test(text) || /https?:\/\/|[\u0000-\u001f]/i.test(text)) return '';
  const q = text.slice(0, -1).split(/[。！？!?]/).pop().trim() + text.slice(-1);
  if (/^(?:(?:请(?:你|您)?确认(?:一下)?|请问|接下来|现在)[，,：:\s]*)?(?:是否(?:也?确认|同意|允许|批准|需要|继续|可以|要|由我|让我|提交|执行|发布|推送|部署|合并|删除)|确认(?:要|继续|提交|执行|发布|推送|部署|合并|删除)|要不要|需要我|要我|可以让我|我可以|允许我|同意我|能否请你确认)/.test(q)) return q;
  if (/^(?:shall I|should I|may I|can I|would you like me to|do you (?:want me to|approve|confirm)|please confirm (?:if|whether))\b/i.test(q)) return q;
  return '';
}

// 只认桌面端已呈现的卡片。异步提问会立刻收到 function_call_output，它不是用户答复。
function latestPrompt(tail, previous = null, onCard) {
  let pending = previous;
  for (const line of tail.split('\n')) {
    if (!line.includes('"event_msg"') && !line.includes('send_user_message_question_reply')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const p = event?.payload;
    if (!p) continue;
    if (event.type === 'response_item' && p.type === 'message' && p.role === 'user' && pending?.card &&
        Array.isArray(p.content) && p.content.some((c) => c?.type === 'input_text' &&
          typeof c.text === 'string' && c.text.startsWith('<send_user_message_question_reply>') && c.text.includes(pending.id))) {
      pending = null;
    }
    if (event.type !== 'event_msg') continue;
    if (['task_started', 'turn_aborted', 'user_message'].includes(p.type)) pending = null;
    const at = Date.parse(event.timestamp);
    if (p.type === 'task_complete') {
      const text = questionOf(p.last_agent_message);
      pending = Number.isFinite(at) && text && typeof p.turn_id === 'string' && p.turn_id
        ? { at, id: p.turn_id, text, card: false } : null;
    }
    const item = p.item;
    if (p.type !== 'item_completed' || item?.type !== 'AgentMessage' || item.delivery !== 'async' ||
        !Array.isArray(item.questions) || !item.questions.length || typeof item.id !== 'string' || !item.id || !Number.isFinite(at)) continue;
    // 沿用钩子的题目、选项和敏感问题校验。新卡片即使不支持回传，也不能继续答旧卡片。
    const req = makeRequest({ hook_event_name: 'PreToolUse', tool_name: 'request_user_input_async',
      tool_input: { questions: item.questions }, cwd: '.' }, item.id);
    if (!req) {
      pending = null;
      continue;
    }
    for (const [i, q] of req.questions.entries()) {
      const raw = item.questions[i];
      if (raw.multi_select || raw.multiple || raw.isMultiSelect || raw.allowMultiple) q.multiSelect = true;
    }
    // 只合并仍在等待的同一事件。中间出现过答复或换题时，即使原题重放也不能恢复旧绑定。
    if (pending?.card && pending.id === item.id && pending.at === at && isDeepStrictEqual(pending.questions, req.questions)) continue;
    const text = req.questions.map((q) => [q.question, ...q.options.map((o, i) => (i + 1) + '. ' + o.label)].join('\n')).join('\n');
    pending = { at, id: item.id, text: text.length > 1700 ? text.slice(0, 1700) + '…（详见会话）' : text,
      card: true, question: req.questions[0].question, questions: req.questions };
    onCard?.(pending);
  }
  return pending;
}

function inside(base, file) {
  const rel = path.relative(base, file);
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function readRecent(home, row, cache, limit = MAX_TAIL, onCard) {
  if (!threadId.test(row.id)) return null;
  const file = localFolder(row.rollout_path, process.platform);
  const root = path.resolve(home, 'sessions');
  if (!file || !inside(root, file) || !path.basename(file).endsWith('-' + row.id + '.jsonl')) return null;
  const real = fs.realpathSync.native(file);
  if (!inside(fs.realpathSync.native(root), real)) return null;
  const stat = fs.statSync(real);
  if (!stat.isFile()) return null;
  // Windows 上 Codex 持续打开文件时，追加了新事件也可能不更新 mtime。
  // 按文件身份和字节进度读取，提醒是否过期只看事件本身的时间。
  const append = cache?.file === real && cache.ino === stat.ino && cache.size <= stat.size;
  if (append && cache.size === stat.size && !cache.more) return cache;
  const fd = fs.openSync(real, 'r');
  try {
    // 首次只读末尾。后续从上一次的完整行接着读，增量太大时下一轮续读，不能跳过问题或答复。
    const start = append ? cache.offset : Math.max(0, stat.size - MAX_TAIL);
    let skip = append ? cache.skip : start > 0;
    let result = append ? cache.result : null;
    const buf = Buffer.alloc(Math.min(limit, stat.size - start));
    const bytes = fs.readSync(fd, buf, 0, buf.length, start);
    const chunk = buf.subarray(0, bytes);
    const end = chunk.lastIndexOf(10);
    let offset = start;
    if (end >= 0) {
      const begin = skip ? chunk.indexOf(10) + 1 : 0;
      if (begin < end) result = latestPrompt(chunk.toString('utf8', begin, end), result, onCard);
      offset += end + 1;
      skip = false;
    } else if (skip || bytes === limit) {
      // 单行超限（例如工具输出）时跳过该行，保留已有待答状态直到明确的结束事件。
      offset += bytes;
      skip = true;
    }
    return { file: real, ino: stat.ino, size: stat.size, more: start + bytes < stat.size, offset, skip, result };
  } finally {
    fs.closeSync(fd);
  }
}

const optionKey = (o) => o.label.trim().replace(/\s+/g, ' ');

function canReply({ questions }) {
  if (!questions?.length || questions.length > 5) return false;
  const titles = questions.map((q) => displayQuestion(q.question));
  return new Set(titles).size === titles.length && questions.every((q) => {
    if (q.multiSelect || q.options.length < 2 || q.options.length > 20) return false;
    const keys = q.options.map(optionKey);
    return new Set(keys).size === keys.length;
  });
}

// 只交接曾经推送的待答卡，不写入会话编号、提问原文、答案或手机端的审批编号。
function handoffDigest(sessionId, prompt) {
  const key = JSON.stringify([sessionId, prompt.id, prompt.at, prompt.questions]);
  return createHash('sha256').update(key).digest('hex');
}

function takeHandoff(file) {
  if (!file) return null;
  try {
    const stat = fs.lstatSync(file);
    const raw = stat.isFile() && stat.size <= 4096 ? fs.readFileSync(file, 'utf8') : '';
    fs.unlinkSync(file); // 无法消费则不恢复，避免下次启动再次推送。
    const data = JSON.parse(raw);
    if (data?.version !== 1 || !Number.isSafeInteger(data.savedAt) || !Array.isArray(data.digests) ||
        !data.digests.every((d) => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d))) return null;
    return { savedAt: data.savedAt, digests: new Set(data.digests) };
  } catch { return null; }
}

function createReminders({ approvals, open, submit, handoffPath, home = homeDir(), now = Date.now, read = readThreads }) {
  const cache = new Map();
  const active = new Map();
  const seen = new Map();
  const restored = new WeakSet(); // 仅允许核验通过的原对象早于本次启动时间
  const transferable = new WeakSet(); // 已推送且当前没有正在提交的答案
  let handoff;
  let since = 0, timer, online = false;
  const key = (id) => 'codex-confirm:' + id;

  function clear(id) {
    if (active.delete(id)) approvals.clearNotice(key(id));
  }

  // 收到手机答案和实际操作桌面之间仍可能换会话、作答或关开关。两处都要区分已失效与暂时读不全。
  function currentError(id, r) {
    if (!online || active.get(id) !== r || r.at < now() - TTL || (r.at < since && !restored.has(r))) return 'codex-stale';
    // 桌面上显示相同的不同会话不能靠 Markdown 标记或多余空白区分。
    for (const [otherId, other] of active) {
      if (otherId === id || !other.card || r.questions.length !== other.questions.length) continue;
      if (r.questions.some((q, page) => {
        const alt = other.questions[page];
        return displayQuestion(q.question) === displayQuestion(alt.question) && q.options.length === alt.options.length &&
          q.options.every((o, i) => optionKey(o) === optionKey(alt.options[i]));
      })) return 'codex-stale';
    }
    try {
      const row = read(home, { reminders: true }).find((candidate) => candidate.id === id);
      if (!row) return 'codex-stale';
      // 从上次完整行连续读入多个轮询块，不能直接取文件末尾，避免漏掉中间的答复。
      const file = readRecent(home, row, cache.get(id), MAX_CHECK);
      if (file?.result !== r) return 'codex-stale';
      if (file.more || file.skip || file.offset !== file.size) return 'codex-unavailable';
      cache.set(id, file);
      return null;
    } catch {
      return 'codex-unavailable';
    }
  }

  function notifyQuestion(id, r, notice) {
    let busy = false;
    approvals.notify(key(id), {
      ...notice, codexFreeText: r.questions.length === 1,
      questions: r.questions.map((q, i) => r.questions.length === 1 ? q : {
        ...q, header: '第 ' + (i + 1) + ' 题，共 ' + r.questions.length + ' 题' +
          (q.header && q.header !== 'Codex 提问' ? ' · ' + q.header : ''),
      }),
      onAnswer() { if (active.get(id) === r) active.delete(id); },
      async onSubmit(reply) {
        const replies = Array.isArray(reply) ? reply : [reply];
        if (replies.length !== r.questions.length || !replies.every(validReply)) return { ok: false, code: 'bad' };
        const pages = r.questions.map((q, i) => {
          const options = q.options.map((o) => o.label);
          const label = replies[i];
          const answer = options.includes(label) ? { label } : { text: label.trim().replace(/\r\n?/g, '\n') };
          return { question: q.question, options, ...answer };
        });
        if (busy) return { ok: false, code: 'busy' };
        // 桌面提交器用布尔回调核对会话，保留它最近一次核对失败的具体原因。
        let error;
        const currentCard = () => {
          error = currentError(id, r);
          return !error;
        };
        const blocked = () => error === 'codex-unavailable'
          ? { ok: false, code: error, notSent: true } : { ok: false, code: error };
        if (!currentCard()) return blocked();
        busy = true;
        transferable.delete(r);
        try {
          const result = await submit({ sessionId: id, callId: r.id, current: currentCard,
            ...(pages.length === 1 ? pages[0] : { pages }) });
          if (result?.code === 'codex-stale' && error) return blocked();
          if (result?.ok === true && active.get(id) === r) active.delete(id);
          return result;
        } catch {
          return { ok: false, code: 'codex-unavailable' };
        } finally {
          busy = false;
          if (handoffPath && active.get(id) === r) transferable.add(r);
        }
      },
    });
    if (handoffPath && online) transferable.add(r);
  }

  function poll() {
    if (!since) return;
    const cutoff = now() - TTL;
    for (const [turn, at] of seen) if (at < cutoff) seen.delete(turn);
    for (const [id, entry] of active) if (entry.at < cutoff) clear(id);
    let rows;
    try { rows = read(home, { reminders: true }); } catch { return; } // 数据库有短暂写锁时下一轮重试
    // 只允许首次成功查询的原题恢复。启动时离线，或遇到写锁，等上线后再试。
    const incoming = online && handoff && handoff.savedAt >= now() - HANDOFF_TTL && handoff.savedAt <= now() + 5000
      ? handoff : null;
    if (online) handoff = null;
    const present = new Set(rows.map((r) => r.id));
    for (const id of cache.keys()) {
      if (present.has(id)) continue;
      clear(id);
      cache.delete(id);
    }
    for (const row of rows) {
      const id = row.id;
      let file, original;
      // 必须从初次读到的同一张卡连续待答至今，中间答过或换过题后重放原事件也无效。
      const check = incoming && ((card) => {
        if (!original && incoming.digests.has(handoffDigest(id, card))) original = card;
      });
      try { file = readRecent(home, row, cache.get(id), MAX_TAIL, check); } catch (err) {
        if (err.code === 'ENOENT') clear(id);
        continue;
      }
      cache.set(id, file);
      const r = file?.result;
      const old = active.get(id);
      if (old && (old.id !== r?.id || (old.card && old !== r))) clear(id);
      // 未读完的增量里可能已有答复，追到文件末尾后才通知。
      if (!r || file.more || r.at < cutoff || r.at > now() + 5000 || seen.has(r.id)) continue;
      if (r.at < since) {
        if (!incoming || r !== original || file.skip || file.offset !== file.size || r.at > incoming.savedAt + 5000 ||
            typeof submit !== 'function' || !canReply(r)) continue;
        restored.add(r);
      }
      seen.set(r.id, r.at);
      if (r.card && approvals.list.some((n) => n.provider === 'codex' && n.tool !== '会话提醒' &&
          n.questions?.[0]?.question === r.question)) continue;
      active.set(id, r);
      const notice = { provider: 'codex', title: 'Codex · ' + (row.title || '未命名聊天'), tool: '会话提醒' };
      if (typeof submit === 'function' && canReply(r)) {
        notifyQuestion(id, r, notice);
        continue;
      }
      approvals.notify(key(id), {
        ...notice, header: r.card ? '有待回答的问题' : '回复待确认',
        text: r.text + '\n仅提醒，请进入 Codex 会话手动回复。在此作答不会批准操作。',
        options: [{ label: OPEN, description: '在手机的「已打开」中查看 Codex 窗口' }, { label: '收起提醒' }],
        onAnswer(label) {
          if (active.get(id) !== r) return;
          active.delete(id);
          if (label === OPEN && r.at >= now() - TTL) open('codex:' + id);
        },
      });
    }
  }

  function setEnabled(enabled, connected) {
    online = !!(enabled && connected);
    clearInterval(timer);
    if (!enabled) {
      since = 0;
      handoff = null;
      if (handoffPath) {
        try { fs.unlinkSync(handoffPath); } catch {}
      }
      for (const id of active.keys()) clear(id);
      cache.clear();
      seen.clear();
      return;
    }
    if (!since) {
      since = now();
      handoff = takeHandoff(handoffPath);
    }
    if (online) {
      poll();
      timer = setInterval(poll, 4000);
      timer.unref();
    }
  }

  // 仅在即将安装升级退出时调用。普通停用清空所有待办，重新启用不补推。
  function stopForUpdate() {
    const digests = [];
    if (handoffPath && online) {
      for (const [id, r] of active) {
        if (transferable.has(r) && !currentError(id, r)) digests.push(handoffDigest(id, r));
      }
    }
    setEnabled(false);
    if (!digests.length) return;
    try {
      fs.writeFileSync(handoffPath, JSON.stringify({ version: 1, savedAt: now(), digests }), { flag: 'wx', mode: 0o600 });
    } catch {} // 交接失败也不能阻止退出
  }
  return { setEnabled, poll, stopForUpdate };
}

module.exports = { createReminders, questionOf, latestPrompt, handoffDigest };
