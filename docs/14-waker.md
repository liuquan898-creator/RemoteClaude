# 14 开机器（远程开机）

电脑关着时被控端不在线，手机上什么都做不了。开机器是放在家里、一直通着电的小设备：手机上点"开机"，服务器通知它，它在局域网里发网络唤醒包（Wake-on-LAN），把电脑打开。电脑开起来、被控端连上服务器后，手机上照常能用。

开机器有两种：

- **ESP32 小板子**（`esp32-waker/`）：十几块钱一块，USB 供电，连家里的 Wi-Fi。
- **家里本来就不关的设备**：树莓派、NAS、软路由、另一台不关机的电脑，跑 `tools/waker.js`（要 Node.js 22 以上），不用另买东西。

第一期做了服务器、被控端（报网卡地址）、网页控制端（开机按钮、管理开机器）、ESP32 固件和 Node.js 版开机器。第二期（2026-12-11）安卓、鸿蒙 App 上也有了开机按钮和开机器管理，三种控制端还多了"关机"（第 9 节）。用智能音箱说"打开电脑"是第三期。消息格式见 [03](03-protocol.md) 2.12。

## 1. 怎么工作的

```
手机 / 网页 ──"开机"──▶ 你的服务器 ──开机指令（带网卡地址）──▶ 开机器（家里，连着 Wi-Fi）
                                                                   │ 局域网里广播唤醒包
                                                                   ▼
                       手机上看到电脑上线 ◀── 被控端连上服务器 ◀── 电脑开机
```

1. 电脑开着时，被控端每次连上服务器就把自己的网卡地址（MAC）报上去，服务器存下来。所以电脑要先开着、用新版被控端登录过一次。
2. 开机器用配对码配到你的账号上，之后一直连着服务器，等开机指令。它和服务器之间只有一条向外的连接，家里的路由器不用开端口。
3. 电脑不在线时，网页和手机 App 上有一条"电脑不在线"的提示，上面带"开机"按钮（要账号下有开机器在线，而且服务器知道这台电脑的网卡地址）。点了以后服务器把网卡地址发给开机器，开机器发唤醒包，提示变成"正在开机"，电脑上线后自动连上；3 分钟没等到就提示检查电脑的设置。

唤醒包只能在局域网里发：开机器和电脑要在同一个路由器下（开机器连 Wi-Fi、电脑插网线没关系，同一个网段就行）。路由器的访客网络、开了"AP 隔离"的 Wi-Fi 不行。

## 2. 电脑要准备的（做一次）

网络唤醒要主板、网卡、Windows 三处都打开。下面任何一处没开，开机器发了包电脑也不会开。

1. **插网线**。多数电脑关机后 Wi-Fi 网卡不通电，用 Wi-Fi 上网的电脑一般唤醒不了。被控端报地址时有线网卡排在前面。
2. **BIOS（UEFI）里打开网络唤醒**。开机时按 Del 或 F2 进 BIOS，各家主板叫法不同：Wake on LAN、Power On By PCI-E、Resume By PCI-E Device、Wake on PME、PCIE Devices Power On，找到打开。同时关掉 **ErP**（或 EuP、Deep Sleep、深度节能）：它开着时关机后网卡断电。
3. **Windows 里网卡的设置**。设备管理器 → 网络适配器 → 有线网卡（比如 Intel I226-V、Realtek PCIe GbE）→ 属性：
   - "高级"页：**Wake on Magic Packet**（魔术包唤醒）设为"已启用"。有 "Shutdown Wake-On-Lan"（关机唤醒）的也设为"已启用"。
   - "电源管理"页：勾上"允许此设备唤醒计算机"和"只允许幻数据包唤醒计算机"。
4. **关掉 Windows 的快速启动**。快速启动开着时，"关机"其实是半休眠，很多网卡这时不认唤醒包。控制面板 → 硬件和声音 → 电源选项 → 选择电源按钮的功能 → 更改当前不可用的设置 → 取消勾选"启用快速启动" → 保存。
5. **看一眼**。关机后网口的灯还亮着（或者在闪），说明网卡有电、在等唤醒包；灯全灭了多半是 BIOS 那一步没做对。

用管理员身份打开 PowerShell，下面这条列出现在允许唤醒电脑的设备，里面要有你的有线网卡：

```powershell
powercfg /devicequery wake_armed
```

