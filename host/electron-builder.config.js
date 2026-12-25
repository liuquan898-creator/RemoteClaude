'use strict';
/**
 * 被控端安装程序的打包配置（electron-builder）。用法：npm run dist，或者经 scripts/release.js。
 *
 * 应用标识不写在仓库里，从本机的打包配置读（deploy/prod/build.json，见 scripts/build-config.js 和 docs/08 第 1 节）。
 * 安装包里不带任何服务器地址：装好后在被控端窗口的登录页填，地址存在用户自己的 config.json 里。
 * 升级地址运行时由登录的服务器推出来（main.js 的 getFeed），这里的 publish 只用来让打包工具生成 latest.yml，
 * 写的是占位地址，不会被用到
 *
 * macOS（docs/12 第 6 节）：npm run dist:mac 出 dmg。没有苹果开发者证书，用临时签名（identity '-'），不公证；
 * 第一版不自动升级。解锁服务是 Windows 的东西，Mac 的包里不带
 */
const buildConfig = require('../scripts/build-config').load();
const { BUNDLE_PARTS } = require('./plugininstall');

/**
 * Mac 的应用图标要 .icns（或者至少 512×512 的 png），仓库里的 assets/icon.png 是 256×256：
 * 在 Mac 上打包时用系统自带的 sips、iconutil 现做一个放在 dist/.icon 里，不往仓库里放二进制文件。
 * 做不出来就用 Electron 默认的图标，不影响打包
 */
function macIcon() {
  if (process.platform !== 'darwin') return undefined;
  const fs = require('fs');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const src = path.join(__dirname, 'assets', 'icon.png');
  const out = path.join(__dirname, 'dist', '.icon', 'icon.icns');
  try {
    if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) return out;
    const set = path.join(__dirname, 'dist', '.icon', 'icon.iconset');
    fs.rmSync(set, { recursive: true, force: true });
    fs.mkdirSync(set, { recursive: true });
    for (const size of [16, 32, 64, 128, 256]) {
      execFileSync('/usr/bin/sips', ['-z', String(size), String(size), src, '--out', path.join(set, `icon_${size}x${size}.png`)], { stdio: 'ignore' });
      if (size <= 128) {
        execFileSync('/usr/bin/sips', ['-z', String(size * 2), String(size * 2), src, '--out', path.join(set, `icon_${size}x${size}@2x.png`)], { stdio: 'ignore' });
      }
    }
    execFileSync('/usr/bin/iconutil', ['-c', 'icns', set, '-o', out], { stdio: 'ignore' });
    return out;
  } catch {
    return undefined;
  }
}

module.exports = {
  appId: buildConfig.hostAppId,
  productName: 'RemoteClaude Host',
  copyright: 'RemoteClaude',
  artifactName: 'RemoteClaude-Host-Setup-${version}.${ext}',
  directories: {
    output: 'dist',
  },
  files: [
    'package.json',
    'main.js',
    'preload.js',
    'renderer.html',
    'renderer.css',
    'renderer.js',
    'sdp.js',
    'streamstats.js',
    'hostcmd.js',
    'managed.js',
    'winlist.js',
    'winorder.js',
    'claudewindow.js',
    'claudehomes.js',
    'claudeprocs.js',
    'unlockkey.js',
    'unlocksecret.js',
    'unlockpipe.js',
    'unlockpipe-native.js',
    'lockstate.js',
    'sessioninfo.js',
    'unlockinstall.js',
    'plugininstall.js',
    'pluginauto.js',
    'firstsetup.js',
    'bootlock.js',
    'files.js',
    'downloads.js',
    'account.js',
    'serveraddress.js',
    'win32.js',
    'updater.js',
    'logfile.js',
    'clipwatch.js',
    'controlsession.js',
    'vdisplay.js',
    'privacy.js',
    'dialogwatch.js',
    'sidecards.js',
    'desktop.js',
    'screenguard.js',
    'elevated.js',
    'elevatedinput.js',
    'hitpoint.js',
    'touchpan.js',
    'inputqueue.js',
    'videoencode.js',
    'wakeinfo.js',
    'power.js',
    // 平台层（docs/12 第 1 节）：Windows、macOS 各自的系统接口
    'platform/**',
    'tiler/**',
    'sessions/**',
    'approvals/**',
    'popups/**',
    'assets/**',
  ],
  asarUnpack: ['sessions/*.ps1', 'popups/*.ps1', 'node_modules/koffi/**'],
  // 解锁服务的源码和安装脚本（docs/06），被控端窗口里点"安装"时用；vdd 是一起装的虚拟屏驱动（docs/11）。
  // 放在 resources\unlock-service，不进 asar：PowerShell、C# 编译器和驱动安装要读真的文件。
  // 手机审批用的 Claude Code 插件（docs/09 第 8 节）放在 resources\claude-plugin，也不进 asar：要拷出去给 Claude Code 用。
  // 只带插件市场的说明和插件本身（plugininstall.js 的 BUNDLE_PARTS），不带测试
  extraResources: [
    ...(process.platform === 'darwin' ? [] : [{ from: 'unlock-service', to: 'unlock-service', filter: ['UnlockService.cs', 'install.ps1', 'vdd/**'] }]),
    { from: '../claude-plugin', to: 'claude-plugin', filter: BUNDLE_PARTS.map((part) => `${part}/**`) },
  ],
  win: {
    target: ['nsis'],
    icon: 'assets/icon.png',
  },
  mac: {
    target: ['dmg'],
    icon: macIcon(),
    category: 'public.app-category.developer-tools',
    // 临时签名：没有开发者证书。每次重新打包签名都会变，系统设置里的"屏幕录制""辅助功能"要重新授权（docs/12 第 6 节）
    identity: '-',
    hardenedRuntime: false,
    gatekeeperAssess: false,
    artifactName: 'RemoteClaude-Host-${version}-mac-${arch}.${ext}',
    extendInfo: {
      // 系统弹"想要控制这台电脑""想要录制屏幕"时的应用名旁边能看到这句
      NSAppleEventsUsageDescription: 'RemoteClaude 被控端要操作你已启用的 Claude 和 Codex 桌面窗口',
    },
  },
  dmg: {
    title: 'RemoteClaude Host ${version}',
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    runAfterFinish: true,
    shortcutName: 'RemoteClaude 被控端',
    uninstallDisplayName: 'RemoteClaude 被控端',
    deleteAppDataOnUninstall: false,
  },
  publish: [
    {
      provider: 'generic',
      url: 'https://rc.example.com/download/host',
    },
  ],
  electronLanguages: ['zh-CN', 'en-US'],
};
