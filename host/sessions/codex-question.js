'use strict';
const { execFile } = require('node:child_process');
const path = require('node:path');
const { threadId } = require('./codex');
const script = path.join(__dirname, 'codex-question.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const fail = (code) => ({ ok: false, code });

// 桌面可能把行内代码和前后正文拆成多个文本节点。只在整题的单反引号都能
// 无歧义配对时去掉定界符，保留原题用于提交和核对，不猜测其它 Markdown 的显示。
function displayQuestion(raw) {
  if (typeof raw !== 'string') return '';
  const parts = raw.split('`');
  const paired = parts.length % 2 === 1 && !raw.includes('\\`') && !raw.includes('``') &&
    parts.every((part, i) => i % 2 === 0 || (part.trim() !== '' && !/[\r\n]/.test(part)));
  return (paired ? parts.join('') : raw).replace(/\s+/g, ' ').trim();
}

function validReply(text) {
  return typeof text === 'string' && text.length <= 2000 && !!text.replace(/[\u200b\ufeff]/g, '').trim() &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]/u.test(text);
}

// 题目、选项和自填答案只经标准输入传递，不写命令行、临时文件和日志。
function runQuestion(hwnd, payload) {
  return new Promise((resolve) => {
    const unavailable = fail('codex-unavailable');
    const child = execFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      script, '-WindowHandle', String(hwnd)], { windowsHide: true, timeout: payload.action === 'answer' ? 8000 : 4700, maxBuffer: 8192 }, (err, stdout) => {
      if (err) return resolve(unavailable);
      try {
        const reply = JSON.parse(stdout.trim());
        if (reply.ok === true) return resolve({ ok: true });
        if (['codex-stale', 'codex-unsupported', 'codex-unavailable'].includes(reply.code)) return resolve(fail(reply.code));
      } catch {}
      resolve(unavailable);
    });
    child.stdin.on('error', () => resolve(unavailable));
    child.stdin.end(JSON.stringify(payload) + '\n', 'utf8');
  });
}

function createSubmit({ codex, native, enabled, locked, run = runQuestion }) {
  let busy = false;
  return async ({ sessionId, question, options, label, text, current }) => {
    if (busy) return fail('busy');
    const custom = text !== undefined;
    if (!threadId.test(sessionId) || typeof question !== 'string' || !question.trim() ||
        !Array.isArray(options) || options.length < 2 || options.length > 20 ||
        !options.every((v) => typeof v === 'string' && v.trim()) || new Set(options).size !== options.length ||
        (custom ? label !== undefined || !validReply(text) : !options.includes(label))) return fail('bad');
    const index = custom ? -1 : options.indexOf(label);
    function check(hwnd) {
      if (!enabled()) return fail('codex-unavailable');
      if (locked()) return fail('locked');
      if (!current()) return fail('codex-stale');
      if (hwnd !== undefined && (!codex.accepts(hwnd) || native.foreground() !== hwnd)) return fail('codex-unavailable');
      return null;
    }
    busy = true;
    try {
      const blocked = check();
      if (blocked) return blocked;
      const result = await codex.navigate('codex:' + sessionId, false, async (hwnd) => {
        const guard = check(hwnd);
        if (guard) return guard;
        const data = { question, options, index, ...(custom ? { text } : {}) };
        const display = displayQuestion(question);
        if (display !== question) data.displayQuestion = display;
        const match = await run(hwnd, { ...data, action: 'inspect' });
        if (!match.ok) return match;
        // 导航、定位期间桌面上可能已经有人作答或切换窗口。提交脚本还会在同一张卡片内二次核对。
        return check(hwnd) || run(hwnd, { ...data, action: 'answer' });
      });
      if (result.code === 'not-found') return fail('codex-stale');
      if (result.code === 'no-codex') return fail('codex-unavailable');
      return result;
    } catch {
      return fail('codex-unavailable');
    } finally {
      busy = false;
    }
  };
}
module.exports = { createSubmit, displayQuestion, runQuestion, validReply };