睡眠、休眠的电脑也能这样唤醒，设置一样。拔过电源或者停过电以后，有的主板要先按一次电源键开机，之后才能被唤醒；BIOS 里有 "Restore on AC Power Loss"（断电恢复）的，可以设成 "Power On"，来电自动开机。

**先在局域网里试一下**。电脑设好、关机以后，在同一个局域网里的另一台 Windows 电脑上运行下面这段（把网卡地址换成你电脑的，在网页的"开机"按钮出现之前也能试）。电脑开了就说明电脑这边没问题：

```powershell
$mac = '00-E0-4C-89-57-95'; $b = [byte[]]((,0xFF * 6) + (($mac -split '[-:]' | ForEach-Object { [Convert]::ToByte($_, 16) }) * 16)); $u = New-Object Net.Sockets.UdpClient; $u.EnableBroadcast = $true; [void]$u.Send($b, $b.Length, '255.255.255.255', 9); $u.Close()
```

电脑的网卡地址在它开着时用 `ipconfig /all` 看（有线网卡的"物理地址"）。

## 3. 用 ESP32 做开机器

### 3.1 硬件

一块 ESP32 开发板，一根 USB 线，一个手机充电头。固件支持这几种板子：

| 编译环境 | 板子 | 指示灯 | 按键 |
|---|---|---|---|
| `esp32c3`（默认） | ESP32-C3 SuperMini 这类小板（板上有 USB-C） | GPIO8，低电平亮 | BOOT 键（GPIO9） |
| `esp32s3` | ESP32-S3 DevKitC | 不用（板上是彩灯） | BOOT 键（GPIO0） |
| `esp32` | 老款 ESP32（WROOM、DevKitC V4） | GPIO2 | BOOT 键（GPIO0） |

别的板子在 `esp32-waker/platformio.ini` 里照着加一段，改 `board`、`LED_PIN`、`BUTTON_PIN`。

ESP32 只能连 **2.4 GHz** 的 Wi-Fi。路由器 2.4G 和 5G 用同一个名字的一般没问题；只开了 5G 的要打开 2.4G。放在 Wi-Fi 信号好的地方，一直插着电。

### 3.2 编译和烧录

用 PlatformIO。装一次（要 Python 3）：

```powershell
pip install platformio
```

板子用 USB 线插到电脑上，然后：

```powershell
cd esp32-waker; pio run -e esp32c3 -t upload
```

换板子就把 `esp32c3` 换成上表里的编译环境。第一次编译会下载 ESP32 的平台和工具链，几百 MB，作者这里用了 10 分钟左右；之后再编译一两分钟。看串口日志（115200）：

```powershell
cd esp32-waker; pio device monitor
```

电脑上看不到板子（`pio device list` 里没有新的串口）时，多半是 USB 线只能充电，换一根能传文件的线。烧不进去（提示连不上芯片）时：按住板上的 BOOT 键，再按一下 RST（或者按住 BOOT 再插 USB 线），松开后重新烧。也可以用 VS Code 的 PlatformIO 插件，打开 `esp32-waker` 文件夹点"Upload"。

两个查问题用的编译开关，平时不用：

- `WIFI_TX_POWER`：限制 Wi-Fi 发射功率。ESP32-C3 SuperMini 天线做得差，满功率时常连不上 Wi-Fi（串口里一直"Wi-Fi 断开……原因 2 AUTH_EXPIRE"），所以 `esp32c3` 默认就是 `-DWIFI_TX_POWER=WIFI_POWER_8_5dBm`。别的 C3 板子天线好、离路由器远，可以在 `platformio.ini` 里删掉这行用满功率；别的板子连不上 Wi-Fi 时也可以照样加上。
- `WAKER_DEBUG`：让配网库（WiFiManager）往串口打详细日志，连 Wi-Fi 的过程和结果都在里面（也会打出填的服务器地址和配对码）。临时加，不用改文件：

  ```powershell
  cd esp32-waker; $env:PLATFORMIO_BUILD_FLAGS = "-DWAKER_DEBUG"; pio run -e esp32c3 -t upload; Remove-Item Env:PLATFORMIO_BUILD_FLAGS
  ```

不管开没开，Wi-Fi 连上、断开（带原因码）、拿到地址都会打到串口。

### 3.3 配对

