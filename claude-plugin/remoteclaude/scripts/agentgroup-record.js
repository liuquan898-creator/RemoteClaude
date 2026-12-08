'use strict';
/**
 * Claude Code PostToolUse 钩子（mcp__agentgroup__create_group / join_group / leave_group）：记下这个会话负责哪些群
 * （说明见仓库 docs/13-agentgroup-wake.md）。建群、入群成功时把群加进 sessions/<会话>.json（after_id 从 0 起；
 * 已经记着的群只更新群名，after_id 不动），退群成功时移除。工具返回的是错误时不动。群 ID 按 Hub 的规则规范化
 * （去掉首尾空白和开头的 #、转小写）后再记、再比较。会话文件的读改写在互斥锁里做（等待进程同时可能在写 after_id）。
 * 没有 mcpServers.agentgroup 配置时什么都不做。不输出任何东西，出任何错都退出码 0。
 */
const lib = require('./lib');
const ag = require('./agentgroup');

/** 工具返回里的 JSON：Claude Code 给 MCP 工具的结果可能是字符串、内容块数组或带 content 的对象 */
function resultOf(response) {
  let r = response;
  if (lib.isObj(r) && Array.isArray(r.content)) {
    if (r.isError === true) return { error: { code: 'tool_error', message: lib.textOf(r.content) } };
    r = r.content;
  }
  if (Array.isArray(r)) r = lib.textOf(r);
  if (typeof r === 'string') {
    try {
      r = JSON.parse(r.trim());
    } catch {
      return null;
    }
  }
  return lib.isObj(r) ? r : null;
}

/** 返回做了什么（测试和日志用）：'added'、'removed'，或空串 */
function record(payload) {
  const tool = String(payload.tool_name || '');
  if (tool !== ag.TOOLS.create && tool !== ag.TOOLS.join && tool !== ag.TOOLS.leave) return '';
  const session = String(payload.session_id || '');
  if (!lib.safeId(session) || !ag.readConfig()) return '';
  const result = resultOf(payload.tool_response);
  if (!result || result.error) return '';
  if (tool === ag.TOOLS.leave) {
    const id = ag.normalizeGroupId(lib.asObj(payload.tool_input).group_id);
    if (result.ok !== true || !ag.validGroupId(id)) return '';
    let had = false;
    ag.updateGroups(session, (groups) => {
      had = id in groups;
      delete groups[id];
    });
    return had ? 'removed' : '';
  }
  const group = lib.asObj(result.group);
  const id = ag.normalizeGroupId(group.group_id);
  if (!ag.validGroupId(id)) return '';
  const name = typeof group.name === 'string' ? group.name : '';
  ag.updateGroups(session, (groups) => {
    groups[id] = { name: name || (groups[id] && groups[id].name) || '', after_id: groups[id] ? groups[id].after_id : 0 };
  });
  return 'added';
}

if (require.main === module) {
  try {
    const done = record(lib.readPayload());
    if (done) lib.log(`AgentGroup：会话负责的群${done === 'added' ? '记下了一个' : '移除了一个'}`);
  } catch (err) {
    lib.log(`AgentGroup 记录群的钩子出错: ${err && err.message}`);
  }
  process.exit(0);
}

module.exports = { record, resultOf };
