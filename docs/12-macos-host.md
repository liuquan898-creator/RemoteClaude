# 12 macOS 被控端

被控端（`host/`）在 macOS 上也能跑：手机 App、网页控制端看、操作这台 Mac 上的 Claude 桌面端会话窗口，审批这台 Mac 上 Claude Code 的工具调用。协议、服务器、手机 App 都没改，控制端看到的是一台普通的电脑；只多了一个错误码 `mac-unsupported`（第 7 节）。

和 Windows 版是同一套代码：Windows 专用的部分抽成了平台层，Windows 上的行为没变。

## 1. 平台层

`host/platform/index.js` 按 `process.platform` 选一边，`main.js` 和操作系统有关的都从它拿：

| 文件 | 内容 |
|---|---|
| `platform/index.js` | 选平台；列出两边都要导出的字段 |
| `platform/win32.js` | Windows：原样接上 `win32.js`、`tiler/`、`sessioninfo.js`、`unlockpipe.js` 这些（它们一加载就用 koffi 打开 user32.dll 等系统库，只能在 Windows 上 require） |
| `platform/darwin/index.js` | macOS 平台对象：哪些功能有、从手机解锁的管道、窗口排序和看整块屏用的显示器、会话界面自动化的运行器 |
| `platform/darwin/unlock.js` | 从手机解锁：往锁屏的密码框里输密码，对 `main.js` 来说是一个只认 `STATUS`、`UNLOCK` 的"解锁服务"（第 3 节"从手机解锁"） |
| `platform/darwin/native.js` | koffi 调 CoreGraphics、辅助功能（AX）、objc：枚举窗口、切前台、注入输入、剪贴板序号、锁屏。导出的函数名和 `win32.js` 一样，`main.js` 的输入流程两边共用 |
| `platform/darwin/keys.js` | 键名 → Mac 虚拟键码、修饰键映射（纯函数） |
| `platform/darwin/claude.js` | Claude 桌面端的数据目录、日志、自带命令行在哪，登录 shell 的 PATH（纯函数） |
| `sessions/mac-ui.js` | 替用户点 Claude 界面，对应 Windows 的 `claude-ui.ps1` |

平台对象的 `features` 说明这个平台有哪些功能（看整块桌面、平铺、解锁、要不要装解锁服务、锁屏、虚拟屏、隐私屏、防录屏、自动升级、"建议的任务"卡片、"系统权限"那一栏），`main.js` 按它分开。Windows 上全是有（除了"系统权限"那一栏），走的还是原来的代码；Mac 上有看整块桌面、从手机解锁（不用装解锁服务，`unlockService` 是 `false`）、锁屏和"系统权限"那一栏。

Windows 上的改动只有这些，行为都和以前一样：

- `main.js` 里的 `win32.xxx` 改成 `native.xxx`（Windows 上就是同一个 `win32.js`）；`require('./tiler').orderedMonitors()`、`require('./sessioninfo')`、`require('./unlockpipe')` 改成经平台层拿。
- `ensureFront` 切完前台多看一个 `native.FRONT_WAIT_MS`，Windows 的 `win32.js` 没有这一项，还是只看一次。
- 粘贴多行文字时剪贴板里的换行取 `platform.pasteNewline`，Windows 上还是 CRLF。
- `hostcmd.js` 让主进程除了 true、false 也能回一个错误码字符串（Mac 用）；Windows 上主进程回的还是布尔值。
- `sessions/index.js` 认 Claude 窗口时多认一个类名 `AXStandardWindow`（Mac 平台层给的），Windows 上的窗口不会是这个名字。
- 审批目录、插件安装、Claude 的日志和数据目录多了 macOS 的分支，Windows 的路径不变。
- 看整块屏：`desktop.matchScreens` 认显示器的缩放倍数（`scale`，Windows 的显示器不带，当 1 倍）；`main.js` 只在 Windows 上用 `screen.dipToScreenRect`；选屏时没有采集源、电脑又锁着，回一份没有采集源的（第 3 节"看整块显示器"）；有采集源时和以前一样。
- 打包配置多了 `mac`、`dmg` 两节和 `platform/**`；在 Mac 上打包时不带解锁服务。

