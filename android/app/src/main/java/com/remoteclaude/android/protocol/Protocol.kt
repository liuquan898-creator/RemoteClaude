package com.remoteclaude.android.protocol

import com.remoteclaude.android.BuildConfig
import com.remoteclaude.android.input.RemotePoint
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import kotlin.math.roundToLong

/**
 * 与信令服务器、被控端之间的消息格式。全部约定见 docs/03-protocol.md（协议版本 2）。
 * 这个文件不依赖 Android，可以直接做 JVM 单元测试。
 */

const val PROTOCOL_VERSION = 2

val CLIENT_NAME: String = "android/${BuildConfig.VERSION_NAME}"

data class IceServerSpec(val urls: List<String>, val username: String?, val credential: String?)

/** ICE 候选。注意 JSON 里叫 candidate，对应安卓 IceCandidate 的 sdp 字段。 */
data class IceCandidateSpec(val candidate: String, val sdpMid: String?, val sdpMLineIndex: Int)

/**
 * 账号下的一台电脑（被控端）。[wake]：服务器知道它的网卡地址、账号下有开机器在线，不在线时能远程开机
 * （协议文档 2.12）；旧版服务器不带这个字段，按 false
 */
data class HostInfo(val id: String, val name: String, val online: Boolean, val wake: Boolean = false)

/** 账号下配对过的一台开机器（协议文档 2.12，docs/14） */
data class WakerInfo(val id: String, val name: String, val online: Boolean)

data class RemoteWindow(
    val hwnd: Long,
    val title: String,
    val minimized: Boolean,
    val width: Int,
    val height: Int,
    /** JPEG 缩略图的 data URL，取不到时为 null */
    val thumb: String?,
    /**
     * 能不能从手机关掉这个窗口（协议文档 2.8，被控端 0.9.1 起）。Claude 和 Codex 主窗口均为 false。
     * 为 null 表示被控端是旧版本，不认关闭窗口的请求
     */
    val closable: Boolean? = null,
    /** 被控端 0.9.66 起提供。老版本没有此字段，Codex 主窗口不能关闭。 */
    val codex: Boolean? = null,
) {
    val isCodex: Boolean get() = codex ?: (closable != true && (title == "Codex" || title.startsWith("Codex · ")))
}

/**
 * 电脑上的一块显示器（协议文档 2.11，被控端 0.9.35 起）。[screen] 是 Windows 的显示器编号（\\.\DISPLAY3 的 3），
 * [name] 是显示器型号，[guarded] 表示被防录屏（ScreenCheat）盖着：整屏采集是黑的，要看得先在手机上同意关掉它。
 * 被盖着的屏没有缩略图
 */
data class RemoteScreen(
    val screen: Int,
    val title: String,
    val name: String,
    val primary: Boolean,
    val width: Int,
    val height: Int,
    val guarded: Boolean,
    val thumb: String?,
)

/** 电脑上 Claude 桌面端的一个会话（协议文档 2.5）；[open] 表示已经开成了单独窗口 */
data class SessionEntry(
    val id: String,
    val title: String,
    val at: Long,
    val open: Boolean,
    /** 托管（docs/09 第 12 节）：self 是它自己开的，parent 是跟着父会话的，空串是没托管 */
    val managed: String = "",
    /** 跟着哪个父会话托管的（标题）；不是跟着的、读不到标题时是空串 */
    val managedBy: String = "",
)

/** 一组会话：一个环境，或者一个没有对应环境的工作目录（[env] 为 null，不能在这组里新建） */
data class SessionGroup(
    val key: String,
    val name: String,
    val folder: String,
    val env: String?,
    val sessions: List<SessionEntry>,
) {
    val isCodex: Boolean get() = key.startsWith("codex:")
    val projectName: String get() = if (isCodex) name.removePrefix("Codex · ") else name
}

/** 服务器上发布的最新安卓安装包（docs/08）；[url] 是相对服务器的下载路径 */
data class AppUpdateInfo(
    /** 安装包的包名；只认和本 App 一样的（调试版和正式版包名不同） */
    val packageName: String,
    val versionCode: Int,
    val versionName: String,
    val notes: String,
    val size: Long,
    val sha256: String,
    val url: String,
)

/**
 * 电脑被控端的版本和升级状态（协议文档 2.6）。[status]：dev 从源码运行、不自动升级；idle 还没查；checking；
 * latest 已是最新；downloading 正在下载 [newVersion]（[percent]%）；ready 已下好，没人看画面时自动升级；installing；error
 */
data class HostUpdateState(val version: String, val status: String, val newVersion: String, val percent: Int)

/** 电脑上等手机作答的一条审批或提问（协议文档 2.7，docs/09） */
data class Approval(
    val id: String,
    /** permission：审批工具调用；ask：Claude 的提问 */
    val kind: String,
    /** 会话名 */
    val title: String,
    val cwd: String,
    /** 来自子代理时是子代理类型，否则为空 */
    val agent: String,
    val tool: String,
    /** Bash 一类工具里 Claude 自己写的说明 */
    val description: String,
    val params: List<ApprovalParam>,
    /** 为 false 表示有参数太长被截掉了 */
    val complete: Boolean,
    val questions: List<ApprovalQuestion>,
    val createdAt: Long,
    val provider: String = "claude",
    /** 桌面端当前展示的原生问题卡片，和钩子提问、只读提醒分开处理。 */
    val codexCard: Boolean = false,
    /** 仅新版被控端能把自填答案写入 Codex 问题卡片。 */
    val codexFreeText: Boolean = false,
    /** 会话没托管、或者这一条不归托管管时是 null */
    val auto: AutoAnswer? = null,
    /** 仅提醒。旧版被控端没有这个字段，依靠工具名区分。 */
    val codexNotice: Boolean? = null,
) {
    val isAsk: Boolean get() = kind == "ask"
    val isCodexCard: Boolean get() = isAsk && provider == "codex" && codexCard
    val isCodexNotice: Boolean get() = isAsk && provider == "codex" && !codexCard &&
        (codexNotice ?: (tool == "会话提醒"))
    val canWriteCodexAnswer: Boolean get() = isCodexCard && codexFreeText && complete &&
        questions.singleOrNull()?.let { !it.multiSelect && it.options.size >= 2 } == true
    val appName: String get() = if (provider == "codex") "Codex" else "Claude"
}

data class ApprovalParam(val key: String, val value: String)

data class ApprovalQuestion(val question: String, val header: String, val multiSelect: Boolean, val options: List<ApprovalOption>)

data class ApprovalOption(val label: String, val description: String)

/** 托管的会话里，一条审批到 [at]（毫秒时间戳）还没人处理就自动处理；[text] 是怎么处理，比如"自动选「甲（推荐）」" */
data class AutoAnswer(val at: Long, val text: String)

