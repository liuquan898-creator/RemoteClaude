'use strict';
/**
 * 被控端窗口里的"手机审批插件"（docs/09 第 8 节）：装、更新 Claude Code 插件 remoteclaude。
 *
 * 手机审批靠这个插件：它的钩子把审批和提问交给被控端，被控端再经服务器推到手机。以前只能在仓库目录里用命令行装，
 * 只装了被控端的电脑收不到审批。现在插件跟着被控端安装包走（electron-builder 的 extraResources，在 resources\claude-plugin 里，
 * 开发时就是仓库的 claude-plugin），点按钮后：
 *   1. 把它拷到 %LOCALAPPDATA%\RemoteClaude\claude-plugin。这个位置固定，被控端升级、换安装目录都不影响已经注册的插件市场；
 *   2. 用 Claude Code 命令行注册：插件市场 remoteclaude-local 还没有就 marketplace add；插件没装或停用了就 plugin install
 *      （装过的会重新启用）；还是旧版就 plugin update；
 *   3. 重新读 Claude Code 的记录（installed_plugins.json、settings.json），装上了、启用了、版本够新才算装好。
 *      命令的退出码不够：比如 plugin install 碰到已经装过的旧版也回 0，但不会换成新版。
 *
 * 插件市场 remoteclaude-local 已经指向别处时（比如开发机上指向仓库目录）不去改它：marketplace add 同名的会悄悄换掉原来的指向。
 * 这时只 marketplace update 刷新，再装、更新，插件从那里拿，有没有新版本也和那里的比。
 *
 * 这个文件只管装到一个配置目录；什么时候自动装、装到哪几个目录由 pluginauto.js 决定。
 *
 * 命令行用 PATH 上的 claude，没有就用 Claude 桌面端自带的（<数据目录>\claude-code\<版本>\<哈希>\claude.exe，取最新版本）。
 * 数据目录：安装包版是 %APPDATA%\Claude；商店版是 %LOCALAPPDATA%\Claude-Data\claude_<包名>（和 sessions/catalog.js 找的一样），
 * 老的商店版被转到 %LOCALAPPDATA%\Packages\Claude_<包名>\LocalCache\Roaming\Claude。
 * 插件的钩子用 PATH 上的 node 运行，电脑上没有 Node.js 时装了也没用，先提示装 Node.js。
 * PATH 除了被控端自己的，还读注册表里的（经 PowerShell，输出 UTF-8）：被控端启动以后才装的 Node.js 也认得出来。
 *
 * 拷出来的那份不能删：目录来源的插件，会话的钩子直接从插件市场目录运行（CLAUDE_PLUGIN_ROOT 指向它，2.1.296 和桌面端 2.1.330 实测），
 * plugin install 在 plugins\cache 下另拷的那份（installed_plugins.json 的 installPath）会话不用。所以"文件不全"看的是拷出来的那份。
 *
 * macOS（docs/12 第 5 节）：插件拷到 ~/Library/Application Support/RemoteClaude/claude-plugin；找 claude、node 时除了被控端自己的 PATH，
 * 还问一次登录 shell 的 PATH（从 Finder、Dock 打开的程序拿不到终端里的 PATH，nvm、Homebrew 装的都找不到），再加几个常见目录；
 * Claude 桌面端自带的命令行在 <数据目录>/claude-code/<版本>/<哈希>/claude.app/Contents/MacOS/claude。
 *
 * 系统接口（运行命令、环境变量、各个目录）由调用方传进来，这个文件不依赖 Electron，测试里直接 require。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MARKETPLACE = 'remoteclaude-local';
const PLUGIN = 'remoteclaude';
const PLUGIN_ID = `${PLUGIN}@${MARKETPLACE}`;
/** 安装包里带的、拷到固定位置的部分（相对插件市场目录）；electron-builder.config.js 的 filter 和它一致，不带 test */
const BUNDLE_PARTS = ['.claude-plugin', 'remoteclaude/.claude-plugin', 'remoteclaude/hooks', 'remoteclaude/scripts'];
/** 一条命令最多等这么久（第一次运行时命令行可能要先校验、解压自己） */
const COMMAND_TIMEOUT_MS = 120000;
/** 读注册表里的 PATH 最多等这么久（PowerShell 冷启动要一两秒） */
const PS_TIMEOUT_MS = 15000;
/**
 * 注册表里系统的、用户的 PATH，一行一个。不用 reg.exe：它按控制台代码页（中文系统是 GBK）输出，按 UTF-8 解中文目录名就乱了；
 * 这里让 PowerShell 用 UTF-8 输出（开头可能带 BOM，按行 trim 时去掉）。.NET 读出来的 %变量% 已经展开。
 * 改编码那句包在 try 里：受限语言模式（AppLocker、WDAC）下它可能不让改，那时照样输出 PATH（中文目录可能认不出，英文的不受影响），
 * 不然整条命令算出错、两份 PATH 都丢了
 */