## 2. 系统权限

| 权限 | 用来做什么 | 没有时 |
|---|---|---|
| 屏幕录制 | 采集 Claude 窗口的画面、读别的程序的窗口标题 | 画面是黑的或采集失败，列表可能是空的 |
| 辅助功能 | 注入鼠标键盘（CGEvent）、切前台、按窗口的关闭按钮、点 Claude 界面（打开、新建会话，确认框） | 远程点击、打字没反应（系统悄悄丢掉），切不了前台 |

被控端窗口里有"系统权限"一栏，缺哪个显示哪个，点"去授权"会弹系统的授权框并打开"系统设置 > 隐私与安全性"的那一页。**授权屏幕录制以后要退出被控端（托盘菜单"退出"）再打开才生效。**

另外几个第一次用到时系统会问的：

- **"下载"文件夹**：手机发来的文件默认存在 `~/Downloads/RemoteClaude`（配置 `fileDir` 可以改）。
- **钥匙串**：登录令牌用 Electron 的 `safeStorage` 加密，Mac 上密钥存在钥匙串里。临时签名的包每次重新打包后签名都变，打开时系统会问"要使用钥匙串中的机密信息"，点"始终允许"；点了拒绝就解不开登录状态，要重新登录。
- **"桌面"、"文稿"文件夹**：从源码运行而仓库放在桌面上时，单独启动的 Electron 要读仓库里的文件。

**电脑锁着、没人在电脑前时不要第一次启动被控端**：系统的授权框没人点，被控端会一直卡在那一步（开发时还碰到过：同一时刻别的程序的权限检查也跟着排队，终端里新开的 shell 都卡住，结束被控端就好了）。

授权记在哪个程序名下：

| 怎么运行 | 系统把权限算在 |
|---|---|
| 装好的 dmg 版 | RemoteClaude Host |
| 在"终端"里 `npm run host` | 终端（要给"终端"屏幕录制和辅助功能，终端里跑的别的程序也就有了） |
| `open -n -a host/node_modules/electron/dist/Electron.app --args "$PWD/host"` | Electron（只给它） |

## 3. 窗口、画面、输入

**认窗口**。`CGWindowListCopyWindowInfo` 列出所有窗口，只要进程的 bundle id 或可执行文件名在白名单里（默认 Claude 桌面端 `com.anthropic.claudefordesktop`；配置里的 `claude.exe` 自动换成它，所以从 Windows 拷过来的配置照样能用）、普通窗口层（layer 0）的。再和辅助功能里这个程序的窗口列表（`AXWindows`，用私有但稳定的 `_AXUIElementGetWindow` 对上窗口编号）对一下：

- 在屏幕上的、最小化的、程序被隐藏（Command+H）的都列；
- Claude 关掉会话窗口后只是藏起来留着复用，这种不在 `AXWindows` 里，不列；
- 别的桌面空间（Space）上的窗口也不在里面，列不出来（已知限制）。

窗口编号就是 CGWindowID，协议里的 `hwnd` 就用它。Electron 在 Mac 上的窗口采集源 id 也是 `window:<CGWindowID>:0`，采集的代码两边一样。坐标用全局"点"坐标（和 CGEvent 一样），给控制端的窗口尺寸乘上显示器的缩放倍数换成像素（协议文档 2.4 要的是像素）。

**安全约束**（`native.js` 开头，和 `win32.js` 一样严）：

