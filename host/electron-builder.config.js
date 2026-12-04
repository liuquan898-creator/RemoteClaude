'use strict';
/**
 * 被控端安装程序的打包配置（electron-builder）。用法：npm run dist，或者经 scripts/release.js。
 *
 * 应用标识不写在仓库里，从本机的打包配置读（deploy/prod/build.json，见 scripts/build-config.js 和 docs/08 第 1 节）。
 * 安装包里不带任何服务器地址：装好后在被控端窗口的登录页填，地址存在用户自己的 config.json 里。
 * 升级地址运行时由登录的服务器推出来（main.js 的 getFeed），这里的 publish 只用来让打包工具生成 latest.yml，
 * 写的是占位地址，不会被用到
 */
const buildConfig = require('../scripts/build-config').load();
const { BUNDLE_PARTS } = require('./plugininstall');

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
    'hostcmd.js',
    'winlist.js',
    'winorder.js',
    'unlockkey.js',
    'unlocksecret.js',
    'unlockpipe.js',
    'unlockpipe-native.js',
    'lockstate.js',
    'sessioninfo.js',
    'unlockinstall.js',
    'plugininstall.js',
    'firstsetup.js',
    'files.js',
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
    'desktop.js',
    'screenguard.js',
    'tiler/**',
    'sessions/**',
    'approvals/**',
    'assets/**',
  ],
  asarUnpack: ['sessions/*.ps1', 'node_modules/koffi/**'],
  // 解锁服务的源码和安装脚本（docs/06），被控端窗口里点"安装"时用；vdd 是一起装的虚拟屏驱动（docs/11）。
  // 放在 resources\unlock-service，不进 asar：PowerShell、C# 编译器和驱动安装要读真的文件。
  // 手机审批用的 Claude Code 插件（docs/09 第 8 节）放在 resources\claude-plugin，也不进 asar：要拷出去给 Claude Code 用。
  // 只带插件市场的说明和插件本身（plugininstall.js 的 BUNDLE_PARTS），不带测试
  extraResources: [
    { from: 'unlock-service', to: 'unlock-service', filter: ['UnlockService.cs', 'install.ps1', 'vdd/**'] },
    { from: '../claude-plugin', to: 'claude-plugin', filter: BUNDLE_PARTS.map((part) => `${part}/**`) },
  ],
  win: {
    target: ['nsis'],
    icon: 'assets/icon.png',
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