const REGISTRY_PATH_SCRIPT =
  'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }; ' +
  "[Environment]::GetEnvironmentVariable('Path', 'Machine'); [Environment]::GetEnvironmentVariable('Path', 'User')";
/** 超时后结束进程，最多等它这么久 */
const KILL_WAIT_MS = 5000;
/** Claude 桌面端是商店版时，它写 %APPDATA% 会被转到这下面（docs/08 第 3 节） */
const STORE_ROAMING = ['Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming'];
/** 商店版 Claude 桌面端的数据目录放在这下面，一个包一个 claude_<包名>（docs/07） */
const STORE_DATA = 'Claude-Data';

const NO_NODE_MESSAGE = '电脑上没有 Node.js，插件的钩子跑不起来：先到 https://nodejs.org 装 LTS 版，再重启 Claude 桌面端';
const NO_CLI_MESSAGE = '找不到 Claude Code 命令行：没有 claude 命令，也没找到 Claude 桌面端自带的。装好 Claude 桌面端、在里面开过一次 Claude Code 会话后再试';

/** 版本号比大小（"1.0.12" 比 "1.0.9" 大），返回正数、0、负数 */
function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** 读 JSON 文件，文件不在是 null；去掉开头的 BOM（手改过的 settings.json 可能有） */
async function readJson(file) {
  let text;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

async function listDir(dir) {
  try {
    return await fs.promises.readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** 插件市场目录里 remoteclaude 的版本：照 marketplace.json 找到插件目录，读它的 plugin.json。读不到是 null */
async function marketplaceVersion(dir) {
  const market = await readJson(path.join(dir, '.claude-plugin', 'marketplace.json'));
  const entry = market && Array.isArray(market.plugins) ? market.plugins.find((p) => p && p.name === PLUGIN) : null;
  if (!entry) return null;
  if (typeof entry.source !== 'string') return entry.version ? String(entry.version) : null;
  const manifest = await readJson(path.join(dir, entry.source, '.claude-plugin', 'plugin.json'));
  return manifest && manifest.version ? String(manifest.version) : null;
}

/**
 * Claude Code 的记录：插件市场指向哪（source、本地目录 location），插件在用户范围装的版本，启没启用。
 * 插件市场先看 known_marketplaces.json，没有再看 settings.json 的 extraKnownMarketplaces（marketplace add 两处都写）
 */
async function readRecords(configDir) {
  const known = (await readJson(path.join(configDir, 'plugins', 'known_marketplaces.json'))) || {};
  const installed = (await readJson(path.join(configDir, 'plugins', 'installed_plugins.json'))) || {};
  const settings = (await readJson(path.join(configDir, 'settings.json'))) || {};
  const market = known[MARKETPLACE] || (settings.extraKnownMarketplaces || {})[MARKETPLACE] || null;
  const source = market && market.source ? market.source : null;
  const entries = (installed.plugins || {})[PLUGIN_ID];
  const user = Array.isArray(entries) ? entries.find((e) => e && e.scope === 'user') : null;
  return {
    source,
    location: (market && market.installLocation) || (source && source.source === 'directory' ? source.path : null),
    installed: user && user.version ? String(user.version) : null,
    enabled: (settings.enabledPlugins || {})[PLUGIN_ID] === true,
  };
}

/** 插件市场的来源写成一句给人看的：目录、GitHub 仓库或地址 */
function describeSource(source) {
  return source.path || source.repo || source.url || source.source || JSON.stringify(source);
}

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/** Windows PowerShell 5.1 */
function defaultPowerShell(env = process.env) {
  return path.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** 在 PowerShell 里运行 script，输出按行（去掉空行）；运行不了、出错退出都是空数组 */
async function powershellLines(run, powershell, script, env) {
  try {
    const r = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: PS_TIMEOUT_MS, env });
    if (r.code !== 0) return [];
    return r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 几个 PATH 拼起来：按顺序、去掉引号和空的、不重复。sep 是 PATH 的分隔符（Windows 是分号，macOS 是冒号） */
function pathDirs(values, sep = ';') {
  const seen = new Set();
  const dirs = [];
  for (const value of values) {
    for (const raw of String(value || '').split(sep)) {
      const dir = raw.trim().replace(/^"(.*)"$/, '$1');
      if (!dir || seen.has(dir.toLowerCase())) continue;
      seen.add(dir.toLowerCase());
      dirs.push(dir);
    }
  }
  return dirs;
}

/** 像 where.exe 一样按目录顺序找，每个目录里按 names 的顺序 */
function findOnPath(dirs, names, exists = isFile) {
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (exists(file)) return file;
    }
  }
  return null;
}

/**
 * Claude 桌面端放自带命令行的目录：安装包版、商店版（Claude-Data 下每个 claude_* 一个）、老的商店版（被转到 Packages 下的）。
 * 每次找的时候现列：被控端开着时才装上或者升级成商店版的 Claude 也找得到。
 * running 是正在运行的 Claude 用的数据目录（claudehomes.js），可能不在这几个位置
 */
async function desktopCliRoots(env, running = []) {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roaming = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const roots = [...running.map((d) => path.join(d, 'claude-code')), path.join(roaming, 'Claude', 'claude-code')];
  const storeData = path.join(localAppData, STORE_DATA);
  for (const name of await listDir(storeData)) {
    if (name.startsWith('claude_')) roots.push(path.join(storeData, name, 'claude-code'));
  }
  roots.push(path.join(localAppData, ...STORE_ROAMING, 'Claude', 'claude-code'));
  return roots;
}

/**
 * Claude 桌面端自带的 claude.exe（<目录>\<版本>\<哈希>\claude.exe）：几个目录里版本号最大、真有 claude.exe 的那个。
 * rel 是它在 <哈希> 目录下的位置，macOS 上是 claude.app/Contents/MacOS/claude
 */
async function findDesktopCli(roots, exists = isFile, rel = ['claude.exe']) {
  const found = [];
  for (const root of roots) {
    for (const version of await listDir(root)) {
      if (!/^\d+(\.\d+)*$/.test(version)) continue;
      for (const hash of await listDir(path.join(root, version))) {
        const exe = path.join(root, version, hash, ...rel);
        if (exists(exe)) found.push({ version, exe });
      }
    }
  }
  found.sort((a, b) => compareVersions(b.version, a.version));
  return found.length ? found[0].exe : null;
}

/** 输出里最后一行有字的，用来说明失败原因 */
function lastLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

/**
 * 在隐藏的窗口里运行，收集输出：{ code, stdout, stderr, timedOut }；启动不了时报错。env 不给就用被控端自己的。
 * 超时就用 taskkill /T 连子进程一起结束（.cmd 经 cmd.exe 运行时，只结束 cmd.exe 的话里面的命令行还在改 Claude Code 的记录），
 * 等 taskkill 结束（或者输出管道都关了）再返回，免得调用方以为结束了、马上又运行一遍和没杀完的叠在一起；最多等 KILL_WAIT_MS
 */
function defaultRun(file, args, { timeoutMs, verbatim = false, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: verbatim, env });
    const out = [];
    const err = [];
    let done = false;
    let timedOut = false;
    let killWait = null;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killWait);
      fn(value);
    };
    const result = (code) => ({
      code,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
      timedOut,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      const giveUp = () => finish(resolve, result(null));
      killWait = setTimeout(giveUp, KILL_WAIT_MS);
      if (process.platform !== 'win32') {
        // macOS：命令行是直接运行的（没有 cmd.exe 那一层），结束它自己就行
        child.kill('SIGKILL');
        return;
      }
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      killer.once('exit', giveUp);
      killer.once('error', () => {
        child.kill();
        giveUp();
      });
    }, timeoutMs);
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => err.push(b));
    child.once('error', (e) => finish(reject, e));
    child.once('close', (code) => finish(resolve, result(timedOut ? null : code)));
  });
}

