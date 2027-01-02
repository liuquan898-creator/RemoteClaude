# 03 通信协议

本文是控制端（安卓 App、网页）、信令服务器、被控端三方之间的约定。任何一方改动消息格式前，先改本文。

当前为**协议版本 2**：用账号登录，一个账号可以有多台电脑（被控端）和多个控制端，服务器只在同一账号内转发消息。版本 1（单一口令 + 被控端令牌）已废弃，服务器不再接受。

实现依据是 `server/lib/`、`host/`、`web/app.js`、`android/`。本文与代码不一致时以代码为准并修正本文。

## 1. 账号接口（HTTP）

- 地址：`https://<域名>/api/...`，与网页同源。本机测试是 `http://127.0.0.1:8787/api/...`。
- 方法一律 `POST`，请求体是 JSON（不超过 16 KB），响应体也是 JSON，响应头带 `Cache-Control: no-store`。
- 成功返回 HTTP 200；失败返回 4xx/5xx，响应体为 `{"error": "<错误码>", "message": "<中文说明>"}`，限流类错误另带 `retryAfter`（秒）。客户端可以直接把 `message` 显示给用户。

### 1.1 发送验证码

`POST /api/auth/send-code`

```json
{ "email": "a@example.com", "purpose": "register" }
```

`purpose` 是 `register`（注册）或 `reset`（找回密码）。成功：`{"ok": true, "cooldown": 60}`，`cooldown` 秒内不能对同一邮箱再发。

- 验证码 6 位数字，10 分钟内有效，最多可以输错 5 次，之后作废，需要重新发送。
- 注册时邮箱已被注册，返回 `email-taken`。
- 找回密码时邮箱没注册，**也返回成功**，但不发信。这样别人没法借这个接口试出哪些邮箱注册过。

### 1.2 注册

`POST /api/auth/register`

```json
{
  "email": "a@example.com",
  "code": "123456",
  "password": "至少 8 位",
  "clientType": "viewer",
  "deviceId": "k3J9...",
  "deviceName": "Xiaomi 13"
}
```

注册成功即视为登录，返回 `{"token": "...", "email": "a@example.com"}`。`clientType`、`deviceId`、`deviceName` 含义见 1.3。

### 1.3 登录

`POST /api/auth/login`

```json
{ "email": "a@example.com", "password": "...", "clientType": "host", "deviceId": "k3J9...", "deviceName": "LQ-PC" }
```

返回 `{"token": "...", "email": "a@example.com"}`。

| 字段 | 说明 |
|---|---|
| `clientType` | `host`（电脑上的被控端）或 `viewer`（手机 App、网页）。令牌只能用于对应的角色 |
| `deviceId` | 客户端第一次运行时随机生成并一直保存的设备编号，1–64 个字符，只能是字母、数字、`-`、`_`。不是机密 |
| `deviceName` | 给人看的设备名，最多 64 个字符。被控端用电脑名，控制端用手机型号或"浏览器" |

- 同一账号、同一角色、同一 `deviceId` 只保留一个有效令牌，重新登录会让旧令牌失效。
- 被控端的 `deviceId` 就是这台电脑在账号里的编号（下文的 `hostId`），`deviceName` 就是控制端列表里显示的电脑名。
- 令牌有效期：控制端 30 天，被控端 180 天，每次用它连上信令服务器都会从当时起重新计算。

### 1.4 重置密码

`POST /api/auth/reset-password`

```json
{ "email": "a@example.com", "code": "123456", "password": "新密码" }
```

返回 `{"ok": true}`。这个账号所有已登录的设备（包括电脑上的被控端）全部下线，需要用新密码重新登录。

### 1.5 退出登录

`POST /api/auth/logout`，请求头 `Authorization: Bearer <令牌>`，请求体可以为空。返回 `{"ok": true}`；令牌已失效时也返回成功。用这个令牌连着的信令连接会被服务器断开。

### 1.6 规则与错误码

| 项 | 规则 |
|---|---|
| 邮箱 | 去掉首尾空白、转小写后保存，最长 254 个字符 |
| 密码 | 8–128 个字符 |
| 发验证码 | 同一邮箱 60 秒一次、每天 10 次；同一 IP 每小时 10 次 |
| 登录失败 | 同一 IP 15 分钟内错 10 次、或同一邮箱 15 分钟内错 10 次，锁定 15 分钟 |

| 错误码 | HTTP | 含义 |
|---|---|---|
| `bad-request` | 400 | 请求格式不对 |
| `bad-email` | 400 | 邮箱格式不对 |
| `weak-password` | 400 | 密码不满足长度要求 |
| `bad-code` | 400 | 验证码错误或已过期 |
| `bad-ticket` | 404 | 群组管理的票据无效、过期或用过了（1.8） |
| `email-taken` | 409 | 该邮箱已注册 |
| `bad-credentials` | 401 | 邮箱或密码不对 |
| `unauthorized` | 401 | 令牌无效（退出登录接口不会返回它） |
| `registration-closed` | 403 | 服务器关闭了注册 |
| `registration-full` | 403 | 账号总数到了服务器设的上限（`registration.maxUsers`），发注册验证码和注册都会回它 |
| `too-many` | 429 | 操作太频繁，带 `retryAfter` |
| `mail-unavailable` | 503 | 服务器没有配置发信 |
| `mail-failed` | 502 | 发信失败 |

### 1.7 安装包（升级用）

说明见 [08 发布与升级](08-release-and-update.md)。都要带登录令牌 `Authorization: Bearer <令牌>`，手机和电脑的令牌都行；没带或无效回 401 `bad-token`。

**安卓 App 的最新版本** `GET /api/update/android`

```json
{
  "package": "com.remoteclaude.android",
  "versionCode": 8,
  "versionName": "0.7.0",
  "notes": "这次改了什么",
  "size": 26837338,
  "sha256": "<64 位十六进制>",
  "releasedAt": "2026-11-19T03:00:00.000Z",
  "url": "/download/android/RemoteClaude-0.7.0.apk"
}
```

还没发布过时回 404 `no-release`。App 只认 `package` 和自己一样、`versionCode` 比自己大的；下载后核对 `sha256`。

**下载** `GET /download/<渠道>/<文件名>`：渠道是 `android` 或 `host`，文件名只能是字母、数字和 `._-`。电脑被控端的自动升级读 `/download/host/latest.yml`（electron-builder 的格式），再下载里面写的安装程序。

支持单段的 `Range` 请求头（`bytes=a-b`、`bytes=a-`、`bytes=-n`），回 206 和 `Content-Range: bytes a-b/总长`；起点超出文件回 416 和 `Content-Range: bytes */总长`；多段的或看不懂的照常回 200 整个文件。所有回应都带 `Accept-Ranges: bytes`。App 断线后用它从断点接着下（服务器 2026-11-19 起）。

### 1.8 群组管理的一次性票据（服务器 2026-12 起，可选）

群组管理（AgentGroup，另一个项目，让几台电脑上的 AI 在群里互相发消息）的网页控制台用 RemoteClaude 的账号登录。手机 App 菜单里点"群组管理"时，先用自己的登录令牌换一张一次性票据，再用系统浏览器打开 `<url>/#sso=<票据>`；控制台的服务端（Hub）拿票据加共享密钥来兑换，得到账号邮箱，用户就不用再输密码。票据放在 `#` 后面，浏览器不会把它发给服务器，也不会出现在服务器日志和来源地址里。整体约定见 AgentGroup 仓库的 `docs/step3-spec.md`。

只有服务器配置里有 `agentGroup`（README 的"配置"一节）才开通。**没开通时下面两个接口都不存在**，回应和别的不存在的接口一样（404 `not-found`），控制端的 `auth-ok` 里也没有 `agentGroup`（2.1）。

**发票据** `POST /api/auth/ticket`，请求头 `Authorization: Bearer <登录令牌>`

```json
{ "audience": "agentgroup" }
```

返回：

```json
{ "ticket": "<43 个字符>", "url": "https://ag.example.com", "expiresIn": 60 }
```

- 只认控制端（`viewer`）的令牌，被控端的令牌和无效令牌回 401 `unauthorized`。成功时令牌有效期照常顺延（同信令鉴权）。
- `audience` 不是 `agentgroup`：400 `bad-request`。
- `ticket` 是 32 字节随机数的 base64url（只有 `A-Z a-z 0-9 _ -`）。60 秒内有效，只能兑换一次。服务器只在内存里存它的 sha256，重启后没用掉的全部作废。
- `url` 是配置里的控制台地址，末尾没有 `/`。控制端打开 `<url>/#sso=<ticket>`；登录令牌不放进地址，不交给浏览器。
- 同一账号每分钟最多 10 张，超过回 429 `too-many`（带 `retryAfter`）；服务器内存里没用掉的票据满 1 万张时同样回 429。

**兑换票据** `POST /api/auth/ticket/redeem`，请求头 `Authorization: Bearer <共享密钥>`（只给 Hub 用）

```json
{ "ticket": "<票据>", "audience": "agentgroup" }
```

- 共享密钥不对：401 `unauthorized`。服务器用恒定时间比较。同一 IP 15 分钟内错 10 次锁定到窗口结束，这期间密钥对了也回 429 `too-many`。
- 票据存在、没过期、没用过、`audience` 一致：**先作废再返回** `{"email": "a@example.com"}`（规范写法：小写、没有首尾空白）。
- 否则一律 404 `bad-ticket`，不区分"不存在""过期""用过了""audience 不对""格式不对"。找到了票据但 `audience` 不对的，那张票据也作废。

票据、共享密钥、登录令牌都不进服务器日志；日志里只记哪个邮箱领了、兑换了票据。

## 2. 信令通道（WebSocket）

- 地址：`wss://<域名>/ws`（本机测试是 `ws://127.0.0.1:8787/ws`）。
- 帧类型：文本帧，内容是一个 JSON 对象，必有字符串字段 `type`。二进制帧和无法解析的帧被丢弃。
- 心跳：服务器每 30 秒发一次 WebSocket ping，下一轮仍未收到 pong 就断开。客户端只需按标准自动回 pong。
- 大小限制：控制端发出的单条消息不超过 64 KB，超出被丢弃。

### 2.1 鉴权

连接建立后 **10 秒内**必须发送 `auth`，否则服务器以关闭码 4001 断开。鉴权成功前的其它消息一律忽略。

```json
{ "type": "auth", "role": "viewer", "token": "<登录得到的令牌>", "proto": 2, "client": "android/0.2.0" }
```

`role` 是 `viewer` 或 `host`，必须与令牌的 `clientType` 一致。`proto` 不是 2 时服务器拒绝。第三种角色 `waker`（开机器）用自己的令牌，没有令牌时发 `pair` 代替 `auth`，见 2.12。

控制端成功时收到：

```json
{
  "type": "auth-ok",
  "role": "viewer",
  "id": "a1b2c3d4e5f6",
  "email": "a@example.com",
  "iceServers": [ { "urls": ["turn:rc.example.com:3478?transport=udp"], "username": "1794990000", "credential": "<base64>" } ],
  "hosts": [ { "id": "k3J9...", "name": "LQ-PC", "online": true } ]
}
```

被控端成功时收到：

```json
{ "type": "auth-ok", "role": "host", "hostId": "k3J9...", "email": "a@example.com", "iceServers": [], "viewers": ["a1b2c3d4e5f6"] }
```

失败时服务器先发下面的消息，再以关闭码 4003 断开：

```json
{ "type": "auth-fail", "reason": "bad-token" }
```

| `reason` | 含义 | 客户端处理 |
|---|---|---|
| `bad-token` | 令牌无效、过期、角色不符 | 清掉本地令牌，回到登录页 |
| `revoked` | 令牌被注销（退出登录、重置密码） | 同上 |
| `bad-proto` | 协议版本不对 | 提示升级客户端 |
| `locked` | 该 IP 失败太多被暂时锁定 | 提示稍后再试，不要立即重连 |

要点：

- `id` 是本次连接的控制端编号，每次连接都会变。
- `hosts` 是这个账号下所有登录过的电脑，含当前不在线的；电脑在被控端上退出登录后就从列表里消失。
- `iceServers` 直接作为 WebRTC 的 ICE 服务器配置。其中 TURN 凭据是临时的（默认 24 小时），每次 `auth-ok` 都会重新签发，建立新的连接时用最近一次收到的。
- 控制端的 `auth-ok` 可能多一个 `"agentGroup": true`：服务器开通了群组管理（1.8），App 据此在会话列表页的"更多"菜单里显示"群组管理"。没开通时不带这个字段（旧版服务器也不带），按 `false` 处理。被控端的 `auth-ok` 不带。
- 控制端的 `auth-ok` 可能多一个 `webPushKey`（base64url）：服务器开着网页推送，网页拿它当 `applicationServerKey` 向浏览器订阅（2.10）。没开时、旧版服务器不带，网页就不显示通知的开关。被控端的 `auth-ok` 不带。
- 被控端收到的 `viewers` 里可能有一个 `"push"`：账号登记了推送令牌时服务器加上的虚拟控制端（2.10），被控端照常对待即可。
- 控制端的 `auth-ok` 里还有 `wakers`（账号下配对过的开机器），`hosts` 里能远程开机的电脑带 `"wake": true`，见 2.12。
- 用户给电脑起过备注名时，`hosts` 里的 `name` 就是备注名，电脑自己的名字在 `realName` 里，见 2.13。

### 2.2 消息转发规则

服务器只在**同一账号**内转发，只转发白名单内的类型，其余丢弃。

| 方向 | 允许的 `type` | 服务器的处理 |
|---|---|---|
| 控制端 → 被控端 | `list`、`select`、`answer`、`ice`、`stop`、`list-sessions`、`open-session`、`new-session`、`close-window`、`host-update`、`approval-answer`、`host-cmd` | 必须带 `host: <hostId>`。转发给该账号下这台电脑，并加上 `from: <控制端 id>`。电脑不在线时回 `{"type":"error","code":"host-offline","host":"..."}` |
| 被控端 → 控制端 | `windows`、`offer`、`ice`、`selected`、`error`、`window-closed`、`sessions`、`session-opened`、`session-failed`、`close-window-result`、`host-update-state`、`approvals`、`approval-result`、`host-state`、`host-cmd-result` | 必须带 `to: <控制端 id>`，且该控制端属于同一账号。服务器去掉 `to`、加上 `host: <hostId>` 后转发。`approvals` 另外交给推送（2.10）；发给虚拟控制端 `push` 的消息不转发 |
| 控制端 → 服务器 | `push-register`、`push-unregister` | 不带 `host`，服务器自己处理，不转发（2.10） |
| 控制端 → 服务器 | `wake`、`waker-code`、`waker-remove` | 开机和管理开机器，服务器自己处理，不转发（2.12）。`wake` 带 `host` |
| 控制端 → 服务器 | `host-rename` | 改电脑的备注名，带 `host`，服务器自己处理，不转发（2.13） |
| 被控端 → 服务器 | `wake-info` | 报网卡地址，不带 `to`，服务器存下、不转发（2.12） |
| 开机器 → 服务器 | `wake-result` | 开机指令的回执（2.12）。开机器的连接只认这一种 |

服务器自己发出的消息：

| 发给 | 消息 | 时机 |
|---|---|---|
| 控制端 | `{ "type": "hosts", "hosts": [ ... ] }`，格式同 `auth-ok` 里的 `hosts` | 本账号有电脑上线、下线、登录、退出登录、改了备注名（2.13） |
| 被控端 | `{ "type": "viewer-join", "id": "…" }` | 本账号有控制端连上；`id` 为 `push` 时是账号有了推送令牌（2.10） |
| 被控端 | `{ "type": "viewer-leave", "id": "…" }` | 本账号有控制端断开；`id` 为 `push` 时是账号的推送令牌没了 |
| 控制端 | `{ "type": "push-register-result", "ok": true }` | 回 `push-register`（2.10） |
| 控制端 | `{ "type": "wakers", "wakers": [ ... ] }` | 本账号有开机器上线、下线、配对、被移除（2.12） |
| 控制端 | `waker-code`、`wake-result` | 回 `waker-code`、`wake`（2.12） |
| 控制端 | `host-rename-result` | 回 `host-rename`（2.13） |
| 开机器 | `{ "type": "wake", "req": "…", "host": "…", "macs": [ ... ] }` | 控制端要开机（2.12） |
| 被控端 | `{ "type": "replaced" }` 后以 4002 关闭 | 同一台电脑（同一 `hostId`）又连上了一次，旧连接被顶替 |
| 任意 | `{ "type": "auth-fail", "reason": "revoked" }` 后以 4003 关闭 | 令牌被注销 |

一个账号可以同时有多台电脑在线、多个控制端在线，每个控制端各自选电脑、选窗口。

### 2.3 控制端发出的消息

下面所有消息都要带 `host`，即要操作的那台电脑的 `hostId`。

**请求窗口列表**

```json
{ "type": "list", "host": "k3J9...", "thumbs": "later" }
```

`thumbs: "later"` 可以不带。带上表示缩略图可以后补：被控端 0.9.7 起会分两次回 `windows`（见 2.4），先回的那份不用等截图；旧版被控端不认这个字段，照旧一次回完。`screens: true`（0.9.35 起）连电脑的显示器列表一起要，见 2.11。

**选择窗口**。首次选择会触发 WebRTC 协商；已连通时再选会直接切换画面。

```json
{ "type": "select", "host": "k3J9...", "hwnd": 40571112 }
{ "type": "select", "host": "k3J9...", "hwnd": 40571112, "unlock": true }
```

看整块显示器时带 `screen`（显示器编号）而不带 `hwnd`，还可以带 `guardOff`，见 2.11。

`unlock: true`（控制端、被控端 0.9.33 起）：这是用户亲手点的窗口。电脑锁着、记着解锁密码时，被控端先用记下的密码解开，不等它解完就照常建连接，解开以后重新采集画面（[06](06-unlock-service.md)"记住解锁密码"）。重连、回到前台、冷启动时控制端自己发的 select 不带：不然手机上锁了屏、切出去再回来，电脑就被解开了。`open-session`、`new-session`（2.5）不用带，电脑锁着、记着密码时总是先解开。

**WebRTC 应答**

```json
{ "type": "answer", "host": "k3J9...", "sdp": { "type": "answer", "sdp": "v=0\r\n…" } }
```

**ICE 候选**

```json
{ "type": "ice", "host": "k3J9...", "candidate": { "candidate": "candidate:…", "sdpMid": "0", "sdpMLineIndex": 0 } }
```

**停止查看**。被控端收到后关闭这条连接并停止采集。换电脑前要对原来那台发一次。