1. 只认白名单进程的普通窗口：枚举、采集、输入三处都核对。
2. 前台不是目标窗口就丢掉输入：前台程序（`NSWorkspace.frontmostApplication`）就是它的进程，而且这个进程的焦点窗口（`AXFocusedWindow`，和 Windows 的 `GetForegroundWindow` 一样是接收键盘的那个）就是它。同一个 Claude 进程的别的会话窗口不算。
3. 鼠标落点必须在目标窗口上：问系统落点处是什么（辅助功能的命中测试 `AXUIElementCopyElementAtPosition`，和 Windows 的 `WindowFromPoint` 一样），它所在的窗口是目标窗口才注入；同一进程弹出的菜单、下拉（不属于哪个窗口、或者不在普通窗口层）也算，别的会话窗口、别的程序都不算（回 `covered`）。

后两条一开始是按窗口列表的前后顺序自己算的，真机自测时都错了（2026-12-04）：Claude 在会话窗口的角上还盖着几十像素大小的小窗口（同一进程、普通窗口层），"这个进程最前面的窗口"是它，会话窗口明明在前台也切不过去；程序坞在整个屏幕上盖着一个透明、点得穿的窗口（第 20 层），按列表算哪里都"被挡住"。所以改成问系统。

**切前台**：取消隐藏、还原最小化、`AXRaise`、`AXMain`、`AXFrontmost`，不行再 `NSRunningApplication activateWithOptions:`。macOS 切前台是异步的，`ensureFront` 最多再等 0.5 秒。

**输入**：`CGEventPost` 到 HID 层，事件上带标记 `RCLD`（`kCGEventSourceUserData`）。

- 鼠标：按住键时的移动发"拖动"事件，拖选文字才有效；同一个键 0.5 秒内在差不多的位置再按，点击次数加一（双击选词、三击选段）。
- 滚轮：Windows 的一格（120）换成 100 像素的像素滚动，往上、往右为正。
- 按键：协议的修饰键位 **1 = Ctrl → Command**、2 = Shift、4 = Alt → Option、**8 = Win → Control**。手机上的全选、复制、粘贴、撤销、Ctrl+= 放大字体发的都是 Ctrl，在 Mac 上要按 Command 才是同一个意思；网页控制端在 Mac 浏览器里按 Command 发的也是这一位。修饰键只放在事件标志里，不单独按下松开，中途出错也不会卡住修饰键。
- 文字：短的逐字用 `CGEventKeyboardSetUnicodeString` 注入；多行或超过 40 字走剪贴板加 Command+V（换行用 LF）。
- 锁屏：`SACLockScreenImmediate`（login.framework），不行就按 Control+Command+Q。锁屏状态看 `CGSessionCopyCurrentDictionary` 的 `CGSSessionScreenIsLocked`。
- 叫醒显示器：`IOPMAssertionDeclareUserActivity`，不动指针。

**从手机解锁**（协议文档 2.9、4.6，手机上和 Windows 一样点"解锁"、输密码，也能"记住密码"）。Windows 上密码交给以 SYSTEM 身份运行的解锁服务（[06](06-unlock-service.md)）；Mac 的锁屏就在这个用户自己的图形会话里，被控端有辅助功能权限，自己往锁屏的密码框里输（`platform/darwin/unlock.js`），不用另外装东西：