/**
 * @param {object} opts
 * @param {string} opts.bundleDir  随被控端带的插件市场目录（里面有 .claude-plugin\marketplace.json 和 remoteclaude\）
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.configDir]  Claude Code 的配置目录（默认 %CLAUDE_CONFIG_DIR%，没有是 ~\.claude，和命令行自己找的一样）
 * @param {string} [opts.stableDir]  插件拷到哪（默认 %LOCALAPPDATA%\RemoteClaude\claude-plugin）
 * @param {() => string[]} [opts.dataDirs]  正在运行的 Claude 用的数据目录，在里面也找自带的命令行
 * @param {string[]} [opts.desktopRoots]  Claude 桌面端放自带命令行的目录（默认每次找的时候由 desktopCliRoots 现列）
 * @param {(file: string, args: string[], o: {timeoutMs: number, verbatim?: boolean, env?: object}) => Promise<{code: number|null, stdout: string, stderr: string, timedOut: boolean}>} [opts.run]
 *   运行命令（默认 defaultRun）；Claude Code 命令行带上 env，和这里找配置目录用的是同一份环境变量
 * @param {(file: string) => boolean} [opts.exists]
 * @param {string} [opts.powershell]  读注册表里的 PATH 用（默认 Windows PowerShell 5.1）
 * @param {(msg: string) => void} [opts.log]
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.platform]  默认 process.platform；'darwin' 时按 macOS 找（见文件开头）
 */