/** 从信令通道收到的消息。电脑发来的消息都带 host，表示来自哪台电脑 */
sealed interface Incoming {
    /** [agentGroup]：服务器开通了群组管理（协议文档 2.1、1.8），旧版服务器不带这个字段，按 false */
    data class AuthOk(
        val id: String,
        val email: String,
        val iceServers: List<IceServerSpec>,
        val hosts: List<HostInfo>,
        val agentGroup: Boolean = false,
        /** 账号下配对过的开机器（协议文档 2.12）；旧版服务器不带，是空的 */
        val wakers: List<WakerInfo> = emptyList(),
    ) : Incoming

    data class AuthFail(val reason: String) : Incoming
    data class Hosts(val hosts: List<HostInfo>) : Incoming

    /** 开机器上线、下线、配对、被移除后服务器发来的新列表（协议文档 2.12） */
    data class Wakers(val wakers: List<WakerInfo>) : Incoming

    /** 要配对码的回话：[ok] 时 [code] 是 XXXX-XXXX、[expiresIn] 秒后作废；否则 [error] 是 too-many、unsupported 等 */
    data class WakerCode(val ok: Boolean, val code: String, val expiresIn: Long, val error: String) : Incoming

    /** 开机的回执（协议文档 2.12）：[ok] 只说明开机信号发出去了；[ok] 为 false 时 [code] 说明原因 */
    data class WakeResult(val host: String, val req: String, val ok: Boolean, val code: String) : Incoming
    /**
     * [thumbs]：被控端 0.9.7 起把窗口列表分两次回（协议文档 2.4）。[Protocol.THUMBS_PENDING] 是先到的那份，
     * 不带缩略图；[Protocol.THUMBS_DONE] 是随后补的带图的那份。为 null 是一次回完的（旧版被控端，或关窗口后推来的）
     */
    data class Windows(
        val host: String,
        val list: List<RemoteWindow>,
        val thumbs: String? = null,
        /**
         * 要了显示器列表（[Protocol.list] 的 screens）时被控端带回的（协议文档 2.11）："on" 能看桌面、"off" 电脑上关了；
         * 为 null 是没带（没要，或者被控端是 0.9.35 以前的版本）
         */
        val desktop: String? = null,
        val screens: List<RemoteScreen> = emptyList(),
    ) : Incoming
    /** [screen] 不为 0 时看的是这块显示器（协议文档 2.11），[hwnd] 是 0 */
    /**
     * [link] 为 null 是画面连接的；[Protocol.LINK_FILE] 是文件连接的（不连画面下载，协议文档 4.10，被控端 0.9.54 起），
     * 这时没有 [hwnd]、[title]，[req] 是引出它的那条 file-link 命令的 req（取消后马上重来时，上一次的 offer 可能还在路上）。
     * [Ice] 的 [link] 同理
     */
    data class Offer(
        val host: String,
        val sdp: String,
        val hwnd: Long,
        val title: String,
        val screen: Int = 0,
        val link: String? = null,
        val req: String? = null,
        val codex: Boolean? = null,
    ) : Incoming
    data class Ice(val host: String, val candidate: IceCandidateSpec, val link: String? = null) : Incoming
    data class Selected(
        val host: String, val hwnd: Long, val title: String, val screen: Int = 0, val codex: Boolean? = null,
        val previousHwnd: Long? = null, val codexSession: String? = null,
    ) : Incoming {
        /** 仅跟随正在观看的源窗口。历史会话已有绑定时，独立窗口必须仍是该会话。 */
        fun followsCodex(currentHwnd: Long?, wantHwnd: Long, wantSession: String?): Boolean =
            previousHwnd != null && previousHwnd > 0 && previousHwnd == currentHwnd && previousHwnd == wantHwnd &&
                hwnd > 0 && hwnd != previousHwnd && screen == 0 && codex == true &&
                codexSession != null && (wantSession == null || wantSession == codexSession)
    }
    data class WindowClosed(val host: String) : Incoming
    /** [screen]：看显示器出的错（guard-on 等，协议文档 2.11）是哪块屏，别的错误是 0 */
    data class Error(val host: String, val code: String, val screen: Int = 0) : Incoming

    /** 会话目录；[available] 为 false 时 [reason] 说明原因（比如电脑上没装 Claude 桌面端） */
    data class Sessions(val host: String, val available: Boolean, val reason: String?, val groups: List<SessionGroup>) : Incoming

    /** 会话窗口已经在电脑上开好（或本来就开着），接着 select 它；[envOk] 为 false 表示新建时没能自动选上环境 */
    data class SessionOpened(
        val host: String,
        val req: String,
        val hwnd: Long,
        val title: String,
        val created: Boolean,
        val envOk: Boolean,
        val codexSession: String? = null,
    ) : Incoming

    data class SessionFailed(val host: String, val req: String, val code: String) : Incoming

    /** 关闭窗口的回执（协议文档 2.8）；[ok] 为 false 时 [code] 说明原因 */
    data class CloseWindowResult(val host: String, val req: String, val hwnd: Long, val ok: Boolean, val code: String) : Incoming

    data class HostUpdate(val host: String, val state: HostUpdateState) : Incoming

    /** 这台电脑上全部等待中的审批 */
    data class Approvals(val host: String, val list: List<Approval>) : Incoming

    data class ApprovalResult(val host: String, val id: String, val req: String, val ok: Boolean, val code: String) : Incoming

    /** 电脑经信令通道推来的锁屏、平铺状态（协议文档 2.9）：没在看画面的控制端也收得到 */
    data class HostStatePush(val host: String, val state: HostState) : Incoming

    /** 不连画面的命令的回执（协议文档 2.9），带了 req 的命令才有；[ok] 为 false 时 [code] 说明原因 */
    data class HostCmdResult(
        val host: String,
        val req: String,
        val op: String,
        val ok: Boolean,
        val code: String,
        /** 整条回执：新建环境的几条命令（list-dirs、mkdir、new-env）把结果放在里面，见 [com.remoteclaude.android.envs.NewEnv] */
        val body: JsonObject = JsonObject(emptyMap()),
    ) : Incoming
}

object Protocol {
    private val json = Json { ignoreUnknownKeys = true }

    /** [Incoming.Windows.thumbs] 的取值 */
    const val THUMBS_PENDING = "pending"
    const val THUMBS_DONE = "done"

