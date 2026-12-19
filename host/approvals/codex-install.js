'use strict';
// 仅由本机按钮触发。合并用户 hooks.json，不改 config.toml 或信任记录。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { homeDir } = require('../sessions/codex');
const { findOnPath, pathDirs } = require('../plugininstall');
const { readConfig, updateConfig } = require('../serveraddress');

function findNode() {
  const dirs = pathDirs([process.env.PATH, ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])], path.delimiter);
  return findOnPath(dirs.filter((d) => path.isAbsolute(d)), [process.platform === 'win32' ? 'node.exe' : 'node']);
}

function createInstaller({ dir, home = homeDir(), node = findNode() }) {
  const file = path.join(home, 'hooks.json');
  const script = fs.readFileSync(path.join(__dirname, 'codex-hook.cjs'));
  const digest = crypto.createHash('sha256').update(script).digest('hex').slice(0, 16);
  const dest = path.join(path.dirname(dir), 'remoteclaude-codex-' + digest + '.cjs');
  const command = '"' + node + '" "' + dest + '"';
  const events = { PermissionRequest: '*', PreToolUse: '^request_user_input(_async)?$' };
  const entry = (event) => ({ matcher: events[event], hooks: [{ type: 'command', command, timeout: 105 }] });
  const ours = (h) => h?.type === 'command' && typeof h.command === 'string' &&
    /^"[^"]+" "[^"]*remoteclaude-codex-[a-f0-9]{16}\.cjs"$/.test(h.command) &&
    h.command.split('"')[3].startsWith(path.dirname(dest) + path.sep + 'remoteclaude-codex-');

  function config() {
    const root = readConfig(file);
    if (root.hooks === undefined) return {};
    if (!root.hooks || typeof root.hooks !== 'object' || Array.isArray(root.hooks)) throw new Error('hooks.json 的 hooks 不是对象');
    for (const event of Object.keys(events)) {
      if (event in root.hooks && !Array.isArray(root.hooks[event])) throw new Error('hooks.json 的 ' + event + ' 不是数组');
    }
    return root.hooks;
  }

  function state() {
    try {
      const hooks = config();
      const entries = (event) => (hooks[event] || []).flatMap((g) => g?.hooks || []);
      const installed = Object.keys(events).some((event) => entries(event).some(ours));
      const current = installed && Object.keys(events).every((event) => (hooks[event] || []).some((group) =>
        group?.matcher === events[event] && group.hooks?.some((h) => h.command === command))) &&
        fs.existsSync(dest) && fs.readFileSync(dest).equals(script);
      return { installed, current, node: !!node };
    } catch (err) {
      return { error: err.message };
    }
  }

  function set(on) {
    if (on && !node) throw new Error('请先安装 Node.js，重启被控端后再试');
    if (on && /["$\x60%!\r\n]/.test(node + dest)) throw new Error('Node.js 或审批目录路径含不支持的命令字符');
    const hooks = config();
    for (const event of Object.keys(events)) {
      const next = [];
      for (const g of hooks[event] || []) {
        if (!Array.isArray(g?.hooks) || !g.hooks.some(ours)) next.push(g);
        else {
          const rest = g.hooks.filter((h) => !ours(h));
          if (rest.length) next.push({ ...g, hooks: rest });
        }
      }
      if (on) next.push(entry(event));
      if (next.length) hooks[event] = next;
      else delete hooks[event];
    }
    if (on) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) fs.writeFileSync(dest, script, { flag: 'wx', mode: 0o600 });
      if (!fs.readFileSync(dest).equals(script)) throw new Error('本地 Codex 钩子与安装包不一致，请检查 ' + dest);
    }
    if (fs.existsSync(file)) {
      const backup = file + '.remoteclaude-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.bak';
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    }
    updateConfig(file, { hooks });
    return state();
  }
  return { state, set };
}
module.exports = { createInstaller };