1. 在网页或手机 App 上：设置 → 开机器 → 添加，得到一个配对码，10 分钟有效、只能用一次。
2. 开机器通电，指示灯快闪：它开了一个 Wi-Fi 热点 `RC-Waker-XXXX`（最后 4 位是板子编号）。用手机连上，一般会自动弹出配网页；没弹就在浏览器里打开 `192.168.4.1`。
3. 点 "Configure WiFi"，在列表里点家里的 Wi-Fi，**看一眼 SSID 框里有没有填上名字**（有的手机上点了没反应，就手动输入，大小写要一样），再填 Wi-Fi 密码，下面接着填：
   - **服务器地址**：和手机 App 登录页填的一样，比如 `rc.example.com`。本机测试的服务器写 `http://192.168.1.5:8787`（`http://` 开头的不加密）。
   - **配对码**：第 1 步拿到的，大小写和横线都不要紧。
   - **名字**：显示在网页上，比如"书房开机器"，不填就叫"开机器 XXXX"。
4. 点 Save。开机器连上 Wi-Fi 后关掉热点（手机会自动连回家里的 Wi-Fi），指示灯慢闪，连上服务器后常亮。网页"设置 → 开机器"里它显示"在线"，之后不在线的电脑上就有"开机"按钮了。

Wi-Fi 密码填错时配网页还在，热点不会关，回去重新填。配对码不对或过期了，开机器会回到配网模式，配网页上方用红字写着原因，在网页上重新拿一个填进去。

配好以后断电、断网都不要紧：通电后自动连 Wi-Fi、连服务器。换了路由器或者 Wi-Fi 密码，长按 BOOT 键 5 秒回到配网模式重新填 Wi-Fi，配对码不用填（令牌还在）。换服务器（比如从本机测试的换到正式的）或者要配到别的账号：同样长按 5 秒，Wi-Fi 也要重新填（配网页上不填 Wi-Fi 的话 Save 不算数），服务器地址改成新的，再填新拿的配对码；填了配对码或者换了服务器，原来的令牌就不用了。之后在原来那个账号的网页上把旧的那台移除。

### 3.4 指示灯和按键

| 指示灯 | 状态 |
|---|---|
| 快闪 | 配网模式，热点开着 |
| 慢闪 | 在连 Wi-Fi 或服务器 |
| 常亮 | 在线，等开机指令；发唤醒包时灭一下 |
| 闪两下、停一下 | 出错停住了：服务器版本和固件对不上，看串口日志，升级后重新通电 |

| 按键（BOOT） | 作用 |
|---|---|
| 运行中长按 5 秒 | 回到配网模式（令牌留着） |
| 按着它通电，一直按住 5 秒 | 恢复出厂：忘掉 Wi-Fi、服务器地址和令牌。之后在网页上把旧的那台移除 |

串口日志每行以 `[waker]` 开头，写着连 Wi-Fi、对时、连服务器、配对、收到开机指令的经过。

### 3.5 固件做的事

- 第一次连上服务器时用配对码换一个长期令牌，存在板子的闪存里（Preferences 的 `waker` 命名空间），配对码随即删掉。以后用令牌连。
- 连服务器用 `wss`（443 端口），校验服务器证书（第 5 节）。校验前先对时（`ntp.aliyun.com` 等），没对上时也照样连，证书在有效期内就行。
- 收到开机指令，对每个网卡地址发 3 轮唤醒包：全网广播 `255.255.255.255` 和本网段广播各一份，端口 9 和 7。
- 断线 5 秒后重连，每 20 秒 ping 一次服务器，断网后一分钟内发现。服务器说这个 IP 失败太多被锁了，15 分钟后再试；同一块板子又从别处连上了（比如烧了两块同样的配置，不会发生），1 分钟后再试。
- 被网页移除、账号重置了密码：服务器说令牌作废，开机器忘掉令牌、回到配网模式，等新的配对码。

## 4. 不用 ESP32：在家里一直开着的设备上跑

树莓派、NAS、软路由、另一台不关机的电脑，装了 Node.js 22 以上就能当开机器（不用装别的包，`tools/waker.js` 一个文件）：

```powershell
node tools/waker.js --server rc.example.com --code K7QM-3XPA --name 书房树莓派
```

第一次带配对码，配好后令牌存在 `~/.remote-claude-waker.json`（只有自己能读）。之后直接运行：

