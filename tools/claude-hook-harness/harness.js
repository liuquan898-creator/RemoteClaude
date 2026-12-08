'use strict';
/**
 * 在本机用真的 Claude Code 试插件的钩子（说明见 docs/13-agentgroup-wake.md 第 6 节）。不进安装包。
 * 起一个假的 Anthropic API，再用 claude.exe 以流式输入输出（-p --input-format/--output-format stream-json，桌面端驱动 Claude Code
 * 也是这样）开一个会话，用 --plugin-dir 加载要试的插件目录。配置目录隔离（CLAUDE_CONFIG_DIR 指到运行目录里），
 * 用的是假的 API 密钥，不用登录、不花账号的额度，也不碰用户的 ~/.claude、~/.claude.json 和已装的插件。
 *
 * 用法：CLAUDE_EXE=<claude.exe 的路径> node harness.js <运行目录> <插件目录> [claude 的额外参数...]
 *   - CLAUDE_EXE：桌面端自带的在 <数据目录>\claude-code\<版本>\<哈希>\claude.exe（桌面端会话里环境变量 CLAUDE_CODE_EXECPATH 就是它）
 *   - FAKE_HUB=1：同时起假的 AgentGroup Hub（fakehub.js），并在隔离的配置目录里写 .claude.json 的 mcpServers.agentgroup 指向它
 *   - HARNESS_ENV='{"名字":"值"}'：再给 Claude Code（和它起的钩子）加环境变量；HARNESS_CWD：会话的工作目录（默认运行目录里的 work）
 * 运行目录里：api.log（假 API 收到的每次请求）、events.log（Claude Code 输出的摘要）、out.jsonl（原样输出）、hub.log（假 Hub）、
 *   config/（隔离的配置目录，会话记录在 config/projects 下）、cmd/（往里放文件发命令：send-*.txt 发一条用户消息，stop 关掉输入；
 *   wake-<群 ID>、gone-<群 ID>、hub401 让假 Hub 回应挂着的等待）
 * 假 API 的回答：最后一条用户输入里有 CALL:<工具名>:<JSON> 就调这个工具；否则回一句 "OK #n"，这一轮结束。有 SLOW:<秒> 时晚这么久才回。
 * 去掉了本会话的 CLAUDE*、ANTHROPIC* 环境变量，免得测试会话被当成桌面端的会话。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const RUN = path.resolve(process.argv[2]);
const PLUGIN = path.resolve(process.argv[3]);
const EXTRA = process.argv.slice(4);
const EXE = process.env.CLAUDE_EXE;
fs.mkdirSync(path.join(RUN, 'cmd'), { recursive: true });
fs.mkdirSync(path.join(RUN, 'config'), { recursive: true });
fs.mkdirSync(path.join(RUN, 'work'), { recursive: true });
const t0 = Date.now();
const stamp = () => `${new Date().toISOString()} +${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (name, line) => fs.appendFileSync(path.join(RUN, name), `${stamp()} ${line}\n`);

let n = 0;
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? `[tool_result ${b.tool_use_id}] ${textOf(b.content)}` : `[${b.type}${b.name ? ' ' + b.name : ''}]`))
    .join(' | ');
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

function reply(body, res) {
  const id = `msg_fake_${++n}`;
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const last = msgs[msgs.length - 1] || {};
  const lastText = textOf(last.content);
  log('api.log', `#${n} model=${body.model} stream=${!!body.stream} msgs=${msgs.length} tools=${(body.tools || []).length} last(${last.role}): ${lastText.replace(/\s+/g, ' ').slice(0, 1500)}`);
  // 最后一条是用户的文字（不是工具结果）才按指令调工具
  const m = last.role === 'user' && !/\[tool_result/.test(lastText) ? /CALL:([A-Za-z0-9_]+):(\{.*?\})(?:\s|$)/.exec(lastText) : null;
  const usage = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const start = { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } };
  let blocks;
  let stop;
  if (m) {
    blocks = [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_fake_${n}`, name: m[1], input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: m[2] } },
      { type: 'content_block_stop', index: 0 },
    ];
    stop = 'tool_use';
  } else {
    blocks = [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `OK #${n}` } },
      { type: 'content_block_stop', index: 0 },
    ];
    stop = 'end_turn';
  }
  if (body.stream) {
    sse(res, [start, ...blocks, { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' }]);
  } else {
    const content = m ? [{ type: 'tool_use', id: `toolu_fake_${n}`, name: m[1], input: JSON.parse(m[2]) }] : [{ type: 'text', text: `OK #${n}` }];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...start.message, content, stop_reason: stop, usage: { ...usage, output_tokens: 5 } }));
  }
}

/** 最后一条用户文字里有 SLOW:<秒> 时，假 API 晚这么久才回（模拟这一轮还在忙） */
function slowOf(body) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const last = msgs[msgs.length - 1] || {};
  const m = last.role === 'user' ? /SLOW:(\d+)/.exec(textOf(last.content)) : null;
  return m ? Number(m[1]) * 1000 : 0;
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}
    const url = req.url.split('?')[0];
    if (req.method === 'POST' && url === '/v1/messages') return setTimeout(() => reply(body, res), slowOf(body));
    if (url === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"input_tokens":10}');
    }
    log('api.log', `其他请求 ${req.method} ${req.url}`);
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"type":"error","error":{"type":"not_found_error","message":"fake"}}');
  });
});

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  if (process.env.FAKE_HUB) {
    const hubPort = await require('./fakehub')(RUN, log, 'Bearer fake-agent-token');
    fs.writeFileSync(path.join(RUN, 'config', '.claude.json'), JSON.stringify({ mcpServers: { agentgroup: { type: 'http', url: 'http://127.0.0.1:' + hubPort + '/mcp', headers: { Authorization: 'Bearer fake-agent-token' } } } }));
    log('harness.log', '假 Hub 端口 ' + hubPort);
  }
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE|^CLAUDECODE$|^ANTHROPIC/.test(k)) env[k] = v;
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: path.join(RUN, 'config'),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_API_KEY: 'sk-ant-fake-local-test',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    PROBE_DIR: RUN,
    RC_APPROVALS_DIR: path.join(RUN, 'approvals'),
    ...JSON.parse(process.env.HARNESS_ENV || '{}'),
  });
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', 'claude-haiku-4-5', '--plugin-dir', PLUGIN, '--permission-mode', 'bypassPermissions', ...EXTRA,
  ];
  log('harness.log', `假 API 端口 ${port}；启动 ${EXE} ${args.join(' ')}`);
  const child = spawn(EXE, args, { cwd: process.env.HARNESS_CWD || path.join(RUN, 'work'), env, stdio: ['pipe', 'pipe', 'pipe'] });
  log('harness.log', `claude 进程 ${child.pid}`);
  fs.writeFileSync(path.join(RUN, 'claude.pid'), String(child.pid));
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) {
      if (!l.trim()) continue;
      fs.appendFileSync(path.join(RUN, 'out.jsonl'), l + '\n');
      try {
        const e = JSON.parse(l);
        const brief =
          e.type === 'assistant' ? `assistant: ${textOf(e.message && e.message.content).slice(0, 200)}` :
          e.type === 'user' ? `user: ${textOf(e.message && e.message.content).replace(/\s+/g, ' ').slice(0, 400)}` :
          e.type === 'result' ? `result: ${e.subtype} ${String(e.result || '').slice(0, 100)}` :
          e.type === 'system' ? `system/${e.subtype}${e.hook_name ? ' ' + e.hook_name : ''}${e.exit_code !== undefined ? ' exit=' + e.exit_code : ''}${e.outcome ? ' ' + e.outcome : ''}` :
          e.type;
        log('events.log', brief);
      } catch {
        log('events.log', `(非 JSON) ${l.slice(0, 200)}`);
      }
    }
  });
  child.stderr.on('data', (d) => log('claude-stderr.log', d.toString('utf8').trim()));
  child.on('exit', (code, sig) => {
    log('harness.log', `claude 退出 code=${code} sig=${sig}`);
    server.close();
    process.exit(0);
  });
  const send = (text) => {
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
    log('harness.log', `发出用户消息: ${text.slice(0, 200)}`);
  };
  setInterval(() => {
    for (const f of fs.readdirSync(path.join(RUN, 'cmd')).sort()) {
      if (f !== 'stop' && !f.startsWith('send')) continue; // wake-、gone-、hub401 归假 Hub
      const p = path.join(RUN, 'cmd', f);
      const text = fs.readFileSync(p, 'utf8');
      fs.unlinkSync(p);
      if (f === 'stop') {
        log('harness.log', '收到 stop，关闭 stdin');
        child.stdin.end();
      } else if (f.startsWith('send')) send(text);
    }
  }, 300);
});