- 平台层给 `main.js` 的"解锁服务管道"只认两条命令：`STATUS` 回 `OK locked=0/1`（所以锁着时 `lock` 里 `unlock` 是 `true`，手机上有"解锁"按钮），`UNLOCK <base64>` 回 `OK` 或 `ERR <码>`；接回、隐私屏、虚拟屏这些命令回"不支持"。`lockstate.js`、`main.js` 的解锁流程、记住密码（`safeStorage`，Mac 上存在钥匙串里）都和 Windows 共用。
- 步骤：叫醒显示器 → 等 1.5 秒 → 指针原地动一下露出密码框 → 等 0.7 秒 → 一个字一个字地敲（每个字间隔 30 毫秒，事件里带美式键盘上的键码、Shift 和这个字本身）→ 回车 → 最多等 8 秒看 `CGSSessionScreenIsLocked` 变没变。
- 每敲一个字之前都看一眼：屏幕已经解开了（电脑前有人解开的）就停下回 `not-locked`，不把剩下的字敲进别的程序；这个用户的会话不在屏幕上（`kCGSSessionOnConsoleKey` 是 false，快速切换用户后屏幕上是别人的登录界面）回 `no-logon-screen`，一个字都不输。
- 回车后还锁着回 `still-locked`（多半是密码不对）。15 分钟里失败 3 次先不试（`rate-limited`），和 Windows 的解锁服务一样；注入不了（没有辅助功能权限）回 `failed`，不算密码错。
- 密码不写日志、不保存（选了"记住密码"的除外，和 Windows 一样只存密文）。
- 电脑整机睡着（不只是显示器睡着）时被控端不在线，手机上看到的是电脑离线，解不了；要从手机解锁，电脑得醒着（接着电源、"防止自动进入睡眠"）。

**看整块显示器**（协议文档 2.11，手机上的"电脑桌面"页签）。配置里写 `"desktop": false` 可以关掉，和 Windows 一样。

- 显示器从 Electron 的 `screen.getAllDisplays()` 取（`desktop.macMonitors`）：Mac 没有 Windows 那样的 `\\.\DISPLAY3` 编号，按从左到右（同样靠左的从上到下）编成 1、2、3，标题是"屏幕 1"这样。显示器的排列改了，编号跟着变。
- Electron 在 Mac 上的显示器坐标就是全局点坐标（和 CGEvent 一样），屏幕采集源的 `display_id` 就是显示器的 id，直接对上，不用 Windows 上那样换算物理像素。
- 给控制端的 `width`、`height` 是采集到的画面的像素（点 × 缩放倍数，Retina 是 2）；发送时按它算 `desktopMaxSize` 的缩放。`x`、`y` 是点坐标（Mac 上混着不同缩放的屏时没有统一的像素坐标）。
- 输入：点击、滚轮的坐标换成这块屏上的点坐标，`CGEventPost` 注入，不切前台、不做命中测试，点到哪个窗口就是哪个；按键、文字交给前台程序的焦点窗口。和看单个窗口一样要辅助功能权限，采集要屏幕录制权限，不用另外授权。
- **锁屏**：Mac 锁屏（显示器睡着）时系统一个屏幕采集源都不给（2026-12-04 实测），列表里的屏没有缩略图。这时选屏，被控端照锁屏时看窗口那样先只建连接，手机显示电脑锁着；从手机解锁或在电脑前解锁以后自动出画面。看着的时候锁了屏也一样，解锁后自动恢复。

**剪贴板回传**：`NSPasteboard` 的 `changeCount` 当序号；带 `org.nspasteboard.ConcealedType`（密码管理器的约定）的不发。`TransientType` 只是"别记进剪贴板历史"（比如豆包输入法的跨设备剪贴板就带它），照常发。

## 4. 会话（浏览、打开、新建、关闭、确认框）