```powershell
node tools/waker.js
```

| 参数 | 作用 |
|---|---|
| `--server` | 服务器地址，写法同手机 App 登录页 |
| `--code` | 配对码，只有第一次要 |
| `--name` | 显示在网页上的名字，默认"开机器 <主机名>" |
| `--config <文件>` | 令牌存在哪，默认 `~/.remote-claude-waker.json` |
| `--dry-run` | 收到开机指令只打印、不发唤醒包（联调用） |

它把唤醒包发到全网广播和本机每块网卡所在网段的广播地址。被网页移除后进程退出，要重新配对。

要开机自动运行，Linux 上写一个 systemd 服务（路径和用户换成自己的）：

```ini
[Unit]
Description=RemoteClaude 开机器
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/node /opt/remote-claude/tools/waker.js
User=pi
Restart=on-failure
RestartSec=30

[Install]
WantedBy=multi-user.target
```

放进 Docker 跑（比如 NAS 上）要用主机网络（`--network host`），不然广播出不了容器。

## 5. 固件里的根证书

开机器连服务器时校验证书，信任的根证书写在 `esp32-waker/src/roots.h` 里，固件自带：

| 根证书 | 到期 | 谁在用 |
|---|---|---|
| ISRG Root X1 | 2035-06-04 | Let's Encrypt（RSA） |
| ISRG Root X2 | 2040-09-17 | Let's Encrypt（ECDSA） |
| USERTrust RSA Certification Authority | 2038-01-18 | ZeroSSL、Sectigo |
| USERTrust ECC Certification Authority | 2038-01-18 | ZeroSSL、Sectigo |

部署文档里用的 Caddy 默认先找 Let's Encrypt 申请证书，申请不到时用 ZeroSSL，都在里面。服务器换了别家的证书（比如腾讯云、阿里云上买的 DigiCert、GlobalSign，或者 Google Trust Services），开机器会一直慢闪、串口日志里连不上服务器，这时：

1. 看服务器证书链的根是谁：

   ```powershell
   openssl s_client -connect rc.example.com:443 -servername rc.example.com -showcerts
   ```

   最后一张证书的 `issuer`（签发者）就是根证书的名字。
2. 找到这张根证书的 PEM（证书机构的网站上有下载；Windows 上运行 `certmgr.msc`，在"受信任的根证书颁发机构"里找到它，导出成"Base-64 编码 X.509"也行）。
3. 把整段 `-----BEGIN CERTIFICATE-----` 到 `-----END CERTIFICATE-----` 加在 `roots.h` 里 `)PEM";` 那一行之前，重新编译烧录。

检查服务器能不能用这些根证书校验：把 `roots.h` 里 `R"PEM(` 和 `)PEM"` 之间的内容存成 `roots.pem`，运行：

```powershell
openssl s_client -connect rc.example.com:443 -servername rc.example.com -CAfile roots.pem
```

输出里有 `Verify return code: 0 (ok)` 就行。

## 6. 出了问题

| 现象 | 原因和处理 |
|---|---|
| 网页或 App 上电脑不在线，但没有"开机"按钮，提示"服务器还不知道它的网卡地址" | 电脑还没用新版被控端连过服务器。开着电脑运行一次新版被控端，登录后就报上去了 |
| 配网页点了 Save、显示 Saved，灯还是快闪 | SSID 框是空的：点列表没填上名字，板子就不去连 Wi-Fi。回到配网页，在 SSID 框里手动输入家里 Wi-Fi 的名字，再点 Save |
| 提示"开机器不在线" | 开机器没通电、没连上 Wi-Fi 或服务器。看指示灯：慢闪是连不上（Wi-Fi 是不是 2.4G、服务器地址对不对、证书见第 5 节），快闪是在配网模式 |
| 显示"开机信号已发出"，等了 3 分钟电脑没开 | 电脑这边的设置（第 2 节），按"先在局域网里试一下"排查；开机器和电脑不在同一个局域网（访客网络、AP 隔离） |
| 电脑开了，但网页上一直不在线 | 被控端没有开机自启，或者电脑开机后停在登录界面以前（被控端要登录 Windows 后才运行）。Windows 开机自动登录、被控端开机自启要自己设好 |
| 配对时提示配对码不对 | 配对码 10 分钟有效、只能用一次，在网页上重新拿一个。连着错太多次，这个 IP 会被锁 15 分钟 |
| 开机器灯闪两下、停一下 | 服务器版本和固件对不上（服务器太旧，不认开机器）。更新服务器后给开机器重新通电 |
| 停电以后开不了机 | 有的主板断过电要先按一次电源键才能被唤醒，见第 2 节最后 |