    /** 解析一条信令消息；格式不对或类型未知时返回 null */
    fun parse(text: String): Incoming? {
        val obj = parseObject(text) ?: return null
        val host = obj.string("host").orEmpty()
        return when (obj.string("type")) {
            "auth-ok" -> Incoming.AuthOk(
                id = obj.string("id").orEmpty(),
                email = obj.string("email").orEmpty(),
                iceServers = parseIceServers(obj["iceServers"]),
                hosts = parseHosts(obj["hosts"]),
                agentGroup = obj.bool("agentGroup") == true,
                wakers = parseWakers(obj["wakers"]),
            )
            "auth-fail" -> Incoming.AuthFail(obj.string("reason") ?: "unknown")
            "hosts" -> Incoming.Hosts(parseHosts(obj["hosts"]))
            "wakers" -> Incoming.Wakers(parseWakers(obj["wakers"]))
            "waker-code" -> {
                val code = obj.string("code").orEmpty()
                val ok = obj.bool("ok") == true && code.isNotEmpty()
                Incoming.WakerCode(
                    ok = ok,
                    code = if (ok) code else "",
                    expiresIn = obj.long("expiresIn")?.takeIf { it > 0 } ?: 600L,
                    error = if (ok) "" else obj.string("error") ?: "failed",
                )
            }
            "wake-result" -> {
                val ok = obj.bool("ok") == true
                Incoming.WakeResult(
                    host,
                    req = obj.string("req").orEmpty(),
                    ok = ok,
                    code = if (ok) "" else obj.string("code").orEmpty(),
                )
            }
            "windows" -> Incoming.Windows(
                host,
                ((obj["list"] as? JsonArray) ?: emptyList()).mapNotNull(::parseWindow),
                obj.string("thumbs"),
                desktop = obj.string("desktop"),
                screens = ((obj["screens"] as? JsonArray) ?: emptyList()).mapNotNull(::parseScreen),
            )
            "offer" -> {
                val sdp = (obj["sdp"] as? JsonObject)?.string("sdp") ?: return null
                Incoming.Offer(host, sdp, obj.long("hwnd") ?: 0L, obj.string("title").orEmpty(), obj.screenNo(),
                    obj.string("link"), obj.string("req"), obj.codexFlag())
            }
            "ice" -> parseCandidate(obj["candidate"])?.let { Incoming.Ice(host, it, obj.string("link")) }
            "selected" -> Incoming.Selected(
                host, obj.long("hwnd") ?: 0L, obj.string("title").orEmpty(), obj.screenNo(), obj.codexFlag(),
                previousHwnd = if ("previousHwnd" in obj) obj.long("previousHwnd") ?: 0L else null,
                codexSession = obj.string("codexSession")?.takeIf { it.matches(Regex("codex:[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")) },
            )
            "window-closed" -> Incoming.WindowClosed(host)
            "error" -> Incoming.Error(host, obj.string("code") ?: "unknown", obj.screenNo())
            "sessions" -> Incoming.Sessions(
                host,
                available = obj.bool("available") == true,
                reason = obj.string("reason"),
                groups = ((obj["groups"] as? JsonArray) ?: emptyList()).mapNotNull(::parseGroup),
            )
            "session-opened" -> {
                val hwnd = obj.long("hwnd") ?: return null
                Incoming.SessionOpened(
                    host,
                    req = obj.string("req").orEmpty(),
                    hwnd = hwnd,
                    title = obj.string("title").orEmpty(),
                    created = obj.bool("created") == true,
                    envOk = obj.bool("envOk") != false,
                    codexSession = obj.string("codexSession")?.takeIf { it.startsWith("codex:") },
                )
            }
            "session-failed" -> Incoming.SessionFailed(host, obj.string("req").orEmpty(), obj.string("code") ?: "failed")
            "close-window-result" -> {
                val ok = obj.bool("ok") == true
                Incoming.CloseWindowResult(
                    host,
                    req = obj.string("req").orEmpty(),
                    hwnd = obj.long("hwnd") ?: 0L,
                    ok = ok,
                    code = if (ok) "" else obj.string("code") ?: "failed",
                )
            }
            "approvals" -> Incoming.Approvals(host, ((obj["list"] as? JsonArray) ?: emptyList()).mapNotNull(::parseApproval))
            "approval-result" -> Incoming.ApprovalResult(
                host,
                id = obj.string("id").orEmpty(),
                req = obj.string("req").orEmpty(),
                ok = obj.bool("ok") == true,
                code = obj.string("code").orEmpty(),
            )
            "host-update-state" -> Incoming.HostUpdate(
                host,
                HostUpdateState(
                    version = obj.string("version").orEmpty(),
                    status = obj.string("status") ?: "idle",
                    newVersion = obj.string("newVersion").orEmpty(),
                    percent = obj.long("percent")?.toInt()?.coerceIn(0, 100) ?: 0,
                ),
            )
            "host-state" -> {
                val lock = obj["lock"] as? JsonObject
                val tile = obj["tile"] as? JsonObject
                Incoming.HostStatePush(
                    host,
                    HostState(
                        lock = lockStateOf(lock),
                        tile = TileState(available = tile?.bool("available") == true, paused = tile?.bool("paused") == true),
                        key = obj.string("key")?.ifEmpty { null },
                        privacy = obj.bool("privacy") == true,
                        // 0.9.32 起的 host-state 总带布尔的 privacy，拿它认出被控端认"记住解锁密码"
                        canRemember = obj.bool("privacy") != null,
                    ),
                )
            }
            "host-cmd-result" -> {
                val ok = obj.bool("ok") == true
                Incoming.HostCmdResult(
                    host,
                    req = obj.string("req").orEmpty(),
                    op = obj.string("op").orEmpty(),
                    ok = ok,
                    code = if (ok) "" else obj.string("code") ?: "failed",
                    body = obj,
                )
            }
            else -> null
        }
    }

    /** 解析被控端从数据通道回报的错误 {"t":"err","code":"..."}，不是这类消息时返回 null */
    /**
     * 解析被控端对一张图片的回执（协议文档 4.5）：`img-ok`，或带 `id` 的 `err`。
     * 不是图片回执时返回 null，交给 [parseInputError] 处理。
     */
    fun parseImageReply(text: String): ImageReply? {
        val obj = parseObject(text) ?: return null
        val id = obj.string("id") ?: return null
        return when (obj.string("t")) {
            "img-ok" -> ImageReply(id, null)
            "err" -> ImageReply(id, obj.string("code") ?: "unknown")
            else -> null
        }
    }

    /**
     * 被控端在 file 通道上对一个文件的回执（协议文档 4.8）：`file-ok`（已存下，[FileReply.pasted] 说明路径粘贴上没有），
     * 或带 `id` 的 `err`（没存下）。不是文件回执时返回 null。
     */
    fun parseFileReply(text: String): FileReply? {
        val obj = parseObject(text) ?: return null
        val id = obj.string("id") ?: return null
        return when (obj.string("t")) {
            "file-ok" -> {
                val path = obj.string("path") ?: return null
                val pasted = obj.bool("pasted") == true
                FileReply(id, path, obj.string("name"), pasted, if (pasted) null else obj.string("code") ?: "failed")
            }
            "err" -> FileReply(id, null, null, false, obj.string("code") ?: "unknown")
            else -> null
        }
    }