```json
{ "type": "stop", "host": "k3J9..." }
```

**文件连接的这三条**（被控端 0.9.54 起，4.10"不连画面下载"）：`answer`、`ice`、`stop` 带上 `"link": "file"` 时说的是文件连接，不带的照旧是画面连接，两条连接互不影响（不带 `link` 的 `stop` 不关文件连接，带的不关画面连接）。只对回过带 `link` 的 `offer` 的被控端发：旧版被控端不看这个字段，会当成画面连接的。

```json
{ "type": "stop", "host": "k3J9...", "link": "file" }
```

### 2.4 被控端发给控制端的消息

被控端发出时带 `to`，控制端收到时 `to` 已被去掉、多了 `host`。控制端应当只处理当前所选电脑发来的消息。

**窗口列表**（应答 `list`）

```json
{
  "type": "windows",
  "host": "k3J9...",
  "list": [
    {
      "hwnd": 40571112,
      "title": "Claude窗口远程控制工具",
      "codex": false,
      "minimized": false,
      "width": 854,
      "height": 1380,
      "thumb": "data:image/jpeg;base64,…",
      "closable": true
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `hwnd` | 窗口句柄，整数。窗口关闭后失效（Claude 的会话窗口关掉后只是藏起来，以后可能拿同一个句柄开别的会话），Claude 重启后会变 |
| `title` | 窗口标题，即会话名 |
| `codex` | 被控端 0.9.66 起，首份列表和补图列表均标明窗口来源。`true` 归到 Codex，`false` 归到 Claude Code。旧版没有该字段时，仅将不可关闭且标题为 `Codex` 或以 `Codex · ` 开头的窗口归到 Codex |
| `minimized` | 是否最小化。最小化的窗口没有缩略图，选中时被控端会自动还原 |
| `width`、`height` | 窗口可见区域的物理像素尺寸；窗口最小化时这两个值没有意义 |
| `thumb` | JPEG 缩略图的 data URL，长边不超过 360 像素；取不到时为 `null` |
| `closable` | 能不能用 `close-window`（2.8）关掉。Claude 和 Codex 主窗口均为 `false`。被控端 0.9.75 起会标记核验过的 Codex 独立窗口。仅当字段严格为 `true` 时提供关闭操作 |

列表不会主动推送，控制端需要时发 `list` 拉取。

Windows 被控端 0.9.86 起，同一 Codex 进程里，主窗口和已核验的独立窗口显示同一条聊天时，`windows.list` 只发独立窗口。按最终可见的列表编号、计算数量和核对关窗请求。关闭最后一个独立窗口后，原页未变的主窗口显示为 `Codex · 主窗口`。主窗口切到其他聊天或无法确认两者是同一会话时仍列出。不同会话重名、同一会话的多个独立窗口都保留。此规则对纯文字列表、补图列表、旧版一次性列表和关窗后的刷新都生效。

**列表的顺序**（被控端 0.9.8 起）。按窗口在电脑屏幕上的位置排，和平铺摆出来的样子一致。控制端照收到的顺序显示，不要自己再排：

1. 先按屏。屏的先后就是平铺往屏上放窗口的先后（平铺配置的 `monitor_order`，默认从最左边的屏依次往右）；窗口算在它中心点所在的屏，中心点不在任何屏上时算最近的屏。
2. 同一个屏里从左到右，再从上到下（比窗口的中心点）。
3. 位置完全一样的（所有屏都放满以后叠在同一格的窗口）按 `hwnd` 从小到大。
4. 最小化的窗口按它还原后会回到的位置排，所以最小化、还原都不改变它的先后。取不到位置的排在最后，也按 `hwnd`。

只看位置，不看窗口参不参与平铺：自动平铺暂停了、平铺没在运行、Claude 主窗口、被拖到别处的窗口，都是这一套。所以选中窗口、在窗口里操作、刷新列表都不会改变顺序；窗口在电脑上挪了位置（重排、关掉一个后别的往前补、手动拖动），下一次拉到的列表才跟着变。`close-window` 之后推的列表、后补缩略图的两份列表也是这个顺序。

0.9.7 及以前的被控端给的是系统的窗口前后顺序：最近操作过的在最前，在手机上点进哪个窗口，它就排到第一个。

**缩略图后补**（被控端 0.9.7 起）。窗口的标题、个数枚举一下就有；缩略图要给电脑上所有窗口各截一张，要花大半秒，几十 KB 的图还要经服务器转发。`list` 带了 `thumbs: "later"` 时，被控端分两次回：

| 顺序 | 多出的字段 | 内容 |
|---|---|---|
| 先 | `"thumbs": "pending"` | 完整的列表，但每一项的 `thumb` 都是 `null`。有可能重复显示的 Codex 主窗口时，先核对会话再返回。控制端据此更新标题、个数、结束"正在刷新"，缩略图先沿用手上同一个 `hwnd` 的旧图 |
| 后 | `"thumbs": "done"` | 完整的列表，带缩略图，整份替换 |

`list` 没带 `thumbs: "later"`（旧版控制端、0.6.0 以前的网页控制端），以及 `close-window` 之后推的那份列表，都是一次回完的，没有 `thumbs` 字段。

**WebRTC 提议**（应答首次 `select`）

```json
{ "type": "offer", "host": "k3J9...", "sdp": { "type": "offer", "sdp": "v=0\r\n…" }, "hwnd": 40571112, "title": "…" }
```

**已切换**（应答已连通状态下的 `select`）

```json
{ "type": "selected", "host": "k3J9...", "hwnd": 34407504, "title": "…" }
```

Windows 被控端在手机新建聊天或等待独立窗口加载时，可为仍在看原窗口的连接自动切换视频轨道。此时 `selected` 另带 `codex: true`、`previousHwnd`（原窗口）和 `codexSession`（已核对的聊天编号）。控制端只在当前和期望窗口都等于 `previousHwnd`、没有切换到别的目标、原有绑定与新编号一致或尚未绑定时更新重连目标。无需再发 `select`。被控端内部的草稿标识不经信令转发。

**ICE 候选**：格式同 2.3。

文件连接（被控端 0.9.54 起，4.10"不连画面下载"）的 `offer` 和 `ice` 带 `"link": "file"`，`offer` 里没有 `hwnd`、`title`，另带 `req`：引出它的那条 `file-link` 的 `req`。只在控制端发过 `host-cmd` 的 `file-link` 之后才会有，旧版控制端收不到。

**窗口已关闭**：正在查看的窗口被关掉了（在电脑上关的，或者别的控制端用 2.8 的 `close-window` 关的）。控制端应回到会话列表。

```json
{ "type": "window-closed", "host": "k3J9..." }
```

**错误**

```json
{ "type": "error", "host": "k3J9...", "code": "capture-failed" }
```

| `code` | 来源 | 含义 |
|---|---|---|
| `capture-failed` | 被控端 | `select` 的窗口不存在、不在白名单内或采集失败；看整块屏时是没有这块屏 |
| `guard-on`、`guard-failed`、`desktop-off` | 被控端 | 看整块屏时（2.11），带 `screen` |
| `host-offline` | 服务器 | 消息要发给的电脑不在线 |

### 2.5 浏览、打开、新建会话

开启 [Codex 桌面版](15-codex-desktop.md) 后，「全部会话」按 `groups[].key` 区分应用。以 `codex:` 开头的组归入「Codex」标签，其余归入「Claude Code」。为兼容旧版控制端，被控端仍在 Codex 组名中保留 `Codex · ` 前缀。新版仅在显示 Codex 目录名时去掉该前缀，同名项目按各自的 `key` 分开。

Codex 会话编号是 `codex:<uuid>`，新建用的 `env` 是 `codex:project:<目录摘要>` 或 `codex:new`。控制端原样回传标识即可。Windows 被控端 0.9.76 起自动为已有聊天打开或复用独立窗口。0.9.82 起，桌面右键打开或升级后恢复的独立窗口也可在核对后使 `open` 为 true。能否关闭以 `windows` 中的 `closable` 为准。没能切换到桌面端会返回 `no-codex`。

Windows 被控端 0.9.82 起在 `windows` 的 `title` 中返回核对过的聊天名。0.9.83 起同名窗口按列表位置附加编号。首包可使用缓存或临时编号，补图包会更新标题和 `closable`。选择使用 `hwnd`，按会话打开时仍要复核 `codexSession`。复用已打开的子窗返回 `created: false`。

Windows 核对已有聊天后，在 `session-opened` 中增加可选的 `codexSession: "codex:<uuid>"`。控制端检查它与所请求的历史会话相同，在随后 `select` 和同一窗口断线重选时原样带回，换主机、手选窗口、选屏或新建时清除。只保存在内存里。被控端自行核对本机窗口、进程、会话索引和标题摘要。核对失败返回 `codex-changed`，打开时走 `session-failed`，选窗时走 `error`，输入时走数据通道 `err`。文件已落盘时回 `file-ok`，带 `pasted: false` 和错误码。不要自动重试未绑定的选择或粘贴。

Windows 被控端可在发送视频前裁剪出 Codex 对话区，定位失败时显示整窗。控制端仍按收到的画面发送归一化坐标，被控端将点击、滚动和触摸拖动的位置映射回原窗口，输入协议不变。

除了已经打开的窗口（2.3 的 `list`），控制端还能浏览电脑上 Claude 桌面端的全部会话，点一个就在电脑上把它开成单独窗口，或者在某个环境下新建一个会话。被控端怎么做到的见 [07 浏览和打开 Claude 会话](07-claude-sessions.md)。这几条消息都走信令通道，不需要先建画面连接。网页控制端 0.6.0 起也支持（会话面板的"全部会话"页签）。

**请求会话目录**

```json
{ "type": "list-sessions", "host": "k3J9..." }
```

被控端回：

```json
{
  "type": "sessions",
  "host": "k3J9...",
  "available": true,
  "groups": [
    {
      "key": "env:6b896612-…",
      "name": "RemoteClaude",
      "folder": "F:\\SVNProjects\\RemoteClaude",
      "env": "6b896612-…",
      "sessions": [ { "id": "local_a775f944-…", "title": "Claude窗口远程控制工具", "at": 1795051127204, "open": true } ]
    },
    { "key": "dir:e:\\svnprojects\\gitprojects", "name": "GitProjects", "folder": "E:\\SVNProjects\\GitProjects", "env": null, "sessions": [] }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `available` | 未开启 Codex 且没找到 Claude 桌面端的会话记录时为 `false`，`reason` 是 `no-claude`，`groups` 为空 |
| `groups` | 已经排好序：有会话的组按最近活动排在前，没有会话的环境排在后 |
| `groups[].env` | 环境编号。为 `null` 的组是按工作目录分出来的（会话不属于任何保存过的环境），**不能在这组里新建** |
| `groups[].folder` | 工作目录，"无文件夹"组为空串 |
| `sessions[].id` | 会话编号，形如 `local_<uuid>` 或 `codex:<uuid>` |
| `sessions[].at` | 最后活动时间，毫秒时间戳（电脑的时钟） |
| `sessions[].open` | 是否已经开成了单独窗口 |
| `sessions[].managed` | 托管（被控端 0.9.72 起，[09](09-approvals.md) 第 12 节）：`self` 是它自己开的，`parent` 是跟着父会话的；没托管不带。只有 Claude 的会话有 |
| `sessions[].managedBy` | `managed` 为 `parent` 时：跟着哪个父会话（标题，读不到是空串） |

已归档的会话不列，每个应用最多列 400 个。

**打开会话**

```json
{ "type": "open-session", "host": "k3J9...", "session": "local_a775f944-…", "req": "s1" }
```

**在某个环境下新建会话**

```json
{ "type": "new-session", "host": "k3J9...", "env": "6b896612-…", "req": "s2" }
```

`req` 是控制端自己起的编号（最长 40 个字符），回执原样带回，用来认是哪一次请求。新建和打开 Claude 会话最多等待 60 秒。打开已有 Codex 聊天时，若来源窗口已经切到其他页面，需等独立窗口加载并核对后才回执，控制端最多等待 190 秒。等待期间可以取消。

成功时被控端回：

```json
{ "type": "session-opened", "host": "k3J9...", "req": "s1", "hwnd": 1641336, "title": "Iphone摄像头", "created": true, "envOk": true }
```

| 字段 | 说明 |
|---|---|
| `hwnd`、`title` | 会话窗口，控制端接着按 2.3 发 `select` 去看它 |
| `created` | 为 `false` 表示会话本来就开着，没有新开窗口 |
| `envOk` | 只对新建有意义：为 `false` 表示新窗口开了，但没能自动选上环境，用户要在画面里自己选 |

新建 Claude 会话会得到一个空的新会话窗口（标题"新会话"）。新建 Codex 聊天时，`created: true` 表示已打开草稿页，`hwnd` 可能是原窗口。用户在手机上发送第一句话后，Windows 被控端核对新增会话和页头，弹出独立窗口后按 2.3 的 `selected` 通知控制端。0.9.84 起，若草稿已经位于核对过的独立子窗，被控端在原窗口绑定新会话，保留当前画面，不额外弹窗或发切窗通知。

Windows 被控端 0.9.85 起，`open-session` 先尝试复用已核验的子窗。确需打开链接的 `open-session` 和 `new-session` 会在多窗口下先定位主窗，避免最近激活的独立子窗被切到另一聊天。无法确定主窗、激活失败或窗口身份改变时返回 `codex-changed`。消息格式不变。

失败时被控端回：

```json
{ "type": "session-failed", "host": "k3J9...", "req": "s1", "code": "locked" }
```

| `code` | 含义 |
|---|---|
| `busy` | 电脑正在打开另一个会话 |
| `locked` | 电脑锁屏了，界面自动化用不了 |
| `not-found` | 会话或环境不存在（可能刚被删掉、归档） |
| `no-title` | 会话没有标题，没法在 Claude 界面里认出它 |
| `no-main` | Claude 主窗口没有出来（Claude 没装、启动不了） |
| `ui-missing` | 在 Claude 界面里没找到要点的按钮或菜单，通常是 Claude 升级改了界面，或者界面语言不是简体中文和英文 |
| `no-window` | 菜单点了，但没等到新窗口出来 |
| `stuck` | Claude 给的会话窗口一直停在别的页面上或一直没显示出内容，关掉重开一次也一样，要重启 Claude（见 07 第 6 节） |
| `timeout`、`failed` | 其它失败 |

### 2.6 被控端升级

控制端可以看电脑被控端的版本和升级状态，让它检查更新或马上升级（说明见 [08](08-release-and-update.md) 第 3 节）。

```json
{ "type": "host-update", "host": "k3J9...", "op": "status" }
```

`op` 是 `status`（只问状态）、`check`（检查更新）或 `install`（马上升级：已下好就重启换新，没下好就下好后马上换）。被控端回：

```json
{ "type": "host-update-state", "host": "k3J9...", "version": "0.7.0", "status": "downloading", "newVersion": "0.7.1", "percent": 35 }
```

| `status` | 含义 |
|---|---|
| `dev` | 从源码运行的开发版，不自动升级 |
| `idle` | 还没检查过 |
| `checking` | 正在检查 |
| `latest` | 已是最新 |
| `downloading` | 正在下载 `newVersion`，`percent` 是进度 |
| `ready` | 已下好，没人看画面时自动重启换新 |
| `installing` | 正在重启换新，随后会断开、重新上线 |
| `error` | 检查或下载失败 |

问过状态的控制端，之后状态有变化时被控端会主动推 `host-update-state`，直到它断开。被控端 0.7.0 以前的版本不认 `host-update`，不会回话。

### 2.7 手机审批

Codex 请求带 `provider: "codex"`。开启「Codex 提问卡片和确认提醒」后，异步卡片和回复末尾的确认问句通过 `kind: "ask"`、`tool: "会话提醒"` 发送。

- Windows 被控端 0.9.60 对单题、非敏感、带 2 至 20 个不同选项的异步单选卡片增加 `codexCard: true`。`questions[0]` 传原题和选项。用户明确提交后才发送 `choice: "allow"`，`answers` 以原题为键、所选 `label` 原文为值。被控端通过 `codex://threads/<uuid>` 导航，在原会话核对题目及全部选项后发送。`choice: "deny"` 只收起待办，不操作桌面卡片。
- Windows 被控端 0.9.62 在支持自填的上述卡片上附加 `codexFreeText: true`，此时 `answers` 的值也可为自填的非空字符串，最多 2000 个 UTF-16 代码单元。与选项完全相同的内容按选项发送，其余内容逐字写入问题卡并核对。数字字符串不会被当作序号。旧被控端未声明此能力时只提交原选项。
- Windows 被控端 0.9.64 起，桌面核验支持把题干中的行内代码与前后文本按显示顺序合并。跨会话的重复题检查采用相同规则。`answers` 仍以包含原始标记的题目为键。若桌面临时切换会话，被控端会在能唯一识别原会话且用户未介入时恢复原页。恢复结果不改变应答回执。
- Windows 被控端也会将同张卡内的 2 至 5 道普通单选题作为一条 `codexCard: true` 待办下发。`questions` 按桌面页序保留各题和原选项，多题不带 `codexFreeText`。控制端答齐后用一条 `approval-answer` 提交。被控端按原题取值，每题只接受一个原选项，缺题、多余题或非原选项整组拒收。核对桌面页码、题目、选项和已保存的选择后，仅在最后一页发送。
- 仅提醒的项目带 `codexNotice: true`。兼容旧被控端时，Codex 的「会话提醒」没有 `codexCard: true` 也按仅提醒处理。只显示原操作按钮，按原题和选项回传。自填文字返回 `bad` 并保留待办，`choice: "deny"` 仍可收起。此类提醒涵盖普通正文、含多选或填空的题组、无法唯一匹配的题组及 macOS。
- 安卓后台、网页推送和鸿蒙推送对 Codex 限时钩子审批、提问立即发起通知。桌面卡片、会话提醒和其他普通审批仍默认等待 60 秒。安卓前台已显示过的待办不补发。

电脑上的 Claude Code 要审批工具调用或向用户提问时，在手机上作答（说明见 [09](09-approvals.md)）。

**被控端推送等待中的审批**（控制端连上时、列表有变化时；推给账号下所有连着的控制端，不只是在看画面的）：

```json
{ "type": "approvals", "host": "k3J9...", "list": [
  { "id": "1f0c9a2b3c4d5e6f", "kind": "permission", "title": "会话标题", "cwd": "F:\\proj", "agent": "",
    "tool": "Bash", "description": "构建并清理旧产物",
    "params": [ { "key": "command", "value": "npm run build" } ], "complete": true, "createdAt": 1795064248366 },
  { "id": "2a7d...", "kind": "ask", "title": "会话标题", "cwd": "F:\\proj", "agent": "", "tool": "AskUserQuestion",
    "questions": [ { "question": "用哪种数据库？", "header": "数据库", "multiSelect": false,
                     "options": [ { "label": "SQLite", "description": "单文件" } ] } ], "createdAt": 1795064249000 }
] }
```

`list` 是这台电脑上全部等待中的审批，空列表表示都处理完了。`complete` 为 `false` 表示参数太长被截断过。`agent` 非空表示是子代理发起的。

会话是托管的、这一条到点会自动处理时（被控端 0.9.72 起，[09](09-approvals.md) 第 12 节），多一个 `"auto": { "at": 1795064848366, "text": "自动选「SQLite（推荐）」" }`：`at` 是到什么时候（毫秒时间戳，电脑的时钟），`text` 是会怎么处理，控制端原样显示。开、关托管时同一个 `id` 会带着变了的 `auto` 再推一次，控制端不要因此清掉用户正在填的内容。

**控制端作答**：

```json
{ "type": "approval-answer", "host": "k3J9...", "id": "1f0c9a2b3c4d5e6f", "req": "a1", "choice": "deny", "text": "先别删 dist" }
{ "type": "approval-answer", "host": "k3J9...", "id": "2a7d...", "req": "a2", "choice": "allow",
  "answers": { "用哪种数据库？": "PostgreSQL", "要做哪些功能？": ["登录", "导出"] } }
```

`choice` 是 `allow` 或 `deny`；拒绝时 `text` 是给 Claude 的说明（可空）。回答提问时 `choice` 为 `allow`，`answers` 以问题原文为键，单选给字符串，多选给字符串数组，每个问题都要答；`choice` 为 `deny` 表示不回答。

**被控端回执**：

```json
{ "type": "approval-result", "host": "k3J9...", "id": "1f0c9a2b3c4d5e6f", "req": "a1", "ok": false, "code": "gone" }
```

| `code` | 含义 |
|---|---|
| `gone` | 已经在电脑上或别的手机上答了，或者已经结束 |
| `bad` | 答案不完整或格式不对 |
| `codex-stale` | 问题已变更、已结束或无法唯一确认，请回到原会话核对 |
| `codex-unsupported` | 不支持该卡片，请在 Codex 原会话中回答 |
| `codex-unavailable` | 无法操作 Codex 或确认结果。Windows 被控端 0.9.81 起，另带 `notSent: true` 表示本次在最终作答前已停止。没有该标志时需先核对原会话，避免重复提交 |
| `busy` | 正在切换会话或提交答案，请等待上一次操作结束 |
| `locked` | 电脑已锁定，请解锁后再提交 |
| `failed` | 写答案失败 |

网页 0.9.14 按 `host`、`id` 和 `req` 核对每次作答的回执。已超时、已撤卡或属于上次作答的回执不会清除新请求的等待状态。被控端 0.8.0 以前的版本不推 `approvals`，也不认 `approval-answer`。

### 2.8 关闭会话窗口

控制端把电脑上的一个会话窗口关掉（手机"已打开"页签卡片上的关闭按钮）。效果和在电脑上点窗口的 × 一样：只是关掉窗口，会话不删，正在跑的任务接着跑，可以用 2.5 的 `open-session` 再打开。被控端怎么关见 [07](07-claude-sessions.md) 第 4 节。不需要先建画面连接。

```json
{ "type": "close-window", "host": "k3J9...", "hwnd": 4524954, "title": "通知声音提醒功能", "req": "c1" }
```

| 字段 | 说明 |
|---|---|
| `hwnd` | `windows` 列表里的句柄 |
| `title` | 控制端列表里这个窗口的完整标题。Claude 可不带，带了必须一致。Codex 独立窗口必须原样带上，包括 `Codex · ` 前缀和已有的窗口编号 |
| `req` | 控制端自己起的编号（最长 40 个字符），回执原样带回 |

Windows 被控端 0.9.83 起，手机和电脑打开的 Codex 独立窗口共用一套关窗检查。列表按句柄记录窗口进程、完整显示名称、最小化状态和核验过的会话。关闭时再次检查子窗身份、本机会话索引和实际标题，只向指定的句柄发送 `WM_CLOSE`。最小化时重新读取窗口的文档标题，不还原窗口。断线、锁屏、窗口销毁或停用共享会撤销对应的关窗记录。控制端收到新列表时以最新的 `closable` 为准。

被控端回：

```json
{ "type": "close-window-result", "host": "k3J9...", "req": "c1", "hwnd": 4524954, "ok": true }
{ "type": "close-window-result", "host": "k3J9...", "req": "c2", "hwnd": 199202, "ok": false, "code": "changed" }
```

| `code` | 含义 |
|---|---|
| `gone` | 电脑上已经没有这个窗口了（控制端当作已经关掉） |
| `changed` | 这个句柄现在是另一个标题的窗口，没有关 |
| `not-closable` | 主窗口或不满足关闭条件的独立窗口，保留窗口并刷新列表 |
| `still-open` | 发了关闭，3 秒后窗口还在 |
| `failed` | 其它失败 |

成功、`gone`、`changed` 时，被控端紧接着给这个控制端发一次新的 `windows` 列表。正在看这个窗口的其它控制端收到 `window-closed`。

被控端 0.9.1 以前的版本不认 `close-window`，不会回话；它们的 `windows` 列表里也没有 `closable`，控制端据此提示升级，不用等超时。

### 2.9 电脑状态、不连画面的命令

重排窗口、把会话提到最前、暂停平铺、锁定和解锁电脑，这几件事和具体哪个窗口无关。4.6、4.7 里它们走数据通道，要先选一个窗口、把画面连上才发得出去，锁屏和平铺的状态也只有连着画面的控制端知道。这一节让它们也能走信令通道：控制端停在会话列表、没看任何窗口时照样能用。被控端 0.9.6 起支持；数据通道上原来的消息照旧，网页控制端和旧版安卓端不受影响。

**电脑状态**（被控端 → 控制端）：

```json
{ "type": "host-state", "host": "k3J9...",
  "lock": { "locked": false, "unlock": true },
  "tile": { "available": true, "paused": false },
  "key": "MIIBojANBgkqhkiG9w0BAQEFAAOCAY8A…" }
```

| 字段 | 说明 |
|---|---|
| `lock` | 同 4.6 的 `lock` 消息：`locked` 电脑是否锁屏，`unlock` 电脑上是否装了解锁服务，`untrusted` 解锁服务要重新安装（只在为 `true` 时带），`saved` 电脑记着上次解锁的密码（被控端 0.9.32 起，只在为 `true`、解锁服务能用时带，见下面"记住解锁密码"） |
| `tile` | 同 4.7 的 `tile-state`：`available` 平铺是否在运行，`paused` 是否暂停 |
| `privacy` | 隐私屏的开关（被控端 0.9.32 起，[11](11-virtual-display.md) 第 4.4 节）。0.9.33 起是电脑上记下的开关（电脑上的解锁服务是旧版、不认隐私屏时总是 `false`）：开着时从手机解锁会先盖黑幕，控制结束也一直盖着；电脑锁着、或者电脑前的人按 Ctrl+Alt+Del 退出了黑幕时，开关照样是开。0.9.32 是黑幕此刻盖着没有。旧版被控端没有这个字段 |
| `key` | 解锁时加密密码用的公钥（见下），DER（SubjectPublicKeyInfo）的 Base64。被控端刚启动、密钥还没生成好时没有这个字段，生成好后会再推一次 |

推给账号下**所有连着的控制端**（不只是在看画面的）：控制端连上时、被控端自己重新连上服务器时各推一次，之后锁屏、平铺状态或公钥有变化时再推。控制端按 `host` 分别记；电脑下线、自己和服务器断开时，记下的状态作废。

`host-state` 总是比这个控制端的第一份 `windows` 先发出。所以电脑回了窗口列表、却没推过 `host-state`，就说明被控端是 0.9.6 以前的版本，不认下面的命令，控制端据此提示升级，不用等超时。

**命令**（控制端 → 被控端）：

```json
{ "type": "host-cmd", "host": "k3J9...", "op": "arrange" }
{ "type": "host-cmd", "host": "k3J9...", "op": "unlock", "req": "u1", "enc": "<密文的 Base64>", "save": true }
{ "type": "host-cmd", "host": "k3J9...", "op": "unlock", "req": "u2", "saved": true }
```

| `op` | 作用 |
|---|---|
| `arrange`、`raise`、`pause`、`resume` | 窗口平铺的四个操作，同 4.7 的 `tile` 消息 |
| `lock` | 锁定电脑，同 4.6 的 `lock-now`。控制端同样要先请用户确认 |
| `unlock` | 解锁电脑，`enc` 是加密过的密码（见下），必须带 `req`。可以带 `save`（被控端 0.9.32 起：解开以后记不记住这个密码，`true` 记住，`false` 不记并删掉原来记下的，不带就不动）。`saved: true` 时不带 `enc`，用电脑记下的密码解锁（见下面"记住解锁密码"） |
| `managed` | 打开、关掉一个会话的托管（被控端 0.9.72 起，[09](09-approvals.md) 第 12 节），`session` 是 2.5 的会话编号（只能是 Claude 的），`on` 是 `true`、`false`。必须带 `req`，没带的不执行、不回。它的子会话跟着变，父会话不变：父会话托管着时，可以单独把一个子会话关掉。`session`、`on` 类型不对回 `bad-request`，没有这个会话回 `not-found`，没存下来回 `failed`。成功后控制端重新要一次会话目录 |
| `forget-password` | 删掉电脑记下的解锁密码（被控端 0.9.32 起），带 `req` 时回执总是 `ok` |
| `privacy` | 开、关隐私屏（被控端 0.9.32 起，[11](11-virtual-display.md) 第 4.4 节），`on` 是 `true`、`false`：开是在电脑的真显示器上盖黑幕、挡电脑前的键盘鼠标，关只撤黑幕、不锁屏。`on` 不是布尔值回 `bad-request`，盖、撤没成功回 `failed`。0.9.33 起改的是电脑上记下的开关（存在文件里，被控端重启也在），电脑锁着时也接受：开只记下、下次从手机解锁时盖上（解锁服务是旧版、不认隐私屏时回 `failed`），关记下、黑幕盖着就撤；控制结束不再撤。0.9.32 只能在没锁时开关，开着的隐私屏在控制结束时先锁屏再撤 |
| `shutdown` | 关机（被控端 0.9.49 起）。控制端要先请用户确认，写明没保存的内容会丢、正在跑的 Claude 任务会中断；这台电脑现在不能远程开机时（`hosts` 里它没有 `"wake": true`，2.12）还要提醒关了以后只能回到电脑前开。必须带 `req`，没带的不执行、不回。被控端让系统 5 秒后关机，还开着的程序强制关掉、不等它们保存（Windows 上是 `shutdown /s /f /t 5`：远程关机时没人能去点"仍要关机"）。系统接受了回 `ok`，几秒后电脑下线，控制端从 `hosts` 看到；已经在关机了也回 `ok`；系统没接受回 `failed`。电脑锁着时一样能关。Mac 版回 `mac-unsupported`，旧版被控端回 `bad-op`（控制端提示升级被控端）。只走信令通道，数据通道上没有对应的消息。控制端等回执 10 秒 |
| `restart` | 重启（被控端 0.9.50 起）。除了下面几处，和 `shutdown` 完全一样（要先确认、必须带 `req`、强制、锁着时也能做、回执的含义、只走信令通道、等回执 10 秒）。被控端让系统 5 秒后重启（Windows 上是 `shutdown /r /f /t 5`）。确认框里不提远程开机，改成提醒：重启后要等 Windows 自动登录、被控端自己启动，电脑才会重新上线，没设自动登录的话要回到电脑前登录。电脑上已经安排了关机时（退出码 1190）也回 `ok`，这时电脑是关机不是重启。0.9.49 以前的被控端回 `bad-op`（控制端提示升级到 0.9.50） |
| `release` | 结束控制（被控端 0.9.32 起）：手机换到别的电脑、退出登录时发，退到后台**不**发（0.9.32 开着隐私屏时会让电脑锁屏）。被控端马上关掉为这次控制开的虚拟屏、不再防息屏（0.9.32 还会把开着的隐私屏先锁屏再撤，0.9.33 起隐私屏一直盖着），不用等 3 分钟（[11](11-virtual-display.md) 第 4.2 节）。控制端断开了（退到后台被系统掐断、网络断了）不算结束，1 分钟里没有控制端再来操作才算。旧版被控端回 `bad-op`，不影响什么 |
| `file-link` | 建一条不带画面、只用来下载文件的连接（被控端 0.9.54 起，见 4.10"不连画面下载"）。必须带 `req`，没带的不执行、不回。成功回 `ok`，多一个字段 `get`（能下载的单个文件上限，同 `file-caps` 的 `get`），并另发一条带 `"link": "file"` 和同一个 `req` 的 `offer`。电脑上关了下载回 `download-off`，Mac 版回 `mac-unsupported`，连接没建起来回 `failed`，旧版被控端回 `bad-op`（控制端提示升级到 0.9.54） |

**被控端怎么算"在控制"**（0.9.32 起，[11](11-virtual-display.md) 第 4.2 节）：真的控制端（不是推送用的 `push`）发来 `list`、`select`、`list-sessions`、`open-session`、`new-session`、`close-window` 或者 `host-cmd`（`release`、`lock`、`shutdown`、`restart` 除外），就算它开始控制（0.9.54 起，文件连接上有文件在下载时每 30 秒也算一次，大文件下到一半电脑不会休眠）；它发 `release`、断开后 1 分钟里没有控制端再来操作，或者 3 分钟里没人看画面、也没有这些请求，就算结束。控制期间被控端不让显示器休眠，电脑上没有亮着的显示器时开一块虚拟屏。

`req` 是控制端自己起的编号（最长 40 个字符）。带了 `req` 的命令有回执，不带的没有（暂停、恢复、锁定之后会收到新的 `host-state`，一般不用回执）：

```json
{ "type": "host-cmd-result", "host": "k3J9...", "req": "u1", "op": "unlock", "ok": true }
{ "type": "host-cmd-result", "host": "k3J9...", "req": "u2", "op": "unlock", "ok": false, "code": "still-locked" }
```

| `code` | 含义 |
|---|---|
| `unavailable` | 平铺没在运行 |
| `bad-key` | 解锁的密文解不开：被控端重启过、换了密钥，控制端手里是旧公钥（新的会随 `host-state` 推来，重试即可）；或者密文格式不对 |
| `replayed` | 这条密文已经用过一次 |
| `bad-op` | 不认识的 `op` |
| `mac-unsupported` | 电脑是 Mac，被控端的 Mac 版没有这个功能（Mac 版被控端才有，[12](12-macos-host.md) 第 7 节）：平铺的四个操作、`privacy`、`shutdown`、`restart`、新建环境的 `list-dirs`、`mkdir`、`new-env`。控制端不认这个码时显示成"操作失败（mac-unsupported）" |
| `not-locked`、`no-service`、`bad-service`、`rate-limited`、`still-locked`、`no-logon-screen`、`busy`、`privacy-failed`、`failed` | 解锁的结果，含义同 4.6 的表 |
| `no-saved`、`saved-wrong` | 用记下的密码解锁（`saved: true`）的结果，含义同 4.6 的表 |

**解锁密码的加密**。数据通道是端到端加密的，密码走它时服务器看不到（4.6）。信令通道要经服务器转发，所以密码不能明文走：

- 被控端每次启动生成一对 RSA 密钥（3072 位），私钥只在主进程的内存里，不落盘；公钥放在 `host-state` 的 `key` 里。
- 控制端用公钥加密密码的 UTF-8 字节：**RSA-OAEP，哈希和 MGF1 都用 SHA-256**，标签为空。密文的 Base64 放进 `enc`。3072 位密钥最多装 318 字节，超出的控制端直接提示，让用户到画面页（数据通道）解锁。
- 被控端的页面进程不解密，把密文原样交给主进程，主进程解开后交给本机的解锁服务。密码不写日志（密文也不写），只在控制端要求记住时加密记下（见下面"记住解锁密码"）。
- **一条密文只认一次**：被控端记着解开过的密文（按密文字节的 SHA-256），再收到同样的回 `replayed`。OAEP 每次加密的结果都不同，正常的控制端不会发出重复的密文；这样服务器上即使有人把密文录了下来，也不能重发它来解锁。密文长度必须正好等于密钥长度（384 字节）。被控端重启后密钥换新，旧密文全部作废。
- 公钥经服务器转发，服务器要是被换成恶意的，可以把公钥换成自己的。这和画面连接是同一个信任前提：WebRTC 的证书指纹也是经服务器交换的。防的是服务器（或它的日志、抓包）被动看到密码。
- 控制端发出解锁请求后最多等 30 秒回执。

控制端的建议做法：连着画面、数据通道能用时照旧走数据通道（旧版被控端只认这条路）；没连画面时，对推过 `host-state` 的电脑走 `host-cmd`。

**记住解锁密码**（被控端 0.9.32 起，[06](06-unlock-service.md)"记住解锁密码"）：

- 用户手动输密码、解开了电脑、解锁框里勾着"记住密码"（默认勾）时，控制端在解锁请求里带 `save: true`。被控端解开以后用 Windows 的数据保护（DPAPI，只有这台电脑上这个 Windows 用户解得开）加密密码，密文存到服务器上这台电脑名下（`unlock-secret`，见下），电脑本地不留。服务器只有密文、解不开；电脑只有钥匙、没有密文：两边各一半。没勾就带 `save: false`，原来记下的一起删掉。
- 被控端连上服务器时取回密文，有就在 `lock` 里带 `saved: true`。
- 控制端点"解锁"时，电脑 `saved` 为 `true` 就不弹输入框，直接发 `saved: true` 的解锁请求（连着画面时走 4.6 的数据通道也行，同样不带密码），提示"正在用记下的密码解锁「电脑名」"。只试一次，不自动重试（Windows 和解锁服务都限制输错的次数）。
- 回 `saved-wrong`：记下的密码不对了（电脑改过密码），被控端已经删掉，控制端弹出输入框让用户手动输；`no-saved`：电脑上其实没有（刚被删掉），同样弹输入框。别的错误照常提示，记下的密码留着。
- 菜单里有"忘掉记下的解锁密码"（`forget-password`），电脑 `saved` 为 `true` 时显示。
- 代价：以后能登录这个账号的人不知道 Windows 密码也能从手机解开这台电脑。账号重置密码、电脑退出登录时服务器删掉记下的密文。

**新建环境**（被控端 0.9.36 起，[07](07-claude-sessions.md) 第 9 节）：控制端浏览电脑上的文件夹（可以新建一个），选好后电脑在 Claude 里新建一个本地环境，并在它下面开一个新会话窗口。也走 `host-cmd`，服务器不用改。三条都必须带 `req`（不带的被控端不理），旧版被控端回 `bad-op`。

```json
{ "type": "host-cmd", "host": "k3J9...", "op": "list-dirs", "req": "d1", "path": "F:\\SVNProjects" }
{ "type": "host-cmd", "host": "k3J9...", "op": "mkdir", "req": "m1", "path": "F:\\SVNProjects", "name": "新项目" }
{ "type": "host-cmd", "host": "k3J9...", "op": "new-env", "req": "s3", "folder": "F:\\SVNProjects\\新项目", "name": "新项目", "trust": true }
```

| `op` | 参数 | 成功时 `host-cmd-result` 里多出来的字段 |
|---|---|---|
| `list-dirs` | `path`：电脑上的目录（`盘符:\` 开头的绝对路径）；空串或不带是最上一层 | 最上一层：`path` 为空串、`parent` 为 `null`、`dirs` 为空、`places`（`[{ label, path, kind }]`，`kind` 是 `recent` 已有环境所在的上一级目录（按最近用过排，最多 8 个）、`home` 用户目录/桌面/文档、`drive` 本地磁盘，不列网络盘和光驱）。<br>某个目录：`path`（规范过的写法）、`parent`（上一级，盘符根目录的上一级是空串）、`dirs`（子文件夹名，不列文件、链接和 `$` 开头的系统文件夹，点开头的排在最后，最多 1000 个）、`more`（超过 1000 个）、`trusted`（Claude 信任过这个目录或它的上级目录）、`envs`（已经用这个目录作工作目录的本地环境名） |
| `mkdir` | `path`、`name`：在 `path` 下建一个空文件夹 `name`（名字按 Windows 的规矩：不含 `\ / : * ? " < > \|`、不以点或空格结尾、不是 CON 之类的保留名、最长 100 字） | `path`：新文件夹的完整路径 |
| `new-env` | `folder`：已经存在的目录（盘符根目录不行）；`name`：环境名（不带或空串用目录名，最长 60 字，不能和已有的环境重名，不分大小写）；`trust`：为 `true` 表示用户在控制端确认过信任这个文件夹 | `hwnd`、`title`：新会话窗口，控制端接着按 2.3 发 `select` 去看它；`env`：环境名；`envOk`：环境建好并选上了；`trustPending`：Claude 问了"信任此工作区？"、而请求里没有 `trust: true`，框留在画面里等用户点 |

`new-env` 和 2.5 的新建会话一样同一时间只做一件、电脑锁着且记着解锁密码时先解开，控制端最多等 60 秒。环境没建成（比如 Claude 界面变了）时照样回 `ok: true` 和窗口，`envOk` 为 `false`，用户在画面里接着弄。

**连文件一起列**（被控端 0.9.43 起，下载电脑上的文件用，见 4.10）：`list-dirs` 带 `files: true` 时，回执多两个字段：`files`（`[{ name, size, mtime }]`，`size` 是字节数、`mtime` 是修改时间的毫秒数；和 `dirs` 一样按名字排、点开头的排在最后，不列链接、`desktop.ini`、`Thumbs.db`，最多 1000 个）和 `moreFiles`（超过 1000 个）。最上一层这时的 `files` 是空数组，`places` 换成下载用的一套：`env` 是 Claude 里已有环境的文件夹本身（`label` 是环境名，按最近用过排，最多 8 个），`home` 多一个"下载"，`drive` 不变，没有 `recent`。电脑上关了下载（被控端配置 `download` 为 `false`）时回 `download-off`。旧版被控端不认 `files`，回的列表里没有这个字段：控制端据此提示升级被控端。被控端 0.9.54 起回执里还有 `get`：能下载的单个文件上限（字节数，同 `file-caps` 的 `get`）。有这个字段也说明被控端认 `file-link`（4.10"不连画面下载"）：控制端没连着画面时，据此标出太大的文件；没有这个字段就提示要升级被控端才能不连画面下载。

```json
{ "type": "host-cmd", "host": "k3J9...", "op": "list-dirs", "req": "f1", "path": "C:\\Users\\a\\Documents", "files": true }
```

失败时的 `code`：`mac-unsupported`（电脑是 Mac，见上面的表）、`download-off`（带 `files` 列、电脑上关了下载）、`bad-request`（参数不对）、`not-found`（目录不在了）、`denied`（没有权限）、`exists`（`mkdir`：已有同名文件夹）、`bad-name`（名字不合规矩）、`bad-folder`（`new-env`：不是本地磁盘上的目录，或者是盘符根目录）、`name-taken`（已有同名环境）、`no-claude`（电脑上没找到 Claude 桌面端的记录），以及 2.5 表里的 `busy`、`locked`、`no-main`、`ui-missing`、`no-window`、`timeout`、`failed`。

目录名会经服务器转发（和 2.5 的会话标题一样），只有登录了这个账号的控制端能列。

**被控端存、取记下的密码的密文**（被控端 → 服务器，服务器自己处理，不转发；控制端发这个类型服务器不理）：

```json
{ "type": "unlock-secret", "op": "get" }
{ "type": "unlock-secret", "op": "put", "blob": "<密文的 Base64>" }
{ "type": "unlock-secret", "op": "delete" }
```

服务器回 `{ "type": "unlock-secret", "op": "get", "ok": true, "blob": "<密文>" }`（没有时 `blob` 为 `null`）、`{ "type": "unlock-secret", "op": "put", "ok": true }`，出错时 `ok` 为 `false`、`error` 是 `bad-op`、`bad-blob`（不是 Base64、为空或者超过 4096 个字符）、`rate-limited`（每台电脑每小时最多 60 次）、`unsupported`、`failed`。只碰发消息的这台电脑自己那一条：账号和电脑编号来自它的登录令牌，消息里写什么都不管。旧版服务器不认这个消息，什么都不回，被控端就当没有记下的密码。

### 2.10 推送（鸿蒙手机、网页的系统通知）

鸿蒙 App（HarmonyOS NEXT 原生版，包名 `com.remoteclaude.mobile`）在后台保持不了信令连接。服务器在有新审批时通过华为推送服务（Push Kit）发系统通知，App 没开着也能收到（说明见 [09](09-approvals.md) 第 10 节）。服务器没配置推送时，下面的消息只回 `push-not-configured`，其余行为不变。

网页控制端（0.9.9 起，主要给 iPhone 用）走浏览器的标准推送，用同样的消息，不同的地方写在这一节末尾的"网页推送"。

**控制端登记推送令牌**。每次鉴权成功后（含重连）都发一次，令牌变了也发：

```json
{ "type": "push-register", "platform": "harmony", "token": "<pushService.getToken() 拿到的令牌>" }
```

服务器回：

```json
{ "type": "push-register-result", "ok": true }
{ "type": "push-register-result", "ok": false, "error": "push-not-configured" }
```

| `error` | 含义 |
|---|---|
| `push-not-configured` | 服务器没配置推送 |
| `bad-platform` | `platform` 不认识（现在有 `harmony`、`web`） |
| `bad-token` | 令牌为空、超过 512 个字符，或含空白、非 ASCII 字符 |
| `rate-limited` | 同一账号一分钟内登记超过 30 次 |
| `failed` | 服务器存令牌失败 |

规则：

- 同一个推送令牌只属于一个账号，谁最后登记归谁（同一台手机换了账号登录）。一个账号每种平台最多留 10 个令牌，多出的删最久没登记的。
- 推送令牌挂在登记它的那个登录上：这个控制端的登录令牌作废（退出登录、重置密码、同一设备重新登录、30 天没用过期）时，推送令牌一起删，已经退出的手机不会再收到推送。重新登录后 App 要再登记一次（按上面"每次鉴权成功后都发"就行）。
- 服务器说推送令牌无效时（应用卸载、令牌格式错误等）也会删掉，App 下次连上时重新登记即可。

**控制端注销推送令牌**（退出登录前、关掉通知时、网页发现通知权限被收回时）。只删本账号的，没有回复：

```json
{ "type": "push-unregister", "token": "<令牌>" }
```

**虚拟控制端 `push`**。被控端只把 `approvals` 发给连着的控制端，手机 App 关着时服务器就看不到新审批。所以账号有推送令牌时，服务器对这个账号在线的电脑说有一个编号为 `push` 的控制端连着：电脑上线时放进 `auth-ok` 的 `viewers`，之后有了令牌发 `viewer-join`、令牌都没了发 `viewer-leave`。电脑像对真的控制端一样把 `approvals`（还有 `host-state`）发给它，服务器收下、不转发。被控端不用改，旧版本也能用。真的控制端编号是 12 位十六进制，不会和它撞。

**什么时候推**。服务器收到电脑发来的 `approvals`（发给谁都算），找出这个账号、这台电脑没推送过的审批，每条给账号下所有鸿蒙推送令牌发一条通知。推送过的记在数据库里（留 8 天，每个账号最多 5000 条，多了删最旧的），所以电脑重连、重发列表、对每个控制端各发一份、服务器重启，都不会重推；没有推送令牌时看到的审批也记下，之后登记的手机不会收到一串旧通知。同一台电脑连着发来的同一份列表只处理一次；每个账号每分钟最多处理 60 份列表，超了的不处理。推送因网络、超时、对方服务器出错或流控没发出去的，服务器隔 30 秒、2 分钟、10 分钟各重推一次，重推前这条已经不在电脑最近的列表里、或者电脑下线了就不推了（电脑重连后发来的列表会重新推），3 次都没成就等电脑下次发列表。每个账号每小时最多推 60 条（可配置，重推也算）；推满以后新来的审批先不推，这个小时过去后电脑再发列表时补推（被控端只在审批有变化、或者有控制端连上时才发，所以可能要等一会儿）。推送失败只记日志，不影响信令。

**通知内容**。默认（服务器配置 `showDetail` 为 `false`）只说有一条审批，不带工具名、会话名（窗口标题里可能有项目名）、命令和问题原文，这些不经过华为服务器，也不显示在锁屏上：

| 审批 | 标题 | 正文 |
|---|---|---|
| `kind` 为 `permission`，`tool` 为 `ExitPlanMode` 或 `计划` | `Claude 要你审批计划` | `打开 App 查看` |
| `kind` 为 `permission`，其余工具 | `Claude 要你审批` | `打开 App 查看` |
| `kind` 为 `ask` | `Claude 有问题要问你` | `打开 App 查看` |

服务器配置 `showDetail: true` 时带上细节：

| 审批 | 标题 | 正文 |
|---|---|---|
| `kind` 为 `permission`，`tool` 为 `ExitPlanMode` 或 `计划` | `Claude 要你审批计划` | 会话名：说明 |
| `kind` 为 `permission`，其余工具 | `Claude 要你审批：<tool>` | 会话名：说明（没有说明时用第一个参数） |
| `kind` 为 `ask` | `Claude 有问题要问你` | 会话名：第一个问题 |

正文合并空白，截到 100 个字符。

发给华为的请求（`POST https://push-api.cloud.huawei.com/v3/<projectId>/messages:send`，头 `Authorization: Bearer <JWT>`、`push-type: 0`）：

```json
{
  "payload": { "notification": {
    "category": "MARKETING",
    "title": "Claude 要你审批",
    "body": "打开 App 查看",
    "clickAction": { "actionType": 0, "data": { "approvalId": "1f0c9a2b3c4d5e6f", "hostId": "k3J9...", "kind": "permission" } },
    "notifyId": 1234567890
  } },
  "target": { "token": ["<账号下的推送令牌，最多 10 个>"] },
  "pushOptions": { "testMessage": true, "ttl": 86400 }
}
```

- 点通知打开 App 首页（`actionType: 0`），`clickAction.data` 的字段出现在 Want 的 `parameters` 里：冷启动在 `onCreate(want)`，热启动在 `onNewWant(want)`（UIAbility 要是 singleton）。App 拿 `approvalId` 和 `hostId` 打开审批面板。`actionType: 0` 要求入口 Ability 的 skills 里有 `entity.system.home` 和 `ohos.want.action.home`，而且不能配 `uris`，否则收不到。
- `notifyId` 由审批编号算出（SHA-256 前 4 字节，取 0～2147483647），同一条审批再推会覆盖旧通知，不会叠两条；撤回时也靠它找到这条通知。
- `category` 和 `testMessage` 取自配置，没申请到自分类权益前只能用 `MARKETING` 加测试消息（09 第 10 节）。

**撤回**。推成了的审批之后不在电脑发来的列表里了（在电脑上处理了、手机上批了、会话结束了），服务器把它的通知从手机上撤掉（服务器配了 `clientId` 时才撤，说明见 [09](09-approvals.md) 10.1 第 6 步、10.5）。电脑下线时列表没了不算处理掉，不撤；重连以后照着电脑发来的列表撤，但每次连上以后要先收到过一份非空的列表，空列表才算数（被控端刚启动时会先发一份空列表）。发给华为的请求（`POST https://push-api.cloud.huawei.com/v1/<应用的 Client ID>/messages:revoke`，头和推送一样：`Authorization: Bearer <JWT>`、`push-type: 0`）：

```json
{ "notifyId": 1234567890, "token": ["<推送时推给的令牌>"] }
```

撤回只试一次，失败只记日志。控制端不用做什么，通知由系统收回。

**网页推送**（`platform` 为 `web`，说明见 [09](09-approvals.md) 第 13 节）。登记、去重、推迟、限额、重推和上面一样，不同的是：

```json
{ "type": "push-register", "platform": "web", "token": "{\"endpoint\":\"https://web.push.apple.com/…\",\"keys\":{\"p256dh\":\"…\",\"auth\":\"…\"}}", "test": true }
```

- `token` 是 `JSON.stringify(PushSubscription)`，最长 2048 个字符。`endpoint` 只认苹果、谷歌、Mozilla、微软推送服务的 `https` 地址（别的地址回 `bad-token`，不然登录用户能让服务器去请求任意网址）；`p256dh`、`auth` 要是合法的公钥和 16 字节的值。注销时给同样的字符串。
- `test` 为 `true` 时登记成功后马上发一条确认通知（用户刚在设置里打开时用），每个账号每小时最多 20 条，多了不发。每次重连的登记不带。
- 一次登录只留最新的一个订阅。推送服务回 404、410 时删掉这个订阅，之后再拿它来登记回 `{ "type": "push-register-result", "ok": false, "error": "gone", "token": "<登记时给的那个>" }`；发确认通知时遇到，隔 15 秒再试一次（谷歌对退了马上再订的地址，会先回几秒 410 才认），还是这样就在 `ok: true` 之后补发同样的一条。`token` 是网页现在用的那个时，网页退掉它、重新订一个再登记（带 `test`）。
- 和鸿蒙各记各的：同一条审批两边各推一次。每个订阅单独发，有的没推到时只给没推到的重推，推到过的不会再响；这种重推不占每小时的条数，3 次都没成就不再推这一条。
- 交给网页后台脚本（`sw.js`）的内容（加密后发，推送服务看不到）：`{ "approvalId", "hostId", "kind": "ask" | "permission" | "test", "title", "body" }`，标题和正文同上面的两张表，`showDetail` 默认 `true`。
- 发出去的不撤回：苹果没有撤回的接口。

### 2.11 看整个桌面（被控端 0.9.35、安卓 App 0.9.10 起）

除了 Claude 的会话窗口，控制端还能看、能操作电脑上的整块显示器（安卓 App 会话列表页的"电脑桌面"页签）。都用已有的消息类型，加了几个字段，**服务器不用改**。网页控制端 0.6.0 起、鸿蒙 App 0.3.0 起也有（会话面板、会话列表的"电脑桌面"页签）。

**要显示器列表**：`list` 带 `screens: true`。

```json
{ "type": "list", "host": "k3J9...", "thumbs": "later", "screens": true }
```

被控端回的每一份 `windows`（缩略图后补时两份都带，见 2.4）里多两个字段：

```json
{
  "type": "windows", "host": "k3J9...", "thumbs": "done", "list": [ ... ],
  "desktop": "on",
  "screens": [
    { "screen": 3, "title": "屏幕 3", "name": "Q2490W1", "primary": true, "width": 2560, "height": 1440, "x": 0, "y": 0, "thumb": "data:image/jpeg;base64,…" },
    { "screen": 1, "title": "屏幕 1", "name": "U2790B", "primary": false, "width": 3840, "height": 2160, "x": 2560, "y": -234, "guarded": true, "thumb": null }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `desktop` | `on` 能看桌面；`off` 电脑上关了（被控端配置 `desktop: false`），这时 `screens` 是空的。没带这个字段说明被控端是 0.9.35 以前的版本，或者 `list` 没带 `screens: true` |
| `screen` | Windows 的显示器编号（`\\.\DISPLAY3` 的 3），和托盘菜单"屏幕顺序"、ScreenCheat 的"遮挡范围"是同一套编号。Mac 上没有这种编号，按从左到右编成 1、2、3（[12](12-macos-host.md) 第 3 节） |
| `title` | 给人看的名字，`屏幕 <编号>` |
| `name` | 显示器型号（Windows 报的友好名称），取不到时是空串 |
| `primary` | 是不是主显示器 |
| `width`、`height` | 物理像素（Mac 上是点 × 缩放倍数，就是采集到的画面大小） |
| `x`、`y` | 左上角在虚拟桌面里的物理像素坐标（可能是负数）；Mac 上是点坐标 |
| `guarded` | 被防录屏盖着（见下面"防录屏"），只在是 `true` 时带 |
| `thumb` | 缩略图，长边不超过 360 像素；先回的那份（`thumbs: "pending"`）和被防录屏盖着的屏是 `null` |

列表按从左到右排（同样靠左的从上到下），不跟平铺的屏幕顺序走。

**看某块屏**：`select` 带 `screen`，不带 `hwnd`。

```json
{ "type": "select", "host": "k3J9...", "screen": 1, "unlock": true }
{ "type": "select", "host": "k3J9...", "screen": 1, "guardOff": true }
```

`guardOff: true` 表示用户在手机上同意了先关掉防录屏。成功时和看窗口一样回 `offer`（首次）或 `selected`（已连通，直接换画面），多带 `screen`，`hwnd` 是 0：

```json
{ "type": "selected", "host": "k3J9...", "hwnd": 0, "title": "屏幕 1", "screen": 1 }
```

看屏和看窗口可以在同一条连接里来回切，都是 `replaceTrack`，不重新协商。

失败时回 `error`，带 `screen`：

| `code` | 含义 | 控制端的处理 |
|---|---|---|
| `guard-on` | 这块屏被防录屏盖着 | 问用户要不要关掉，同意了带 `guardOff: true` 再 `select` 一次。原来在看的画面不变 |
| `guard-failed` | 用户同意了，但被控端没能关掉防录屏 | 提示；还没有画面就回列表 |
| `desktop-off` | 电脑上关了看桌面 | 提示并回列表 |
| `capture-failed` | 没有这块屏（拔掉了、编号变了）或者采集不了 | 提示并回列表 |

**画面**。整块屏的物理像素，长边超过被控端配置 `desktopMaxSize`（默认 2560）时在**发送时**等比缩小（`RTCRtpSender` 的 `scaleResolutionDownBy`），4K 屏发 2560×1440。不在采集时缩：采集约束可能补黑边，坐标就对不上了。画面里有电脑的鼠标指针（Chromium 采集整屏时画上的）。看窗口时不缩。显示器拔掉或关了，回 `window-closed`。

**输入**。事件格式不变（第 4 节），坐标是这块屏里的相对位置（0 到 1）：

- 点到哪个窗口就是哪个，不切前台、不做"被挡住"的检查，`m` 不在前台也照样移动指针（指针在电脑上真的会动）。
- 按键（4.3）、文字（4.4）、粘贴图片（4.5）、粘贴文件路径（4.8）都交给电脑上**当前的前台窗口**。
- 被控端没有管理员权限，以管理员身份运行的窗口（任务管理器、安装程序）收不到它注入的输入（系统的限制，ToDesk 这类软件靠系统服务绕过去）。被控端 0.9.39 起也可以这样：管理员在电脑上的被控端窗口里打开了"操作管理员窗口"（默认关着，[06](06-unlock-service.md)"替被控端操作管理员窗口"）时，碰到这种窗口的输入由解锁服务代为注入，它和普通窗口一样能操作，下面一条说的情况不再出现。控制端不用改，也不知道电脑上开没开。UAC 确认框在安全桌面上，画面里都看不到。锁屏界面也看不到，解锁照旧用 4.6 / 2.9。
- 没打开时：这种窗口在**前台**时，系统把被控端注入的键鼠**全部**丢掉，点别的窗口也一样（[02](02-architecture.md) 坑 13）。被控端 0.9.38 起：按下鼠标、滚滚轮的位置是普通窗口时，先让资源管理器"显示桌面"把管理员窗口最小化、把跟着被最小化的普通窗口原样还原，再注入（效果和电脑前的人点一下别的窗口差不多，只是管理员窗口被最小化了）；位置就在管理员窗口上，或者这时按键、打字、粘贴，回 `elevated`（第 5 节）。0.9.37 以前什么都不回，看起来就是点不动。
- 电脑锁着时按下鼠标、按键、文字回 `locked`（第 5 节）。

**防录屏**。用户电脑上可能开着防录屏小工具 ScreenCheat：它在显示器上盖一层截屏里是黑色的窗口（`SetWindowDisplayAffinity(WDA_MONITOR)`），开着时整屏采集是全黑的，看单个窗口不受影响。被控端的处理（`host/screenguard.js`）：

1. 列表里被盖着的屏带 `guarded: true`、不发缩略图。ScreenCheat 的状态用它自己的命令行问（`--status`，约 0.2 秒，1.5 秒内复用）；"遮挡范围"读 `%APPDATA%\ScreenCheat\settings.json` 的 `Monitors`（空的表示全部）。
2. `select` 一块被盖着的屏、没带 `guardOff`：回 `guard-on`，什么都不动。用户要求关之前先在手机上确认。
3. 带了 `guardOff`：运行 `ScreenCheat.exe --off`（等屏幕上真的生效才返回，实测连状态查询一共约 0.6 秒），记下"是被控端关的"（数据目录里的 `screenguard-off.json`），再开始采集。
4. 没有控制端在看整块屏了（回列表、切到会话窗口、断开），等 5 秒还是没人看，就 `--on` 打开并删掉记号。用户这期间自己又打开了、或者退出了 ScreenCheat，都不动它（没在运行时 `--on` 会把它拉起来常驻）。
5. 被控端退出时同步打开；被强行结束、没来得及打开的，下次启动时按记号补开。

安卓 App 同意关掉的这一次只管这一次看桌面：前台时断线重连自动选回、不再问；切到后台再回来要再问一次（那时防录屏多半已经自动打开了）。

ScreenCheat 的位置默认是 `%LOCALAPPDATA%\Programs\ScreenCheat\ScreenCheat.exe`，被控端配置 `screenGuard` 可以改，写成 `false` 不管它；找不到程序时这一套都不做。

### 2.12 开机器（远程开机）

电脑关着时被控端不在线，要开机只能靠同一个局域网里一直开着的另一台设备发网络唤醒包（Wake-on-LAN 魔术包）。这台设备叫**开机器**：ESP32 小板子（固件在 `esp32-waker/`），或者家里本来就不关的树莓派、NAS、另一台电脑跑 `tools/waker.js`。开机器也连信令服务器，是除了 `viewer`、`host` 以外的第三种角色 `waker`，只认开机这几条消息。怎么准备电脑、怎么烧固件和配对见 [14](14-waker.md)。

服务器、被控端、网页控制端第一期起支持；安卓、鸿蒙 App 第二期跟上（安卓 0.9.21、鸿蒙版的下一版）。旧客户端不受影响：多出来的字段和消息它们不认、也收不到不该收的。

整个过程：

1. 被控端每次连上服务器报一次自己的网卡地址（`wake-info`），服务器存进数据库：电脑关了以后还要用。
2. 用户在控制端要一个配对码（`waker-code`），填进开机器。开机器连上服务器，用配对码换一个长期令牌（`pair` → `pair-ok`），以后用令牌连（`auth`，`role: "waker"`）。
3. 电脑不在线时，控制端发 `wake`。服务器把这台电脑的网卡地址发给账号下每台在线的开机器，开机器在局域网里发唤醒包、回 `wake-result`，服务器再回控制端。
4. 电脑开起来、被控端连上服务器后，控制端照常从 `hosts` 消息看到它上线。`wake-result` 只说明唤醒包发出去了，电脑开没开起来看这个。

**被控端报网卡地址**（被控端 → 服务器，不带 `to`，服务器自己处理、不转发）。每次 `auth-ok` 以后发一次：

```json
{ "type": "wake-info", "macs": ["00:e0:4c:89:57:95"] }
```

- 被控端只报物理网卡：跳过虚拟网卡（Hyper-V、WSL、VMware、VirtualBox、Docker、Tailscale、ZeroTier、WireGuard、OpenVPN、蓝牙等，按网卡名认）、回环、全 0 和本地管理的地址（第一个字节的低两位不为 0）。有线网卡排在前面，最多 8 个（`host/wakeinfo.js`）。一个都没有就不发。
- 服务器把地址转小写、横线换成冒号、去重，去掉全 0 和组播地址，最多留 8 个，一个都不剩就不理。和存着的一样就不写；每台电脑每小时最多改 60 次。写了就给控制端重发 `hosts`（能不能开机可能变了）。
- 被控端退出登录时这台电脑的网卡地址一起删。没发过 `wake-info` 的电脑（旧版被控端）开不了机，`wake` 回 `no-mac`。

**控制端看到的开机器和能开机的电脑**。控制端的 `auth-ok` 多一个 `wakers`，列出账号下配对过的开机器：

```json
"wakers": [ { "id": "esp32-a1b2c3d4e5f6", "name": "书房开机器", "online": true } ]
```

开机器上线、下线、配对、被移除时，服务器给账号下每个控制端发一份新的：

```json
{ "type": "wakers", "wakers": [ { "id": "esp32-a1b2c3d4e5f6", "name": "书房开机器", "online": false } ] }
```

`hosts`（`auth-ok` 里的和单独发的）里，报过网卡地址、而且账号下现在有开机器在线的电脑多一个 `"wake": true`。条件变了（开机器上线下线、电脑报了地址）服务器会重发 `hosts`。没有这个条件的电脑不带这个字段，格式和原来一样。电脑在线时也可能带着它，控制端只在电脑不在线时显示"开机"。

**要配对码**（控制端 → 服务器）：

```json
{ "type": "waker-code" }
```

服务器回：

```json
{ "type": "waker-code", "ok": true, "code": "K7QM-3XPA", "expiresIn": 600 }
{ "type": "waker-code", "ok": false, "error": "too-many", "retryAfter": 1800 }
```

- 配对码 8 位，字母表是去掉容易看错的 `0 O 1 I L` 后的 31 个字符（`ABCDEFGHJKMNPQRSTUVWXYZ23456789`），显示成 `XXXX-XXXX`。10 分钟有效，只能用一次；同一个账号再要一个，原来的作废。数据库里只存哈希。
- 每个账号每小时最多要 10 个，超了回 `too-many`，`retryAfter` 是秒。服务器没开这个功能时回 `{ "ok": false, "error": "unsupported" }`。

**开机器配对**。开机器连上 `/ws` 后，没有令牌时 10 秒内发 `pair`（代替 `auth`）：

```json
{ "type": "pair", "code": "K7QM-3XPA", "deviceId": "esp32-a1b2c3d4e5f6", "deviceName": "书房开机器", "proto": 2, "client": "esp32-waker/0.1.0" }
```

| 字段 | 说明 |
|---|---|
| `code` | 配对码。大小写、空格、横线都不要紧 |
| `deviceId` | 开机器自己的编号，同一台设备不变，1～64 个字母、数字、`_`、`-`。ESP32 用 `esp32-<芯片的 MAC>`，`tools/waker.js` 第一次运行时随机生成一个存下来。同一账号下同一个编号再配对一次，原来的令牌作废、原来的连接被断开（换了配对码重配，不会多出一台） |
| `deviceName` | 显示在控制端上的名字，去掉控制字符后最多 32 个字符，空的叫"开机器" |

成功时服务器先发令牌，紧接着这条连接就算已鉴权，再发 `auth-ok`：

```json
{ "type": "pair-ok", "token": "<43 个字符>", "wakerId": "esp32-a1b2c3d4e5f6", "name": "书房开机器" }
{ "type": "auth-ok", "role": "waker", "wakerId": "esp32-a1b2c3d4e5f6", "name": "书房开机器" }
```

开机器把令牌存起来，以后连上发：

```json
{ "type": "auth", "role": "waker", "token": "<pair-ok 给的令牌>", "proto": 2, "client": "esp32-waker/0.1.0" }
```

成功时回同样的 `auth-ok`。失败的处理同 2.1：`auth-fail`（`bad-token`、`revoked`、`bad-proto`、`locked`）后以 4003 关闭。配对失败回 `pair-fail` 后以 4003 关闭：

| `reason` | 含义 | 开机器的处理 |
|---|---|---|
| `bad-code` | 配对码不对、过期了或者用过了 | 丢掉配对码，让用户重新拿一个。算一次鉴权失败，和 `auth` 失败一起按 IP 限次数（2.1 的 `locked`） |
| `bad-request` | `deviceId` 格式不对 | 同上 |
| `locked` | 这个 IP 失败太多被暂时锁定 | 15 分钟后再试 |
| `bad-proto` | 协议版本不对 | 停下，提示升级 |
| `unsupported` | 服务器没开开机器这个功能（旧版服务器不认 `pair`，干脆不回，10 秒后以 4001 关闭） | 停下 |

令牌和电脑、手机的登录令牌分开存（数据库里只存哈希），180 天没用过才过期，每次连上顺延。同一个开机器的新连接会顶掉旧的：旧连接先收到 `{ "type": "replaced" }`，再以 4002 关闭，开机器过一会儿再重连，别和另一处抢。

开机器的连接只认 `wake-result` 一种消息，单条不超过 4 KB，其余丢弃；服务器也只给它发 `wake`、`replaced`、`auth-fail`。它看不到电脑列表、画面和任何别的消息。令牌被人从板子上读出来，最多能知道电脑的网卡地址、让电脑开机。

**开机**（控制端 → 服务器）：

```json
{ "type": "wake", "host": "k3J9...", "req": "w1" }
```

`req` 可选（最长 40 个字符），原样带回，用来对上是哪一次。服务器检查完把指令发给账号下每台在线的开机器（`req` 换成服务器自己的编号）：

```json
{ "type": "wake", "req": "9f2c4a1b7e30", "host": "k3J9...", "macs": ["00:e0:4c:89:57:95"] }
```

开机器把每个网卡地址的魔术包（6 个 `0xFF`，再把地址重复 16 遍，共 102 字节）用 UDP 发到全网广播 `255.255.255.255` 和本网段的广播地址，端口 9 和 7，然后回：

```json
{ "type": "wake-result", "req": "9f2c4a1b7e30", "ok": true }
{ "type": "wake-result", "req": "9f2c4a1b7e30", "ok": false, "code": "send-failed" }
```

第一个回 `ok: true` 的开机器算数；每台都回了失败才算失败；10 秒内一个都没回算超时。服务器回控制端：

```json
{ "type": "wake-result", "host": "k3J9...", "req": "w1", "ok": true, "waker": "esp32-a1b2c3d4e5f6" }
{ "type": "wake-result", "host": "k3J9...", "req": "w1", "ok": false, "code": "no-waker" }
```

| `code` | 含义 |
|---|---|
| `unsupported` | 服务器没开开机器这个功能 |
| `no-host` | 账号下没有这台电脑 |
| `online` | 电脑在线，用不着开机 |
| `no-mac` | 电脑没报过网卡地址（被控端版本太旧，或者没登录过） |
| `no-waker` | 账号下没有在线的开机器 |
| `rate-limited` | 每个账号每小时最多开 60 次机，超了；带 `retryAfter`（秒） |
| `send-failed` | 开机器都说没发出去 |
| `timeout` | 10 秒内开机器没回 |

`ok: true` 之后控制端等被控端上线：网页、安卓、鸿蒙控制端都是最多等 3 分钟，期间显示"正在开机…"，电脑上线了就照常连上，等不到就提示检查电脑的设置（[14](14-waker.md) 第 2 节）。

**移除开机器**（控制端 → 服务器）：

```json
{ "type": "waker-remove", "id": "esp32-a1b2c3d4e5f6" }
```

令牌作废，开机器还连着的话收到 `auth-fail`（`revoked`）后被断开，服务器给控制端发新的 `wakers`。没有这台时也回一份 `wakers`。账号重置密码时，所有开机器的令牌和没用掉的配对码一起作废。

### 2.13 电脑的备注名

电脑的名字是被控端登录时报的主机名，往往又长又像。用户可以给每台电脑起一个备注名，存在服务器上、跟着账号走。

起过备注名的电脑，服务器发出的 `hosts`（`auth-ok` 里的和单独发的）里 `name` 直接换成备注名，电脑自己的名字另放在 `realName`；没起过的不带 `realName`，格式和原来一样。所以只显示 `name` 的控制端（安卓、鸿蒙 App，旧版网页）不用改就会显示备注名。认电脑一律用 `id`，不要用 `name`：它随时会变，也可能重复。

```json
{ "id": "k3J9...", "name": "办公室 Mac", "realName": "MACdeMac-Studio.local", "online": true }
```

**改备注名**（控制端 → 服务器），电脑不在线也能改：

```json
{ "type": "host-rename", "host": "k3J9...", "name": "办公室 Mac" }
```

服务器去掉 `name` 里的控制字符和首尾空白，最多 32 个字（按 Unicode 码点数）。剩下是空的、或者和电脑自己的名字一样，就是去掉备注名、恢复原名。存好后给账号下每个控制端发一份新的 `hosts`，再回发起的那个控制端（`name` 是存下的备注名，去掉了就是空串）：

```json
{ "type": "host-rename-result", "host": "k3J9...", "ok": true, "name": "办公室 Mac" }
{ "type": "host-rename-result", "host": "k3J9...", "ok": false, "code": "bad-name" }
```

| `code` | 含义 |
|---|---|
| `no-host` | 账号下没有这台电脑 |
| `bad-name` | `name` 不是字符串，或者超过 32 个字 |
| `rate-limited` | 每个账号每小时最多改 60 次，超了；带 `retryAfter`（秒） |

备注名按账号和电脑编号存。电脑退出登录、账号重置密码都不删，同一台电脑再登录上来还是原来的备注名。

现在只有网页（0.9.12 起）能改：会话面板上那台电脑的"⋮" > "修改备注名"。

## 3. WebRTC

| 项 | 约定 |
|---|---|
| 发起方 | **被控端发 offer**，控制端回 answer |
| ICE | Trickle ICE，候选通过信令通道的 `ice` 消息互换。对端描述设置前收到的候选要先缓存 |
| 视频 | 一个视频收发器，被控端 `sendonly`。没有音频 |
| 分辨率 | 等于窗口可见区域的物理像素尺寸，**会随窗口大小变化和切换窗口而改变**，控制端要处理分辨率变化事件 |
| 编码 | 默认 VP9 优先（被控端 0.8.3 起；之前按 Chromium 的协商顺序，通常是 VP8）。被控端配置 `codec` 可改成 `VP8`、`H264`、`AV1` 优先，`auto` 表示不干预。选 VP9 的原因见 05 的 2.14 |
| 码率与帧率 | 上限由被控端配置 `maxBitrateKbps`（默认 10000，0.8.3 之前是 4000）和 `maxFps`（默认 30）决定 |
| 起步码率 | 被控端收到 answer 后，给其中的视频编码补上 `x-google-start-bitrate`（配置 `startBitrateKbps`，默认 2500）再交给 `setRemoteDescription`。Chromium 发送端的带宽估计从对方描述里读这个值，不设时从 300kbps 起步，满屏文字一滚动要二十多秒才爬上去（0.8.3 起，`host/sdp.js`） |
| 数据通道 | 标签 `input`，有序可靠，**由被控端创建**，控制端在"收到数据通道"回调里拿到它 |
| 数据通道内容 | 文本消息，每条是一个 JSON 对象 |
| 传文件的通道 | 标签 `file`，有序可靠，**由控制端在第一次发文件时创建**（被控端 0.9.0 起，见 4.8）。不由被控端创建，是因为网页控制端不看通道标签，被控端多建一条会被它当成输入通道 |
| 文件连接 | 控制端没连着画面时下载文件用的另一条连接（被控端 0.9.54 起，见 4.10"不连画面下载"）：没有视频，只有 `input`、`file` 两条数据通道；信令消息带 `"link": "file"`。同样是被控端发 offer |

连接恢复：

- 控制端的信令连接断开重连后会得到新的 `id`，旧的 WebRTC 连接随之作废（被控端收到 `viewer-leave` 会关掉它）。重连成功后重新发 `select`。
- WebRTC 连接状态变成 `failed`，或 `disconnected` 持续 5 秒，控制端先发 `stop` 再重新发 `select`。被控端会新建连接并重新发 `offer`。

## 4. 输入事件（数据通道，控制端 → 被控端）

所有坐标都是**相对坐标**：`x`、`y` 取值 0 到 1，表示在视频画面内的位置，(0, 0) 是左上角，(1, 1) 是右下角。被控端按窗口当前的实际尺寸换算成屏幕像素，所以控制端不需要知道窗口在屏幕上的位置和缩放比例。建议保留 5 位小数。

### 4.1 事件一览

| 事件 | 格式 | 说明 |
|---|---|---|
| 移动指针 | `{ "t": "m", "x": 0.5, "y": 0.5 }` | 目标窗口不在前台时被忽略，不会抢前台 |
| 按下鼠标键 | `{ "t": "d", "x": 0.5, "y": 0.5, "b": 0 }` | `b`：0 左键，1 中键，2 右键。会把窗口切到前台 |
| 松开鼠标键 | `{ "t": "u", "x": 0.5, "y": 0.5, "b": 0 }` | 没有对应的按下时被忽略 |
| 滚轮 | `{ "t": "w", "x": 0.5, "y": 0.5, "dx": 0, "dy": -120 }` | 见 4.2 |
| 触摸滚动 | `{ "t": "ps", ... }`、若干 `{ "t": "pm", ... }`、`{ "t": "pe", ... }` | 见 4.11。被控端发过 `input-caps` 且 `pan` 为真、看的是会话窗口时才发 |
| 触摸轻点 | `{ "t": "pt", "x": 0.5, "y": 0.5 }` | 见 4.11 |
| 敲一下按键 | `{ "t": "k", "k": "Enter", "m": 0 }` | 见 4.3。按下和松开一次完成，不支持按住 |
| 输入文字 | `{ "t": "t", "s": "你好" }` | 见 4.4 |
| 粘贴图片 | `{ "t": "img", ... }`、二进制帧、`{ "t": "img-end", ... }` | 见 4.5 |
| 发送文件 | 走 `file` 通道：`{ "t": "file", ... }`、二进制帧、`{ "t": "file-end", ... }` | 见 4.8 |
| 锁定电脑 | `{ "t": "lock-now" }` | 见 4.6 |
| 解锁电脑 | `{ "t": "unlock", "id": "u1", "p": "..." }` | 见 4.6 |
| 窗口平铺 | `{ "t": "tile", "op": "arrange" }` | 见 4.7 |
| 暂停、恢复画面 | `{ "t": "video", "on": false }` | 见 4.12。被控端发过 `input-caps` 且 `pause` 为真时才发 |
| 画面统计 | `{ "t": "vstats", ... }`、`{ "t": "vtiming", ... }` | 见 4.12。被控端发过 `input-caps` 且 `stats` 为真时才发 |

反方向（被控端 → 控制端）在这条通道上发的有：锁屏状态（4.6）、平铺状态（4.7）、能不能收文件（4.8）、电脑上新复制的文字（4.9）、能不能触摸滚动、收不收统计、能不能暂停画面（4.11、4.12）、暂停画面的回执（4.12）、图片回执和错误（4.5、第 5 节）。

一次点击 = 依次发 `m`、`d`、`u`。拖动 = `d`，若干 `m`，`u`。

移动、滚轮、触摸滚动的 `pm` 要做合并限流，建议每 16 毫秒最多各发一条。

### 4.2 滚轮

- 单位是 Windows 的滚轮增量：**鼠标滚轮一格 = 120**。可以发小于 120 的值实现平滑滚动。
- `dy` 为正：向上滚（内容向下移动）。`dy` 为负：向下滚。
- `dx` 为正：向右滚。
- 单条事件的 `dx`、`dy` 各自被限制在 ±2400 以内。
- 触摸拖动换算建议：手指移动对应的远程像素数 ≈ 滚轮增量（约 1 像素对 1 个单位）。手指向下拖，`dy` 为正。
- 滚轮在 Claude 里有平滑滚动动画，内容比输入晚约 165 毫秒才跟上。被控端支持触摸滚动（4.11）时，看会话窗口时手指拖动画面改发 4.11 的事件；滚轮留给接了鼠标时的滚轮、看整块屏，以及旧版被控端。

### 4.3 按键

`k` 是键名，沿用网页 `KeyboardEvent.key` 的命名。支持的值：

| 类别 | 键名 |
|---|---|
| 编辑 | `Enter`、`Backspace`、`Delete`、`Tab`、`Escape`、`Insert`、空格（一个空格字符 `" "`） |
| 导航 | `ArrowUp`、`ArrowDown`、`ArrowLeft`、`ArrowRight`、`Home`、`End`、`PageUp`、`PageDown` |
| 功能键 | `F1` 到 `F12` |
| 系统键（0.9.35 起） | `Meta`（单独敲一下 Win 键，打开开始菜单）、`ContextMenu`（菜单键，等于右键菜单） |
| 字母数字 | 单个字符 `a` 到 `z`（不分大小写）、`0` 到 `9` |
| 符号 | 单个字符 `;` `=` `,` `-` `.` `/` `` ` `` `[` `\` `]` `'` |

不在表里的键名被忽略。

`m` 是修饰键位掩码，可相加：**1 = Ctrl，2 = Shift，4 = Alt，8 = Win**（Win 是 0.9.35 起，旧版被控端忽略这一位）。例如全选是 `{ "t": "k", "k": "a", "m": 1 }`，Shift+Tab 是 `{ "t": "k", "k": "Tab", "m": 2 }`，换行（Shift+回车）是 `{ "t": "k", "k": "Enter", "m": 2 }`。

字母数字和符号键只用于组合键。**输入字符本身请用文字事件**，不要用按键事件拼。

Claude 和 Codex 的「字体大小」都使用 Ctrl+=（`"k": "=", "m": 1`）、Ctrl+- 和 Ctrl+0。被控端 0.9.61 起在视频 `offer` 和 `selected` 中提供布尔字段 `codex`，标识当前是否为 Codex 窗口。兼容旧被控端时，仅在缺少 `codex` 且目标为窗口、标题为 `Codex` 或以 `Codex · ` 开头时识别为 Codex。

安卓 0.9.29、网页 0.9.6 起，仅在 Codex 窗口的字号栏按键上附加 `"font": true`。**每次点击只发一个事件**，例如点一次「放大」发送 `{ "t": "k", "k": "=", "m": 1, "font": true }`。

Windows 被控端 0.9.63 起，仅当目标是 Codex 窗口且收到上述标记的 Ctrl+= 或 Ctrl+- 时，才在电脑上执行两次快捷键，调整两档。两次之间若目标窗口失去前台焦点，被控端会停止操作。Ctrl+0（「默认」）只执行一次。旧版被控端每次只执行一次快捷键，不支持该标记的版本会忽略它。Claude、实体键盘和整屏远控的按键处理不变。

### 4.4 文字

- `s` 是要输入的字符串，最长 20000 个字符，超出被截断。
- 被控端的处理：
  - 单行且不超过 40 个字符：逐字注入，不经过电脑上的输入法，中文、表情都可以。
  - 含换行或更长：写入电脑剪贴板后粘贴。**会覆盖电脑剪贴板的内容**。
- 文字里的换行不会触发发送。要发送消息，文字事件之后再发一个 `Enter` 按键事件。被控端按顺序串行处理，不需要控制端加延时。
- 逐字注入有节奏控制（每字约 8 毫秒，窗口首次收到按键后等 150 毫秒），40 个字符大约需要半秒。

### 4.5 图片

把控制端的一张图片粘贴进目标窗口的输入框，效果和在电脑上按 Ctrl+V 粘贴截图一样，不会自动发送。分三步，都走 `input` 数据通道：

1. 文本帧：`{ "t": "img", "id": "k3f9a2", "mime": "image/jpeg", "size": 345678 }`
2. 若干**二进制帧**：图片文件本身的字节，按顺序切块，每块不超过 16 KB。
3. 文本帧：`{ "t": "img-end", "id": "k3f9a2" }`

规则：

- `id` 由控制端生成，1 到 32 个字母或数字，用来对应回执。
- `mime` 只能是 `image/png` 或 `image/jpeg`。`size` 是字节数，上限 10 MB（10485760 字节），超出的直接回 `image-too-large`。
- 同一控制端同一时间只传一张。收到新的 `img` 时，还没传完的上一张直接丢弃。不在传图过程中收到的二进制帧被忽略。
- **顺序**：从收到 `img` 到这张图粘贴完成，期间收到的其它输入事件被控端先存着，粘贴完再按原顺序执行。所以控制端可以边传图边打字、按发送，这些操作都在图片之后生效。
- 被控端收齐后核对字节数、解码图片，写入电脑剪贴板（**会覆盖剪贴板原来的内容**），把目标窗口切到前台，按 Ctrl+V。
- 回执（被控端发给控制端）：成功是 `{ "t": "img-ok", "id": "k3f9a2" }`；失败是 `{ "t": "err", "code": "image-bad", "id": "k3f9a2" }`，错误码见第 5 节。图片相关的错误每次都回报，不受 1.5 秒限制。
- 传输中途 30 秒没收到新数据，被控端放弃这张图，回 `image-timeout`。
- 不论粘贴成功、失败还是超时，存下的输入事件都接着执行；只有数据通道关闭时才丢弃。收到新的 `img` 时，上一张存下的事件也先执行。
- 控制端发送前应自己处理图片：长边缩到 2048 像素以内；照片重新编码成 JPEG（质量 85 左右），截图这类 PNG 保持 PNG。重新编码会去掉照片里的拍摄位置等元数据，也能把照片按拍摄方向转正。
- 旧版被控端不认识这些消息，会静默忽略，控制端收不到回执。建议发完 20 秒还没有回执时，提示电脑上的被控端需要更新。

### 4.6 锁定与解锁

电脑锁屏后，系统不让任何程序切换窗口、注入键鼠、读写剪贴板，所有输入都会失败（回 `locked`）。这一节让控制端看到锁屏状态、远程锁定和解锁。**被控端不会在控制端断开时自动锁定**，锁定只在控制端明确要求时发生。

这一节的消息走数据通道，要先连上某个窗口的画面。被控端 0.9.6 起，锁屏状态、锁定、解锁也能走信令通道，不用连画面，见 2.9。

**锁屏状态**（被控端 → 控制端）：

```json
{ "t": "lock", "locked": true, "unlock": true }
```

- 数据通道打开时发一次，之后锁屏状态、`unlock` 或 `untrusted` 变化时再发。
- `unlock` 表示电脑上装了解锁服务（见 [06](06-unlock-service.md)），可以从控制端解锁。没装时控制端只能提示用户回到电脑前解锁。
- `untrusted: true`（被控端 0.9.28 起，只在为 `true` 时带，这时 `unlock` 是 `false`）：电脑上有解锁服务在跑，但被控端核实不过它，多半是被控端自动升级了、解锁服务还是旧版（06 的"升级"）。控制端提示"电脑上的解锁服务要重新安装"，不要显示成"没装"。旧控制端不认这个字段，照旧显示成没装。

**锁定**（控制端 → 被控端）：`{ "t": "lock-now" }`。被控端调用系统的锁定，效果和在电脑上按 Win+L 一样。没有回执，锁上后会收到 `locked: true` 的状态。控制端应先请用户确认；电脑上没装解锁服务时，提醒用户锁上后只能回到电脑前解锁。

**解锁**（控制端 → 被控端）：

```json
{ "t": "unlock", "id": "u1", "p": "Windows 登录密码或 PIN" }
```

可以带 `"save": true` 或 `false`（被控端 0.9.32 起）：解开以后记不记住这个密码，见 2.9"记住解锁密码"。用记下的密码解锁时不带 `p`，带 `"saved": true`：`{ "t": "unlock", "id": "u2", "saved": true }`。`lock` 消息在电脑记着密码时带 `"saved": true`。

隐私屏（[11](11-virtual-display.md) 第 4.4 节）：电脑上隐私屏的开关开着时，被控端解锁前先在电脑的真显示器上盖好黑幕，解锁那一刻电脑前的人看不到桌面。远程桌面断开、要先接回的会话，黑幕只能在接回、解开以后再盖，那一下会露出桌面。被控端 0.9.32 认解锁消息里的 `"privacy": true` 或 `false`（不带按配置 `privacyOnUnlock`），信令通道上的 `host-cmd` 解锁（2.9）也一样。0.9.33 起的控制端不再发这个字段；0.9.33 起的被控端按电脑上记下的开关，只为旧版控制端看这个字段：电脑上还没记过开关时拿它当初值记下，是 `false` 时这次不盖（开关不变），见 [11](11-virtual-display.md) 第 4.4 节。

回执：`{ "t": "unlock-result", "id": "u1", "ok": true }`，或 `{ "t": "unlock-result", "id": "u1", "ok": false, "code": "still-locked" }`。

| `code` | 含义 | 建议的提示 |
|---|---|---|
| `not-locked` | 电脑没有锁屏，什么都没做 | 电脑没有锁屏 |
| `no-service` | 电脑上没装解锁服务，或服务没在运行 | 电脑上没装解锁服务 |
| `bad-service` | 电脑上有解锁服务，但被控端核实不过它（多半是旧版，要重新安装），没有发密码。被控端 0.9.28 起 | 电脑上的解锁服务要重新安装 |
| `rate-limited` | 15 分钟内已经失败 3 次，暂停尝试，免得触发 Windows 的账户锁定 | 失败次数太多，15 分钟后再试 |
| `still-locked` | 已经输入，但电脑还是锁着：多半是密码或 PIN 不对 | 没解开，请检查密码或 PIN |
| `no-logon-screen` | 没找到锁屏的登录界面，为安全起见没有输入 | 没找到电脑的登录界面，没有输入密码 |
| `busy` | 上一次解锁还没结束 | 正在解锁，请稍候 |
| `privacy-failed` | 要先盖隐私屏（0.9.33 起是电脑上的开关开着，0.9.32 是控制端带了 `"privacy": true`），黑幕却没盖上（黑幕程序没就绪），为了不让电脑前的人看到桌面，没有输入密码。被控端 0.9.32 起 | 隐私屏没盖上，没有解锁；也可以在菜单里关掉隐私屏 |
| `saved-wrong` | 用记下的密码解锁，电脑还是锁着：密码改过了。被控端已经删掉记下的密码。被控端 0.9.32 起 | 记下的密码不对了，请重新输入（弹出输入框） |
| `no-saved` | 要用记下的密码，电脑上却没有（刚被删掉、解不开）。被控端 0.9.32 起 | 弹出输入框 |
| `mac-unsupported` | 电脑是 Mac，被控端的 Mac 版还不能从手机解锁（只有加上 Mac 解锁以前的 Mac 版被控端会回，[12](12-macos-host.md) 第 3 节）。现在的 Mac 版和 Windows 一样，锁着时 `lock` 里 `unlock` 是 `true`，`still-locked`、`rate-limited`、`no-logon-screen` 的意思也一样 | Mac 版不支持从手机解锁，请在电脑前解锁 |
| `failed` | 其它错误 | 解锁失败 |

规则：

- `p` 是用户每次在控制端输入的密码，控制端**不保存**，被控端和控制端都**不写日志**。被控端只在带了 `save: true` 并解开了时加密记下（2.9"记住解锁密码"），密文存在服务器上。它只在内存里经过：数据通道（DTLS 端到端加密，经中继服务器转发也看不到内容）→ 被控端 → 本机的解锁服务。
- 锁定、解锁消息不排在传图队列里，收到就处理。
- 控制端发出解锁请求后最多等 30 秒回执。

### 4.7 窗口平铺

Windows 被控端 0.9.75 起，本次核对并登记的 Codex 独立窗口也参与下述操作。0.9.76 起独立窗口随「Codex 桌面版」自动启用。0.9.77 起，Codex 和 Claude 在高缩放屏幕上也使用相同的列数设置。Codex 主窗口和未经登记的窗口不参与。

被控端自带 Claude 会话窗口的自动平铺（原来的 claude-window-tiler 插件并进来了）：每屏固定放 3 个、关窗口补位、新开会话后把主窗口收到托盘（被控端窗口里的开关，默认关）、切到 Claude 时把所有会话窗口提到最前。控制端可以远程触发其中几项。

**平铺状态**（被控端 → 控制端）：`{ "t": "tile-state", "available": true, "paused": false }`。数据通道打开时发一次，暂停状态变化时再发。`available` 为 false 表示平铺没在运行，控制端应隐藏相关菜单。

**操作**（控制端 → 被控端）：`{ "t": "tile", "op": "arrange" }`，`op` 取值：

| `op` | 作用 |
|---|---|
| `arrange` | 立即重排一次（暂停时也能用） |
| `raise` | 把所有会话窗口提到最前 |
| `pause` | 暂停自动平铺：新开、关闭窗口时不再自动重排 |
| `resume` | 恢复自动平铺 |

没有回执；暂停、恢复后会收到新的 `tile-state`。这些消息不排在传图队列里。

被控端为远程输入把窗口切到前台时，不会触发"把所有会话窗口提到最前"，免得手机上点一下就把电脑上所有 Claude 窗口都翻出来。

被控端 0.9.6 起，平铺状态和这四个操作也能走信令通道，不用连画面，见 2.9。

### 4.8 发送文件

把控制端的任意文件存到电脑上，再把它在电脑上的完整路径粘贴进当前查看的窗口的输入框，Claude 就能按路径去读。不会自动发送。被控端 0.9.0 起支持，网页控制端 0.6.0 起也支持（`web/files.js`；页面不是 https 打开时浏览器不给算 SHA-256，`sha256` 发空串）。

**为什么单开一条通道**：文件可能有几十 MB，在慢网络上要传好几分钟。和图片一样走 `input` 通道的话，点击、滚动、打字都要排在文件数据后面。`file` 通道和 `input` 通道是同一个连接里的两路，各自有序，互不排队（实测见 05 的 2.16）。信令通道单条只有 64 KB，还要经服务器转发，不适合传文件。

**能不能发**（被控端 → 控制端，`input` 通道）：数据通道打开时被控端发

```json
{ "t": "file-caps", "max": 52428800, "get": 209715200 }
```

`max` 是单个文件的字节数上限。没收到这条说明被控端版本太旧，控制端应提示更新被控端，不要发。旧版控制端不认这条消息，会忽略。`get` 是反方向、从电脑下载的单个文件上限（被控端 0.9.43 起，见 4.10），`0` 表示电脑上不让下载（配置关了，或者是 Mac 版），没有这个字段说明被控端还不能下载。

**发送**（控制端 → 被控端）。控制端第一次发文件时建标签为 `file` 的数据通道（有序可靠），等它打开后：

1. 文本帧：`{ "t": "file", "id": "f3k9a2", "name": "季度报告.pdf", "size": 3456789 }`
2. 若干**二进制帧**：文件本身的字节，按顺序切块，每块不超过 16 KB。
3. 文本帧：`{ "t": "file-end", "id": "f3k9a2", "sha256": "<整个文件的 SHA-256，64 位小写十六进制>" }`

取消：`{ "t": "file-cancel", "id": "f3k9a2" }`，走 `input` 通道，不用排在 `file` 通道里还没发完的数据后面（`file` 通道上发也认）。被控端删掉已经收到的部分，不回执。

规则：

- `id` 由控制端生成，1 到 32 个字母或数字。`name` 是文件原来的名字，`size` 是字节数，可以为 0。
- 同一控制端同一时间只传一个。收到新的 `file` 时，还没传完的上一个直接丢弃。不在传文件过程中收到的二进制帧、对不上 `id` 的 `file-end` 被忽略。
- 被控端边收边写进存放目录下的 `.partial\` 里的临时文件，收齐后核对字节数和 SHA-256（`sha256` 为空时只核对字节数），再改成正式文件名。临时文件在取消、出错、超时、连接断开时删掉；被控端启动时删掉放了一个小时以上的。
- **存放目录**：默认是电脑"下载"文件夹下的 `RemoteClaude`（如 `C:\Users\<用户>\Downloads\RemoteClaude`），被控端配置 `fileDir` 可改。放在"下载"里，电脑前的人好找，也不受 Claude 商店版把 `%APPDATA%` 转到别处的影响。
- **文件名**：只取最后一段（去掉路径），去掉控制字符，`<>:"|?*` 换成下划线，去掉结尾的点和空格，`CON`、`NUL`、`COM1` 这类保留名前面加下划线，超过 120 个字符时截短（保留扩展名）。**同名不覆盖**：已有 `报告.pdf` 时存成 `报告 (1).pdf`，再有就是 `(2)`，和 Windows 资源管理器一样，不分大小写。
- **粘贴**：存好后被控端把路径写进电脑剪贴板（**会覆盖剪贴板原来的内容**），把收完时正在查看的窗口切到前台，按 Ctrl+V。路径里有空白时加双引号；末尾加一个空格，接着打字不会和路径连在一起。和其它输入一样串行执行。
- 磁盘剩余空间不够"文件大小 + 64 MB"时，收到 `file` 就回 `disk-full`，控制端不用把整个文件传完。
- 传输中途 30 秒没收到新数据，被控端放弃，回 `file-timeout`。
- **和其它输入的先后**：文件和输入不在一条通道上，被控端不替控制端排队。控制端要保证"先路径后文字"的，应等收到回执再发文字（安卓端在发文件期间不让点"发送"，见 04）。

**回执**（被控端 → 控制端，`file` 通道）：

```json
{ "t": "file-ok", "id": "f3k9a2", "path": "C:\\Users\\a\\Downloads\\RemoteClaude\\季度报告 (1).pdf", "name": "季度报告 (1).pdf", "pasted": true }
{ "t": "file-ok", "id": "f3k9a2", "path": "C:\\…\\季度报告.pdf", "name": "季度报告.pdf", "pasted": false, "code": "locked" }
{ "t": "err", "code": "disk-full", "id": "f3k9a2" }
```

- `file-ok` 表示**文件已经存好**。`name` 是实际存的文件名（同名时带编号）。`pasted` 为 `false` 时路径没能粘贴进去，`code` 是原因（`locked`、`front-failed`、`elevated`（0.9.38 起）、`window-gone`、`failed`），文件照样留在电脑上。
- `err` 表示没存下，错误码见第 5 节。

控制端的建议做法：

- 发送前对照 `file-caps` 的 `max` 检查大小，超出的直接提示，不要发。
- 一边发一边算 SHA-256，发完放进 `file-end`。
- 数据通道里排队超过 1 MB 就等一等；进度按"已交给通道的字节数 − 通道里还排着的字节数"算。排着的数据 30 秒一点都没发出去，算传输卡住了，取消并提示。
- 发完以后最多等 30 秒回执。
- `pasted` 为 `false` 时，把路径放到控制端自己的输入框里，用户等电脑能操作了（比如解锁后）再发出去。

### 4.9 剪贴板回传

方向和前面相反：**被控端 → 控制端**，走 `input` 通道。控制端在看某个窗口的画面期间，电脑上新复制了文字（包括在控制端上点了 Claude 界面里的"复制"按钮、选中后按 Ctrl+C），被控端把这段文字发过来，控制端放进自己的剪贴板。被控端 0.9.9 起、安卓端 0.9.6 起、网页控制端 0.6.0 起支持（浏览器不让在没有点击的时候写剪贴板时，顶栏下面给一个"复制"按钮，点了再写）。内容只走数据通道（DTLS 端到端加密），不经过服务器。

**消息**。一段文字切成若干块，按顺序发：

```json
{ "t": "clip", "id": "c7", "i": 0, "n": 3, "s": "第一块的文字…" }
{ "t": "clip", "id": "c7", "i": 1, "n": 3, "s": "第二块…" }
{ "t": "clip", "id": "c7", "i": 2, "n": 3, "s": "最后一块" }
```

- `id` 是这一段的编号，1 到 32 个字母或数字，同一段的各块相同。`n` 是总块数，`i` 是这一块的序号，从 0 起。短文字只有一块（`i` 为 0，`n` 为 1）。
- 每块的 `s` 不超过 4000 个字符（UTF-16 单元），全是中文时一条约 12 KB。被控端不会把一个代理对（表情这类字符）切在两块里。
- 换行统一成 `\n`（Windows 剪贴板里是 `\r\n`）。
- 一段最多 100000 个字符。超过的不发内容，只发 `{ "t": "clip-skip", "code": "too-large" }`，控制端提示"电脑上复制的文字太长"。`code` 以后可能有别的值，不认识的忽略。
- 控制端收到 `i` 为 0 的块就开始新的一段，还没拼完的上一段丢掉；中途来了对不上的块（`id` 换了、`n` 变了、`i` 不是下一个），整段丢掉。拼齐后写进本机剪贴板并提示一下。
- 没有回执。

**被控端什么时候发**：

- 只在**有控制端连着画面**时看剪贴板，没人看的时候不读。每 300 毫秒看一次系统的剪贴板序号（只读一个数，不打开剪贴板），变了才去读，读之前先等 120 毫秒让复制的程序写完。
- 只发**连上画面之后发生的变化**，连上之前就在剪贴板里的内容不发。用户定的：只自动同步，没有"取电脑剪贴板"的按钮；要取之前的内容，在电脑上（或隔着画面）再复制一次。
- 发给所有连着数据通道的控制端。
- **不发的情况**：剪贴板里没有文字（图片、文件）；电脑锁屏（系统不让读）；内容带着 `ExcludeClipboardContentFromMonitorProcessing` 或 `Clipboard Viewer Ignore` 格式（密码管理器用它们表示"监视剪贴板的程序不要处理"）；被控端自己为粘贴写进去的内容（4.4 的长文字、4.5 的图片、4.8 的文件路径），那是控制端刚发来的，不用再发回去。这些情况都没有消息，控制端什么也收不到。
- 同样的文字 1.5 秒内只发一次（有的程序一次复制会让剪贴板序号变好几回）。
- 被控端的日志只记字符数，不记内容。
- 被控端配置 `clipboardSync` 写成 `false` 可以整个关掉；安卓端设置里的"同步电脑剪贴板"关掉后，收到了也不写进手机剪贴板。

旧版控制端（包括 0.6.0 以前的网页控制端）不认 `clip` 和 `clip-skip`，会忽略。旧版被控端不发，控制端什么都不用做。

### 4.10 下载电脑上的文件

和 4.8 方向相反：在控制端上浏览电脑上的文件夹，点一个文件，电脑把它发过来，存到控制端上。被控端 0.9.43 起（只有 Windows 版），安卓 App 0.9.15 起（存进手机的"下载/RemoteClaude"），网页控制端 0.7.0 起（交给浏览器保存，进浏览器的"下载"）。只能一个一个文件下，不能下整个文件夹。

**浏览**：走信令通道的 `list-dirs`，带 `files: true`（2.9"连文件一起列"），不用连着画面也能列。文件内容走画面连接的 `file` 通道；控制端没连着画面（停在会话列表）时，为下载另建一条不带画面的文件连接（被控端 0.9.54 起，见下面"不连画面下载"），0.9.54 以前的被控端只能在画面页下。

**能不能下**：看 4.8 `file-caps` 里的 `get`。没有这个字段是被控端太旧；`0` 是电脑上不让下载（被控端配置 `download` 写成了 `false`，或者是 Mac 版）。没连着画面时看 `list-dirs` 回执里的 `get`（2.9）。

**传输**（复用 4.8 的 `file` 通道：没建过就由控制端建，有序可靠）：

1. 控制端 → 被控端，文本帧：`{ "t": "get", "id": "g7k2m9", "path": "C:\\Users\\a\\Documents\\季度报告.pdf" }`
2. 被控端 → 控制端，文本帧：`{ "t": "get-begin", "id": "g7k2m9", "name": "季度报告.pdf", "size": 3456789, "mtime": 1764849600000 }`
3. 被控端 → 控制端，若干**二进制帧**：文件的字节，按顺序切块，每块不超过 16 KB。
4. 被控端 → 控制端，文本帧：`{ "t": "get-end", "id": "g7k2m9", "sha256": "<整个文件的 SHA-256，64 位小写十六进制>" }`

出错时被控端回 `{ "t": "err", "code": "not-found", "id": "g7k2m9" }`（走 `file` 通道，可能在 `get-begin` 之前，也可能在传到一半时），错误码见第 5 节。

取消：`{ "t": "get-cancel", "id": "g7k2m9" }`，走 `input` 通道（`file` 通道上发也认），被控端停下、关掉文件，不回执。控制端扔掉已经收到的部分。

规则：

- `id` 由控制端生成，1 到 32 个字母或数字。`path` 是电脑上的完整路径（`盘符:\` 开头），一般是列目录时的目录路径加文件名。
- 同一控制端同一时间只下一个。收到新的 `get` 时，还没发完的上一个直接停掉（不回执）。
- **`file` 通道上被控端发来的二进制帧只会是下载的数据**（4.8 的二进制帧是控制端发给被控端的）。控制端收到 `get-begin` 之前到的二进制帧是上一个（取消了的）下载还在路上的，丢掉。控制端不要同时发文件和下载文件（两边的客户端都做成了同一时间只做一件）。
- 被控端打开文件时记下大小，只发这么多字节。中途文件变小了回 `file-changed`；变大了只发打开时的那么多。
- 被控端在 `file` 通道里排队超过 1 MB 时停下，降到 256 KB 再接着发；排着的数据 30 秒一点都没发出去，放弃并回 `file-timeout`。
- 控制端收齐后核对字节数和 SHA-256（`sha256` 为空时只核对字节数），对不上的不保存，提示 `file-bad`。30 秒没收到新数据算传输卡住了，发 `get-cancel` 并提示。
- 大小上限由被控端配置 `downloadMaxMB` 定，默认 200 MB（`file-caps` 的 `get`）。超过的回 `file-too-large`；控制端列文件时已经把超过的标成"下载不了"。和 4.8 一样，没能直连时文件经中继转发，进出都算服务器流量，用户定的。
- 只能下普通文件：目录回 `not-file`，盘符根目录这类路径回 `bad-request`。被控端不碰链接（`list-dirs` 里也不列）。
- 被控端的日志记下载了哪个文件、多大，不记内容。
- **安全**：登录了这个账号的控制端能下载这个 Windows 用户能读的任何文件。这和远程控制本身是同一个信任前提（看得到画面、能打字，本来就能让电脑做任何事）。不想让手机拿文件的，在被控端配置里写 `"download": false`。

控制端的建议做法：

- 选文件前看 `get`：太旧、关了的直接提示，不打开浏览界面。
- 一边收一边算 SHA-256；安卓端边收边写进文件（写完前标成"待定"，别的 App 看不到写了一半的），网页端收齐后交给浏览器保存。
- 进度按收到的字节数 / `get-begin` 的 `size` 算。`get-begin` 之前显示"正在请电脑发送"。

旧版被控端不认 `get`，什么都不回：控制端 30 秒没等到 `get-begin` 时提示"电脑没有回应，电脑上的被控端可能需要更新"（正常情况下看 `get` 字段，根本不会发）。

**不连画面下载：文件连接**（被控端 0.9.54、安卓 App 0.9.24 起）。上面的传输要先有画面连接，也就是要先点开一个窗口。用户要的是在会话列表页那台电脑的菜单里直接下载（docs/05 的 2.72），这时没有画面连接，所以为下载另建一条：

1. 控制端 → 被控端（信令）：`{ "type": "host-cmd", "host": "k3J9...", "op": "file-link", "req": "k7" }`（2.9）。
2. 被控端新建一条连接：没有视频，只建一条标签 `input` 的数据通道（和画面连接一样由被控端建，这样 offer 里才有数据通道），发 `{ "type": "offer", "host": "k3J9...", "link": "file", "req": "k7", "sdp": { … } }`（`req` 是第 1 步那条 `file-link` 的），并回 `host-cmd-result`（`ok`，带 `get`）。回执和 offer 谁先到不一定，控制端两种顺序都要认。控制端只接 `req` 和自己正在等的那一次对得上的 offer：取消了又重来时，上一次迟到的 offer 不理（被控端那条连接随后被新的 `file-link` 关掉，或者 2 分钟没有下载自己关掉）。
3. 控制端回 `{ "type": "answer", "host": "k3J9...", "link": "file", "sdp": { … } }`；两边的 `ice` 都带 `"link": "file"`（2.3、2.4）。
4. `input` 通道打开时被控端发一条 `file-caps`（4.8，`get` 是下载上限）；这条通道上被控端只认 `get-cancel`，别的输入一概不理，也不发锁屏、平铺状态和剪贴板。
5. 控制端建 `file` 通道，之后的 `get`、`get-begin`、二进制帧、`get-end`、`err`、`get-cancel` 和上面完全一样。
6. 下完（或者出错、取消）控制端发 `{ "type": "stop", "host": "k3J9...", "link": "file" }`，两边各自关掉。

规则：

- 每个控制端同一时间最多一条文件连接，再发 `file-link` 时旧的那条先关掉。它和画面连接互不相干：文件连接开着时照常 `select`、`stop`、换画面，画面连接断了重建也不影响正在下的文件。
- "同一控制端同一时间只下一个"是把两条连接合起来算的：一条上来了新的 `get`，另一条上没发完的那个也停掉（不回执）。
- 文件连接上**只能下载**。发文件（4.8）存好后要把路径粘贴进正在看的窗口，仍然只走画面连接；被控端在文件连接上收到 `file` 回 `{ "t": "err", "code": "bad-request", "id": "…" }`。`file-caps` 里的 `max` 照旧带着（旧的解析要求它大于 0），不表示这里能发。
- 文件连接不算"有人看画面"：被控端不为它盯剪贴板（4.9），主窗口的"正在查看"里单列成"下载文件"。有文件在下载时每 30 秒算一次控制端的操作（2.9"被控端怎么算在控制"）。
- 被控端自己关掉文件连接的情况：连接状态变成 `failed` 或 `closed`；连续 2 分钟没有正在发的文件（控制端崩了、忘了发 `stop`）；控制端断开（`viewer-leave`）、结束控制（`release`）；被控端和服务器断开。控制端发现连接断了就提示"连接断开了，文件没有下完"，要重新下。
- 控制端的建议做法：连着画面、`input` 通道开着时照旧用画面连接的 `file` 通道（0.9.54 以前的被控端只认这条路，也省一次建连接）；没连着画面时用文件连接，点了文件才建、下完就关。发出 `file-link` 后等回执 10 秒；从发出起 20 秒内 `input` 通道没打开、没收到 `file-caps`，提示"没能和电脑建立传文件的连接"。回 `bad-op` 时提示"电脑上的被控端要升级到 0.9.54，才能不打开窗口直接下载"（先看 `list-dirs` 回执里有没有 `get`，一般打开浏览界面时就提示了）。
- 旧版控制端不发 `file-link`，收不到带 `link` 的消息，不受影响；服务器不用改（`host-cmd`、`offer`、`answer`、`ice`、`stop` 本来就转发，多出来的字段原样带着）。网页控制端、鸿蒙 App 还没做这条路，仍然只在画面页下载（鸿蒙 App 还没有下载功能）。

### 4.11 触摸滚动（被控端 0.9.44、安卓 App 0.9.17 起）

滚轮在 Claude 里会触发平滑滚动动画，内容比手指晚约 165 毫秒才到位；同样一段拖动改用触摸注入，只晚约 33 毫秒（docs/05 的 2.58）。所以被控端用 Windows 的触摸注入（`InjectTouchInput`）模拟一根手指在会话窗口上拖。Claude 把它当成触摸屏上的滚动，内容一比一跟着手指走，松手后的惯性也由 Claude 自己按手指速度来算。

**能不能用**：被控端在 `input` 通道打开时发

```json
{ "t": "input-caps", "pan": true }
```

- `pan` 为真时才能发下面的事件。被控端配置没写 `touchPan: true`（0.9.45 起默认关，0.9.44 默认开）、Mac 版、系统的触摸注入初始化失败时，`pan` 是 `false`。默认关的原因：用户真机试了觉得反而慢半拍、字更糊（docs/05 的 2.58）。
- 只用于看会话窗口。看整块屏（2.11）时照旧发滚轮，被控端收到这几条事件也会忽略。
- 旧版控制端不认这条消息，照旧发滚轮；旧版被控端不发这条消息，控制端也照旧发滚轮。

**事件**：

| 事件 | 格式 | 说明 |
|---|---|---|
| 开始拖 | `{ "t": "ps", "x0": 0.5, "y0": 0.6, "x": 0.5, "y": 0.62, "ts": 81234567 }` | 手指移动超过触摸容差、认定是滚动时发。`x0`、`y0` 是按下的位置，决定滚的是哪一块内容；`x`、`y` 是现在的位置；`ts` 是现在这个位置的时间 |
| 拖动中 | `{ "t": "pm", "x": 0.5, "y": 0.7, "ts": 81234583 }` | 手指现在的位置和时间 |
| 松手 | `{ "t": "pe", "x": 0.5, "y": 0.71, "ts": 81234590, "fling": true }` | 手指抬起的位置和时间。`fling` 为真表示甩出去，让 Claude 接着惯性滚；为假表示停下再抬。手势被打断时也发，`fling` 为假 |
| 触摸轻点 | `{ "t": "pt", "x": 0.5, "y": 0.5 }` | 用手指在这里点一下。Claude 还在惯性滚时，只让它停下、不算点击；没在滚时等于点击 |

- 坐标和第 4 节开头一样是相对坐标。拖到画面外时 `x`、`y` 可以小于 0 或大于 1，被控端按窗口尺寸照样换算，超出屏幕的部分贴着屏幕边。
- `ts` 用控制端自己的时钟（毫秒，单调递增，比如安卓的 `MotionEvent.getEventTime`）。被控端只看相邻两条的差，不需要和电脑对时。
- 一次拖动 = 一条 `ps`、若干 `pm`、一条 `pe`。双指拖动滚动时用两指的中点。控制端锁定了方向（比如只滚纵向）时，`x` 一直等于 `x0`。
- 控制端不再自己做惯性，松手后不补发滚动，惯性交给 Claude。
- 松手后，控制端按手指速度估一个"电脑上可能还在滚"的时长。安卓 App 的估法：每 1 远程像素/秒算 0.5 毫秒，再加 300 毫秒，最多 3 秒。这段时间里的轻点发 `pt`，不发 `m`、`d`、`u`。原因是注入的鼠标点击停不下 Claude 的触摸惯性，会点在还在滑的内容上；触摸轻点能让它马上停下（docs/05 的 2.58 实测）。

**被控端的做法**（控制端不用管，写在这里方便排查）：

- **收到 `ps`**：和按下鼠标一样，先把窗口切到前台，再核对按下的位置没被挡住（错误码和 `d` 一样）。然后在按下的位置放下触点，马上挪到现在的位置。挪的时候在拖动方向上多挪一段（按 96 DPI 是 16 像素，随窗口的缩放比例放大），用来抵掉 Claude 起步时吃掉的那段触摸容差（约 15 像素，Chromium 的触摸容差是 15 DIP），否则内容会一直比手指少走这么一段。端到端实测手指拖 316 像素，内容走 317～318 像素。多挪这一段也保证触点一放下就被认成拖动，不会变成点击或长按。
- **按 `ts` 回放**：被控端把手指的轨迹整体往后推迟一小段时间，再每 16 毫秒左右按当时的时刻在轨迹上插值，注入一次位置。推迟要够插值：回放到某一时刻时，它后面那个点得已经到了，否则只能停在最新的点上等，等到了再一下跳过去，走成台阶。所以推迟取这个控制端最近 10 秒里各点"离上一个点隔了多久 + 晚到了多久"中最大的那个，再加 2 毫秒，夹在 12～80 毫秒；到达的点还不到 30 个时不低于 36 毫秒。控制端每 16 毫秒发一个点、网络不抖时约 18 毫秒，抖 30 毫秒时约 48 毫秒。这样网络抖一下时，Claude 看到的手指速度不会忽快忽慢，松手后的惯性才稳。如果收到就注入，同样的甩法惯性距离会差出一倍。有的手机手指按着不动时不报告，再动时相邻两点隔得很久：隔了 50 毫秒以上时，当作手指一直停在前一点、最后 16 毫秒才挪过去，不把位移摊到整段停顿上。所以控制端合并限流时不用为手指不动补发点，但也不要把位置相同的点省掉不发。
- **松手**：`fling` 为真时，在回放到达松手位置的那一刻注入最后一步，紧接着抬起，Claude 按最后一段的速度惯性滚。最后一步不等下一拍：按节拍走的话最后一步只走了一截却占了整整一拍，看着像减速，惯性能差出将近一倍。为假时，原地停够 100 毫秒再抬起，停得不够 Claude 照样会甩。
- **按着不动**：触点不到 1 秒不报告就会被系统取消，被取消的触点 Claude 可能当成一次点击。所以手指按着不动时，被控端每 100 毫秒在原地报告一次。15 秒没收到这次拖动的新事件，就当作松手（不甩）。
- **和其它输入的先后**：拖动还没结束时，同一个控制端发来别的输入（点击、按键等），等触点抬起后再执行，最多等 300 毫秒。数据通道断开或换画面时马上抬起。同一时间只有一根手指：另一个控制端开始拖时，先抬起前一根。传图期间（4.5）收到的 `ps`、`pm`、`pe`、`pt` 直接丢掉，不像别的输入那样存着等图片粘贴完：过后再回放已经不是当时的手势了。
- **隐私屏**：注入的触摸不经过低级鼠标钩子，隐私屏的黑幕挡不住它（docs/05 的 2.58 实测）。

### 4.12 画面统计、暂停画面（被控端 0.9.51、安卓 App 0.9.23 起）

背景见 docs/05 的 2.71：要优化连接速度和跟手程度，先得有数据；App 切到后台再回来不该整条连接重建。

**能不能用**：被控端在 `input` 通道打开时发的 `input-caps`（4.11）多带两项：

```json
{ "t": "input-caps", "pan": false, "stats": true, "pause": true }
```

- `stats` 为真：被控端收画面统计，控制端可以发 `vstats`、`vtiming`。
- `pause` 为真：被控端能暂停画面，控制端可以发 `video`。
- 旧版被控端不带这两项，控制端当作假，下面的消息一条都不发。旧版控制端不认这两项，照旧。

**画面统计**（控制端 → 被控端，只用来写日志，被控端不回）。被控端把它们连同自己发送端的统计写进 `<用户数据目录>\logs\stream.log`，排查"慢在哪一段"时看这个文件，不用再让用户截统计浮层的图。

看着画面时每 5 秒发一条，这 5 秒里一帧都没收到就不发：

```json
{ "t": "vstats", "w": 640, "h": 1032, "fps": 28.5, "kbps": 3200, "rtt": 12, "relay": false, "codec": "VP9",
  "jb": 35, "dec": 6, "impl": "c2.qti.vp9.decoder", "hw": true, "drop": 0, "lost": 0, "freeze": 0 }
```

| 字段 | 含义 |
|---|---|
| `w`、`h`、`fps`、`kbps`、`codec` | 收到的画面的宽高、每秒帧数、码率、编码 |
| `rtt` | 往返时间，毫秒；还没有时不带 |
| `relay` | 是否经中继；还没选出候选对时不带 |
| `jb` | 这 5 秒里平均每帧在抖动缓冲里等了多少毫秒（`jitterBufferDelay` 的增量 ÷ `jitterBufferEmittedCount` 的增量） |
| `dec` | 这 5 秒里平均每帧解码用了多少毫秒（`totalDecodeTime` 的增量 ÷ `framesDecoded` 的增量） |
| `impl`、`hw` | 解码器的名字（`decoderImplementation`）、是不是硬件解码（`powerEfficientDecoder`）；读不到就不带 |
| `drop`、`lost`、`freeze` | 这 5 秒里丢的帧、丢的包、卡住的次数（`framesDropped`、`packetsLost`、`freezeCount` 的增量） |

每次出画面（第一帧显示出来）后发一条建连用时，都是从发出 `select`（恢复画面时是发出 `video`）算起的毫秒数，没有经过的阶段不带：

```json
{ "t": "vtiming", "why": "tap", "offer": 850, "connected": 1400, "frame": 1900 }
```

- `why`：`tap` 用户点的窗口，`auto` 控制端自己发的 select（回到前台、冷启动、断线重连），`resume` 暂停后恢复。
- `offer` 收到 offer，`connected` 连接连通，`frame` 第一帧显示出来。

数值都是数字，被控端只取认识的字段，字符串最长取 64 个字符，一个控制端每秒最多收 2 条，多的丢掉。

**暂停、恢复画面**（控制端 → 被控端）：

```json
{ "t": "video", "on": false }
```

- 被控端收到后停止（`on` 为假）或恢复（`on` 为真）发送视频，连接、数据通道、采集都留着，然后原样回一条 `{ "t": "video", "on": false }` 作回执。恢复时马上发一个关键帧。
- 新建的连接默认在发；暂停着的时候控制端发 `select` 换画面，被控端自动恢复发送。
- 这条不排在传图队列里（和锁定、解锁一样）。
- 用途：控制端切到后台时先暂停画面、把连接留一会儿，回来直接恢复，不用重新协商。安卓 App 的做法：看着会话窗口切到后台时发暂停，信令连接和画面连接留 120 秒，120 秒内回到前台发恢复，1.5 秒没等到回执就照旧整条重建；超过 120 秒照旧发 `stop`、断开。看整块屏（2.11）时不留，切到后台照旧马上停（防录屏的二次确认按"这一次看桌面"算，留着连接会让它一直关着）。
- 暂停期间控制端的进程可能被系统冻结，被控端这时靠 WebRTC 自己的连通检查发现连接断了、照常关掉，不另设时限。

## 5. 被控端通过数据通道回报的错误

```json
{ "t": "err", "code": "front-failed" }
```

| `code` | 含义 | 建议的提示 |
|---|---|---|
| `front-failed` | 无法把目标窗口切到前台，这次输入被丢弃。多半是系统的确认框（防火墙的"是否允许访问网络"那种）挡着：被控端 0.9.41 起这时马上另发一条弹窗提醒，说明是什么框、能在手机上直接选（[09](09-approvals.md) 第 11 节） | 电脑上无法把该窗口切到前台 |
| `locked` | 电脑锁屏了。锁屏时系统不让程序切换窗口、注入键鼠、读写剪贴板，所有输入都会失败；画面通常还能看 | 电脑锁屏了，解锁后才能操作 |
| `covered` | 点击位置被电脑上别的窗口挡住，这次输入被丢弃。被控端 0.9.40 起，目标窗口已经在前台、挡着的又是普通窗口时，被控端先把目标提到最上面再核对，提不上来（置顶的窗口）才回这个 | 点击位置被其它窗口挡住了 |
| `elevated` | 被控端 0.9.38 起。以管理员身份运行的窗口（任务管理器、安装程序）挡着：看整个桌面时点、滚到它身上，或者它在前台时按键、打字、粘贴；看会话窗口时它在前台、被控端又没能把它挪开。这次输入被丢弃（2.11"输入"）。被控端 0.9.39 起，电脑上打开了"操作管理员窗口"时，看整个桌面不再回它（那些输入由解锁服务注入）。粘贴文件路径时作为 `file-ok` 的 `code` | 电脑上以管理员身份运行的窗口（比如任务管理器）收不到手机的操作；点一下别的窗口会把它最小化 |
| `window-gone` | 目标窗口已关闭（看整块屏时是这块屏没有了，或者电脑上关了看桌面） | 该窗口已关闭 |
| `image-too-large` | 图片超过 10 MB | 图片太大了 |
| `image-bad` | 图片字节数不对或无法解码 | 图片数据有误，没能粘贴 |
| `image-timeout` | 传图中途 30 秒没有新数据 | 图片传输中断了 |
| `file-too-large` | 文件超过 `file-caps` 的上限（发文件是 `max`，下载是 `get`） | 文件太大了 |
| `file-bad` | 文件消息格式不对，或者字节数、SHA-256 对不上 | 文件传输出错，电脑没有保存 |
| `file-timeout` | 传文件中途 30 秒没有新数据（下载时是被控端的数据 30 秒发不出去） | 文件传输中断了 |
| `disk-full` | 电脑磁盘剩余空间不够 | 电脑的磁盘空间不够了 |
| `file-failed` | 电脑上写文件失败（下载时是读文件失败） | 电脑上保存文件失败 / 电脑上读文件出错了 |
| `not-found` | 下载（4.10）：电脑上找不到这个文件 | 电脑上找不到这个文件了 |
| `denied` | 下载：没有权限读 | 没有权限读这个文件 |
| `in-use` | 下载：文件被别的程序独占着（`EBUSY`） | 这个文件正被电脑上别的程序占着 |
| `not-file` | 下载：路径是目录或别的不是普通文件的东西 | 这不是一个文件 |
| `file-changed` | 下载：发到一半文件变小了 | 文件在下载过程中变了 |
| `download-off` | 下载：电脑上关了下载（被控端配置 `download`） | 电脑上没有开放下载文件 |
| `mac-unsupported` | 下载：电脑是 Mac，Mac 版被控端还不能下载 | 同上 |
| `bad-request` | 下载：`get` 缺 `path`，或者路径不是 `盘符:\` 开头的文件路径 | 电脑不认这个路径 |

同一控制端同一错误码每 1.5 秒最多回报一次（图片、文件相关的除外）。图片、文件的回执带 `id`，其它错误没有。文件的错误（发文件和下载）走 `file` 通道。

## 6. 常量汇总

| 项 | 值 |
|---|---|
| 协议版本 | 2 |
| 鉴权超时 | 10 秒 |
| 服务器心跳间隔 | 30 秒 |
| 令牌有效期 | 控制端 30 天、被控端 180 天，使用时顺延 |
| 验证码 | 6 位，10 分钟有效，最多错 5 次 |
| 控制端单条信令上限 | 64 KB |
| HTTP 请求体上限 | 16 KB |
| TURN 临时凭据有效期 | 默认 86400 秒 |
| WebSocket 关闭码 | 4001 鉴权超时；4002 被顶替；4003 鉴权失败或令牌被注销 |
| 文字事件上限 | 20000 字符 |
| 逐字注入上限 | 40 字符，超过走粘贴 |
| 滚轮单条上限 | ±2400 |
| 触摸滚动的回放推迟 | 最近 10 秒各点"离上一个点的间隔 + 晚到的量"的最大值加 2 毫秒，12～80 毫秒；点不到 30 个时不低于 36（4.11） |
| 触摸滚动起步多挪 | 16 像素（按 96 DPI，随窗口缩放比例放大） |
| 不甩的抬手 | 原地停 100 毫秒再抬起 |
| 触点按着不动 | 每 100 毫秒原地报告一次；15 秒没有新事件当作松手 |
| 拖动中别的输入最多等 | 300 毫秒 |
| 轻点改发 `pt` 的时长 | 松手后，每 1 远程像素/秒 0.5 毫秒，加 300 毫秒，最多 3 秒（安卓 App） |
| 画面统计 | `vstats` 每 5 秒一条；被控端每个控制端每秒最多收 2 条，字符串最长取 64 个字符（4.12） |
| 切后台留连接 | 120 秒；恢复画面等回执 1.5 秒（安卓 App，只在看会话窗口时，4.12） |
| 图片大小上限 | 10 MB，只支持 PNG、JPEG |
| 图片二进制块 | 每块不超过 16 KB |
| 传图超时 | 30 秒没有新数据 |
| 文件大小上限 | 50 MB（52428800 字节），任意类型。文件经中继转发，进出都算服务器流量，用户定的 |
| 文件二进制块 | 每块不超过 16 KB，走 `file` 通道 |
| 传文件超时 | 30 秒没有新数据 |
| 收文件后磁盘至少还剩 | 64 MB |
| 下载大小上限 | 默认 200 MB（209715200 字节），被控端配置 `downloadMaxMB` 可改，`download: false` 关掉（4.10） |
| 下载二进制块 | 每块不超过 16 KB，走 `file` 通道；通道排队超过 1 MB 停、降到 256 KB 再发 |
| 下载超时 | 被控端：排着的数据 30 秒发不出去；控制端：30 秒没收到新数据 |
| 文件连接 | 每个控制端最多一条；被控端：2 分钟没有正在发的文件就关掉，有文件在发时每 30 秒算一次控制端的操作；控制端：等 `file-link` 的回执 10 秒，20 秒内没建好就放弃（4.10） |
| 列目录带文件 | 每个目录最多列 1000 个文件（2.9） |
| 剪贴板回传 | 一段最多 100000 个字符，每块不超过 4000 个字符；每 300 毫秒看一次剪贴板序号（4.9） |
| 解锁失败上限 | 15 分钟内 3 次 |
| 不连画面解锁的密钥 | RSA 3072 位，每次启动新生成；RSA-OAEP（SHA-256，MGF1 也是 SHA-256），密码最长 318 字节（2.9） |
| 群组管理的票据 | 60 秒有效、只能用一次；同一账号每分钟最多 10 张，内存里最多 1 万张；兑换时密钥错误同一 IP 15 分钟 10 次锁定（1.8） |
| 推送令牌 | 最长 512 个字符（网页的订阅 2048 个）；每个账号每种平台最多 10 个；每个账号每分钟最多登记 30 次；网页的确认通知每个账号每小时最多 20 条（2.10） |
| 推送 | 每条审批推一次，记录留 8 天、每个账号最多 5000 条；每个账号每分钟最多处理 60 份审批列表（同一份的副本不算）；每个账号每小时最多 60 条（可配置）；暂时性失败后隔 30 秒、2 分钟、10 分钟各重推一次；通知正文最多 100 个字符（2.10） |
| 开机器 | 配对码 8 位、10 分钟有效、用一次，每个账号每小时最多要 10 个；令牌 180 天，使用时顺延；单条消息上限 4 KB；每台电脑最多记 8 个网卡地址、每小时最多改 60 次；每个账号每小时最多开 60 次机；开机指令等回执 10 秒（2.12） |
| 电脑的备注名 | 最多 32 个字；每个账号每小时最多改 60 次（2.13） |

## 7. 协议后续演进

以下是建议，尚未实现，改动前请先更新本文：

- **设备管理**：列出账号下已登录的设备，远程让某台下线。
- **窗口列表推送**：窗口新增、关闭、改名时被控端主动发 `windows`。
- **剪贴板回传的后续**（文字已经做了，见 4.9）：剪贴板里的图片；控制端主动取电脑剪贴板里现有的内容。
- **文件断点续传**：连接断了（切网络、切后台太久）以后从断点接着发。现在要从头再发一次（4.8，下载 4.10 也是）。
- **下载的后续**：一次下整个文件夹（电脑上先打成 zip）；Mac 版被控端的下载；鸿蒙 App 的下载界面。
- **指针位置回传**：把电脑上真实指针的位置和形状发给控制端。看整块屏时画面里已经有指针（2.11），看窗口时没有。
- **看桌面的后续**（2.11）：触控板模式（手指像笔记本触控板一样移动指针）；托盘菜单里开关看桌面。
