'use strict';
/**
 * 正在运行的 Claude 实际用的是哪些目录（说明见 docs/09-approvals.md 第 8 节）：
 *   configDirs  Claude Code 的配置目录（装插件、会话登记 sessions\<进程号>.json 都在里面），默认是 ~\.claude
 *   dataDirs    Claude 桌面端的数据目录（会话记录、日志、自带的命令行），默认是 %APPDATA%\Claude
 *
 * 一般电脑上就是默认的那两个。用多账号启动器打开的 Claude 不是：启动器给每个账号单独的目录，配置目录经环境变量
 * CLAUDE_CONFIG_DIR（或者换掉 USERPROFILE）、数据目录经启动参数 --user-data-dir 告诉 Claude。被控端按默认位置装插件、找日志，
 * 窗口里显示"已装好"，Claude 却从来不加载，审批一条都推不出来（2026-12-15 一台打包机上碰到）。
 * 所以从正在运行的 Claude 进程里看它用的是哪个。Claude 没在运行时两个都是空的，调用方自己用默认位置。
 *
 * 数据目录不看环境变量 CLAUDE_USER_DATA_DIR：正式版的 Claude 启动时就把它删掉，不认（19.24975 的代码）。
 *
 * 只有 Windows 上要这样做；macOS 版从启动参数里看数据目录（platform/darwin/claude.js）。
 * 这个文件不调系统接口，进程由调用方列（claudeprocs.js），测试里直接 require。
 */
const fs = require('fs');
const path = require('path');
const { userDataDirOf } = require('./platform/darwin/claude');

/** 结果留这么久：确认框提醒每秒都要用，列一遍进程要十几毫秒 */
const CACHE_MS = 30000;

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Claude 桌面端自带的命令行在 <数据目录>\claude-code\<版本>\<哈希>\claude.exe，从它往上找数据目录；不是自带的返回空串 */
function dataDirOfCli(exe) {
  const m = /^(.+)[\\/]claude-code[\\/][^\\/]+[\\/][^\\/]+[\\/]claude\.exe$/i.exec(exe);
  return m ? m[1] : '';
}

/**
 * @param {{ exe: string, args: string, env: Record<string, string> }[]} procs 正在运行的 claude.exe（桌面端和命令行都是这个名字）
 * @param {(dir: string) => boolean} isDir
 * @returns {{ configDirs: string[], dataDirs: string[] }} 存在的目录，按进程的先后，不重复
 */
function homesFrom(procs, isDir = isDirectory) {
  const add = (map, dir) => {
    if (!dir || !path.win32.isAbsolute(dir)) return;
    const d = path.win32.normalize(dir).replace(/(?<=[^:])\\$/, '');
    if (!map.has(d.toLowerCase()) && isDir(d)) map.set(d.toLowerCase(), d);
  };
  const config = new Map();
  const data = new Map();
  for (const p of procs) {
    add(data, userDataDirOf(p.args));
    // 桌面端的辅助进程（界面、显卡……）环境变量是裁剪过的，只看它的参数
    if (/\s--type=/.test(p.args)) continue;
    add(data, dataDirOfCli(p.exe));
    add(config, p.env.CLAUDE_CONFIG_DIR || (p.env.USERPROFILE && path.win32.join(p.env.USERPROFILE, '.claude')));
  }
  return { configDirs: [...config.values()], dataDirs: [...data.values()] };
}

/**
 * @param {object} o
 * @param {() => { exe: string, args: string, env: object }[]} o.list 列出正在运行的 claude.exe
 * @param {(dir: string) => boolean} [o.isDir]
 * @param {() => number} [o.now]
 * @param {(msg: string) => void} [o.log]
 */
function createClaudeHomes({ list, isDir = isDirectory, now = Date.now, log = () => {} }) {
  let at = -Infinity;
  let cached = { configDirs: [], dataDirs: [] };
  let failed = false;
  return {
    current() {
      if (now() - at < CACHE_MS) return cached;
      at = now();
      try {
        cached = homesFrom(list(), isDir);
        failed = false;
      } catch (err) {
        if (!failed) log(`看不出正在运行的 Claude 用的是哪些目录，按默认位置找：${err.message}`);
        failed = true;
        cached = { configDirs: [], dataDirs: [] };
      }
      return cached;
    },
  };
}

module.exports = { homesFrom, createClaudeHomes, CACHE_MS };
