'use strict';
/**
 * 被控端窗口里的"安装解锁服务"（docs/06 的"安装与卸载"）。
 *
 * 解锁服务的源码和安装脚本跟着被控端安装包走（electron-builder 的 extraResources，在 resources\unlock-service 里，
 * 开发时就是 host\unlock-service），不用再手动拷文件、开命令行。点按钮后：
 *   1. 算出自带的 UnlockService.cs 的 SHA256，在隐藏的窗口里运行 install.ps1 -FromHost -ExpectSha256 <哈希>；
 *   2. 脚本在新窗口里以管理员身份重新打开自己（弹管理员确认），把源码复制进 Program Files、核对哈希、编译、装服务，
 *      等它结束，用它的退出码退出：0 装好了，1 失败（窗口留着给人看原因），2 没能以管理员身份打开；
 *   3. 退出码是 0 时，再从管道问几次 STATUS，核实新服务真的起来了、通过了 unlockpipe.js 的核实，才算装好。
 *
 * 还会看已经装上的是不是旧版：读 Program Files\RemoteClaude\UnlockService.cs（安装脚本放的，普通用户能读）
 * 和自带的源码里的版本号（一行 "// UNLOCK_SERVICE_VERSION <数字>"），自带的大才算"有新版本"。
 * 只看内容是否一样不行：电脑上装的可能比被控端带的还新（比如从别的分支装的），那时不能提示"更新"把它换旧。
 * 加版本号之前装的没有这一行：除了这一行以外和自带的一样（不管行尾）就算装的是新版，不一样算版本 0。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { expectedServiceExe } = require('./unlockpipe');

const SOURCE_NAME = 'UnlockService.cs';
const SCRIPT_NAME = 'install.ps1';
/** 安装脚本的退出码 */
const EXIT_OK = 0;
const EXIT_NOT_ELEVATED = 2;
/** 解锁服务从这个版本起认识 INPUT（替被控端往管理员窗口注入键鼠） */
const INPUT_MIN_VERSION = 4;
/** 安装目录里有这个文件就是管理员打开了"操作管理员窗口"（UnlockService.cs 的 InputRelay.MarkerName） */
const INPUT_MARKER = 'ElevatedInput.on';
/** 装好以后服务要过一会儿才建好管道：每隔这么久问一次，最多问这么多次 */
const VERIFY_INTERVAL_MS = 1000;
const VERIFY_ATTEMPTS = 10;