## 7. 安全

- **开机器的权限很小**。它的令牌和电脑、手机的登录令牌分开存，连上服务器后只能收开机指令、回执；看不到电脑列表、画面，操作不了电脑。板子丢了、被人读出令牌，最多知道你电脑的网卡地址、让电脑开机（关不了机：关机走的是被控端，见第 9 节）。在网页或 App 的"设置 → 开机器"里把它移除，令牌立即作废；重置账号密码会作废所有开机器。
- **配对码**：8 位，10 分钟有效、只能用一次，服务器只存哈希；配对失败和登录失败一起按 IP 限次数。每个账号每小时最多要 10 个配对码、开 60 次机。
- **网卡地址**存在服务器的数据库里（电脑关着时要用），电脑在被控端上退出登录时删掉。
- **局域网**：唤醒包只在家里的局域网里广播，路由器不用开端口、不用做端口转发。
- **配网热点**没有密码，只在配网模式下开（第一次用、长按 BOOT 键、配对失败时），配好就关。家里的 Wi-Fi 密码只存在板子里，不发给服务器。

## 8. 代码在哪

| 部分 | 文件 |
|---|---|
| 服务器 | `server/lib/wakers.js`（配对码、令牌、网卡地址的格式）、`server/lib/hub.js`（`waker` 角色的连接、开机指令的转发和回执）、`server/lib/store.js`（`wakers`、`waker_codes`、`host_macs` 三张表） |
| 被控端 | `host/wakeinfo.js`（挑出物理网卡的地址），`host/renderer.js` 连上服务器后发 `wake-info` |
| 网页 | `web/app.js`：电脑不在线时的提示条和"开机"按钮、设置里的开机器列表、添加和移除 |
| 安卓 App | `wake/Wake.kt`（提示条显示什么、各种提示文字，纯逻辑）、`RemoteController.kt` 里"开机器"那一段、`ui/HostMenu.kt` 的 `WakeBanner`、`ui/SettingsSheet.kt` 的"开机器"一栏、`ui/AppRoot.kt` 的配对码弹框 |
| 鸿蒙 App | `logic/Wake.ts`、`RemoteController.ets` 里"开机器"那一段、`components/Widgets.ets` 的 `WakeBanner`、`components/SettingsView.ets` |
| ESP32 固件 | `esp32-waker/`（PlatformIO + Arduino，用到 WebSockets、ArduinoJson、WiFiManager 三个库） |
| Node.js 开机器 | `tools/waker.js` |
| 测试 | `server/test/waker.test.js`、`host/test/wakeinfo.test.js`、安卓的 `wake/WakeTest.kt`、鸿蒙的 `test/Wake.test.ts` |

## 9. 关机

开机的反面：电脑在线时，网页、安卓 App、鸿蒙 App 右上角的菜单里有"关机"（要电脑上的被控端 0.9.49 以上）。点了先确认，确认后被控端让 Windows 5 秒后关机。

- **是强制关机**：还开着的程序直接关掉，不等它们保存（相当于 `shutdown /s /f /t 5`）。远程关机时没人能去点"仍要关机"，不强制的话只要有一个程序拦着，电脑就关不掉。所以没保存的内容会丢、正在跑的 Claude 任务会中断，确认框里写着。
- 电脑锁着时也能关。
- 关机靠的是被控端，和开机器没有关系；关了以后想再远程打开才要靠开机器。确认框里写着这台电脑现在能不能远程开机：不能的话（没有在线的开机器，或者服务器还不知道它的网卡地址），关了只能回到电脑前按电源键。
- 关机后几秒电脑下线，"电脑不在线"的提示上出现"开机"。
- Mac 版被控端还不支持，会提示"Mac 版被控端还不支持远程关机"；被控端版本太旧时提示升级。
- 消息格式见 [03](03-protocol.md) 2.9（`host-cmd` 的 `shutdown`）。被控端这边是 `host/power.js` 和 `host/hostcmd.js`。
