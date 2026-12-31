'use strict';
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const script = path.join(__dirname, 'codex-header.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// 只取经核验的标题控件的摘要。原会话 ID 来自本机索引，不能由手机指定返回地址。
function headerHash(hwnd) {
  return new Promise((resolve) => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      script, '-WindowHandle', String(hwnd)], { windowsHide: true, timeout: 3000, maxBuffer: 512 }, (err, out) => {
      const s = !err && out.trim();
      resolve(/^[a-f0-9]{64}$/.test(s) ? s : '');
    });
  });
}

function titleHash(s) {
  return s && s.title && s.title.length < 200 ? createHash('sha256').update(s.title, 'utf8').digest('hex') : '';
}

function createAnswerView({ native, enabled, header = headerHash, idleMs, beforeActivate, log = () => {},
  now = () => performance.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  function interrupted(reason) {
    log('Codex 答题尚未发送，' + reason);
    return { interrupted: true };
  }
  async function remember(targetId, sessions, { bindings, hash } = {}) {
    if (!enabled()) return interrupted('当前无法操作桌面');
    const front = native.foreground();
    const frontPid = front && native.windowPid(front);
    const windows = native.enumCodexWindows().filter((w) => !w.minimized && native.isCodexWindow(w.hwnd));
    // 会话可能已在另一个独立窗内。先查前台和本次登记的窗口，再查重启前已有的窗口。
    // 只切换窗口焦点，不把正在看的聊天改成待答会话。
    if (bindings && hash) {
      const preferred = bindings.lookup(targetId)?.hwnd;
      const rank = (w) => w.hwnd === front ? 0 : w.hwnd === preferred ? 1 : 2;
      let start = now();
      for (const w of windows.sort((a, b) => rank(a) - rank(b))) {
        const { hwnd, pid } = w;
        const matched = await bindings.check(hwnd, pid, hash, false);
        if (!enabled() || native.foreground() !== front || (frontPid && native.windowPid(front) !== frontPid)) {
          return interrupted('查找时前台或共享状态已改变');
        }
        if (!matched) continue;
        if (hwnd === front) return { current: hwnd, pid };
        const sameWindows = () => enabled() && frontPid && native.windowPid(front) === frontPid &&
          native.isCodexWindow(hwnd) && native.windowPid(hwnd) === pid && !native.isIconic(hwnd);
        const unchanged = () => sameWindows() && idleMs() >= now() - start;
        const canActivate = () => native.foreground() === front && unchanged();
        // 扫描多个窗口时可能正好在移动鼠标。只在原前台等一次，最多一秒。
        if (idleMs() < now() - start) {
          const deadline = now() + 1000;
          for (let i = 0; ; i++) {
            await wait(50);
            if (!sameWindows() || native.foreground() !== front) return interrupted('等待空闲时窗口已改变');
            if (now() <= deadline && idleMs() >= 350) break;
            if (i >= 19 || now() >= deadline) return interrupted('桌面仍在使用');
          }
          start = now();
          if (!await bindings.check(hwnd, pid, hash, false) || !canActivate()) {
            return interrupted('等待空闲后未能重新核对目标会话');
          }
        }
        beforeActivate?.();
        if (!canActivate()) return interrupted('切换前桌面或目标窗口已改变');
        // 系统可能异步完成前台切换。只请求一次，不注入 Alt，也不改用深链。
        native.bringToFront(hwnd, false);
        const deadline = now() + 1000;
        for (let i = 0; ; i++) {
          await wait(50);
          const fg = native.foreground();
          // 切换中可能短暂无前台，此时只等。第三个窗口一旦出现就不再跟随。
          if (!unchanged() || (fg && fg !== hwnd && fg !== front)) return interrupted('切换期间出现输入或窗口已改变');
          if (fg === hwnd && now() <= deadline) break;
          if (i >= 19 || now() >= deadline) return interrupted('等待目标窗口到前台超时');
        }
        return {
          current: hwnd, pid,
          async finish() {
            const untouched = () => native.foreground() === hwnd && unchanged();
            if (untouched() && await bindings.check(hwnd, pid, hash, true) && untouched()) {
              native.restoreForeground(front, frontPid);
            }
          },
        };
      }
    }
    const h = (windows.find((w) => w.hwnd === front) || (windows.length === 1 && windows[0]))?.hwnd;
    const pid = h && native.windowPid(h);
    const sameWindow = () => enabled() && native.isCodexWindow(h) && native.windowPid(h) === pid && !native.isIconic(h);
    if (!pid || !sameWindow()) return null;
    const original = await header(h);
    if (!sameWindow() || native.foreground() !== front) return interrupted('读取页头时窗口已改变');
    const target = titleHash(sessions.find((s) => s.id === targetId));
    const unique = (hash) => {
      if (!hash) return null;
      const matches = sessions.filter((s) => titleHash(s) === hash);
      return matches.length === 1 ? matches[0].id : null;
    };
    const source = unique(original);
    // 标题只能决定是否需要导航。真正发送仍须在原卡片逐字核验题目、选项和输入框。
    if (front === h && source === targetId) return { current: h };
    return {
      async finish(hwnd, startedAt, openUrl) {
        // 只恢复本次临时切换的窗口。用户已经点了别处或在另一会话操作时以用户为准。
        const untouched = () => hwnd === h && sameWindow() && native.foreground() === h &&
          idleMs() >= performance.now() - startedAt;
        if (!untouched()) return;
        if (source && source !== targetId && unique(target) === targetId &&
            /^codex:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(source)) {
          if (await header(h) !== target || !untouched()) return;
          await openUrl('codex://threads/' + source.slice(6));
          if (front !== h) await wait(450);
        }
        if (frontPid && front !== h && untouched() && native.windowPid(front) === frontPid) {
          native.restoreForeground(front, frontPid);
        }
      },
    };
  }
  return { remember };
}

module.exports = { createAnswerView, headerHash, titleHash };
