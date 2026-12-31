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
    const timeout = payload.pages ? 5000 + 3000 * payload.pages.length : payload.action === 'answer' ? 8000 : 4700;
    const child = execFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      script, '-WindowHandle', String(hwnd)], { windowsHide: true, timeout, maxBuffer: 8192 }, (err, stdout) => {
      if (err) return resolve(unavailable);
      try {
        const reply = JSON.parse(stdout.trim());
        if (reply.ok === true) return resolve(payload.action === 'prepare' ? { ok: true, cardId: reply.cardId } : { ok: true });
        if (['codex-stale', 'codex-unsupported', 'codex-unavailable'].includes(reply.code)) return resolve(fail(reply.code));
      } catch {}
      resolve(unavailable);
    });
    child.stdin.on('error', () => resolve(unavailable));
    child.stdin.end(JSON.stringify(payload) + '\n', 'utf8');
  });
}

function pageData({ question, options, label, text } = {}) {
  const custom = text !== undefined;
  if (!validReply(question) || !Array.isArray(options) || options.length < 2 || options.length > 20 ||
      !options.every((v) => validReply(v) && v.length <= 500) ||
      new Set(options.map((v) => v.trim().replace(/\s+/g, ' '))).size !== options.length ||
      (custom ? label !== undefined || !validReply(text) : !options.includes(label))) return null;
  const data = { question, options, index: custom ? -1 : options.indexOf(label), ...(custom ? { text } : {}) };
  const display = displayQuestion(question);
  if (display !== question) data.displayQuestion = display;
  return data;
}

function createSubmit({ codex, native, enabled, locked, run = runQuestion, log = () => {} }) {
  let busy = false;
  return async (request) => {
    if (busy) return fail('busy');
    const { sessionId, pages, current } = request;
    if (!threadId.test(sessionId) || (pages !== undefined &&
        (!Array.isArray(pages) || pages.length < 2 || pages.length > 5))) return fail('bad');
    const items = (pages || [request]).map((p) => p && pageData(p));
    if (items.some((p) => !p || (pages && p.index < 0)) ||
        new Set(items.map((p) => displayQuestion(p.question))).size !== items.length) {
      return fail('bad');
    }
    function check(hwnd) {
      if (!enabled()) return fail('codex-unavailable');
      if (locked()) return fail('locked');
      if (!current()) return fail('codex-stale');
      if (hwnd !== undefined && (!codex.accepts(hwnd) || native.foreground() !== hwnd)) return fail('codex-unavailable');
      return null;
    }
    // 只有尚未进入最终答题脚本时，才可以确定没有发送。进入后即使脚本超时也不能重发。
    let stage = '定位会话';
    let attempted = false;
    function report(result) {
      if (result.ok) return result;
      log(stage + '失败（' + result.code + '）');
      return !attempted && result.code === 'codex-unavailable' ? { ...result, notSent: true } : result;
    }
    busy = true;
    try {
      const blocked = check();
      if (blocked) return report(blocked);
      const result = await codex.navigate('codex:' + sessionId, false, async (hwnd, stillHere) => {
        stage = '核对前台窗口';
        const guard = check(hwnd);
        if (guard) return guard;
        const data = pages ? { pages: items } : items[0];
        stage = '读取题卡';
        const match = await run(hwnd, { ...data, action: 'inspect' });
        if (!match.ok) return match;
        // 多题的前面几页只保存草稿。最后一页可能点选即发送，必须在此之前重查会话和锁屏状态。
        if (pages) {
          stage = '核对多题草稿';
          if (stillHere && !await stillHere()) return fail('codex-unavailable');
          const prepared = check(hwnd) || await run(hwnd, { ...data, action: 'prepare' });
          if (!prepared.ok) return prepared;
          // UIA 的运行时标识只在本机传递。最后一页即使题目相同，也不能换成另一张卡。
          if (typeof prepared.cardId !== 'string' || !/^-?\d+(,-?\d+)*$/.test(prepared.cardId)) return fail('codex-stale');
          data.cardId = prepared.cardId;
        }
        // 导航、定位期间桌面上可能已经有人作答或切换窗口。提交脚本还会在同一张卡片内二次核对。
        stage = '发送前复核';
        if (stillHere && !await stillHere()) return fail('codex-unavailable');
        const blocked = check(hwnd);
        if (blocked) return blocked;
        stage = '发送或确认答案';
        attempted = true;
        return run(hwnd, { ...data, action: 'answer' });
      });
      if (result.code === 'not-found') return report(fail('codex-stale'));
      if (result.code === 'no-codex') return report(fail('codex-unavailable'));
      return report(result);
    } catch {
      return report(fail('codex-unavailable'));
    } finally {
      busy = false;
    }
  };
}
module.exports = { createSubmit, displayQuestion, runQuestion, validReply };
