'use strict';
/**
 * 试插件用的假 AgentGroup Hub（harness.js 和 desktop-trial.js 用，不进安装包）：同一个端口上
 *   - POST /mcp：最小的 MCP（Streamable HTTP，只回 JSON）：create_group、join_group、leave_group、read_inbox
 *   - POST /agent/wait：挂着，直到运行目录的 cmd/ 里出现 wake-<群 ID>（这个群里来了一条找你的消息，回 wakes）、gone-<群 ID>（回 gone）、
 *     hub401（回 401）。和真的 Hub 一样记着来过的消息：请求里的 after_id 比它小的立即返回
 * 每个请求记进 hub.log（认证头只记有没有、对不对，不记内容）。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

module.exports = function startHub(RUN, log, expectedAuth) {
  const waits = [];
  const groups = { 'g-test01': '测试群一' };
  let latest = 200;
  /** 像真的 Hub 一样记着找这个 Agent 的消息：群 ID → { latest_id, count }；after_id 比 latest_id 小的等待立即返回 */
  const unread = {};
  const wakesFor = (body) =>
    (Array.isArray(body.groups) ? body.groups : [])
      .filter((g) => unread[g.group_id] && unread[g.group_id].latest_id > Number(g.after_id || 0))
      .map((g) => ({ group_id: g.group_id, name: groups[g.group_id] || g.group_id, count: unread[g.group_id].count, latest_id: unread[g.group_id].latest_id, from: ['owner'] }));
  const tool = (name, args) => {
    if (name === 'create_group') return { group: { group_id: 'g-new0001', name: args.name || '新群' }, invite: 'inv-xyz' };
    if (name === 'join_group') return groups[args.group_id] ? { group: { group_id: args.group_id, name: groups[args.group_id] } } : { error: { code: 'not_found', message: '群不存在' } };
    if (name === 'leave_group') return { ok: true };
    if (name === 'read_inbox') return { messages: [{ id: latest, from: 'owner', text: '@test 请看一下' }] };
    return { error: { code: 'unknown_tool', message: name } };
  };
  const TOOLS = ['create_group', 'join_group', 'leave_group', 'read_inbox'].map((name) => ({
    name,
    description: `fake ${name}`,
    inputSchema: { type: 'object', properties: { group_id: { type: 'string' }, name: { type: 'string' } } },
  }));
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {}
      const authOk = req.headers.authorization === expectedAuth;
      const url = req.url.split('?')[0];
      if (url === '/mcp') {
        if (req.method !== 'POST') {
          res.writeHead(405);
          return res.end();
        }
        log('hub.log', `MCP ${body.method}${body.params && body.params.name ? ' ' + body.params.name + ' ' + JSON.stringify(body.params.arguments) : ''} auth=${authOk}`);
        if (body.id === undefined) {
          res.writeHead(202);
          return res.end();
        }
        let result;
        if (body.method === 'initialize') result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-agentgroup', version: '0.0.1' } };
        else if (body.method === 'tools/list') result = { tools: TOOLS };
        else if (body.method === 'tools/call') result = { content: [{ type: 'text', text: JSON.stringify(tool(body.params.name, body.params.arguments || {})) }] };
        else result = {};
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fake-session' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      }
      if (url === '/agent/wait' && req.method === 'POST') {
        log('hub.log', `WAIT auth=${authOk} body=${JSON.stringify(body)}`);
        const entry = { res, body, closed: false };
        res.on('close', () => {
          if (!entry.done) log('hub.log', 'WAIT 连接被客户端断开');
          entry.closed = true;
        });
        const ready = wakesFor(body);
        if (ready.length) {
          entry.done = true;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ timed_out: false, wakes: ready, gone: [] }));
          log('hub.log', `WAIT 立即回应（有未读）${JSON.stringify(ready)}`);
          return;
        }
        waits.push(entry);
        setTimeout(() => {
          if (!entry.done && !entry.closed) {
            entry.done = true;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ timed_out: true, wakes: [], gone: [] }));
            log('hub.log', 'WAIT 超时回应');
          }
        }, Math.min(55, body.timeout_seconds || 50) * 1000);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  setInterval(() => {
    const dir = path.join(RUN, 'cmd');
    for (const f of fs.readdirSync(dir)) {
      if (!/^(wake-|gone-|hub401)/.test(f)) continue;
      fs.unlinkSync(path.join(dir, f));
      if (f.startsWith('wake-')) {
        const gid = f.slice(5);
        unread[gid] = { latest_id: ++latest, count: (unread[gid] ? unread[gid].count : 0) + 1 };
      }
      const live = waits.filter((w) => !w.done && !w.closed);
      log('hub.log', `命令 ${f}：现在挂着 ${live.length} 个等待`);
      for (const w of live) {
        w.done = true;
        if (f === 'hub401') {
          w.res.writeHead(401, { 'content-type': 'application/json' });
          w.res.end('{"error":"unauthorized"}');
          continue;
        }
        const id = f.replace(/^(wake|gone)-/, '');
        let reply;
        if (f.startsWith('wake-')) {
          const wakes = wakesFor(w.body);
          if (!wakes.length) {
            w.done = false; // 这个等待没问这个群：接着挂着
            continue;
          }
          reply = { timed_out: false, wakes, gone: [] };
        } else reply = { timed_out: false, wakes: [], gone: [id] };
        w.res.writeHead(200, { 'content-type': 'application/json' });
        w.res.end(JSON.stringify(reply));
        log('hub.log', `WAIT 回应 ${JSON.stringify(reply)}`);
      }
    }
  }, 300);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
};
