'use strict';
/**
 * 远程关机（host-cmd 的 shutdown，协议文档 2.9，被控端 0.9.49 起）。
 *
 * Windows 上执行 shutdown.exe /s /f /t 5：5 秒后关机，还开着的程序强制关掉、不等它们保存——
 * 远程关机时电脑前没人，不能让"仍要关机"的提示把关机卡住。电脑锁着时一样能关。
 * 用绝对路径、execFile 不经 shell：不会被 PATH 里同名的程序顶替，也没有引号转义的问题。
 *
 * Mac 版还没做，回平台层的 unsupportedCode（mac-unsupported）。
 *
 * 执行函数可以注入，测试里用假的，不会真的关机。
 */
const path = require('path');

/** 关机前等几秒：系统先弹"即将注销"的提示，回执也来得及发出去 */
const DELAY_SECONDS = 5;
/** 退出码也算成功的：1190 已经安排了关机（ERROR_SHUTDOWN_IS_SCHEDULED）、1115 正在关机（ERROR_SHUTDOWN_IN_PROGRESS） */
const ALREADY_CODES = new Set([1190, 1115]);

/** shutdown.exe 的绝对路径：SystemRoot 取不到时退回 C:\Windows */
function shutdownExe(env = process.env) {
  const root = (env && typeof env.SystemRoot === 'string' && env.SystemRoot.trim()) || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'shutdown.exe');
}

function shutdownArgs() {
  return ['/s', '/f', '/t', String(DELAY_SECONDS)];
}

/** execFile 的回调结果转成退出码：成功是 0，拿不到退出码（程序没找到、起不来）是 null */
function exitCodeOf(err) {
  if (!err) return 0;
  return typeof err.code === 'number' ? err.code : null;
}

/**
 * @param {{ platform?: { features?: object, unsupportedCode?: string }, execFile?: Function, env?: object, log?: (text: string) => void }} [opts]
 * @returns {{ shutdown: () => Promise<boolean|string> }} shutdown 回 true（系统接受了、或已经在关机）、false（没接受），
 *   平台不支持时回错误码（mac-unsupported）
 */
function createPower(opts = {}) {
  const platform = opts.platform || require('./platform');
  const execFile = opts.execFile || require('child_process').execFile;
  const env = opts.env || process.env;
  const log = opts.log || ((text) => console.log('[关机] ' + text));

  function shutdown() {
    if (!platform.features || !platform.features.shutdown) return Promise.resolve(platform.unsupportedCode || 'failed');
    const exe = shutdownExe(env);
    const args = shutdownArgs();
    return new Promise((resolve) => {
      try {
        execFile(exe, args, { windowsHide: true, timeout: 15000 }, (err, _stdout, stderr) => {
          const code = exitCodeOf(err);
          if (code === 0) {
            log(`已让系统 ${DELAY_SECONDS} 秒后关机`);
            resolve(true);
          } else if (ALREADY_CODES.has(code)) {
            log(`系统已经在关机了（退出码 ${code}）`);
            resolve(true);
          } else {
            const detail = String(stderr || (err && err.message) || '').trim();
            log(`关机没有成功：退出码 ${code === null ? (err && err.code) || '未知' : code}${detail ? '，' + detail : ''}`);
            resolve(false);
          }
        });
      } catch (e) {
        log(`关机没有成功：${e && e.message}`);
        resolve(false);
      }
    });
  }

  return { shutdown };
}

module.exports = { createPower, shutdownExe, shutdownArgs, DELAY_SECONDS, ALREADY_CODES };