- **会话目录**：读 Claude 数据目录里的记录，格式和 Windows 一样。数据目录是 `~/Library/Application Support/Claude`；Claude 用 `--user-data-dir` 启动的（多账号启动器常这么做），以正在运行的 Claude 的启动参数为准（`claude.js` 读 `ps`）。
- **点界面**：`sessions/index.js` 的打开、新建、关闭、确认框流程两边共用，点界面的那一步（`runUi`）在 Mac 上是 `sessions/mac-ui.js`，动作名、参数、返回的 JSON 和 `claude-ui.ps1` 一样。每次另起一个进程跑一次（Claude 卡住时卡的是它，30 秒结束），用辅助功能接口按按钮，不动鼠标键盘。
  - 这个进程是被控端主程序自己以 Node 方式跑的（`ELECTRON_RUN_AS_NODE`），不是 utilityProcess：utilityProcess 跑的是 Electron Helper，从源码运行时系统不把给主程序的"辅助功能"授权算给它，每次都回 `no-permission`，手机上显示"没能打开（没权限）"（2026-12-21 实测，主程序查出来是已授权的）。
  - Claude 是 Electron 程序，网页内容的辅助功能树默认不给，先在 Claude 的程序元素上设 `AXManualAccessibility`。
  - "在新窗口中新建会话"在 Mac 上是系统菜单栏"文件"里的一项，直接按菜单项（不用打开菜单）。打开会话的"更多选项 > 打开方式 > 新建窗口"、选环境、确认框的按钮在网页内容里，和 Windows 是同一套界面文字（简体中文、英文）。
  - 关闭窗口按窗口自己的关闭按钮（`AXCloseButton`）。
  - 打开会话的"更多选项 > 打开方式 > 新建窗口"每一轮看界面上现在有什么再按：主窗口刚收到打开会话的链接时界面还在重画，刚打开的菜单会被关掉；"更多选项"是开关，菜单开着时再按会把它关上，所以只在菜单没开时按它（真机自测时一步步按死了的写法卡在"打开方式"上）。
  - 子进程写完结果（回调）再退出，被控端等输出读完再看结果：macOS 上写管道是异步的，动作很快做完时结果会丢在半路（真机自测时窗口开出来了，被控端却报失败）。
  - 排查：`node host/sessions/mac-ui.js --Action dump --Hwnd <窗口编号>` 把窗口的辅助功能树打到 stderr（`--Menu 1` 打菜单栏）。要从有辅助功能权限的终端运行。
- **手机打开的窗口调成竖的**（`phonewindow.js`）：Claude 开出来的会话窗口是 900×700，Mac 版又没有平铺，在竖屏手机上字很小。从手机打开、新建会话时把窗口调成 480×900（配置 `phoneWindow`，写 `false` 关掉），收在所在显示器的可用范围里。主窗口不动；本来就开着的会话窗口只在还是 900×700 时调，别的大小当成人摆的。
  - Claude 的会话窗口最窄 400（2026-12-21 实测）。
  - 窗口被别的窗口整个挡住时 Claude 不重画，调完里面还是按原来的宽度排的，右边的字被切掉，所以调完会把它提到最前面。
- **确认框提醒**：读 `~/Library/Logs/Claude/main.log`，日志写法和 Windows 一样。
- **新建环境**（在手机上浏览电脑的文件夹）第一版没做，回 `mac-unsupported`。

## 5. 手机审批

- 审批目录：`~/Library/Application Support/RemoteClaude/approvals`。插件的钩子（`claude-plugin/remoteclaude/scripts/lib.js` 的 `approvalsDir`）和被控端（`host/approvals/index.js` 的 `defaultDir`）用同一个算法，`host/test/approvals.test.js` 核对两边在 Windows、macOS 上算出来一样。Windows 上还是 `%LOCALAPPDATA%\RemoteClaude\approvals`。
- 插件安装（被控端窗口的"手机审批插件"一栏，装好的 dmg 版每次启动时检查、没装就自动装，[09](09-approvals.md) 8.2）：插件拷到 `~/Library/Application Support/RemoteClaude/claude-plugin`，再用 Claude Code 命令行注册。从 Finder、Dock 打开的程序拿不到终端里的 PATH，nvm、Homebrew 装的 node、claude 都找不到，所以找它们时还问一次登录 shell 的 PATH，再加 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 这些常见位置；PATH 上没有 `claude` 就用 Claude 桌面端自带的（`<数据目录>/claude-code/<版本>/<哈希>/claude.app/Contents/MacOS/claude`）。
- 插件装到哪个 Claude Code 配置目录：和命令行一样看 `CLAUDE_CONFIG_DIR`，没有就是 `~/.claude`。

## 6. 打包