    /** 被控端能收文件（0.9.0 起），[Long] 是单个文件的大小上限；不是这条消息时返回 null */
    fun parseFileCaps(text: String): Long? {
        val obj = parseObject(text) ?: return null
        if (obj.string("t") != "file-caps") return null
        return obj.long("max")?.takeIf { it > 0 }
    }

    /**
     * 被控端的输入能力（input-caps，被控端 0.9.44 起）：能不能触摸滚动（pan，协议文档 4.11）、收不收画面统计（stats）、
     * 能不能暂停画面（pause，这两项被控端 0.9.51 起，协议文档 4.12）。不是这条消息时返回 null。
     * 旧版被控端不发这条或者不带某一项，那一项当成不能
     */
    fun parseInputCaps(text: String): InputCaps? {
        val obj = parseObject(text) ?: return null
        if (obj.string("t") != "input-caps") return null
        return InputCaps(pan = obj.bool("pan") == true, stats = obj.bool("stats") == true, pause = obj.bool("pause") == true)
    }

    /** 被控端对暂停、恢复画面的回执 {"t":"video","on":...}（协议文档 4.12），返回 on；不是这条消息时返回 null */
    fun parseVideoAck(text: String): Boolean? {
        val obj = parseObject(text) ?: return null
        if (obj.string("t") != "video") return null
        return obj.bool("on") ?: return null
    }

    /**
     * file-caps 里能从电脑下载的单个文件上限（被控端 0.9.43 起，协议文档 4.10）：0 表示电脑上不让下载
     * （配置里关了，或者是 Mac 版）；没带（旧版被控端）或者不是这条消息时返回 null
     */
    fun parseGetCap(text: String): Long? {
        val obj = parseObject(text) ?: return null
        if (obj.string("t") != "file-caps") return null
        return obj.long("get")?.takeIf { it >= 0 }
    }

    /**
     * 下载电脑上的文件时，电脑在 file 通道上对 [id] 回的文字消息（协议文档 4.10）：get-begin、get-end，或者带这个 id 的 err。
     * 别的消息（包括别的 id 的）返回 null
     */
    fun parseDownloadReply(text: String, id: String): DownloadEvent? {
        val obj = parseObject(text) ?: return null
        if (obj.string("id") != id) return null
        return when (obj.string("t")) {
            "get-begin" -> DownloadEvent.Begin(obj.string("name").orEmpty(), obj.long("size") ?: -1L, obj.long("mtime") ?: 0L)
            "get-end" -> DownloadEvent.End(obj.string("sha256")?.takeIf { it.isNotEmpty() })
            "err" -> DownloadEvent.Failed(obj.string("code")?.takeIf { it.isNotEmpty() } ?: "file-failed")
            else -> null
        }
    }

    /** 被控端推来的锁屏状态（协议文档 4.6） */
    fun parseLockState(text: String): LockState? {
        val obj = parseObject(text) ?: return null
        if (obj.string("t") != "lock") return null
        return lockStateOf(obj)
    }

    /** host-state 的 lock（协议文档 2.9）、数据通道的 lock 消息（4.6） */
    private fun lockStateOf(o: JsonObject?): LockState {
        val unlock = o?.bool("unlock") == true
        return LockState(
            locked = o?.bool("locked") == true,
            unlockAvailable = unlock,
            unlockUntrusted = !unlock && o?.bool("untrusted") == true,
            // 记下的密码要靠解锁服务才用得上：服务不能用时不算（被控端也不带）
            saved = unlock && o?.bool("saved") == true,
        )
    }

    /** 被控端的窗口平铺状态（协议文档 4.7） */
    fun parseTileState(text: String): TileState? {
        val obj = parseObject(text) ?: return null
        if (obj.string("t") != "tile-state") return null
        return TileState(available = obj.bool("available") == true, paused = obj.bool("paused") == true)
    }

    /** 被控端对解锁请求的回执；成功时 [UnlockResult.code] 为 null */
    fun parseUnlockResult(text: String): UnlockResult? {
        val obj = parseObject(text) ?: return null
        if (obj.string("t") != "unlock-result") return null
        val id = obj.string("id") ?: return null
        return UnlockResult(id, if (obj.bool("ok") == true) null else obj.string("code") ?: "failed")
    }

    fun parseInputError(text: String): String? {
        val obj = parseObject(text) ?: return null
        return if (obj.string("t") == "err") obj.string("code") ?: "unknown" else null
    }

    /** 电脑上新复制的文字的其中一块（协议文档 4.9，被控端 0.9.9 起）；不是这条消息或格式不对时返回 null */
    fun parseClipChunk(text: String): ClipChunk? {
        val obj = parseObject(text) ?: return null
        if (obj.string("t") != "clip") return null
        val id = obj.string("id")?.takeIf { it.isNotEmpty() && it.length <= 32 } ?: return null
        val count = obj.long("n") ?: return null
        val index = obj.long("i") ?: return null
        if (count !in 1..ClipAssembler.MAX_CHUNKS || index !in 0 until count) return null
        val s = obj.string("s") ?: return null
        return ClipChunk(id, index.toInt(), count.toInt(), s)
    }

    /** 电脑上复制了文字但没有发过来（协议文档 4.9），返回原因，目前只有 too-large；不是这条消息时返回 null */
    fun parseClipSkip(text: String): String? {
        val obj = parseObject(text) ?: return null
        return if (obj.string("t") == "clip-skip") obj.string("code") ?: "unknown" else null
    }

    /** 解析任意 JSON 对象，供账号接口使用 */
    fun parseObject(text: String): JsonObject? =
        runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()

    // ------------------------------------------------------------------ 控制端发出的信令

    fun auth(token: String): String = buildJsonObject {
        put("type", "auth")
        put("role", "viewer")
        put("token", token)
        put("proto", PROTOCOL_VERSION)
        put("client", CLIENT_NAME)
    }.toString()

    /**
     * 要窗口列表。带上 thumbs: "later"，告诉被控端缩略图可以后补：0.9.7 起的被控端先回不带图的列表、
     * 截完图再补一份（见 [Incoming.Windows]），标题和个数不用等截图；旧版被控端不认这个字段，照旧一次回完
     */
    fun list(host: String, screens: Boolean = false): String = buildJsonObject {
        put("type", "list")
        put("host", host)
        put("thumbs", "later")
        // 连显示器列表一起要（"电脑桌面"页签、正在看某块屏，协议文档 2.11）；旧版被控端不认，回的列表里没有 screens
        if (screens) put("screens", true)
    }.toString()

