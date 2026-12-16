'use strict';
/**
 * macOS 上 Claude 桌面端的东西放在哪（docs/12 第 3 节）。不调系统接口、不依赖 Electron，测试里直接 require。
 *
 *   - 数据目录（会话记录、环境、自带的 Claude Code 命令行）：~/Library/Application Support/Claude。
 *     Claude 用 --user-data-dir 启动的（多账号启动器常这么做）以命令行里的为准，所以也看正在运行的 Claude 的启动参数
 *   - 日志：~/Library/Logs/Claude/main.log（数据目录换了也还在这里）
 *   - 自带的命令行：<数据目录>/claude-code/<版本>/<哈希>/claude.app/Contents/MacOS/claude
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/** Claude 桌面端的 bundle id，Mac 上默认只认它的窗口 */
const BUNDLE_ID = 'com.anthropic.claudefordesktop';
/**
 * 配置里的 targets 整理成 Mac 上认的名字：Windows 的写法 claude.exe 换成 Claude 桌面端的 bundle id
 * （从 Windows 拷过来的配置照样能用），其余照写的用：bundle id（com.apple.TextEdit）或可执行文件名，不分大小写
 */
function normalizeTargets(list) {
  return [...new Set(list.map((t) => String(t).toLowerCase()).map((t) => (t === 'claude.exe' ? BUNDLE_ID : t)))];
}

/** 自带命令行在 <版本>/<哈希>/ 下面的相对位置 */
const CLI_IN_HASH = ['claude.app', 'Contents', 'MacOS', 'claude'];

/**
 * 从一行进程命令行里取出 --user-data-dir 的值。命令行是空格拼起来的，路径里可能有空格，
 * 所以取到下一个"空格 + 减号 + 字母"（下一个参数）为止
 */
function userDataDirOf(args) {
  const m = /--user-data-dir=(.+?)(?=\s+--?[A-Za-z]|$)/.exec(String(args || ''));
  return m ? m[1].trim().replace(/^"(.*)"$/, '$1') : '';
}

let psCache = { at: 0, dirs: [] };
/**
 * 正在运行的 Claude 桌面端用的 --user-data-dir（没带这个参数的用默认目录，这里不列）。
 * 要运行一次 ps，结果留 10 秒
 */
function runningDataDirs({ ps = defaultPs, now = Date.now(), isDir = isDirectory } = {}) {
  if (now - psCache.at < 10000) return psCache.dirs;
  const dirs = [];
  for (const line of ps().split('\n')) {
    // 只看 Claude 桌面端自己（命令行以它的可执行文件开头），别的进程的参数里碰巧有这串字不算
    // 辅助进程（Contents/Frameworks/Claude Helper.app/...）也带着这个参数，不算
    const l = line.trim();
    if (!/^\/.+?\.app\/Contents\/MacOS\/Claude(\s+-|$)/.test(l) || l.includes('/Contents/Frameworks/')) continue;
    const d = userDataDirOf(line);
    if (d && path.isAbsolute(d) && !dirs.includes(d) && isDir(d)) dirs.push(d);
  }
  psCache = { at: now, dirs };
  return dirs;
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function defaultPs() {
  try {
    return execFileSync('/bin/ps', ['-axww', '-o', 'args='], { encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024 });
  } catch {
    return '';
  }
}

/** 可能的数据目录（不管在不在）：正在运行的 Claude 用的，再加默认的 */
function dataDirs({ home = os.homedir(), running = runningDataDirs } = {}) {
  const out = [];
  for (const d of [...running(), path.join(home, 'Library', 'Application Support', 'Claude')]) {
    if (d && !out.includes(d)) out.push(d);
  }
  return out;
}

/**
 * 给 platform.claudeHomes() 用的。Mac 上不读别的进程的环境变量，配置目录只认默认的，Claude 开没开着都报它；
 * 数据目录由上面的 dataDirs 管，各处已经在用，这里不重复报
 */
function homes({ env = process.env, home = os.homedir() } = {}) {
  return { configDirs: [env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')], dataDirs: [] };
}

/** Claude 桌面端的日志目录 */
function logDirs({ home = os.homedir() } = {}) {
  return [path.join(home, 'Library', 'Logs', 'Claude')];
}

/** RemoteClaude 自己放东西的目录（审批目录、拷出来的插件） */
function supportDir({ home = os.homedir() } = {}) {
  return path.join(home, 'Library', 'Application Support', 'RemoteClaude');
}

/** Claude 桌面端放自带命令行的目录，每个数据目录一个 */
function cliRoots(opts) {
  return dataDirs(opts).map((d) => path.join(d, 'claude-code'));
}

/**
 * 从 Finder、Dock 或开机自启打开的程序拿不到终端里的 PATH（只有 /usr/bin:/bin:/usr/sbin:/sbin），
 * 用 nvm、Homebrew 装的 node、claude 都找不到。问一次用户的登录 shell 要 PATH；再加上几个常见的位置
 */
function extraBinDirs({ home = os.homedir() } = {}) {
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.volta', 'bin'),
    path.join(home, '.npm-global', 'bin'),
  ];
}

const PATH_MARK = '__RC_PATH__';
/** 运行登录 shell 打印 PATH 的命令（标记开头，免得 shell 的欢迎信息混进来） */
function loginShellCommand(env = process.env) {
  const shell = env.SHELL && path.isAbsolute(env.SHELL) ? env.SHELL : '/bin/zsh';
  return { file: shell, args: ['-ilc', `printf '%s%s\\n' '${PATH_MARK}' "$PATH"`] };
}

/** 从登录 shell 的输出里取出 PATH，没有就是空串 */
function parseLoginShellPath(stdout) {
  const line = String(stdout || '')
    .split('\n')
    .reverse()
    .find((l) => l.startsWith(PATH_MARK));
  return line ? line.slice(PATH_MARK.length).trim() : '';
}

module.exports = {
  BUNDLE_ID,
  normalizeTargets,
  CLI_IN_HASH,
  userDataDirOf,
  runningDataDirs,
  dataDirs,
  homes,
  logDirs,
  supportDir,
  cliRoots,
  extraBinDirs,
  loginShellCommand,
  parseLoginShellPath,
};
