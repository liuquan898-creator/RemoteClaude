'use strict';
/**
 * 手机审批插件自动装（docs/09 第 8 节）：被控端每次启动、以及开着的时候冒出新的配置目录时，检查一次
 * 正在运行的 Claude 用的那些配置目录（claudehomes.js），没装、有新版、文件不全就装（plugininstall.js）。
 *
 * 以前只在这台电脑第一次运行被控端时装一次，以后要人到窗口里点。打包机这类没人坐在前面的电脑就一直没装、或者停在旧版，
 * 手机收不到审批也没人知道。现在装不上（没有 Node.js、找不到 Claude Code、命令出错）会提醒到手机，写明是哪台电脑、什么原因。
 *
 *   - 还没见 Claude 开过时（比如刚开机）看默认的 ~\.claude（或者 CLAUDE_CONFIG_DIR），没装就装，装不上先不提醒：
 *     Claude 可能用着别的目录，它自带的命令行也要等它开着才找得到。开了以后马上重新查；
 *   - 开过又关了：不查也不提醒，等它再开；
 *   - 停用了的不动：多半是用户自己停的，也不提醒。不想要这个插件就停用它，卸掉的话下次启动又会装上；
 *   - 一个目录装好了（或不用装）这次运行就不再查；没装上的过半小时再试，原因没变不重复提醒，目录不用了（换了账号）就收回；
 *   - 几个目录共用拷出来的那一份插件，所以一个一个装，不同时装；
 *   - 临时目录里的配置目录不装：那是别的工具（比如 claude plugin eval）隔离用的，用完就删。
 *
 * 不依赖 Electron，测试里直接 require。
 */
const os = require('os');
const path = require('path');

/** 自动装的几种状态（plugininstall.js 的 status） */
const TODO = ['missing', 'outdated', 'damaged'];
/** 没装上的过这么久再试：用户可能按手机上的提醒装好了 Node.js */
const RETRY_MS = 30 * 60000;
const NOTICE_KEY = 'plugin-install';

const keyOf = (dir) => path.resolve(dir).toLowerCase();

/**
 * @param {object} o
 * @param {() => string[]} o.homes  正在运行的 Claude 用的配置目录，没在运行是空的
 * @param {(env: NodeJS.ProcessEnv) => { state: () => Promise<object>, install: () => Promise<object> }} o.createInstaller
 *   给一份环境变量，返回装到它的 CLAUDE_CONFIG_DIR（没有就是默认目录）的安装器
 * @param {(key: string, n: object) => void} o.notify  提醒手机（approvals.notify）
 * @param {(key: string) => void} o.clearNotice
 * @param {() => string} o.deviceName  这台电脑的名字
 * @param {NodeJS.ProcessEnv} [o.env]
 * @param {(ev: object) => void} [o.onProgress]  自动装开始、装完：{ phase: 'start' } / { phase: 'done', result }
 * @param {(msg: string) => void} [o.log]
 * @param {() => number} [o.now]
 */