    /**
     * [unlock]：用户亲手点了这个窗口。电脑锁着、记着解锁密码时被控端 0.9.33 起先用它解开（docs/06"记住解锁密码"）。
     * 重连、回到前台时自己发的不带，免得没人操作时把电脑解开。
     * [screen] 不为 0 时看的是这块显示器（协议文档 2.11），不带 hwnd；[guardOff] 是用户同意了先关掉电脑上的防录屏
     */
    fun select(
        host: String, hwnd: Long, unlock: Boolean = false, screen: Int = 0, guardOff: Boolean = false,
        codexSession: String? = null,
    ): String = buildJsonObject {
        put("type", "select")
        put("host", host)
        if (screen > 0) put("screen", screen) else put("hwnd", hwnd)
        if (screen == 0 && !unlock && codexSession != null) put("codexSession", codexSession)
        if (unlock) put("unlock", true)
        if (screen > 0 && guardOff) put("guardOff", true)
    }.toString()

    /**
     * 文件连接（不连画面下载，协议文档 4.10）的 answer、ice、stop 带的 link。只对回过带 link 的 offer 的被控端发：
     * 旧版被控端不看这个字段，会当成画面连接的
     */
    const val LINK_FILE = "file"

    fun answer(host: String, sdp: String, link: String? = null): String = buildJsonObject {
        put("type", "answer")
        put("host", host)
        if (link != null) put("link", link)
        putJsonObject("sdp") {
            put("type", "answer")
            put("sdp", sdp)
        }
    }.toString()

    fun ice(host: String, c: IceCandidateSpec, link: String? = null): String = buildJsonObject {
        put("type", "ice")
        put("host", host)
        if (link != null) put("link", link)
        putJsonObject("candidate") {
            put("candidate", c.candidate)
            put("sdpMid", c.sdpMid)
            put("sdpMLineIndex", c.sdpMLineIndex)
        }
    }.toString()

    /** [link] 为 null 关画面连接，[LINK_FILE] 关文件连接，各关各的 */
    fun stop(host: String, link: String? = null): String = buildJsonObject {
        put("type", "stop")
        put("host", host)
        if (link != null) put("link", link)
    }.toString()

    /**
     * 回答一条审批（协议文档 2.7）：[choice] 是 allow 或 deny；拒绝时 [text] 是说明；
     * 回答提问时 [answers] 是 问题原文 -> 选项（单选、自己填的文字）或选项列表（多选）
     */
    fun approvalAnswer(host: String, id: String, req: String, choice: String, text: String, answers: Map<String, Any>?): String =
        buildJsonObject {
            put("type", "approval-answer")
            put("host", host)
            put("id", id)
            put("req", req)
            put("choice", choice)
            put("text", text)
            if (answers != null) {
                putJsonObject("answers") {
                    for ((q, a) in answers) {
                        when (a) {
                            is String -> put(q, a)
                            is List<*> -> put(q, JsonArray(a.map { JsonPrimitive(it.toString()) }))
                        }
                    }
                }
            }
        }.toString()

    /** 电脑被控端升级：status 只问状态、check 检查更新、install 马上升级（协议文档 2.6） */
    fun hostUpdate(host: String, op: String): String = buildJsonObject {
        put("type", "host-update")
        put("host", host)
        put("op", op)
    }.toString()

    /**
     * 不连画面的命令（协议文档 2.9，被控端 0.9.6 起）。[op]：arrange、raise、pause、resume（窗口平铺）、lock、unlock，
     * 被控端 0.9.32 起还有 privacy（开关隐私屏，[on]）、release（结束控制，docs/11 第 4.2 节）、forget-password（删掉记下的解锁密码），
     * 0.9.49 起有 shutdown（关机，必须带 [req]），0.9.50 起有 restart（重启，同样必须带 [req]），
     * 0.9.72 起有 managed（开关 [session] 这个会话的托管，[on]，必须带 [req]，docs/09 第 12 节）。
     * 解锁时 [enc] 是用电脑给的公钥加密过的密码（[UnlockCipher]），
     * [save] 是解开以后记不记住这个密码；[saved] 为 true 时不带 [enc]，用电脑记下的密码解锁（2.9"记住解锁密码"）。[req] 用来认回执。
     * 解锁不带 privacy：盖不盖隐私屏由被控端记下的开关定（0.9.33 起；0.9.32 没收到时按它自己的配置）
     */
    fun hostCmd(
        host: String,
        op: String,
        req: String? = null,
        enc: String? = null,
        on: Boolean? = null,
        save: Boolean? = null,
        saved: Boolean = false,
        session: String? = null,
    ): String = buildJsonObject {
        put("type", "host-cmd")
        put("host", host)
        put("op", op)
        if (req != null) put("req", req)
        if (enc != null) put("enc", enc)
        if (on != null) put("on", on)
        if (save != null) put("save", save)
        if (saved) put("saved", true)
        if (session != null) put("session", session)
    }.toString()

    /** 解析 GET /api/update/android 的回复；格式不对返回 null */
    fun parseAppUpdate(text: String): AppUpdateInfo? {
        val o = parseObject(text) ?: return null
        val code = o.long("versionCode")?.toInt() ?: return null
        val url = o.string("url")?.takeIf { it.startsWith("/download/") } ?: return null
        val sha = o.string("sha256")?.lowercase()?.takeIf { it.matches(Regex("[0-9a-f]{64}")) } ?: return null
        val pkg = o.string("package") ?: return null
        return AppUpdateInfo(pkg, code, o.string("versionName").orEmpty(), o.string("notes").orEmpty(), o.long("size") ?: 0L, sha, url)
    }

    /** 让开机器把不在线的电脑 [host] 打开（协议文档 2.12）；[req] 原样带回，用来认 wake-result */
    fun wake(host: String, req: String): String = buildJsonObject {
        put("type", "wake")
        put("host", host)
        put("req", req)
    }.toString()

    /** 要一个配对码，填进新的开机器（协议文档 2.12） */
    fun wakerCode(): String = buildJsonObject { put("type", "waker-code") }.toString()

    /** 移除一台开机器：它的令牌作废，服务器回一份新的 wakers */
    fun wakerRemove(id: String): String = buildJsonObject {
        put("type", "waker-remove")
        put("id", id)
    }.toString()

    /** 请求电脑上 Claude 桌面端的环境和会话目录（协议文档 2.5） */
    fun listSessions(host: String): String = buildJsonObject {
        put("type", "list-sessions")
        put("host", host)
    }.toString()

    /** 在电脑上打开一个会话的窗口；[req] 用来认回执 */
    fun openSession(host: String, sessionId: String, req: String): String = buildJsonObject {
        put("type", "open-session")
        put("host", host)
        put("session", sessionId)
        put("req", req)
    }.toString()

    /**
     * 关掉电脑上的一个会话窗口（协议文档 2.8）。带上卡片上的标题：Claude 会复用藏起来的窗口，
     * 句柄已经换成别的会话时电脑不关，回 changed
     */
    fun closeWindow(host: String, hwnd: Long, title: String, req: String): String = buildJsonObject {
        put("type", "close-window")
        put("host", host)
        put("hwnd", hwnd)
        put("title", title)
        put("req", req)
    }.toString()

