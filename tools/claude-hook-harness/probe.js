'use strict';
/**
 * 实测钩子机制用的探针钩子（不进安装包，docs/13-agentgroup-wake.md 第 5 节）。node probe.js <标签> <模式>，运行目录取环境变量 PROBE_DIR
 *   wait：一直活着，每 10 秒在 probe-<标签>.log 记一行心跳；运行目录里出现 trigger-<标签> 时按内容 wake（stderr + 退出码 2）或 exit0
 *   wake-after:<毫秒>：每个会话只有第一次：过这么久后 stderr + 退出码 2（模拟 nextstep.js 叫醒）；以后立即退出 0
 *   block-once：同步钩子，每个会话只有第一次 stderr + 退出码 2（模拟 stalebox.js 拦下结束）
 *   payload：把整个钩子输入记下来（看 SessionStart、SessionEnd 给了什么）
 *   dump：把钩子输入里的 tool_name、tool_response、tool_input 记下来（看 PostToolUse 给的工具返回是什么样子）
 * 用法见 docs/13-agentgroup-wake.md：拷一份插件目录，把这个文件放进 scripts/，在 hooks.json 里加上要试的探针，用 harness.js 跑。
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const [label, mode] = process.argv.slice(2);
const RUN = process.env.PROBE_DIR;
const t0 = Date.now();
const logf = path.join(RUN, `probe-${label}.log`);
const log = (s) => fs.appendFileSync(logf, `${new Date().toISOString()} pid=${process.pid} +${Math.round((Date.now() - t0) / 1000)}s ${s}\n`);

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8');
} catch {}
let payload = {};
try {
  payload = JSON.parse(raw);
} catch {}
let parentName = '?';
try {
  parentName = execSync(`tasklist /FI "PID eq ${process.ppid}" /FO CSV /NH`, { encoding: 'utf8' }).split(',')[0].replace(/"/g, '');
} catch {}
log(`start mode=${mode} event=${payload.hook_event_name} session=${payload.session_id} ppid=${process.ppid}(${parentName}) stop_hook_active=${payload.stop_hook_active} keys=${Object.keys(payload).join(',')}`);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      log(`signal ${sig}`);
      process.exit(0);
    });
  } catch {}
}
process.on('exit', (code) => log(`exit code=${code}`));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const once = (name) => {
  const f = path.join(RUN, `once-${label}-${payload.session_id}-${name}`);
  if (fs.existsSync(f)) return false;
  fs.writeFileSync(f, '1');
  return true;
};
const wake = (text) => process.stderr.write(text, () => process.exit(2));

if (mode === 'block-once') {
  if (once('block')) {
    log('blocking');
    wake(`PROBE ${label}: 模拟 stalebox 拦下结束。请回一句话后结束。`);
  } else process.exit(0);
} else if (mode.startsWith('wake-after:')) {
  if (!once('wake')) process.exit(0);
  else {
    const ms = Number(mode.split(':')[1]);
    setTimeout(() => {
      log('waking');
      wake(`PROBE ${label}: 模拟 nextstep 叫醒（${ms} 毫秒后）。`);
    }, ms);
  }
} else if (mode === 'payload') {
  log('payload=' + JSON.stringify(payload));
  process.exit(0);
} else if (mode === 'dump') {
  log('tool_name=' + payload.tool_name + ' tool_response=' + JSON.stringify(payload.tool_response) + ' tool_input=' + JSON.stringify(payload.tool_input));
  process.exit(0);
} else {
  let beats = 0;
  setInterval(() => {
    const trig = path.join(RUN, `trigger-${label}`);
    if (fs.existsSync(trig)) {
      const what = fs.readFileSync(trig, 'utf8').trim();
      fs.unlinkSync(trig);
      log(`trigger ${what}`);
      if (what === 'wake') return wake(`PROBE ${label} 叫醒：已经等了 ${Math.round((Date.now() - t0) / 1000)} 秒。请回一句话。`);
      process.exit(0);
    }
    if (++beats % 10 === 0) log(`alive parentAlive=${alive(process.ppid)}`);
  }, 1000);
}
