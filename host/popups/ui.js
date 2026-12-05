'use strict';
/**
 * 跑 popup-ui.ps1：用界面自动化读弹窗上经典控件以外的部分（任务对话框的正文、系统确认框的整个内容），
 * 以及按系统确认框里的按钮。和 sessions/index.js 跑 claude-ui.ps1 一样：系统自带的 Windows PowerShell，
 * 文字参数用 base64，结果是一行（这里是整个 JSON 的 base64）。
 * 两个函数都不抛错：读不成、超时返回 { ok: false, code }。
 */
const { execFile } = require('child_process');
const path = require('path');

// 打包后脚本在 app.asar.unpacked 里（PowerShell 读不了 asar 里面的文件，见 electron-builder.config.js 的 asarUnpack）
const SCRIPT = path.join(__dirname, 'popup-ui.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** 对方卡死时界面自动化会一直等，到点就不等了 */
const TIMEOUT_MS = 8000;
/** 顶层窗口读不到东西时去试的子窗口，最多带这么多个 */
const MAX_CHILDREN = 12;

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

function parse(stdout) {
  const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
  try {
    const obj = JSON.parse(Buffer.from(line, 'base64').toString('utf8'));
    return obj && typeof obj === 'object' ? obj : { ok: false, code: 'bad-output' };
  } catch {
    return { ok: false, code: 'bad-output' };
  }
}

function run(args, { exec = execFile, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const argv = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args];
    exec(POWERSHELL, argv, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && err.killed) return resolve({ ok: false, code: 'timeout' });
      if (err && !stdout) return resolve({ ok: false, code: 'failed', message: String(err.message || '').slice(0, 200) });
      resolve(parse(stdout));
    });
  });
}

function target(cand) {
  const args = ['-Hwnd', String(cand.hwnd), '-ProcId', String(cand.pid | 0)];
  const kids = (Array.isArray(cand.children) ? cand.children : []).filter((c) => c && c.visible).slice(0, MAX_CHILDREN).map((c) => c.hwnd);
  if (kids.length) args.push('-Children', kids.join(','));
  return args;
}

/** 读弹窗：{ ok, texts, buttons: [{ name, id, enabled, invoke }], toggles, inputs, password, progress, complex, sig } */
function readUi(cand, opts) {
  return run(['-Action', 'read', ...target(cand)], opts);
}

/**
 * 按弹窗里用界面自动化读到的第 index 个按钮。脚本会重新读一遍：内容的指纹要等于 sig、那个按钮的名字和编号要对得上才按。
 * { ok: true } 或 { ok: false, code: 'changed' | 'no-button' | 'disabled' | 'gone' | 'timeout' | ... }
 */
function pressUi(cand, { index, id, name, sig }, opts) {
  const args = ['-Action', 'press', ...target(cand), '-Expect', String(sig), '-Index', String(index | 0), '-ButtonName', b64(name)];
  // 空参数经命令行传不稳，没有编号就不带（脚本里默认是空）
  if (id) args.push('-ButtonId', b64(id));
  return run(args, opts);
}

module.exports = { readUi, pressUi, parse, SCRIPT, TIMEOUT_MS };