    /**
     * 新建环境：列电脑上一个目录下的子文件夹，[path] 为空串是最上一层（常用位置和磁盘）。被控端 0.9.36 起。
     * [files]：下载电脑上的文件时用，连文件一起列（被控端 0.9.43 起，协议文档 2.9）；旧版不认，回的没有 files
     */
    fun listDirs(host: String, path: String, req: String, files: Boolean = false): String = buildJsonObject {
        put("type", "host-cmd")
        put("host", host)
        put("op", "list-dirs")
        put("req", req)
        put("path", path)
        if (files) put("files", true)
    }.toString()

    /** 新建环境：在电脑上 [path] 下建一个空文件夹 [name] */
    fun makeDir(host: String, path: String, name: String, req: String): String = buildJsonObject {
        put("type", "host-cmd")
        put("host", host)
        put("op", "mkdir")
        put("req", req)
        put("path", path)
        put("name", name)
    }.toString()

    /**
     * 新建环境：用电脑上的 [folder] 在 Claude 里新建一个本地环境 [name]，并在它下面开一个新会话窗口。
     * [trust]：用户在手机上确认过信任这个文件夹，Claude 问"信任此工作区？"时电脑替用户点"信任工作区"
     */
    fun newEnv(host: String, folder: String, name: String, trust: Boolean, req: String): String = buildJsonObject {
        put("type", "host-cmd")
        put("host", host)
        put("op", "new-env")
        put("req", req)
        put("folder", folder)
        put("name", name)
        if (trust) put("trust", true)
    }.toString()

    /** 在电脑上某个环境下新建会话（开在新窗口里） */
    fun newSession(host: String, envId: String, req: String): String = buildJsonObject {
        put("type", "new-session")
        put("host", host)
        put("env", envId)
        put("req", req)
    }.toString()

    // ------------------------------------------------------------------ 解析辅助

    private fun parseHosts(el: JsonElement?): List<HostInfo> =
        ((el as? JsonArray) ?: emptyList()).mapNotNull { item ->
            val o = item as? JsonObject ?: return@mapNotNull null
            val id = o.string("id") ?: return@mapNotNull null
            HostInfo(id, o.string("name").orEmpty().ifEmpty { "电脑" }, o.bool("online") ?: false, o.bool("wake") == true)
        }

    private fun parseWakers(el: JsonElement?): List<WakerInfo> =
        ((el as? JsonArray) ?: emptyList()).mapNotNull { item ->
            val o = item as? JsonObject ?: return@mapNotNull null
            val id = o.string("id")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            WakerInfo(id, o.string("name").orEmpty().ifEmpty { "开机器" }, o.bool("online") == true)
        }

    private fun parseIceServers(el: JsonElement?): List<IceServerSpec> =
        ((el as? JsonArray) ?: emptyList()).mapNotNull { item ->
            val o = item as? JsonObject ?: return@mapNotNull null
            val urls = when (val u = o["urls"]) {
                is JsonPrimitive -> listOfNotNull(u.takeIf { it.isString }?.content)
                is JsonArray -> u.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
                else -> emptyList()
            }
            if (urls.isEmpty()) null else IceServerSpec(urls, o.string("username"), o.string("credential"))
        }

    private fun parseCandidate(el: JsonElement?): IceCandidateSpec? {
        val o = el as? JsonObject ?: return null
        val candidate = o.string("candidate") ?: return null
        return IceCandidateSpec(candidate, o.string("sdpMid"), o.long("sdpMLineIndex")?.toInt() ?: 0)
    }

    private fun parseApproval(el: JsonElement): Approval? {
        val o = el as? JsonObject ?: return null
        val id = o.string("id") ?: return null
        val list = { key: String -> (o[key] as? JsonArray) ?: JsonArray(emptyList()) }
        return Approval(
            id = id,
            kind = if (o.string("kind") == "ask") "ask" else "permission",
            title = o.string("title").orEmpty(),
            cwd = o.string("cwd").orEmpty(),
            agent = o.string("agent").orEmpty(),
            provider = o.string("provider") ?: "claude",
            codexCard = o.bool("codexCard") == true,
            codexFreeText = o.bool("codexFreeText") == true,
            codexNotice = o.bool("codexNotice"),
            tool = o.string("tool").orEmpty(),
            description = o.string("description").orEmpty(),
            params = list("params").mapNotNull { p ->
                (p as? JsonObject)?.let { ApprovalParam(it.string("key").orEmpty(), it.string("value").orEmpty()) }
            },
            complete = o.bool("complete") != false,
            questions = list("questions").mapNotNull { q ->
                val qo = q as? JsonObject ?: return@mapNotNull null
                ApprovalQuestion(
                    question = qo.string("question").orEmpty(),
                    header = qo.string("header").orEmpty(),
                    multiSelect = qo.bool("multiSelect") == true,
                    options = ((qo["options"] as? JsonArray) ?: JsonArray(emptyList())).mapNotNull { op ->
                        (op as? JsonObject)?.let { ApprovalOption(it.string("label").orEmpty(), it.string("description").orEmpty()) }
                    },
                )
            },
            createdAt = o.long("createdAt") ?: 0L,
            auto = parseAuto(o["auto"]),
        )
    }

    private fun parseAuto(el: JsonElement?): AutoAnswer? {
        val o = el as? JsonObject ?: return null
        val at = o.long("at")?.takeIf { it > 0 } ?: return null
        val text = o.string("text")?.takeIf { it.isNotEmpty() } ?: return null
        return AutoAnswer(at, text)
    }

    private fun parseGroup(el: JsonElement): SessionGroup? {
        val o = el as? JsonObject ?: return null
        val key = o.string("key") ?: return null
        val sessions = ((o["sessions"] as? JsonArray) ?: emptyList()).mapNotNull { item ->
            val s = item as? JsonObject ?: return@mapNotNull null
            val id = s.string("id") ?: return@mapNotNull null
            SessionEntry(
                id, s.string("title").orEmpty(), s.long("at") ?: 0L, s.bool("open") == true,
                managed = s.string("managed").orEmpty(),
                managedBy = s.string("managedBy").orEmpty(),
            )
        }
        return SessionGroup(key, o.string("name").orEmpty(), o.string("folder").orEmpty(), o.string("env")?.ifEmpty { null }, sessions)
    }

