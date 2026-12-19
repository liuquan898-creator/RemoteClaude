'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { createInstaller } = require('../approvals/codex-install');
const { createApprovals } = require('../approvals');
const { makeRequest, decision, run } = require('../approvals/codex-hook.cjs');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rc codex-'));
  const file = path.join(home, 'hooks.json');
  const dir = path.join(home, 'RemoteClaude', 'approvals');
  const installer = createInstaller({ dir, home, node: process.execPath });
  const approvals = createApprovals({ log: () => {}, dir });
  const transcript = path.join(home, 'test.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'abc', originator: 'Codex Desktop' } }) + '\n');
  const input = { session_id: 'abc', transcript_path: transcript, cwd: home, hook_event_name: 'PermissionRequest',
    tool_name: 'Bash', tool_input: { command: 'echo hello', description: '确认执行？' } };
  t.after(() => {
    approvals.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, file, dir, installer, approvals, input };
}

test('安装可重复，移除只删除自己的两项，保留原配置和备份，不写信任记录', (t) => {
  const { file, installer, home } = fixture(t);
  const original = { description: 'test', hooks: { PreToolUse: [{ matcher: 'test', hooks: [{ type: 'command', command: 'test' }] }], Stop: [{}] } };
  fs.writeFileSync(file, JSON.stringify(original));
  assert.equal(installer.state().installed, false);
  assert.equal(installer.set(true).current, true);
  assert.equal(installer.set(true).current, true);
  const result = JSON.parse(fs.readFileSync(file));
  assert.equal(result.hooks.PreToolUse.length, 2);
  assert.equal(result.hooks.PermissionRequest.length, 1);
  assert.equal(installer.set(false).installed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), original);
  assert.ok(fs.readdirSync(home).some((name) => name.endsWith('.bak')));
  assert.equal(fs.existsSync(path.join(home, 'config.toml')), false);
});

test('hooks 文件损坏时不覆盖', (t) => {
  const { file, installer } = fixture(t);
  for (const bad of ['[', '[]', '{"hooks":false}', '{"hooks":{"PreToolUse":{}}}']) {
    fs.writeFileSync(file, bad);
    assert.throws(() => installer.set(true));
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
});

test('不会在手机上批准缺参数或过长的请求，不转发密码、同名问题或其他工具', (t) => {
  const { input } = fixture(t);
  assert.equal(makeRequest({ ...input, tool_input: {} }, 'id'), null);
  assert.equal(makeRequest({ ...input, tool_input: { command: 'a'.repeat(8000) } }, 'id'), null);
  const ask = { ...input, hook_event_name: 'PreToolUse', tool_name: 'request_user_input' };
  for (const questions of [[{ question: '密钥', isSecret: true }], [{ title: 'A' }, { title: 'A' }], [{ title: '__proto__' }], []]) {
    assert.equal(makeRequest({ ...ask, tool_input: { questions } }, 'id'), null);
  }
  assert.equal(makeRequest({ ...ask, tool_name: 'Bash', tool_input: { questions: [{ title: 'A' }] } }, 'id'), null);
  assert.deepEqual(decision(makeRequest(input, 'id'), { choice: 'allow' }), {});
});

test('关闭、超时、非桌面会话、掉线、被控端退出时都交还 Codex，不留挂单', async (t) => {
  const { dir, input, approvals } = fixture(t);
  approvals.start();
  assert.deepEqual(await run(input, dir, 10), {});
  approvals.setCodex(true);
  assert.deepEqual(await run({ ...input, session_id: 'CLI' }, dir, 10), {});
  assert.deepEqual(await run(input, dir, 0), {});
  const reply = run(input, dir, 3000);
  approvals.refresh();
  assert.equal(approvals.list.length, 1);
  const id = approvals.list[0].id;
  approvals.setCodex(false);
  assert.equal(approvals.list.length, 0);
  assert.equal(approvals.answer(id, { choice: 'allow' }).code, 'gone');
  assert.deepEqual(await reply, {});
  approvals.stop();
  assert.deepEqual(await run(input, dir, 10), {});
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('使用安装后的命令和真实文件交接，验证允许、拒绝、手机多问多答和只接受第一份回答', { timeout: 20000 }, async (t) => {
  const { file, installer, input, approvals } = fixture(t);
  installer.set(true);
  const { hooks } = JSON.parse(fs.readFileSync(file));
  approvals.setCodex(true);
  approvals.start();
  async function reply(data, ans) {
    const command = hooks[data.hook_event_name][0].hooks[0].command;
    const child = spawn(command, { shell: true, windowsHide: true, stdio: 'pipe' });
    let out = '', err = '';
    child.stdout.on('data', (s) => { out += s; });
    child.stderr.on('data', (s) => { err += s; });
    const finished = new Promise((resolve) => child.once('close', resolve));
    child.stdin.end(JSON.stringify(data));
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      await sleep(40);
      approvals.refresh();
      if (approvals.list.length) break;
    }
    const item = approvals.list[0];
    assert.ok(item, '钩子没有写请求 ' + err);
    assert.match(item.title, /^Codex · /);
    assert.equal(item.provider, 'codex');
    assert.equal(item.agent, '');
    assert.deepEqual(approvals.pending(), [], '不加入 Claude 等待提醒');
    if (item.kind === 'permission') assert.match(item.params[0].value, /echo hello/);
    else {
      assert.equal(item.questions[0].options[0].label, 'A');
      assert.equal(approvals.answer(item.id, { choice: 'allow', answers: {} }).code, 'bad');
    }
    assert.deepEqual(approvals.answer(item.id, ans), { ok: true });
    assert.deepEqual(approvals.answer(item.id, ans), { ok: false, code: 'gone' });
    assert.equal(await finished, 0, err);
    return JSON.parse(out).hookSpecificOutput;
  }
  assert.deepEqual(await reply(input, { choice: 'allow' }), { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } });
  assert.deepEqual((await reply(input, { choice: 'deny', text: '稍后' })).decision, { behavior: 'deny', message: '稍后' });
  const ask = { ...input, hook_event_name: 'PreToolUse', tool_name: 'request_user_input_async',
    tool_input: { questions: [{ title: '选哪个', options: ['A', 'B'] }, { question: '备注', header: '输入', options: [] }] } };
  const r = await reply(ask, { choice: 'allow', answers: { '选哪个': 'A', '备注': '保留分支' } });
  assert.equal(r.hookEventName, 'PreToolUse');
  assert.equal(r.permissionDecision, 'deny');
  assert.match(r.additionalContext, /保留分支/);
  assert.equal(await reply(ask, { choice: 'deny' }), undefined);
});
