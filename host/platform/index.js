'use strict';
/**
 * 平台层（说明见 docs/12-macos-host.md 第 1 节）：被控端里和操作系统有关的部分都从这里拿。
 *
 *   - Windows（platform/win32.js）：原样接上 win32.js、tiler/、解锁服务、虚拟屏、隐私屏、防录屏这些 Windows 才有的模块，
 *     行为和抽出平台层以前一样。
 *   - macOS（platform/darwin/）：koffi 调 CoreGraphics 和辅助功能 API；Windows 才有的功能在 features 里标成没有，
 *     手机点到时回 unsupportedCode。
 *
 * 两边导出同样的字段：
 *   name、label          'win32' / 'darwin'，给人看的名字
 *   native               窗口枚举、切前台、注入输入、剪贴板序号、锁屏（函数名和 win32.js 一样，main.js 的输入流程两边共用）
 *   features             这个平台有哪些功能（见各自的文件）
 *   unsupportedCode      平台不支持的功能回给控制端的错误码（Windows 上用不到）
 *   targets(list)        配置里的 targets 整理成这个平台认的名字
 *   pasteNewline         粘贴多行文字时剪贴板里的换行
 *   orderedMonitors()    窗口列表排序用的显示器（winorder.js）
 *   sessionInfo()        远程桌面会话的信息（lockstate.js），Mac 上没有
 *   createUnlockPipe()   和解锁服务说话的管道（Mac 上没有服务，是被控端自己往锁屏密码框里输，platform/darwin/unlock.js）
 *   isClaudeCodeExe(p)   进程的可执行文件是不是 Claude Code 命令行（确认框提醒判断会话还在不在）
 *   claudeHomes()        正在运行的 Claude 用的目录 { configDirs, dataDirs }（claudehomes.js），没在运行时都是空的；
 *                        Mac 上认不出别的配置目录，总是报默认的那个
 */
module.exports = process.platform === 'darwin' ? require('./darwin') : require('./win32');