function createPluginAuto({ homes, createInstaller, notify, clearNotice, deviceName, env = process.env, onProgress = () => {}, log = () => {}, now = Date.now }) {
  const defaultDir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const temp = keyOf(os.tmpdir()) + path.sep;
  /** 目录 -> { key, dir, configDir, installer } */
  const known = new Map();
  /** 目录 -> 什么时候再查 */
  const nextCheck = new Map();
  /** 目录 -> 没装上的原因 */
  const failures = new Map();
  /** 最近一次看到 Claude 开着时它用的目录，还没见它开过是 null */
  let seen = null;
  /** 已经提醒过手机的原因 */
  let told = '';
  let busy = false;
  let installing = false;

  function target(dir) {
    const key = keyOf(dir);
    if (!known.has(key)) {
      // 默认目录不设 CLAUDE_CONFIG_DIR：设了的话命令行会把 ~\.claude.json 也挪到那个目录里去读写
      const standard = key === keyOf(defaultDir);
      const installer = createInstaller(standard ? env : { ...env, CLAUDE_CONFIG_DIR: dir });
      known.set(key, { key, dir, configDir: standard ? '' : dir, installer });
    }
    return known.get(key);
  }

  /** 看一眼 Claude 现在用的是哪些目录，返回它开没开着 */
  function look() {
    const dirs = homes().filter((dir) => !keyOf(dir).startsWith(temp));
    if (!dirs.length) return false;
    const list = dirs.map(target);
    // 没装上的里面，已经不用的（换了账号）不提了，再用到时重新查；
    // 第一次看到 Claude 开着时全都重新查：它自带的命令行开着才找得到
    for (const key of [...failures.keys()]) {
      if (seen && list.some((t) => t.key === key)) continue;
      failures.delete(key);
      nextCheck.delete(key);
    }
    seen = list;
    return true;
  }

  /** 该管哪些目录：Claude 在用的（关着时是上次看到的），还没见它开过就是默认的 */
  const targets = () => seen || [target(defaultDir)];

  function settle(t, r) {
    const failed = r && r.result !== 'ok';
    nextCheck.set(t.key, failed ? now() + RETRY_MS : Infinity);
    if (failed) failures.set(t.key, r.message);
    else failures.delete(t.key);
  }

  /** 手机上的提醒跟着现在的失败原因变 */
  function report() {
    const why = [...new Set(failures.values())].join('\n');
    if (!seen || why === told) return;
    told = why;
    if (!why) {
      clearNotice(NOTICE_KEY);
      return;
    }
    notify(NOTICE_KEY, {
      title: 'RemoteClaude',
      tool: '手机审批插件没装上',
      header: '提醒',
      text: `电脑「${deviceName()}」上的手机审批插件没装上，那台电脑上 Claude 要审批或提问时，手机收不到。\n原因：${why}`,
    });
  }

  async function check(t) {
    const s = await t.installer.state();
    const off = !!s.installed && s.enabled === false;
    if (off || s.state === 'current' || s.state === 'no-bundle') {
      log(`手机审批插件不用装（${off ? 'disabled' : s.state}，配置目录 ${t.dir}）`);
      settle(t, null);
      return;
    }
    if (!TODO.includes(s.state)) {
      // 没有 Node.js、找不到命令行、读不了记录：install() 不动手，直接给出原因
      const r = await t.installer.install();
      log(`手机审批插件没法自动装（${s.state}，配置目录 ${t.dir}）：${r.message}`);
      settle(t, r);
      return;
    }
    log(`自动安装手机审批插件（${s.state}，配置目录 ${t.dir}）`);
    installing = true;
    onProgress({ phase: 'start' });
    const r = await t.installer.install();
    installing = false;
    log(`手机审批插件：${r.message}`);
    settle(t, r);
    onProgress({ phase: 'done', result: r });
  }

  return {
    /** 检查一遍还没查过的、到时间该再试的目录。启动时调一次，之后定时调 */
    async tick() {
      if (busy) return;
      if (!look() && seen) return;
      const due = targets().filter((t) => now() >= (nextCheck.get(t.key) || 0));
      busy = true;
      try {
        for (const t of due) await check(t);
      } finally {
        busy = false;
        installing = false;
      }
      report();
    },

    /**
     * 给窗口看的：在用的目录里第一个没装好的那个的状态，都装好了就是第一个的（plugininstall.js 的 state）。
     * configDir 是那个目录，默认目录是空串
     */
    async state() {
      if (installing) return { installing };
      look();
      const all = await Promise.all(targets().map(async (t) => ({ ...(await t.installer.state()), configDir: t.configDir })));
      return all.find((s) => s.state !== 'current') || all[0];
    },

    /** 窗口里点了按钮：在用的目录里没装好的都装，停用了的重新启用。返回 { result, message, version? }，有没装上的就是那个的 */
    async install() {
      if (busy) return { result: 'busy', message: '已经在安装手机审批插件了' };
      busy = true;
      installing = true;
      let bad = null;
      let done = { result: 'ok', message: '手机审批插件已经装好了' };
      try {
        look();
        for (const t of targets()) {
          const s = await t.installer.state();
          const r = s.state === 'current' ? null : await t.installer.install();
          settle(t, r);
          if (r && r.result === 'ok') done = r;
          else if (r) bad = bad || r;
        }
      } finally {
        busy = false;
        installing = false;
      }
      report();
      return bad || done;
    },
  };
}

module.exports = { createPluginAuto, RETRY_MS };