```bash
npm --prefix host run dist:mac
```

在 `host/dist/` 得到 `RemoteClaude-Host-<版本>-mac-<架构>.dmg`，架构跟打包的这台 Mac 一样（Intel 是 x64，Apple 芯片是 arm64）。

- **没有苹果开发者证书，用临时签名**（`identity: '-'`），不公证。第一次打开时系统说"无法验证开发者"：在"应用程序"里右键点它选"打开"，或者在"系统设置 > 隐私与安全性"里点"仍要打开"。也可以 `xattr -dr com.apple.quarantine "/Applications/RemoteClaude Host.app"`。
- **每次重新打包、重新安装后，都要重新授权屏幕录制和辅助功能**：临时签名每次都不一样，系统当它是另一个程序。系统设置里旧的那一项还开着也不算数，先用"−"删掉再重新添加（或者 `tccutil reset ScreenCapture <应用标识>`、`tccutil reset Accessibility <应用标识>`），然后重新打开被控端。钥匙串也会再问一次（第 2 节）。
- 第一版不自动升级：托盘菜单里显示"版本 x（不自动升级）"，控制端看到的升级状态是 `dev`。新版本要手动下载 dmg 覆盖安装。`scripts/release.js` 只管 Windows 安装包和安卓 App。
- Mac 的包里不带解锁服务（Windows 的东西），带手机审批插件。

## 7. Mac 版没有的功能

手机点到时被控端回 `mac-unsupported`（协议文档 2.9、4.6），控制端不认这个码，显示成"操作失败（mac-unsupported）"或"解锁失败（mac-unsupported）"，不会崩。

| 功能 | Mac 上 |
|---|---|
| 远程桌面断开后接回 | 不做（Mac 上没有远程桌面会话这回事）。从手机解锁是有的，见第 3 节 |
| 虚拟屏、隐私屏 | 不做。`host-state` 的 `privacy` 总是 `false`；开隐私屏回 `mac-unsupported` |
| 窗口平铺 | 不做。`tile.available` 是 `false`，平铺命令回 `mac-unsupported`。从手机打开的会话窗口会调成竖的，见第 4 节 |
| 新建环境 | 第一版没做，`list-dirs`、`mkdir`、`new-env` 回 `mac-unsupported` |
| 自动升级 | 第一版不做，状态是 `dev` |
| 锁屏、从手机解锁 | 有（`lock`、`lock-now`、`unlock`，第 3 节） |

## 8. 已知限制

- 别的桌面空间（Space）上的 Claude 窗口列不出来；全屏的 Claude 窗口在它自己的空间里，同理。
- 远程点击、打字会把那个会话窗口切到最前，和 Windows 一样占用电脑的鼠标键盘。
- 按窗口采集看不到系统的右键菜单、文件选择框这类独立弹窗（看整块屏时看得到）。
- 看整块屏时看到的是当前的桌面空间；锁屏时没有画面（解开以后自动出来）。
- 从手机解锁靠往锁屏上注入按键，要辅助功能权限；手机 App 的解锁输入框写的是"Windows 登录密码或 PIN"，在 Mac 上输 Mac 的登录密码就行。
- 认 Claude 界面上的文字（简体中文、英文），Claude 升级后可能要跟着修，排查用 `mac-ui.js --Action dump`。

## 9. 自测记录

2026-12-04，一台 Intel Mac（macOS 15.8.1），Claude 桌面端 7.37095.0（界面是简体中文，用 `--user-data-dir` 启动的多账号版本），开着豆包输入法（拼音）。被控端从源码运行（自测副本放在"桌面"以外，用 `open -n -a .../Electron.app` 启动，权限给 Electron），连正式服务器；控制端是网页控制端，开在另一个 Electron 窗口里（Claude 的内置浏览器面板没有 WebRTC，连不上画面）。