/** 只比内容：去掉开头的 BOM，行尾统一成 \n（git 检出时可能换成 CRLF） */
function normalizeSource(buf) {
  return buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

// 版本号那一行，数字后面可以跟说明。整行只有这一行，去掉它就和加版本号之前的源码一样
const VERSION_LINE = /^[ \t]*\/\/[ \t]*UNLOCK_SERVICE_VERSION[ \t]+(\d+)\b[^\n]*\n/m;

/** 源码里的版本号（normalizeSource 之后的文字），没有这一行是 0 */
function sourceVersion(text) {
  const m = VERSION_LINE.exec(text);
  return m ? Number(m[1]) : 0;
}

/** 去掉版本号那一行以后的内容 */
function withoutVersion(text) {
  return text.replace(VERSION_LINE, '');
}

function readOrNull(readFile, file) {
  return readFile(file).catch((err) => {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  });
}

/** Windows PowerShell 5.1（安装脚本只在它里面干活，不在的话它会自己换） */
function defaultPowerShell(env = process.env) {
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** 在隐藏的窗口里运行，返回退出码；启动不了时报错 */
function defaultRun(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
}

/**
 * @param {object} opts
 * @param {string} opts.dir  自带的 install.ps1 和 UnlockService.cs 所在的目录
 * @param {(line: string, timeoutMs: number) => Promise<{line?: string, error?: string}>} opts.ask  给解锁服务发命令（unlockpipe.js）
 * @param {string} [opts.installedDir]  安装脚本把服务装到哪（默认 %ProgramW6432%\RemoteClaude，和 unlockpipe.js 核实的一致）
 * @param {string} [opts.powershell]
 * @param {(file: string, args: string[]) => Promise<number|null>} [opts.run]
 * @param {(file: string) => Promise<Buffer>} [opts.readFile]
 * @param {(msg: string) => void} [opts.log]
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 */
function createUnlockInstaller(opts) {
  const dir = opts.dir;
  const ask = opts.ask;
  const installedDir = opts.installedDir !== undefined ? opts.installedDir : path.win32.dirname(expectedServiceExe());
  const powershell = opts.powershell || defaultPowerShell();
  const run = opts.run || defaultRun;
  const readFile = opts.readFile || ((file) => fs.promises.readFile(file));
  const log = opts.log || (() => {});
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const bundledSource = path.join(dir, SOURCE_NAME);
  const script = path.join(dir, SCRIPT_NAME);
  let installing = false;

  /**
   * 已装的和自带的比：'no-bundle' 被控端里没有自带的源码，'missing' 没装过（或装的目录里没有源码），
   * 'outdated' 装的是旧版（自带的版本号大），'current' 装的不比自带的旧
   */
  async function sourceState() {
    const bundledBuf = await readOrNull(readFile, bundledSource);
    if (!bundledBuf) return 'no-bundle';
    const installedBuf = installedDir ? await readOrNull(readFile, path.win32.join(installedDir, SOURCE_NAME)) : null;
    if (!installedBuf) return 'missing';
    const bundled = normalizeSource(bundledBuf);
    const installed = normalizeSource(installedBuf);
    if (withoutVersion(installed) === withoutVersion(bundled)) return 'current';
    return sourceVersion(bundled) > sourceVersion(installed) ? 'outdated' : 'current';
  }

  /**
   * "操作管理员窗口"（docs/06"替被控端操作管理员窗口"）：{ supported, enabled }。
   * supported：装着的解锁服务认识 INPUT（版本 INPUT_MIN_VERSION 起）；enabled：管理员打开了开关（安装目录里有 ElevatedInput.on）
   */
  async function inputState() {
    if (!installedDir) return { supported: false, enabled: false };
    const installedBuf = await readOrNull(readFile, path.win32.join(installedDir, SOURCE_NAME));
    const supported = !!installedBuf && sourceVersion(normalizeSource(installedBuf)) >= INPUT_MIN_VERSION;
    const enabled = (await readOrNull(readFile, path.win32.join(installedDir, INPUT_MARKER))) !== null;
    return { supported, enabled };
  }

  /** 给页面看的：{ source, installing, input: { supported, enabled } } */
  async function state() {
    let source;
    let input = { supported: false, enabled: false };
    try {
      source = await sourceState();
      input = await inputState();
    } catch (err) {
      log(`读不了解锁服务的源码，没法比对版本：${err.message}`);
      source = source || 'unknown';
    }
    return { source, installing, input };
  }

  /** 以管理员身份运行安装脚本（弹管理员确认）。返回 { exitCode } 或 { result }（没跑成：'canceled' / 'failed'） */
  async function runScript(extraArgs, what) {
    let exitCode;
    try {
      exitCode = await run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-FromHost', ...extraArgs]);
    } catch (err) {
      log(`启动不了安装脚本：${err.message}`);
      return { result: 'failed' };
    }
    if (exitCode === EXIT_NOT_ELEVATED) {
      log(`${what}：没能以管理员身份运行安装脚本`);
      return { result: 'canceled', exitCode };
    }
    if (exitCode !== EXIT_OK) {
      log(`安装脚本出错退出（退出码 ${exitCode}）`);
      return { result: 'failed', exitCode };
    }
    return { exitCode };
  }

  /** 装好以后问几次 STATUS：'ok' 核实通过并回了 OK，'untrusted' 管道那头核实不过，'no-response' 一直没回应 */
  async function verifyInstalled() {
    for (let i = 0; i < VERIFY_ATTEMPTS; i++) {
      if (i > 0) await sleep(VERIFY_INTERVAL_MS);
      const r = await ask('STATUS', 1500);
      if (r.line !== undefined && r.line.startsWith('OK')) return 'ok';
      if (r.error === 'untrusted') return 'untrusted';
    }
    return 'no-response';
  }

  /**
   * 安装或重新安装。返回 { result, exitCode? }，result：
   *   'ok' 装好了并核实通过；'canceled' 没能以管理员身份运行（多半是确认框点了"否"）；
   *   'failed' 安装脚本报错或启动不了（exitCode 是脚本的退出码）；'untrusted' / 'no-response' 脚本说装好了，
   *   但管道那头核实不过 / 一直没回应；'busy' 已经在装了；'no-bundle' 被控端里缺自带的文件
   */
  async function install() {
    if (installing) return { result: 'busy' };
    installing = true;
    try {
      const bundled = await readOrNull(readFile, bundledSource);
      if (!bundled) {
        log(`被控端里没有解锁服务的源码：${bundledSource}`);
        return { result: 'no-bundle' };
      }
      const hash = crypto.createHash('sha256').update(bundled).digest('hex').toUpperCase();
      log(`开始安装解锁服务，源码 SHA256 ${hash}，等管理员确认`);
      const ran = await runScript(['-ExpectSha256', hash], '没有安装解锁服务');
      if (ran.result) return ran;
      const verdict = await verifyInstalled();
      log(
        verdict === 'ok'
          ? '解锁服务装好了，核实通过'
          : verdict === 'untrusted'
            ? '安装脚本说装好了，但管道那头的服务核实不过'
            : '安装脚本说装好了，但解锁服务一直没有回应',
      );
      return { result: verdict, exitCode: ran.exitCode };
    } finally {
      installing = false;
    }
  }

  /**
   * 打开、关闭"操作管理员窗口"（docs/06"替被控端操作管理员窗口"）：以管理员身份运行 install.ps1 -ElevatedInput on|off，
   * 它在安装目录里放、删 ElevatedInput.on。打开时装着的服务还不认识 INPUT（没装、旧版），同一趟先把自带的装上，
   * 只弹一次管理员确认。返回 { result, exitCode? }，result 同 install，另有 'not-applied'：脚本说好了，开关却没变
   */
  async function setElevatedInput(on) {
    if (installing) return { result: 'busy' };
    installing = true;
    try {
      const args = ['-ElevatedInput', on ? 'on' : 'off'];
      let withInstall = false;
      if (on && !(await inputState()).supported) {
        const bundled = await readOrNull(readFile, bundledSource);
        if (!bundled) {
          log(`被控端里没有解锁服务的源码：${bundledSource}`);
          return { result: 'no-bundle' };
        }
        withInstall = true;
        args.push('-ExpectSha256', crypto.createHash('sha256').update(bundled).digest('hex').toUpperCase());
      }
      log(`${on ? '打开' : '关闭'}"操作管理员窗口"${withInstall ? '（先更新解锁服务）' : ''}，等管理员确认`);
      const ran = await runScript(args, `没有${on ? '打开' : '关闭'}"操作管理员窗口"`);
      if (ran.result) return ran;
      if (withInstall) {
        const verdict = await verifyInstalled();
        if (verdict !== 'ok') {
          log(verdict === 'untrusted' ? '安装脚本说装好了，但管道那头的服务核实不过' : '安装脚本说装好了，但解锁服务一直没有回应');
          return { result: verdict, exitCode: ran.exitCode };
        }
      }
      const now = await inputState();
      const applied = now.enabled === !!on && (!on || now.supported);
      log(applied ? `"操作管理员窗口"已${on ? '打开' : '关闭'}` : '安装脚本说好了，但"操作管理员窗口"的开关没有变');
      return { result: applied ? 'ok' : 'not-applied', exitCode: ran.exitCode };
    } finally {
      installing = false;
    }
  }

  return { state, sourceState, inputState, install, setElevatedInput };
}

module.exports = { createUnlockInstaller, normalizeSource, sourceVersion, defaultPowerShell, EXIT_NOT_ELEVATED, INPUT_MIN_VERSION, INPUT_MARKER };