    private fun parseScreen(el: JsonElement): RemoteScreen? {
        val o = el as? JsonObject ?: return null
        val n = o.long("screen")?.toInt()?.takeIf { it > 0 } ?: return null
        return RemoteScreen(
            screen = n,
            title = o.string("title") ?: "屏幕 $n",
            name = o.string("name").orEmpty(),
            primary = o.bool("primary") == true,
            width = o.long("width")?.toInt() ?: 0,
            height = o.long("height")?.toInt() ?: 0,
            guarded = o.bool("guarded") == true,
            thumb = o.string("thumb")?.takeIf { it.startsWith("data:image/") },
        )
    }

    /** offer、selected、error 里的显示器编号，没有时 0 */
    private fun JsonObject.screenNo(): Int = long("screen")?.toInt()?.takeIf { it > 0 } ?: 0

    /** 只有老版本完全没传标识时才用标题兼容，显式 false 优先。 */
    private fun JsonObject.codexFlag(): Boolean? = if ("codex" in this) bool("codex") == true else null

    private fun parseWindow(el: JsonElement): RemoteWindow? {
        val o = el as? JsonObject ?: return null
        val hwnd = o.long("hwnd") ?: return null
        return RemoteWindow(
            hwnd = hwnd,
            title = o.string("title").orEmpty(),
            minimized = o.bool("minimized") ?: false,
            width = o.long("width")?.toInt() ?: 0,
            height = o.long("height")?.toInt() ?: 0,
            thumb = o.string("thumb")?.takeIf { it.startsWith("data:image/") },
            closable = o.bool("closable"),
            codex = o.codexFlag(),
        )
    }
}

