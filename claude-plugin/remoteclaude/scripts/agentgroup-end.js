'use strict';
/**
 * Claude Code SessionEnd 钩子：会话结束、被清空（/clear）、切到别的会话时，让为这个会话待命的进程（agentgroup-wait.js）退出
 * （说明见仓库 docs/13-agentgroup-wake.md）。做法是删掉 sessions/<会话>.lock：等待进程每秒看一次，发现锁没了就退出，
 * 不会把叫醒文字送进清空后的新会话，也不拖慢 Claude Code 退出。会话文件（负责哪些群）留着，恢复这个会话后还能接着待命。
 * Claude Code 只给 SessionEnd 钩子很短的时间（默认 1.5 秒），这里只删一个文件；没有锁文件时什么都不做。
 * 不输出任何东西，出任何错都退出码 0。
 */
const fs = require('fs');
const lib = require('./lib');
const ag = require('./agentgroup');

function main() {
  const payload = lib.readPayload();
  const session = String(payload.session_id || '');
  if (!lib.safeId(session) || !fs.existsSync(ag.lockFile(session))) return;
  if (ag.releaseSession(session)) lib.log(`AgentGroup：会话结束（${String(payload.reason || '').slice(0, 40)}），不再为它待命`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    lib.log(`AgentGroup 会话结束钩子出错: ${err && err.message}`);
  }
  process.exit(0);
}