function createPluginInstaller(opts) {
  const bundleDir = opts.bundleDir;
  const env = opts.env || process.env;
  const mac = (opts.platform || process.platform) === 'darwin';
  const macClaude = mac ? require('./platform/darwin/claude') : null;
  const configDir = opts.configDir || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const stableDir =
    opts.stableDir || (mac ? path.join(macClaude.supportDir(), 'claude-plugin') : path.join(localAppData, 'RemoteClaude', 'claude-plugin'));
  const desktopRoots = opts.desktopRoots || null;
  const dataDirs = opts.dataDirs || (() => []);
  const run = opts.run || defaultRun;
  const exists = opts.exists || isFile;
  const log = opts.log || (() => {});
  const timeoutMs = opts.timeoutMs || COMMAND_TIMEOUT_MS;
  const powershell = opts.powershell || defaultPowerShell(env);
  let installing = false;

  /** 登录 shell 的 PATH（macOS），问一次记下来；问不出来是空串，下次再问 */
  let shellPath = null;
  async function loginShellPath() {
    if (shellPath) return shellPath;
    const cmd = macClaude.loginShellCommand(env);
    try {
      const r = await run(cmd.file, cmd.args, { timeoutMs: PS_TIMEOUT_MS, env });
      const p = r.code === 0 ? macClaude.parseLoginShellPath(r.stdout) : '';
      if (p) shellPath = p;
      else log(`没问出登录 shell 的 PATH（${cmd.file}，退出码 ${r.code}），只用被控端自己的 PATH 和常见目录`);
      return p;
    } catch (err) {
      log(`没问出登录 shell 的 PATH：${err.message}`);
      return '';
    }
  }

  /** 找程序的目录：被控端自己的 PATH，再加注册表里系统的、用户的（读不到就只用自己的）；macOS 上是登录 shell 的和常见目录 */
  async function searchDirs() {
    if (mac) return pathDirs([env.PATH, await loginShellPath(), macClaude.extraBinDirs().join(':')], ':');
    const fromRegistry = await powershellLines(run, powershell, REGISTRY_PATH_SCRIPT, env);
    return pathDirs([env.PATH || env.Path, ...fromRegistry]);
  }

  async function findCli(dirs) {
    if (mac) return findOnPath(dirs, ['claude'], exists) || (await findDesktopCli(desktopRoots || macClaude.cliRoots(), exists, macClaude.CLI_IN_HASH));
    return findOnPath(dirs, ['claude.exe', 'claude.cmd'], exists) || (await findDesktopCli(desktopRoots || (await desktopCliRoots(env, dataDirs())), exists));
  }

  /**
   * 现在的状态。state：
   *   'no-bundle' 被控端里没有自带的插件；'no-node' 电脑上没有 Node.js（钩子跑不起来）；
   *   'no-cli' 要装或更新，但找不到 Claude Code 命令行；'missing' 没装；'disabled' 装了但停用了；
   *   'outdated' 有新版本；'damaged' 拷出来的那份没了或者和被控端带的不一样（比如 %LOCALAPPDATA% 被清过），
   *   重新拷一份就好；'current' 装好了。
   * from：插件市场指向别处时是那个地方（安装、更新都从那里拿），指向被控端拷出来的那份或者还没注册时是 null
   */
  async function status() {
    const bundled = await marketplaceVersion(bundleDir);
    if (!bundled) return { state: 'no-bundle' };
    const rec = await readRecords(configDir);
    const from = rec.source && !(rec.source.source === 'directory' && samePath(rec.source.path, stableDir)) ? describeSource(rec.source) : null;
    // 指向别处时那里的版本读不到（比如是 GitHub 仓库还没拉下来），就当和装着的一样
    const available = from ? (rec.location && (await marketplaceVersion(rec.location))) || rec.installed : bundled;
    const dirs = await searchDirs();
    const s = {
      bundled,
      available,
      installed: rec.installed,
      enabled: rec.enabled,
      registered: !!rec.source,
      from,
      damaged: !from && !!rec.source && (await marketplaceVersion(stableDir)) !== bundled,
      node: findOnPath(dirs, [mac ? 'node' : 'node.exe'], exists),
      cli: await findCli(dirs),
    };
    return { ...s, state: verdict(s) };
  }

  function verdict(s) {
    if (!s.node) return 'no-node';
    let todo = 'current';
    if (!s.installed) todo = 'missing';
    else if (!s.enabled) todo = 'disabled';
    else if (s.available && compareVersions(s.available, s.installed) > 0) todo = 'outdated';
    else if (s.damaged) todo = 'damaged';
    return todo !== 'current' && !s.cli ? 'no-cli' : todo;
  }

  /** 给页面看的：status() 再加 installing；正在装时不去读（Claude Code 可能正写到一半） */
  async function state() {
    if (installing) return { installing };
    try {
      return { ...(await status()), installing };
    } catch (err) {
      log(`看不出手机审批插件装没装：${err.message}`);
      return { state: 'unknown', installing };
    }
  }

  /**
   * 拷到旁边的 .new，把旧的挪成 .old，再把 .new 换上去，最后删 .old：旧文件不会留下，
   * 换的那一步失败（比如杀毒软件正占着文件）就把旧的挪回来，插件市场指着的目录不会没了。
   * 新的已经换上以后删 .old 失败不算装失败，只记日志，下次安装开头再删
   */
  async function copyBundle() {
    const rm = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    /** 删掉上次留下的；删不掉（比如杀毒软件占着）记一笔，这次换个名字用，不让整次安装失败 */
    const fresh = async (dir) => {
      try {
        await rm(dir);
        return dir;
      } catch (err) {
        const alt = `${dir}-${Date.now()}`;
        log(`删不掉上次留下的 ${dir}：${err.message}，这次改用 ${alt}`);
        return alt;
      }
    };
    const tmp = await fresh(stableDir + '.new');
    const old = await fresh(stableDir + '.old');
    try {
      for (const part of BUNDLE_PARTS) {
        await fs.promises.cp(path.join(bundleDir, part), path.join(tmp, part), { recursive: true });
      }
      const hadOld = fs.existsSync(stableDir);
      if (hadOld) await fs.promises.rename(stableDir, old);
      try {
        await fs.promises.rename(tmp, stableDir);
      } catch (err) {
        if (hadOld) {
          await fs.promises.rename(old, stableDir).catch((back) => {
            throw new Error(`${err.message}；把旧的从 ${old} 挪回去也失败了：${back.message}`);
          });
        }
        throw err;
      }
    } catch (err) {
      throw new Error(`把插件拷到 ${stableDir} 失败：${err.message}`);
    }
    log(`插件拷到了 ${stableDir}`);
    await rm(old).catch((err) => log(`删不掉换下来的旧插件 ${old}：${err.message}（不影响使用，下次安装时再删）`));
  }

  /** 运行 claude plugin <args>，没成功就报错，错误信息是给人看的中文 */
  async function claude(cli, args, what) {
    const full = ['plugin', ...args];
    log(`运行 ${cli} ${full.join(' ')}`);
    // npm 装的 claude.cmd 不能直接运行，要经 cmd.exe
    const viaCmd = /\.(cmd|bat)$/i.test(cli);
    let r;
    try {
      r = viaCmd
        ? await run(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[cli, ...full].map((a) => `"${a}"`).join(' ')}"`], { timeoutMs, verbatim: true, env })
        : await run(cli, full, { timeoutMs, env });
    } catch (err) {
      throw new Error(`${what}失败：启动不了 Claude Code 命令行 ${cli}（${err.message}）`);
    }
    const output = [r.stdout, r.stderr].map((s) => String(s || '').trim()).filter(Boolean).join('\n');
    log(`${what}：${r.timedOut ? '超时' : `退出码 ${r.code}`}${output ? '\n' + output.slice(-2000) : ''}`);
    if (r.timedOut) throw new Error(`${what}超时：${Math.round(timeoutMs / 1000)} 秒还没结束`);
    if (r.code !== 0) throw new Error(`${what}失败（退出码 ${r.code}）：${lastLine(r.stderr) || lastLine(r.stdout) || '没有输出'}`);
  }

  /** 装完核实没通过的原因 */
  function notDoneReason(s) {
    if (!s.installed) return 'Claude Code 的记录里插件没装上';
    if (!s.enabled) return 'Claude Code 的记录里插件没启用';
    if (s.damaged) return `${stableDir} 里的插件和被控端带的不一样`;
    return `Claude Code 的记录里插件还是 ${s.installed}（应该是 ${s.available}）`;
  }

  async function doInstall() {
    const s = await status();
    if (s.state === 'no-bundle') return { result: 'no-bundle', message: '被控端里缺少手机审批插件的文件，没法安装' };
    if (s.state === 'no-node') return { result: 'no-node', message: NO_NODE_MESSAGE };
    if (!s.cli) return { result: 'no-cli', message: NO_CLI_MESSAGE };
    if (s.from) {
      log(`插件市场 ${MARKETPLACE} 指向 ${s.from}，不改它，从那里装`);
      await claude(s.cli, ['marketplace', 'update', MARKETPLACE], '刷新插件市场');
    } else {
      await copyBundle();
      if (!s.registered) await claude(s.cli, ['marketplace', 'add', stableDir], '注册插件市场');
    }
    // plugin install 对装过的是重新启用（版本不变），所以没装、停用了都用它
    if (!s.installed || !s.enabled) await claude(s.cli, ['install', PLUGIN_ID], '安装插件');
    const after = await status();
    if (after.available && after.installed && compareVersions(after.available, after.installed) > 0) {
      await claude(s.cli, ['update', PLUGIN_ID], '更新插件');
    }
    const done = await status();
    if (done.state !== 'current') {
      const why = notDoneReason(done);
      log(`命令都成功了，但 ${why}（Claude Code 配置目录 ${configDir}）`);
      return { result: 'failed', message: `命令都运行成功了，但 ${why}，详情见被控端日志 host.log` };
    }
    log(`手机审批插件装好了：${done.installed}`);
    return {
      result: 'ok',
      version: done.installed,
      message: `手机审批插件装好了（${done.installed}）。已经开着的 Claude 会话不受影响，新开的会话才会用上`,
    };
  }

  /**
   * 安装、更新或重新启用。返回 { result, message, version? }，message 是给人看的一句话。result：
   *   'ok' 装好了（version 是装上的版本）；'failed' 哪一步出错了；'busy' 已经在装了；
   *   'no-bundle' / 'no-node' / 'no-cli' 同 status() 的 state
   */
  async function install() {
    if (installing) return { result: 'busy', message: '已经在安装手机审批插件了' };
    installing = true;
    try {
      return await doInstall();
    } catch (err) {
      log(err.message);
      return { result: 'failed', message: err.message };
    } finally {
      installing = false;
    }
  }

  return { state, status, install, stableDir, configDir };
}

module.exports = {
  createPluginInstaller,
  compareVersions,
  marketplaceVersion,
  powershellLines,
  defaultPowerShell,
  REGISTRY_PATH_SCRIPT,
  pathDirs,
  findOnPath,
  findDesktopCli,
  desktopCliRoots,
  lastLine,
  defaultRun,
  BUNDLE_PARTS,
  MARKETPLACE,
  PLUGIN_ID,
};