fun JsonObject.string(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

fun JsonObject.bool(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull

fun JsonObject.long(key: String): Long? {
    val p = (this[key] as? JsonPrimitive)?.takeIf { !it.isString } ?: return null
    return p.longOrNull ?: p.doubleOrNull?.toLong()
}

/**
 * 通过数据通道发给被控端的输入事件，格式见协议文档第 4 节。
 * 坐标保留 5 位小数，足够区分 4K 窗口里的单个像素。
 */
/** 被控端对一张图片的回执；[code] 为 null 表示已经粘贴进去 */
data class ImageReply(val id: String, val code: String?)

/**
 * 被控端对一个文件的回执。[path] 不为 null 表示文件已经存到电脑上（[name] 是实际存的文件名，同名时会加编号），
 * 这时 [pasted] 说明路径粘贴进输入框没有，没粘贴上时 [code] 是原因；[path] 为 null 表示没存下，[code] 是错误码
 */
data class FileReply(val id: String, val path: String?, val name: String?, val pasted: Boolean, val code: String?)

/**
 * 下载电脑上的文件时 file 通道上电脑发来的（协议文档 4.10），要按到达的顺序处理：
 * [Begin]（文件名、大小、修改时间），若干段 [Bytes]，最后 [End]（整个文件的 SHA-256）；出错时是 [Failed]
 */
sealed interface DownloadEvent {
    data class Begin(val name: String, val size: Long, val mtime: Long) : DownloadEvent
    class Bytes(val data: ByteArray) : DownloadEvent
    data class End(val sha256: String?) : DownloadEvent
    data class Failed(val code: String) : DownloadEvent
}

/**
 * 电脑是否锁屏，[unlockAvailable] 表示电脑上装了解锁服务。
 * [unlockUntrusted]：电脑上有解锁服务，但被控端核实不过它（多半是旧版，要在电脑上重新安装），这时 [unlockAvailable] 是 false。
 * [saved]：电脑记着上次解锁的密码（被控端 0.9.32 起），点解锁时不用再输（协议文档 2.9"记住解锁密码"）
 */
data class LockState(
    val locked: Boolean,
    val unlockAvailable: Boolean,
    val unlockUntrusted: Boolean = false,
    val saved: Boolean = false,
)

data class UnlockResult(val id: String, val code: String?)

/** 被控端的输入能力（input-caps，协议文档 4.11、4.12）；旧版被控端不发，全当成不能 */
data class InputCaps(val pan: Boolean = false, val stats: Boolean = false, val pause: Boolean = false)

/** 电脑上的窗口平铺：[available] 为 false 表示没在运行 */
data class TileState(val available: Boolean, val paused: Boolean)

/**
 * 电脑上新复制的一段文字的其中一块（协议文档 4.9）：一段文字切成 [count] 块按顺序发，[index] 从 0 起，
 * 同一段的各块 [id] 相同。用 [ClipAssembler] 拼回去
 */
data class ClipChunk(val id: String, val index: Int, val count: Int, val text: String)

/**
 * 电脑经信令通道推来的状态（协议文档 2.9，被控端 0.9.6 起）。[key] 是不连画面解锁时加密密码用的公钥
 * （DER 的 Base64），被控端刚启动、还没生成好时为 null。[privacy] 是隐私屏开着没有：0.9.33 起是记在电脑上的开关，
 * 0.9.32 是黑幕此刻盖没盖着，更旧的没有这个字段，当作没开。
 * [canRemember]：被控端认"记住解锁密码"（解锁时的 save，0.9.32 起）；这一版起 host-state 总带 privacy，带了就算
 */
data class HostState(
    val lock: LockState,
    val tile: TileState,
    val key: String?,
    val privacy: Boolean = false,
    val canRemember: Boolean = false,
)

object InputEvents {
    const val BUTTON_LEFT = 0
    const val BUTTON_MIDDLE = 1
    const val BUTTON_RIGHT = 2

    const val MOD_CTRL = 1
    const val MOD_SHIFT = 2
    const val MOD_ALT = 4
    /** Win 键（被控端 0.9.35 起，协议文档 4.3），看整个桌面时用 */
    const val MOD_WIN = 8

    private fun round5(v: Double): Double = (v * 100000.0).roundToLong() / 100000.0

    fun move(p: RemotePoint): String = buildJsonObject {
        put("t", "m")
        put("x", round5(p.x))
        put("y", round5(p.y))
    }.toString()

    fun down(p: RemotePoint, button: Int): String = button("d", p, button)

    fun up(p: RemotePoint, button: Int): String = button("u", p, button)

    private fun button(t: String, p: RemotePoint, button: Int): String = buildJsonObject {
        put("t", t)
        put("x", round5(p.x))
        put("y", round5(p.y))
        put("b", button)
    }.toString()

    fun wheel(p: RemotePoint, dx: Int, dy: Int): String = buildJsonObject {
        put("t", "w")
        put("x", round5(p.x))
        put("y", round5(p.y))
        put("dx", dx)
        put("dy", dy)
    }.toString()

    /**
     * 触摸滚动开始（协议文档 4.11，被控端 0.9.44 起）：[down] 是按下的位置，[p] 是现在的位置，[ts] 是现在这个位置的时间
     * （MotionEvent.getEventTime，毫秒）。坐标拖到画面外时可以小于 0 或大于 1
     */
    fun panStart(down: RemotePoint, p: RemotePoint, ts: Long): String = buildJsonObject {
        put("t", "ps")
        put("x0", round5(down.x))
        put("y0", round5(down.y))
        put("x", round5(p.x))
        put("y", round5(p.y))
        put("ts", ts)
    }.toString()

    fun panMove(p: RemotePoint, ts: Long): String = buildJsonObject {
        put("t", "pm")
        put("x", round5(p.x))
        put("y", round5(p.y))
        put("ts", ts)
    }.toString()

    /** 松手：[fling] 为真让 Claude 接着惯性滚，为假停下再抬（手势被打断也是假） */
    fun panEnd(p: RemotePoint, ts: Long, fling: Boolean): String = buildJsonObject {
        put("t", "pe")
        put("x", round5(p.x))
        put("y", round5(p.y))
        put("ts", ts)
        put("fling", fling)
    }.toString()

    /** 触摸轻点：Claude 还在惯性滚时只让它停下（协议文档 4.11） */
    fun touchTap(p: RemotePoint): String = buildJsonObject {
        put("t", "pt")
        put("x", round5(p.x))
        put("y", round5(p.y))
    }.toString()

    fun key(key: String, mods: Int, font: Boolean = false): String = buildJsonObject {
        put("t", "k")
        put("k", key)
        put("m", mods)
        if (font) put("font", true)
    }.toString()

    fun text(s: String): String = buildJsonObject {
        put("t", "t")
        put("s", s)
    }.toString()

    /** 开始传一张图片，之后是图片字节的二进制帧，最后是 [imageEnd]（协议文档 4.5） */
    fun imageBegin(id: String, mime: String, size: Int): String = buildJsonObject {
        put("t", "img")
        put("id", id)
        put("mime", mime)
        put("size", size)
    }.toString()

    fun imageEnd(id: String): String = buildJsonObject {
        put("t", "img-end")
        put("id", id)
    }.toString()

    /** 开始传一个文件，走 file 通道；之后是文件字节的二进制帧，最后是 [fileEnd]（协议文档 4.8） */
    fun fileBegin(id: String, name: String, size: Long): String = buildJsonObject {
        put("t", "file")
        put("id", id)
        put("name", name)
        put("size", size)
    }.toString()

    /** 文件发完了，[sha256] 是整个文件的 SHA-256（小写十六进制），电脑据此核对 */
    fun fileEnd(id: String, sha256: String): String = buildJsonObject {
        put("t", "file-end")
        put("id", id)
        put("sha256", sha256)
    }.toString()

    /** 不发了，电脑删掉已经收到的部分 */
    fun fileCancel(id: String): String = buildJsonObject {
        put("t", "file-cancel")
        put("id", id)
    }.toString()

    /**
     * 要电脑上的文件 [path]（完整的 Windows 路径），走 file 通道（协议文档 4.10，被控端 0.9.43 起）。
     * 电脑回 get-begin、文件字节的二进制帧、get-end，或者带这个 id 的 err
     */
    fun get(id: String, path: String): String = buildJsonObject {
        put("t", "get")
        put("id", id)
        put("path", path)
    }.toString()

    /** 不要了，电脑停下不再发。走输入通道：file 通道里可能还排着电脑发来的数据 */
    fun getCancel(id: String): String = buildJsonObject {
        put("t", "get-cancel")
        put("id", id)
    }.toString()

    /** 窗口平铺操作：arrange、raise、pause、resume（协议文档 4.7） */
    fun tile(op: String): String = buildJsonObject {
        put("t", "tile")
        put("op", op)
    }.toString()

    /** 锁定电脑，相当于在电脑上按 Win+L（协议文档 4.6） */
    fun lockNow(): String = buildJsonObject { put("t", "lock-now") }.toString()

    /**
     * 解锁：[password] 是用户这次输入的 Windows 密码或 PIN，手机不保存。
     * [save]：解开以后让电脑记住这个密码（加密后存在服务器上），false 时连原来记下的一起删掉，null 时不带（被控端太旧、不认）。
     * save 是被控端 0.9.32 起认，旧版忽略。不带 privacy：盖不盖隐私屏由被控端记下的开关定（0.9.33 起）
     */
    fun unlock(id: String, password: String, save: Boolean?): String = buildJsonObject {
        put("t", "unlock")
        put("id", id)
        put("p", password)
        if (save != null) put("save", save)
    }.toString()

    /** 用电脑记下的密码解锁，不带密码（协议文档 4.6、2.9"记住解锁密码"，被控端 0.9.32 起） */
    fun unlockSaved(id: String): String = buildJsonObject {
        put("t", "unlock")
        put("id", id)
        put("saved", true)
    }.toString()

    /** 暂停（[on] 为 false）或恢复画面（协议文档 4.12，被控端 input-caps 带 pause 时才发） */
    fun video(on: Boolean): String = buildJsonObject {
        put("t", "video")
        put("on", on)
    }.toString()

    /**
     * 这 5 秒的画面统计（协议文档 4.12，被控端 input-caps 带 stats 时才发），被控端只写日志。读不到的项不带。
     * [jb]、[dec] 是平均每帧的缓冲、解码毫秒；[drop]、[lost]、[freeze] 是这 5 秒的增量
     */
    fun vstats(
        w: Int,
        h: Int,
        fps: Double,
        kbps: Int,
        rtt: Int?,
        relay: Boolean?,
        codec: String?,
        jb: Int?,
        dec: Double?,
        impl: String?,
        hw: Boolean?,
        drop: Long?,
        lost: Long?,
        freeze: Long?,
    ): String = buildJsonObject {
        put("t", "vstats")
        put("w", w)
        put("h", h)
        put("fps", round1(fps))
        put("kbps", kbps)
        if (rtt != null) put("rtt", rtt)
        if (relay != null) put("relay", relay)
        if (codec != null) put("codec", codec.take(MAX_TEXT))
        if (jb != null) put("jb", jb)
        if (dec != null) put("dec", round1(dec))
        if (impl != null) put("impl", impl.take(MAX_TEXT))
        if (hw != null) put("hw", hw)
        if (drop != null) put("drop", drop)
        if (lost != null) put("lost", lost)
        if (freeze != null) put("freeze", freeze)
    }.toString()

    /** 这次出画面各阶段的用时（协议文档 4.12）：从发出 select（恢复时是 video）算起的毫秒数，没经过的阶段不带 */
    fun vtiming(why: String, offer: Long?, connected: Long?, frame: Long?): String = buildJsonObject {
        put("t", "vtiming")
        put("why", why)
        if (offer != null) put("offer", offer)
        if (connected != null) put("connected", connected)
        if (frame != null) put("frame", frame)
    }.toString()

    private fun round1(v: Double): Double = if (v.isFinite()) (v * 10.0).roundToLong() / 10.0 else 0.0

    /** 被控端的字符串最长只取 64 个字符（协议文档 4.12） */
    private const val MAX_TEXT = 64
}
