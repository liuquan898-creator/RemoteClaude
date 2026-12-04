'use strict';
/**
 * 第一次装好被控端时，自动装上解锁服务（docs/06）和手机审批插件（docs/09 第 8 节），不用再在窗口里各点一次"安装"。
 *
 * 只在这台电脑第一次运行被控端时做：数据目录里还没有以前运行留下的文件（开机自启的标记、设备编号、登录状态，
 * 以前的版本第一次运行就会写其中的前两个）。自动升级、手动装新版覆盖旧版都不做：升级可能发生在没人在电脑前的时候，
 * 弹出的管理员确认框没人点，确认框又在安全桌面上，手机上看画面也看不到它。升级以后两样有新版本时，照旧在窗口里提示、点"更新"。
 *
 * 做没做过记在数据目录的 first-setup-done 里。先写标记再装：确认框点了"否"、装失败了，下次启动也不会再弹，要装就点窗口里的按钮。
 * 标记写不进去就不装（不然每次启动都弹一次确认框）。
 *
 * 解锁服务要管理员权限，装的时候弹一次管理员确认框，点"否"就是不装（以后在窗口里点"安装"）。
 * 插件不用管理员权限；电脑上没有 Node.js 或 Claude Code 时装不了，窗口里那一栏照旧显示原因。
 * 两样同时装，互不等待。
 *
 * 开发版（npm start）和另起的测试被控端（RC_HOST_PROFILE）不自动装：解锁服务是整台电脑共用的，插件拷到的目录也是这个用户共用的，
 * 会动到正在用的那一套。要测这段流程时设 RC_FIRST_SETUP=1。
 *
 * 不依赖 Electron，测试里直接 require。
 */
const fs = require('fs');
const path = require('path');

const MARKER = 'first-setup-done';
/** 以前运行过的痕迹：开机自启的标记（setupAutoStart 写的）、设备编号、登录状态（account.js） */
const EARLIER_RUN_FILES = ['autostart-initialized', 'device.json', 'account.json'];
/** 解锁服务这几种状态才装（unlockinstall.js 的 sourceState） */
const UNLOCK_TODO = ['missing', 'outdated'];
/** 插件这几种状态才装（plugininstall.js 的 status）。停用了的不动：多半是用户自己停的 */
const PLUGIN_TODO = ['missing', 'outdated', 'damaged'];

/**
 * 这次启动要不要自动装。在被控端写设备编号、开机自启标记之前调用。返回：
 *   'run' 要装；'done' 已经做过了；'upgrade' 以前运行过（从不会自动装的旧版升级上来，或者重装）；'dev' 开发版或测试被控端
 * @param {object} o
 * @param {string} o.dir  被控端的数据目录
 * @param {boolean} o.packaged  是不是装好的正式版
 * @param {NodeJS.ProcessEnv} o.env
 * @param {(file: string) => boolean} [o.exists]
 */
function decide({ dir, packaged, env, exists = fs.existsSync }) {
  if ((!packaged || env.RC_HOST_PROFILE) && env.RC_FIRST_SETUP !== '1') return 'dev';
  if (exists(path.join(dir, MARKER))) return 'done';
  if (EARLIER_RUN_FILES.some((name) => exists(path.join(dir, name)))) return 'upgrade';
  return 'run';
}

/** 写上"做过了"的标记，写成了回 true */
function markDone(dir, { writeFile = fs.writeFileSync, mkdir = fs.mkdirSync, log = () => {} } = {}) {
  try {
    mkdir(dir, { recursive: true });
    writeFile(path.join(dir, MARKER), new Date().toISOString() + '\n');
    return true;
  } catch (err) {
    log(`写不了 ${path.join(dir, MARKER)}：${err.message}`);
    return false;
  }
}

/**
 * 装解锁服务和插件，两样同时进行。每样开始装时 notify({ what, phase: 'start' })，装完 notify({ what, phase: 'done', result })，
 * what 是 'unlock' 或 'plugin'，result 是对应安装器 install() 的返回值。不用装的不通知，只记日志。
 * 返回 { unlock, plugin }：装了的是 install() 的返回值，没装的是 { skipped: 状态 }
 * @param {object} o
 * @param {{ sourceState: () => Promise<string>, install: () => Promise<object> }} o.unlock  unlockinstall.js
 * @param {{ status: () => Promise<{state: string}>, install: () => Promise<object> }} o.plugin  plugininstall.js
 * @param {(ev: object) => void} [o.notify]
 * @param {() => Promise<void>} [o.afterUnlock]  解锁服务装完、通知之前做的事（重新查锁屏状态）
 * @param {(msg: string) => void} [o.log]
 */
async function run({ unlock, plugin, notify = () => {}, afterUnlock = async () => {}, log = () => {} }) {
  async function setupUnlock() {
    let source;
    try {
      source = await unlock.sourceState();
    } catch (err) {
      log(`看不出解锁服务装没装，不自动装：${err.message}`);
      return { skipped: 'unknown' };
    }
    if (!UNLOCK_TODO.includes(source)) {
      log(`解锁服务不用装（${source}）`);
      return { skipped: source };
    }
    log(source === 'missing' ? '自动安装解锁服务，等管理员确认' : '解锁服务是旧版，自动更新，等管理员确认');
    // 先调 install()（它马上记下"正在装"），再通知页面：页面这时去问状态，拿到的已经是正在装
    const pending = unlock.install();
    notify({ what: 'unlock', phase: 'start' });
    let r;
    try {
      r = await pending;
    } catch (err) {
      log(`安装解锁服务出错：${err.message}`);
      r = { result: 'failed' };
    }
    try {
      await afterUnlock();
    } catch (err) {
      log(`装完解锁服务后的检查出错：${err.message}`);
    }
    notify({ what: 'unlock', phase: 'done', result: r });
    return r;
  }

  async function setupPlugin() {
    let s;
    try {
      s = await plugin.status();
    } catch (err) {
      log(`看不出手机审批插件装没装，不自动装：${err.message}`);
      return { skipped: 'unknown' };
    }
    if (!PLUGIN_TODO.includes(s.state)) {
      log(`手机审批插件不自动装（${s.state}）`);
      return { skipped: s.state };
    }
    log(`自动安装手机审批插件（${s.state}）`);
    const pending = plugin.install();
    notify({ what: 'plugin', phase: 'start' });
    let r;
    try {
      r = await pending;
    } catch (err) {
      r = { result: 'failed', message: err.message };
    }
    log(`手机审批插件：${r.message || r.result}`);
    notify({ what: 'plugin', phase: 'done', result: r });
    return r;
  }

  const [u, p] = await Promise.all([setupUnlock(), setupPlugin()]);
  return { unlock: u, plugin: p };
}

module.exports = { decide, markDone, run, MARKER, EARLIER_RUN_FILES };
