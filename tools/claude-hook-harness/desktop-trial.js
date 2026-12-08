'use strict';
/**
 * 在 Claude 桌面端里试 AgentGroup 的待命和叫醒（docs/13-agentgroup-wake.md 第 6.3 节），不动已装的插件、不动 ~/.claude.json。
 *
 *   node desktop-trial.js [试用目录] [--wake-after 分钟]
 *     搭好试用目录、起假 Hub，一直开着（Ctrl+C 结束）。试用目录默认 %TEMP%\rc-agentgroup-trial。
 *     - <试用目录>\project\.claude\settings.local.json：只对在这个文件夹里开的会话生效。加一个 Stop 钩子，直接运行仓库里的
 *       agentgroup-wait.js（async + asyncRewake，7 天），和一个运行 agentgroup-end.js 的 SessionEnd 钩子；env 把 AgentGroup 的配置和状态指到试用目录（RC_AGENTGROUP_CONFIG、RC_AGENTGROUP_DIR）
 *     - <试用目录>\claude.json：mcpServers.agentgroup 指向假 Hub（只给钩子读，Claude Code 不读它）
 *     第一次收到等待请求以后过 --wake-after 分钟（默认 15）自动 @ 一次；会话被叫醒、这一轮结束后，新起的等待进程会带着更新过的
 *     after_id 再来等，看到它就说明叫醒成功了，结果写进 <试用目录>\result.txt。想马上叫醒：在 <试用目录>\cmd 里建一个空文件 wake-g-test01。
 *
 *   node desktop-trial.js join
 *     在试用会话里让 Claude 运行：把"这个会话负责群 g-test01"写进试用目录的状态（会话编号取环境变量 CLAUDE_CODE_SESSION_ID，
 *     试用目录取 settings.local.json 给的 RC_AGENTGROUP_DIR）。代替真的 join_group（试用会话里没有 agentgroup 的 MCP 工具）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const GROUP = 'g-test01';
const REPO = path.resolve(__dirname, '..', '..');
const WAIT_SCRIPT = path.join(REPO, 'claude-plugin', 'remoteclaude', 'scripts', 'agentgroup-wait.js');
const END_SCRIPT = path.join(REPO, 'claude-plugin', 'remoteclaude', 'scripts', 'agentgroup-end.js');
/** 钩子命令由 shell 运行（Windows 上可能是 Git Bash），路径用正斜杠，免得反斜杠被当成转义 */
const slashed = (p) => p.split(path.sep).join('/');

function join() {
  const dir = process.env.RC_AGENTGROUP_DIR;
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  if (!dir || !session) {
    console.log('没有 RC_AGENTGROUP_DIR 或 CLAUDE_CODE_SESSION_ID：要在试用目录 project 文件夹里开的 Claude 会话中运行');
    process.exit(1);
  }
  const file = path.join(dir, 'sessions', `${session}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ session_id: session, groups: { [GROUP]: { name: '测试群一', after_id: 0 } }, updated_at: new Date().toISOString() }));
  console.log(`已记下：会话 ${session} 负责群 ${GROUP}。这一轮结束后，钩子开始替这个会话待命。`);
}

async function trial(dir, wakeAfterMin) {
  const project = path.join(dir, 'project');
  const state = path.join(dir, 'agentgroup');
  const config = path.join(dir, 'claude.json');
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'cmd'), { recursive: true });
  const t0 = Date.now();
  const log = (name, line) => {
    const text = `${new Date().toISOString()} +${Math.round((Date.now() - t0) / 1000)}s ${line}\n`;
    fs.appendFileSync(path.join(dir, name), text);
    if (name !== 'hub.log' || /WAIT|命令/.test(line)) process.stdout.write(`[${name}] ${text}`);
  };
  const port = await require('./fakehub')(dir, log, 'Bearer trial-token');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { agentgroup: { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: 'Bearer trial-token' } } } }, null, 2));
  const settings = {
    env: { RC_AGENTGROUP_CONFIG: config, RC_AGENTGROUP_DIR: state },
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: `node "${slashed(WAIT_SCRIPT)}"`, timeout: 604800, async: true, asyncRewake: true }] }],
      SessionEnd: [{ hooks: [{ type: 'command', command: `node "${slashed(END_SCRIPT)}"`, timeout: 5 }] }],
    },
  };
  fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify(settings, null, 2));
  console.log(`试用目录：${dir}
假 Hub：http://127.0.0.1:${port}（开着这个窗口别关）

接下来：
1. 在 Claude 桌面端新建一个会话，文件夹选 ${project}
2. 在这个会话里发：请运行 node "${slashed(__filename)}" join ，然后结束这一轮
3. 这一轮结束后，这里会出现一行 WAIT（钩子开始待命了）。然后切到别的会话照常用，或者让电脑空着。
4. 第一行 WAIT 之后 ${wakeAfterMin} 分钟，这里自动 @ 一次。试用会话被叫醒后会回一段话（它没有 read_inbox 工具，说找不到也正常），
   这一轮结束时又会出现一行带 after_id 的 WAIT，结果写进 ${path.join(dir, 'result.txt')}。
不想等就在 ${path.join(dir, 'cmd')} 里建一个空文件 wake-${GROUP}。试完关掉试用会话，Ctrl+C 结束这里，删掉试用目录。
`);
  let firstWait = 0;
  let wokeAt = 0;
  let woken = false;
  const hubLog = path.join(dir, 'hub.log');
  setInterval(() => {
    let text = '';
    try {
      text = fs.readFileSync(hubLog, 'utf8');
    } catch {
      return;
    }
    const waits = text.split('\n').filter((l) => /WAIT auth=/.test(l));
    if (!firstWait && waits.length) {
      firstWait = Date.now();
      log('result.txt', `第一次收到等待请求，${wakeAfterMin} 分钟后自动 @`);
    }
    if (firstWait && !wokeAt && Date.now() - firstWait >= wakeAfterMin * 60000) {
      wokeAt = Date.now();
      fs.writeFileSync(path.join(dir, 'cmd', `wake-${GROUP}`), '');
      log('result.txt', `已经自动 @：从第一次等待算起 ${Math.round((wokeAt - firstWait) / 1000)} 秒`);
    }
    if (!wokeAt && /命令 wake-/.test(text)) wokeAt = Date.now();
    if (wokeAt && !woken && waits.some((l) => /"after_id":[1-9]/.test(l))) {
      woken = true;
      log('result.txt', '成功：会话被叫醒、这一轮结束后，新的等待进程带着更新过的 after_id 来等了');
    }
  }, 1000);
}

if (process.argv[2] === 'join') join();
else {
  const args = process.argv.slice(2);
  const at = args.indexOf('--wake-after');
  const wakeAfter = at >= 0 ? Number(args.splice(at, 2)[1]) : 15;
  trial(path.resolve(args[0] || path.join(os.tmpdir(), 'rc-agentgroup-trial')), wakeAfter > 0 ? wakeAfter : 15);
}
