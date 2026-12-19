'use strict';
// 独立安装到 RemoteClaude 数据目录。只在被控端开了 Codex、当前请求来自桌面会话时等手机。
// 任何错误、未回复或超时都不作决定，让 Codex 自己继续处理。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

const obj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const text = (s, max) => typeof s === 'string' && s.trim() && s.length <= max;
function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isDesktop(input) {
  if (!text(input.session_id, 80) || !input.transcript_path) return false;
  const fd = fs.openSync(input.transcript_path, 'r');
  try {
    if (!fs.fstatSync(fd).isFile()) return false;
    const buf = Buffer.alloc(512 * 1024);
    const first = buf.toString('utf8', 0, fs.readSync(fd, buf)).split('\n', 1)[0];
    const m = JSON.parse(first);
    return m.type === 'session_meta' && m.payload?.id === input.session_id && m.payload.originator === 'Codex Desktop';
  } finally {
    fs.closeSync(fd);
  }
}

function makeRequest(input, id) {
  const { hook_event_name: event, tool_name: tool, tool_input: args, cwd } = input;
  if (!obj(args) || !text(tool, 200) || !text(cwd, 500)) return null;
  const req = {
    id, provider: 'codex', sessionId: input.session_id, title: 'Codex · ' + (path.basename(cwd) || '桌面版'),
    cwd, tool, createdAt: Date.now(), complete: true,
  };
  if (event === 'PermissionRequest') {
    // 不在手机上批准未显示完整的参数，也不请求“始终允许”。
    const value = JSON.stringify(args, null, 2);
    if (value.length > 8000 || !Object.keys(args).length) return null;
    return { ...req, kind: 'permission', description: typeof args.description === 'string' ? args.description.slice(0, 2000) : '',
      params: [{ key: '参数', value }] };
  }
  if (event !== 'PreToolUse' || !/^request_user_input(_async)?$/.test(tool)) return null;
  if (!Array.isArray(args.questions) || args.questions.length < 1 || args.questions.length > 5) return null;
  const questions = [];
  for (const q of args.questions) {
    if (!obj(q) || q.isSecret || q.is_secret || q.secret) return null;
    const question = q.question || q.title;
    if (!text(question, 2000) || question === '__proto__' || questions.some((x) => x.question === question)) return null;
    const opts = q.options ?? [];
    if (!Array.isArray(opts) || opts.length > 20) return null;
    const options = opts.map((o) => typeof o === 'string' ? { label: o } : o);
    if (!options.every((o) => obj(o) && text(o.label, 500) && (!o.description || text(o.description, 1000)))) return null;
    questions.push({ question, header: q.header || 'Codex 提问', options, multiSelect: q.multiSelect === true });
  }
  return { ...req, kind: 'ask', questions };
}

function decision(req, answer) {
  if (answer?.kind !== 'answer' || answer.via !== 'app' || !['allow', 'deny'].includes(answer.choice)) return {};
  if (req.kind === 'permission') {
    const decision = answer.choice === 'allow' ? { behavior: 'allow' } :
      { behavior: 'deny', message: answer.text || '用户在手机上拒绝了本次请求。' };
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
  }
  // PreToolUse 没有代填工具返回值的接口。已有真人回答就取消重复提问，将原问答交给模型；跳过则保留原生表单。
  if (answer.choice !== 'allow' || !obj(answer.answers)) return {};
  for (const q of req.questions) {
    const a = answer.answers[q.question];
    if (!text(a, 2000) && !(q.multiSelect && Array.isArray(a) && a.length && a.every((s) => text(s, 2000)))) return {};
  }
  const message = '用户已通过 RemoteClaude 回答本次提问，无需重复询问。以下是用户的回答：\n' + JSON.stringify(answer.answers);
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: message, additionalContext: message } };
}

async function run(input, dir, timeout = 90000) {
  const heartbeat = path.join(dir, 'host.json');
  const active = () => {
    const host = read(heartbeat);
    return host?.codex === true && Math.abs(Date.now() - host.at) < 20000;
  };
  if (!active() || !isDesktop(input)) return {};
  const id = crypto.randomBytes(8).toString('hex');
  const req = makeRequest(input, id);
  if (!req) return {};
  const pending = path.join(dir, id + '.pending.json');
  const done = path.join(dir, id + '.done.json');
  const tmp = pending + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(req), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, pending);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && active()) {
      const result = read(done);
      if (result) return decision(req, result);
      const now = new Date();
      fs.utimesSync(pending, now, now);
      await sleep(500);
    }
    return {};
  } finally {
    for (const f of [pending, done, tmp]) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
}

if (require.main === module) {
  Promise.resolve().then(() => run(JSON.parse(fs.readFileSync(0, 'utf8')), path.resolve(__dirname, 'approvals')))
    .catch(() => ({})).then((out) => process.stdout.write(JSON.stringify(out) + '\n'));
}
module.exports = { makeRequest, decision, run };