| 项目 | 结果 |
|---|---|
| 系统权限 | 被控端窗口里点"去授权"弹系统框、开系统设置；授权屏幕录制后重启被控端生效。辅助功能第一次没生效，在系统设置里关掉再打开就好了 |
| 登录、上线 | 填服务器地址、登录；网页上看到这台 Mac |
| 窗口列表 | 列出 Claude 的会话窗口和主窗口，带缩略图；主窗口不能关（`closable: false`）；关掉的会话窗口（Claude 藏起来的）不列 |
| 看画面 | 画面清楚；采集到的画面正好是窗口大小 × 2（Retina），没有阴影边，坐标对得上 |
| 点击 | 点输入框、点环境列表里的项、悬停出现按钮再点，都落在对的位置；先修了第 3 节说的前台判断和命中测试 |
| 滚轮 | 方向、幅度正确 |
| 打字 | "Mac 被控端打字测试 abc 123 😀"一字不差（逐字注入，输入法没拦） |
| 快捷键 | Ctrl+A（Mac 上是 Command+A）加退格清空输入框 |
| 多行文字 | 走剪贴板加 Command+V，换行对 |
| 发文件 | 存到 `~/Downloads/RemoteClaude`，路径填进输入框 |
| 发图片 | 粘贴成 Claude 输入框里的图片附件 |
| 剪贴板回传 | Mac 上新复制的文字到了控制端 |
| 全部会话 | 按环境分组列出这台 Mac 上的会话（数据目录从 Claude 的启动参数里找到） |
| 新建会话 | 按菜单栏"文件 > 在新窗口中新建会话"开出新窗口，环境自动选好（换着选过两个环境） |
| 打开会话 | 先修了第 4 节说的两处，之后"打开方式 > 新建窗口"开出这个会话的窗口，0.2 秒显示出来 |
| 关闭会话窗口 | 关掉、从列表里消失，会话还在"全部会话"里 |
| 手机审批 | 被控端窗口里点"安装"装好插件（从登录 shell 的 PATH 找到 nvm 装的 claude）；新开的会话用 AskUserQuestion 提问，网页上出现审批，选 B 提交，Claude 拿到 B 接着做完 |
| 确认框提醒 | 插件没管到的提问（插件装好以前开的会话），等 10 秒提醒手机，电脑上答了以后收回提醒 |
| 新建环境 | 回 `mac-unsupported`，网页显示"没能打开这个文件夹（mac-unsupported）"，没崩 |
| 看整块显示器 | 后来补做的（同一天，安卓 App）：内建视网膜屏对上采集源，报 3360×2100（1680×1050 点 × 2）；锁屏、显示器睡着时系统一个屏幕采集源都不给，所以改成锁着时先只建连接、解锁后出画面。手机上选"屏幕 1"，电脑前解锁后画面出来，点击、滚轮、打字正常 |
| 网页菜单 | 没有平铺、隐私屏这些项（Mac 报的是没有）。从手机解锁是后来加的，见下面 |
| dmg | `npm --prefix host run dist:mac` 打出 x64 的 dmg，临时签名，包里有平台层、`mac-ui.js`、koffi，没有解锁服务 |
| 从手机解锁 | 2026-12-06 补做（同一台 Mac，macOS 15.8.1；安卓 App）。Mac 设的是关屏 5 分钟后要密码，人走开后自己锁上；手机顶部横条显示"已锁屏"和"解锁"按钮，点了输入 Mac 的登录密码、勾上"记住密码"，3 秒后解开（被控端日志"[解锁] 解开了""记下了这次的解锁密码"）。以前这时横条写的是"电脑上没装解锁服务"，用户以为是出错了 |

没实测的：工具调用的"允许、拒绝"审批（走的是同一条路，这次的会话在"自动"模式下不问）；替手机按 Claude 自带浏览器的确认框；从手机锁屏；装好的 dmg 版走一遍授权和首次运行自动装插件；Apple 芯片的 Mac。
