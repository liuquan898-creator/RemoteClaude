package com.remoteclaude.android

import android.app.Application
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.view.InputDevice
import android.view.KeyEvent
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import com.remoteclaude.android.data.AppSettings
import com.remoteclaude.android.data.SettingsStore
import com.remoteclaude.android.envs.DirListing
import com.remoteclaude.android.envs.NewEnv
import com.remoteclaude.android.files.DownloadReceiver
import com.remoteclaude.android.files.DownloadResult
import com.remoteclaude.android.files.FileDownloads
import com.remoteclaude.android.files.FileListing
import com.remoteclaude.android.files.FileSource
import com.remoteclaude.android.files.FileUploads
import com.remoteclaude.android.files.PhoneDownload
import com.remoteclaude.android.files.RemoteFile
import com.remoteclaude.android.files.StallWatch
import com.remoteclaude.android.image.ImagePrep
import com.remoteclaude.android.input.FontZoom
import com.remoteclaude.android.input.HardwareKeys
import com.remoteclaude.android.input.InputSender
import com.remoteclaude.android.input.KeyAction
import com.remoteclaude.android.input.RemotePoint
import com.remoteclaude.android.managed.Managed
import com.remoteclaude.android.net.AgentGroupLink
import com.remoteclaude.android.net.ApiResult
import com.remoteclaude.android.net.AuthApi
import com.remoteclaude.android.net.SignalingClient
import com.remoteclaude.android.protocol.DownloadEvent
import com.remoteclaude.android.protocol.FileReply
import com.remoteclaude.android.protocol.HostInfo
import com.remoteclaude.android.protocol.HostState
import com.remoteclaude.android.protocol.IceCandidateSpec
import com.remoteclaude.android.protocol.IceServerSpec
import com.remoteclaude.android.protocol.ImageReply
import com.remoteclaude.android.protocol.LockState
import com.remoteclaude.android.protocol.TileState
import com.remoteclaude.android.protocol.UnlockCipher
import com.remoteclaude.android.protocol.UnlockResult
import com.remoteclaude.android.protocol.WakerInfo
import com.remoteclaude.android.wake.Wake
import com.remoteclaude.android.protocol.Incoming
import com.remoteclaude.android.protocol.InputEvents
import com.remoteclaude.android.protocol.Protocol
import com.remoteclaude.android.protocol.RemoteScreen
import com.remoteclaude.android.protocol.RemoteWindow
import com.remoteclaude.android.protocol.SessionEntry
import com.remoteclaude.android.protocol.string
import com.remoteclaude.android.protocol.AppUpdateInfo
import com.remoteclaude.android.protocol.HostUpdateState
import com.remoteclaude.android.update.AppUpdater
import com.remoteclaude.android.approvals.ApprovalNotifier
import com.remoteclaude.android.approvals.ApprovalService
import com.remoteclaude.android.approvals.PendingApproval
import com.remoteclaude.android.protocol.Approval
import com.remoteclaude.android.protocol.SessionGroup
import com.remoteclaude.android.protocol.ServerAddress
import com.remoteclaude.android.protocol.InputCaps
import com.remoteclaude.android.rtc.ConnectTimer
import com.remoteclaude.android.rtc.ConnectTimes
import com.remoteclaude.android.rtc.ConnectWhy
import com.remoteclaude.android.rtc.FirstFrameProbe
import com.remoteclaude.android.rtc.PeerSession
import com.remoteclaude.android.rtc.RtcEngine
import com.remoteclaude.android.rtc.StatsReader
import com.remoteclaude.android.rtc.StreamStats
import com.remoteclaude.android.rtc.VideoPause
import com.remoteclaude.android.rtc.VstatsGate
import com.remoteclaude.android.video.RemoteStageView
import com.remoteclaude.android.windows.HostCommands
import com.remoteclaude.android.windows.SelectionWait
import com.remoteclaude.android.windows.WindowClose
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.webrtc.PeerConnection
import org.webrtc.VideoSink
import org.webrtc.VideoTrack
import java.security.MessageDigest

enum class Screen { Loading, Auth, Sessions, Remote }

/** 账号页的三种模式 */
enum class AuthMode { Login, Register, Forgot }

/** 与信令服务器的连接状态 */
enum class Link { Offline, Connecting, Online }

/** 画面连接（WebRTC）的状态 */
enum class RtcPhase { None, Connecting, Connected, Failed }

/**
 * "已打开"页签里的一个窗口；[closable] 为 null 表示电脑上的被控端是旧版本，不能从手机关（协议文档 2.8）。
 * [thumbLoading]：列表先到了，缩略图电脑还在截（协议文档 2.4），[thumb] 是上一次的图，没有就先空着
 */
data class WindowItem(
    val hwnd: Long,
    val title: String,
    val minimized: Boolean,
    val thumb: ImageBitmap?,
    val closable: Boolean? = null,
    val thumbLoading: Boolean = false,
    val isCodex: Boolean = false,
)

internal fun RemoteWindow.toItem(thumb: ImageBitmap?, loading: Boolean = false) =
    WindowItem(hwnd, title, minimized, thumb, closable, thumbLoading = loading, isCodex = isCodex)

/** 正在看的画面：会话窗口（[hwnd]），或者整块显示器（[screen] 不为 0，[hwnd] 是 0，协议文档 2.11） */
data class CurrentWindow(val hwnd: Long, val title: String, val screen: Int = 0, val codex: Boolean? = null) {
    val isScreen: Boolean get() = screen > 0
    val isCodex: Boolean get() = screen == 0 && hwnd > 0L && (codex ?: (title == "Codex" || title.startsWith("Codex · ")))
}

/**
 * "电脑桌面"页签里的一块显示器（协议文档 2.11）。[guarded]：被防录屏盖着，点进去之前要先问一句。
 * [thumbLoading]：列表先到了、缩略图电脑还在截，[thumb] 是上一次的图
 */
data class ScreenItem(
    val screen: Int,
    val title: String,
    val name: String,
    val primary: Boolean,
    val width: Int,
    val height: Int,
    val guarded: Boolean,
    val thumb: ImageBitmap?,
    val thumbLoading: Boolean = false,
)

/** 电脑能不能看桌面：[None] 还不知道，[Off] 电脑上关了（被控端配置 desktop），[Unsupported] 被控端是 0.9.35 以前的版本 */
enum class DesktopPhase { None, On, Off, Unsupported }

/** 要看的屏被防录屏盖着，等用户确认关掉它（用户要求的二次确认） */
data class GuardPrompt(val screen: Int, val title: String)

/** 会话列表页上面一行页签：先选应用（Claude Code、Codex），或者看电脑的各块显示器（协议文档 2.11） */
enum class MainTab {
    Claude, Codex, Desktop;

    /** 开着这个页签时要不要会话列表："全部会话"列的就是它，"已打开"每行第二行的环境名、时间靠它对 */
    val wantsCatalog: Boolean get() = this != Desktop
}

/** 选了应用以后下面一行页签：这个应用在电脑上已打开的窗口、它的全部会话（协议文档 2.5） */
enum class ListTab { Open, All }

/** 全部会话的加载情况：[NoReply] 是电脑没回话（被控端版本太旧），[Unavailable] 是电脑上没有 Claude 桌面端的会话记录 */
enum class CatalogPhase { None, Loaded, Unavailable, NoReply }

/** 正在电脑上打开或新建会话，等它回话；[req] 用来认回执 */
data class OpeningSession(val req: String, val label: String, val sessionId: String? = null)

/**
 * 开着的"新建环境"选文件夹界面（docs/07 第 9 节）。[host] 是打开时选的电脑，换了电脑就不显示；
 * [listing] 是正在显示的目录，[loadingPath] 不为 null 表示正在打开它（还没回话）；[error] 是打开失败的原因
 */
data class NewEnvBrowse(
    val host: String,
    val listing: DirListing? = null,
    val loadingPath: String? = "",
    val error: String? = null,
    val makingDir: Boolean = false,
    /** 最近一次要打开的目录（打开失败时"重试"用） */
    val lastPath: String = "",
)

/**
 * 开着的解锁输入框。[host] 是点"解锁"那一刻选的电脑，[name] 是它的名字（不知道时为 null）：输入框只解这一台，
 * 换了电脑就关掉，提交时选的已经不是它也不发。[note] 是框里额外的一句话，比如记下的密码不对了。
 * [canRemember]：那台电脑的被控端认"记住解锁密码"（0.9.32 起），不认时不显示"记住密码"、不带 save。
 * [seq] 每次打开都不同，框里输了一半的密码随之清空
 */
data class UnlockPrompt(
    val host: String,
    val name: String?,
    val note: String? = null,
    val canRemember: Boolean = false,
    val seq: Int = 0,
)

/**
 * 开着的"下载电脑上的文件"界面（协议文档 4.10）。[host] 是打开时选的电脑，换了电脑就关掉；
 * [listing] 是正在显示的目录，[loadingPath] 不为 null 表示正在打开它；[error] 是打开失败的原因；[byTime] 文件按修改时间排
 */
data class DownloadBrowse(
    val host: String,
    val listing: FileListing? = null,
    val loadingPath: String? = "",
    val error: String? = null,
    /** 最近一次要打开的目录（"重试"用） */
    val lastPath: String = "",
    val byTime: Boolean = false,
)

/**
 * 正在从电脑下载的文件（[done] 为 false），或者刚下完、存在手机上的（[done] 为 true，画面下面那一条带"打开"）。
 * [started] 为 false 时还在等电脑开始发；[where] 是存在手机上的哪里
 */
data class DownloadProgress(
    val name: String,
    val got: Long = 0,
    val total: Long = 0,
    val started: Boolean = false,
    val done: Boolean = false,
    val where: String = "",
    /** 走的是文件连接（不连画面下载，协议文档 4.10）：离开画面页、换窗口都不影响它，离开时不用问 */
    val viaLink: Boolean = false,
)

/** 正在建的文件连接（[RemoteController.openFileLink]）：[ready] 是连通后电脑经 file-caps 说的下载上限，没建起来是 null */
private class FileLinkOpening(val host: String, val req: String) {
    val ready = CompletableDeferred<Long?>()
}

/**
 * 正在发的图片或文件：[preparing] 表示还在手机上处理（压缩图片、读文件），[pasting] 表示已经传完、等电脑存好并粘贴。
 * [fileName] 不为 null 表示发的是文件（协议文档 4.8），可以取消
 */
data class UploadProgress(
    val sent: Long = 0,
    val total: Long = 0,
    val preparing: Boolean = false,
    val pasting: Boolean = false,
    val fileName: String? = null,
)

/**
 * 正在开的电脑（协议文档 2.12）：发了 wake、在等它上线。[req] 用来认 wake-result；[sent] 是开机器回了"信号发出去了"。
 * 电脑上线、等太久、出错、退出登录时清掉；断线时还没发出去的清掉，发出去了的照样等（同网页端）
 */
data class WakingHost(val host: String, val req: String, val sent: Boolean = false)

/** 要到的配对码（协议文档 2.12），弹框说怎么配开机器；[expiresIn] 是秒 */
data class PairingCode(val code: String, val expiresIn: Long)

data class AppState(
    val screen: Screen = Screen.Loading,
    val serverInput: String = "",
    val email: String = "",
    // 账号页
    val authMode: AuthMode = AuthMode.Login,
    val authBusy: Boolean = false,
    val codeSending: Boolean = false,
    val authError: String? = null,
    val authInfo: String? = null,
    /** 验证码冷却结束的时刻（SystemClock.elapsedRealtime） */
    val codeCooldownUntil: Long = 0L,
    // 连接与画面
    val link: Link = Link.Offline,
    val hosts: List<HostInfo> = emptyList(),
    /** 当前选中的电脑 */
    val hostId: String? = null,
    val windows: List<WindowItem> = emptyList(),
    val windowsLoaded: Boolean = false,
    val refreshing: Boolean = false,
    val current: CurrentWindow? = null,
    /** 选了应用以后看的是"已打开"还是"全部会话"：两个应用共用，看完"电脑桌面"回来也还在原来那个 */
    val listTab: ListTab = ListTab.Open,
    /** 当前电脑选的是哪个应用。首次拿到非空窗口列表后确定，刷新和从远控返回时保留，换电脑重新定。 */
    val codexTab: Boolean? = null,
    /** 停在"电脑桌面"页签；换电脑不变 */
    val desktopTab: Boolean = false,
    /** 电脑的显示器（"电脑桌面"页签，协议文档 2.11），按从左到右排 */
    val screens: List<ScreenItem> = emptyList(),
    val desktopPhase: DesktopPhase = DesktopPhase.None,
    /** 开着的"关掉防录屏吗"确认框 */
    val guardPrompt: GuardPrompt? = null,
    val catalog: List<SessionGroup> = emptyList(),
    val catalogPhase: CatalogPhase = CatalogPhase.None,
    val catalogRefreshing: Boolean = false,
    val opening: OpeningSession? = null,
    /** 开着的"新建环境"界面，没开时为 null */
    val newEnv: NewEnvBrowse? = null,
    /** 正在电脑上关掉、等回执的窗口（协议文档 2.8） */
    val closingWindows: Set<Long> = emptySet(),
    /** 点了关闭，但电脑上的被控端是旧版本，弹说明 */
    val closeUnsupported: Boolean = false,
    /** 服务器上有比本 App 新的安装包（docs/08） */
    val appUpdate: AppUpdateInfo? = null,
    /** 正在下载新安装包的进度（0 到 100），没在下载时为 null */
    val appUpdateProgress: Int? = null,
    /** 新安装包已经下好、校验过，只等安装（要先在系统设置里允许本 App 安装应用） */
    val appUpdateReady: Boolean = false,
    /** 当前这台电脑的被控端版本和升级状态（协议文档 2.6），问过才有 */
    val hostUpdate: HostUpdateState? = null,
    /** 服务器开通了群组管理（auth-ok 的 agentGroup，协议文档 2.1）：会话列表页的菜单里显示"群组管理" */
    val agentGroup: Boolean = false,
    /** 正在换群组管理的票据，这期间菜单项不能再点 */
    val agentGroupOpening: Boolean = false,
    /** 账号下配对过的开机器（协议文档 2.12，docs/14）；旧版服务器不发，是空的 */
    val wakers: List<WakerInfo> = emptyList(),
    /** 正在开的电脑，没有时为 null */
    val waking: WakingHost? = null,
    /** 上次开机等了 3 分钟也没上线的那台电脑：提示条里说可能的原因 */
    val wakeFailedHost: String? = null,
    /** 开着的配对码弹框，没开时为 null */
    val pairingCode: PairingCode? = null,
    /** 账号下各台电脑上等手机作答的审批和提问（docs/09），按出现时间排 */
    val approvals: List<PendingApproval> = emptyList(),
    /** 审批面板开着 */
    val showApprovals: Boolean = false,
    /** 已经提交、等电脑回执的审批 */
    val answering: Set<String> = emptySet(),
    val rtc: RtcPhase = RtcPhase.None,
    val hasVideo: Boolean = false,
    val upload: UploadProgress? = null,
    /** 电脑能收文件时是单个文件的大小上限（被控端 0.9.0 起，协议文档 4.8），只在连着画面时知道 */
    val fileMax: Long? = null,
    /**
     * 能从电脑下载的单个文件上限（file-caps 的 get，被控端 0.9.43 起，协议文档 4.10）：0 是电脑上不让下载，
     * null 是被控端太旧或者没连着画面
     */
    val getMax: Long? = null,
    /**
     * 电脑能触摸滚动（input-caps 的 pan，被控端 0.9.44 起，协议文档 4.11）：看会话窗口时手指拖动改发触摸拖动，
     * 比滚轮跟手。只在连着画面时知道
     */
    val touchPan: Boolean = false,
    /** 开着的"下载电脑上的文件"界面，没开时为 null */
    val downloadBrowse: DownloadBrowse? = null,
    /** 正在下载或者刚下完的文件 */
    val download: DownloadProgress? = null,
    /**
     * 当前这台电脑的被控端认不连画面的命令（协议文档 2.9，被控端 0.9.6 起）：停在会话列表也知道下面的锁屏、平铺状态，
     * 也能重排窗口、锁定、解锁。旧版被控端只有连着画面时才知道、才能操作
     */
    val hostCommands: Boolean = false,
    /**
     * 当前这台电脑回了窗口列表、却没推过它的状态：被控端是 0.9.6 以前的版本，会话列表页提示升级。
     * （状态在控制端一连上时就推，总比窗口列表先到；只看"还没收到状态"会在刚重连的那一下误报）
     */
    val hostTooOld: Boolean = false,
    /** 电脑锁屏了（协议文档 4.6） */
    val pcLocked: Boolean = false,
    /** 电脑上装了解锁服务，可以从手机解锁 */
    val unlockAvailable: Boolean = false,
    /** 电脑上的解锁服务核实不过（多半是旧版，要在电脑上重新安装），和"没装"分开提示 */
    val unlockUntrusted: Boolean = false,
    /** 电脑记着上次解锁的密码（被控端 0.9.32 起，协议文档 2.9"记住解锁密码"）：点解锁时不弹输入框 */
    val unlockSaved: Boolean = false,
    val unlocking: Boolean = false,
    /** 发了关机或重启、正在等回执的那台电脑，没有时为 null：这期间菜单里"重启""关机"都不能点 */
    val powerPending: String? = null,
    /** 正在用电脑记下的密码解锁 */
    val unlockingSaved: Boolean = false,
    /** 开着的解锁输入框，没开时为 null */
    val unlockPrompt: UnlockPrompt? = null,
    /** 电脑上的窗口平铺在运行（协议文档 4.7） */
    val tileAvailable: Boolean = false,
    val tilePaused: Boolean = false,
    /**
     * 电脑上的隐私屏开着（docs/11 第 4.4 节）：被控端 0.9.33 起是记在电脑上的开关（开着时从手机解锁先盖黑幕），
     * 0.9.32 是显示器此刻盖没盖着黑幕
     */
    val pcPrivacy: Boolean = false,
    /**
     * 电脑的被控端是 0.9.32 起的版本（host-state 带了布尔的 privacy）：认隐私屏的开关和"记住解锁密码"。
     * 旧版对这两样回 bad-op 或者不理，菜单里不显示隐私屏、解锁框里不显示"记住密码"
     */
    val canRemember: Boolean = false,
    /** "全部会话"里折叠起来的环境（组的 key），记在本机 */
    val collapsedGroups: Set<String> = emptySet(),
    val settings: AppSettings = AppSettings(),
    val locked: Boolean = false,
    /** 设备设置了锁屏，才能启用"打开时验证身份" */
    val canLock: Boolean = false,
) {
    /** 会话列表页上面一行停在哪个页签 */
    val mainTab: MainTab
        get() = when {
            desktopTab -> MainTab.Desktop
            codexTab == true -> MainTab.Codex
            else -> MainTab.Claude
        }

    /** 看"电脑桌面"时不动选着的应用 */
    fun withMainTab(tab: MainTab): AppState =
        if (tab == MainTab.Desktop) copy(desktopTab = true) else copy(desktopTab = false, codexTab = tab == MainTab.Codex)

    val currentHost: HostInfo? get() = hosts.firstOrNull { it.id == hostId }
    val hostOnline: Boolean get() = currentHost?.online == true

    /** 换成这台电脑的锁屏、平铺状态；[hs] 为 null 表示不知道（电脑不在线，或者是旧版被控端又没连画面） */
    fun withHostState(hs: HostState?): AppState = copy(
        hostCommands = hs != null,
        hostTooOld = false,
        pcLocked = hs?.lock?.locked == true,
        unlockAvailable = hs?.lock?.unlockAvailable == true,
        unlockUntrusted = hs?.lock?.unlockUntrusted == true,
        unlockSaved = hs?.lock?.saved == true,
        tileAvailable = hs?.tile?.available == true,
        tilePaused = hs?.tile?.paused == true,
        pcPrivacy = hs?.privacy == true,
        canRemember = hs?.canRemember == true,
    )
}

/**
 * 整个控制端的状态机：账号、信令连接、电脑与窗口列表、画面连接、输入、前后台切换。
 * 进程内只有一个，挂在 Application 上，屏幕旋转不受影响。只在主线程使用。
 *
 * 行为约定见 docs/04-android-client.md 的"生命周期与网络"一节，协议见 docs/03-protocol.md。
 */
class RemoteController(private val app: Application) {
    private val scope = MainScope()
    private val store = SettingsStore(app)
    private val api = AuthApi()

    /** 第一次用到时才加载 WebRTC 原生库；"低延迟显示"按那一刻的设置定，之后改了要重启 App 才生效 */
    val rtc: RtcEngine by lazy { RtcEngine(app, _state.value.settings.lowLatency) }

    private val _state = MutableStateFlow(AppState())
    val state: StateFlow<AppState> = _state.asStateFlow()

    /** 给用户看的短提示 */
    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 16)
    val messages: SharedFlow<String> = _messages.asSharedFlow()

    private val _stats = MutableStateFlow<StreamStats?>(null)
    val stats: StateFlow<StreamStats?> = _stats.asStateFlow()

    /** 这条画面连接最近一次出画面的用时（建连或恢复），统计浮层上显示 */
    private val _connectTimes = MutableStateFlow<ConnectTimes?>(null)
    val connectTimes: StateFlow<ConnectTimes?> = _connectTimes.asStateFlow()

    private val signaling = SignalingClient(object : SignalingClient.Listener {
        override fun onOpen() = sendAuth()
        override fun onMessage(msg: Incoming) = handle(msg)
        override fun onClosed() = onSocketClosed()
    })

    val input = InputSender { text -> peer?.sendInput(text) == true }

    private var loaded = false
    private var foreground = false
    private var wsUrl: String? = null
    private var httpBase: String? = null
    /** 登录令牌；为 null 表示没登录 */
    private var session: String? = null
    private var deviceId = ""
    private var authed = false
    private var iceServers: List<IceServerSpec> = emptyList()
    private var backoffMs = INITIAL_BACKOFF_MS
    private var retryJob: Job? = null
    private var refreshJob: Job? = null
    private var catalogJob: Job? = null
    private val updater by lazy { AppUpdater(app) }
    private var updateJob: Job? = null
    /** 下好的新安装包和它的 versionCode */
    private var downloadedApk: Pair<Int, java.io.File>? = null
    /** 上次自动检查 App 更新的时刻（SystemClock.elapsedRealtime），0 表示还没查过 */
    private var lastUpdateCheck = 0L
    /** 各台电脑推来的审批列表 */
    private val approvalsByHost = LinkedHashMap<String, List<Approval>>()
    private var approvalSeq = 0
    /** 推迟着的审批通知到点时再同步一次（docs/09 第 6 节"通知推迟 60 秒"） */
    private var approvalAlertJob: Job? = null
    /** 等推迟的审批通知时让手机别睡；带超时，不会一直拿着 */
    private val alertWakeLock: PowerManager.WakeLock? by lazy {
        app.getSystemService(PowerManager::class.java)
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RemoteClaude:approvalAlert")
            ?.apply { setReferenceCounted(false) }
    }
    private val loadedSignal = CompletableDeferred<Unit>()
    private var openJob: Job? = null
    private var openSeq = 0
    /** 发出去、还没收到回执的关闭窗口请求：req -> 窗口 */
    private val closeRequests = HashMap<String, WindowItem>()
    private var closeSeq = 0

    private var peer: PeerSession? = null
    /** 当前画面连接来自哪台电脑 */
    private var peerHost: String? = null
    private var videoTrack: VideoTrack? = null
    private var renderer: VideoSink? = null
    private var frameProbe: FirstFrameProbe? = null
    /** 想看的窗口：断线重连、回到前台、电脑重新上线后自动选回它；为 0 表示停在会话列表 */
    private var wantHwnd = 0L
    /** 仅绑定被控端已核验的聊天。手动点窗口时清除，不写入上次查看记录。 */
    private var wantCodexSession: String? = null
    /** 想看的显示器（协议文档 2.11），和 [wantHwnd] 一样用来自动选回；只记在内存里，冷启动不回到桌面 */
    private var wantScreen = 0
    /** 用户为这次看桌面同意过关掉防录屏：断线重连、回到前台时自动选回，不再问 */
    private var guardConfirmed = false
    /** 要了显示器列表、电脑回的却一直不带：被控端是旧版本 */
    private var desktopProbeJob: Job? = null
    /** 在后台时该要的窗口列表先没要（docs/11 第 4.2 节），回到前台时补上 */
    private var listDeferred = false
    private var reselectJob: Job? = null
    private var statsJob: Job? = null
    private val statsReader = StatsReader()
    /** 每 5 秒给电脑发一条画面统计（协议文档 4.12） */
    private val vstatsGate = VstatsGate()
    /** 这条画面连接上电脑的输入能力（input-caps，协议文档 4.11、4.12）；旧版被控端不发，全当成不能 */
    private var peerCaps = InputCaps()
    /** 记这次建连（或恢复画面）各阶段的时刻，出画面后发 vtiming（协议文档 4.12） */
    private val connectTimer = ConnectTimer()
    /** 出了画面、还没发给电脑的建连用时：电脑的 input-caps 可能比第一帧晚到，到了再发 */
    private var pendingTiming: ConnectTimes? = null
    /**
     * 切到后台时只暂停了画面，画面连接和信令连接都留着（协议文档 4.12）。回到前台发恢复；
     * 超过 [VideoPause.KEEP_MS] 没回来照旧断开。[stopStreaming] 时清掉
     */
    private var videoPaused = false
    private var pauseJob: Job? = null
    /** 发了恢复画面、在等电脑的回执或者新的一帧；等不到就整条重建 */
    private var resumeJob: Job? = null
    private val selectionWait = SelectionWait()
    /** 发那次自动 select 之前就在画面页（回到前台、断线重连），而不是冷启动停在列表页 */
    private var autoSelectFromRemote = false
    /** 收到过几份窗口列表；和 [autoSelectListSeq] 比，看自动 select 之后有没有来过新的列表 */
    private var windowsSeq = 0
    private var autoSelectListSeq = 0

    private var backgroundSince = 0L
    /** 正在显示系统的身份验证界面。这期间应用会短暂进入后台，不能因此断线或再次上锁 */
    var authenticating = false
    /** 正在系统的选图、选文件界面里。和身份验证一样不断线，但最多等 [PICK_GRACE_MS] */
    private var picking = false
    private var pickGuardJob: Job? = null
    /** 正在发的图片或文件，同一时间只发一个 */
    private var uploadJob: Job? = null
    /** 图片 id -> 等它的回执；回执的错误码，成功时是 [IMAGE_OK] */
    private val imageWaiters = HashMap<String, CompletableDeferred<String>>()
    /** 文件 id -> 等它的回执（协议文档 4.8） */
    private val fileWaiters = HashMap<String, CompletableDeferred<FileReply>>()
    /** 正在从电脑下载的文件（协议文档 4.10），和发图片、发文件同一时间只做一件 */
    private var downloadJob: Job? = null
    /** 刚下完、存在手机上的文件，画面下面那一条点"打开"时用 */
    private var savedDownload: PhoneDownload? = null
    /** "下载电脑上的文件"界面里最近一次列目录的 req：回来得晚的旧回执不显示 */
    private var fileListReq = ""
    /** 上次在"下载电脑上的文件"界面里看到的目录和那台电脑：再打开时直接回到那里 */
    private var downloadDir = ""
    private var downloadDirHost = ""
    private var downloadByTime = false
    /**
     * 文件连接（不连画面下载，协议文档 4.10，被控端 0.9.54 起）：停在会话列表、没有画面连接时下载文件用的另一条连接，
     * 没有视频，和 [peer] 互不相干。点了文件才建，下完（或者没成、取消了）就关。[fileLinkHost] 是它连着的电脑
     */
    private var fileLink: PeerSession? = null
    private var fileLinkHost: String? = null
    /** 正在建的文件连接：等电脑的 offer、等它连通后发来 file-caps。建好了、没建成、不要了都清掉 */
    private var fileLinkOpening: FileLinkOpening? = null
    /**
     * 电脑认文件连接（回过 file-link 的 ok，或者发来过带 link 的 offer）。这以后才发带 link 的 stop：
     * 旧版被控端不看 link，会把它当成关画面连接
     */
    private var fileLinkConfirmed = false

    /** 路径没能粘贴进电脑上的输入框时，放进手机上的输入框，用户接着写要说的话再点"发送" */
    private val _inputFill = MutableSharedFlow<String>(extraBufferCapacity = 4)
    val inputFill: SharedFlow<String> = _inputFill.asSharedFlow()
    /** 解锁请求 id -> 等它的回执，格式同 [imageWaiters] */
    private val unlockWaiters = HashMap<String, CompletableDeferred<String>>()
    /** 各台电脑经信令通道推来的状态（协议文档 2.9）；有记录说明那台电脑的被控端认不连画面的命令 */
    private val hostStates = HashMap<String, HostState>()
    /** 不连画面的解锁请求 req -> 等它的回执，格式同 [imageWaiters] */
    private val hostCmdWaiters = HashMap<String, CompletableDeferred<String>>()
    /** 要看回执内容的命令（新建环境的列目录、建文件夹）req -> 等它的回执；连接断了时给 null */
    private val hostCmdReplies = HashMap<String, CompletableDeferred<Incoming.HostCmdResult?>>()
    /** 新建环境界面里最近一次列目录的 req：回来得晚的旧回执不显示 */
    private var dirListReq = ""
    private var hostCmdSeq = 0
    private var unlockPromptSeq = 0
    /** 发出开机信号以后等电脑上线的计时（[Wake.WAIT_MS]） */
    private var wakeJob: Job? = null
    /** 正在开的电脑最晚等到什么时候（SystemClock.elapsedRealtime）：到点时和服务器断着就先不下结论，重连后收到电脑列表再按它判断 */
    private var wakeDeadline = 0L
    private var wakeSeq = 0
    /** 点了"添加开机器"、在等配对码 */
    private var wakerCodeAsked = false

    private val hostId: String? get() = _state.value.hostId

    init {
        scope.launch {
            val stored = store.load()
            // App 里不带服务器地址，只用手机上存的（登录成功时存下的那个，见 ServerAddress.restore）
            val server = stored.server
            val parsed = ServerAddress.restore(server, BuildConfig.ALLOW_CLEARTEXT)
            wsUrl = parsed?.url
            httpBase = parsed?.httpBase
            session = stored.session
            deviceId = stored.deviceId
            wantHwnd = stored.lastHwnd
            loaded = true
            val canLock = deviceCanLock()
            val loggedIn = session != null && wsUrl != null
            update {
                it.copy(
                    screen = if (loggedIn) Screen.Sessions else Screen.Auth,
                    serverInput = server,
                    // 登录过、却没存下能用的服务器地址：说明一下为什么又回到了登录页
                    authError = if (session != null && wsUrl == null) "请填写服务器地址后重新登录" else null,
                    email = stored.email,
                    hostId = stored.lastHost.ifEmpty { null },
                    settings = stored.settings,
                    collapsedGroups = stored.collapsedGroups,
                    canLock = canLock,
                    locked = loggedIn && canLock && stored.settings.appLock,
                )
            }
            loadedSignal.complete(Unit)
            syncBackgroundService()
            connectIfLoggedIn()
        }
    }

    // ------------------------------------------------------------------ 前后台与网络

    /** 后台也保持和服务器的连接：登录了、设置里开着"后台接收审批"（docs/09 第 6 节） */
    private val keepAlive: Boolean get() = session != null && _state.value.settings.backgroundApprovals

    private val wantConnection: Boolean get() = foreground || keepAlive

    suspend fun awaitLoaded() = loadedSignal.await()

    /** 按设置开关后台接收审批的前台服务；从后台启动不了时（安卓 12 起）等下次 App 打开再启动 */
    fun syncBackgroundService() {
        if (!loaded) return
        if (keepAlive) ApprovalService.start(app) else ApprovalService.stop(app)
    }

    fun onForeground() {
        foreground = true
        pickGuardJob?.cancel()
        if (!loaded) return
        val canLock = deviceCanLock()
        val s = _state.value
        val relock = !authenticating && !picking && s.settings.appLock && canLock && session != null &&
            backgroundSince > 0 && SystemClock.elapsedRealtime() - backgroundSince > LOCK_AFTER_MS
        update { it.copy(canLock = canLock, locked = it.locked || relock) }
        syncBackgroundService()
        if (videoPaused) {
            // 切到后台时只暂停了画面（协议文档 4.12）：发恢复，不用重新协商。上了锁就先停着，解锁后再恢复（onUnlocked）
            if (!_state.value.locked) resumeVideo()
            val deferred = listDeferred
            listDeferred = false
            if (deferred && authed && _state.value.hostOnline) refreshListWhenForeground()
            publishApprovals()
            return
        }
        connectIfLoggedIn()
        // 开着后台接收审批时信令连接没断、只断了画面，connectIfLoggedIn 什么都不做：直接选回刚才看的窗口（不等列表），
        // 同时要一次窗口列表。在后台时重连过、电脑上线过，当时没要的列表也在这里补上（没连上、电脑不在线的，等连上、上线时自己会要）
        val deferred = listDeferred
        listDeferred = false
        if (authed && _state.value.hostOnline) {
            autoSelectIfReady()
            if (deferred) refreshListWhenForeground() else if (peer == null && (wantHwnd != 0L || wantScreen != 0)) requestList()
        }
        publishApprovals()
    }

    /**
     * 切到后台就停止看画面；开着"后台接收审批"时保持和服务器的连接，否则也断开，回来再重连。
     * 不发"结束控制"（release）：切出去回个消息不该关虚拟屏（0.9.32 的被控端开着隐私屏时还会锁屏），电脑 3 分钟没人操作自己会结束（docs/11 第 4.2 节）
     */
    fun onBackground() {
        foreground = false
        backgroundSince = SystemClock.elapsedRealtime()
        // 同意关防录屏只算这一次看桌面：切到后台再回来，电脑上的防录屏多半已经自动打开了，要关得再问一次（用户要求的二次确认）。
        // 前台时断线重连照旧不问
        guardConfirmed = false
        if (authenticating) return
        if (picking || fileUploading || downloading) {
            // 选图、选文件时画面连接留着，选完马上能发；正在发文件、下载文件时也留着，等它传完。
            // 都有时限：用户可能从选择界面直接回了桌面，不能一直连着
            pickGuardJob = scope.launch {
                val start = SystemClock.elapsedRealtime()
                while (!foreground) {
                    val elapsed = SystemClock.elapsedRealtime() - start
                    if (fileUploading || downloading) {
                        if (elapsed > UPLOAD_GRACE_MS) break
                    } else if (!picking || elapsed > PICK_GRACE_MS) {
                        break
                    }
                    delay(1000)
                }
                if (foreground) return@launch
                picking = false
                stopStreaming(sendStop = true)
                closeFileLink(sendStop = true)
                if (!keepAlive) disconnect()
            }
            return
        }
        // 看着会话窗口、电脑能暂停画面：只暂停，连接留一会儿，回来直接恢复（协议文档 4.12）。条件不满足时照旧马上停
        if (pauseVideo()) {
            publishApprovals()
            return
        }
        stopStreaming(sendStop = true)
        if (!keepAlive) disconnect()
        publishApprovals()
    }

    /**
     * 切到后台时暂停画面（协议文档 4.12）：条件见 [VideoPause.canPause]。发出了 video off 返回 true，
     * 这时画面连接、信令连接都留着，[VideoPause.KEEP_MS] 后还没回前台再照旧断开。
     * 已经暂停着（回到前台时上了锁、没解锁又切走）返回 true，照旧等原来的时限；正在恢复时再暂停一次、重新计时
     */
    private fun pauseVideo(): Boolean {
        val p = peer ?: return false
        if (videoPaused) {
            if (resumeJob?.isActive != true) return pauseJob?.isActive == true
            resumeJob?.cancel()
            resumeJob = null
            connectTimer.cancel()
            if (!p.sendInput(InputEvents.video(false))) return false
            startPauseTimer()
            return true
        }
        val cur = _state.value.current
        val ok = VideoPause.canPause(
            watchingWindow = cur != null && !cur.isScreen && wantScreen == 0,
            hostCanPause = peerCaps.pause,
            peerConnected = p.connectionState == PeerConnection.PeerConnectionState.CONNECTED,
            inputOpen = p.inputOpen,
            signalingUp = authed,
        )
        if (!ok || !p.sendInput(InputEvents.video(false))) return false
        Log.i(TAG, "切到后台，暂停画面，连接留 ${VideoPause.KEEP_MS / 1000} 秒")
        videoPaused = true
        input.reset()
        reselectJob?.cancel()
        vstatsGate.reset()
        startPauseTimer()
        return true
    }

    private fun startPauseTimer() {
        pauseJob?.cancel()
        pauseJob = scope.launch {
            delay(VideoPause.KEEP_MS)
            pauseJob = null
            if (!videoPaused) return@launch
            Log.i(TAG, "画面暂停超过 ${VideoPause.KEEP_MS / 1000} 秒，断开")
            dropPausedVideo(sendStop = true)
        }
    }

    /**
     * 不留暂停着的画面了（超过时限、画面连接断了、切了网络）：照切到后台的老办法关掉画面，
     * 在后台、没开后台接收审批时连信令一起断开。回到前台、解锁后按"没有画面连接"重新选回
     */
    private fun dropPausedVideo(sendStop: Boolean) {
        stopStreaming(sendStop = sendStop)
        if (!foreground && !keepAlive) disconnect()
        publishApprovals()
    }

    /**
     * 回到前台（或解锁后）恢复暂停着的画面：连接还通就发 video on，[VideoPause.RESUME_WAIT_MS] 内等到回执或新的一帧算成功；
     * 等不到、或者连接已经不通，马上整条重建
     */
    private fun resumeVideo() {
        if (!videoPaused || resumeJob?.isActive == true) return
        pauseJob?.cancel()
        pauseJob = null
        val p = peer
        val ok = p != null && VideoPause.canResume(
            peerConnected = p.connectionState == PeerConnection.PeerConnectionState.CONNECTED,
            inputOpen = p.inputOpen,
            signalingUp = authed,
        )
        if (!ok || !p!!.sendInput(InputEvents.video(true))) {
            Log.i(TAG, "回到前台时画面连接已经不通，重建")
            rebuildVideo()
            return
        }
        connectTimer.start(ConnectWhy.Resume, SystemClock.elapsedRealtime())
        vstatsGate.reset()
        frameProbe?.rearm()
        resumeJob = scope.launch {
            delay(VideoPause.RESUME_WAIT_MS)
            resumeJob = null
            if (!videoPaused || peer !== p) return@launch
            Log.i(TAG, "恢复画面 ${VideoPause.RESUME_WAIT_MS} 毫秒没等到回执，重建")
            rebuildVideo()
        }
    }

    /** 恢复成功（电脑回了 video on，或者恢复后来了新的一帧） */
    private fun onVideoResumed() {
        if (!videoPaused || resumeJob?.isActive != true) return
        resumeJob?.cancel()
        resumeJob = null
        videoPaused = false
        Log.i(TAG, "画面已恢复")
    }

    /** 恢复不了暂停着的画面：关掉旧连接，马上重新选回刚才的窗口（不等窗口列表），同时要一次列表 */
    private fun rebuildVideo() {
        stopStreaming(sendStop = true)
        if (authed && _state.value.hostOnline) {
            autoSelectIfReady()
            requestList()
        } else {
            connectIfLoggedIn()
        }
    }

    /** Wi-Fi 与移动网络之间切换后，旧连接多半已经不通，立即重连而不是等心跳超时 */
    fun onNetworkChanged() {
        // 暂停着的画面连接多半也不通了：照切到后台的老办法关掉（不发 stop，同下面）
        if (videoPaused) dropPausedVideo(sendStop = false)
        if (!wantConnection || session == null || (_state.value.locked && !keepAlive)) return
        Log.i(TAG, "网络已切换，立即重连")
        backoffMs = INITIAL_BACKOFF_MS
        stopStreaming(sendStop = false)
        closeFileLink(sendStop = false)
        openSocket()
    }

    fun deviceCanLock(): Boolean =
        BiometricManager.from(app).canAuthenticate(BIOMETRIC_WEAK or DEVICE_CREDENTIAL) == BiometricManager.BIOMETRIC_SUCCESS

    fun onUnlocked() {
        authenticating = false
        update { it.copy(locked = false) }
        // 回到前台时上了锁、画面暂停着：解锁了再恢复（恢复不了就重建）。还在后台（系统的验证界面）时等 onForeground
        if (videoPaused) {
            if (foreground) resumeVideo()
            return
        }
        connectIfLoggedIn()
        // 信令连接一直连着（后台接收审批）：解锁后直接选回刚才看的窗口，不等列表
        if (authed && _state.value.hostOnline) autoSelectIfReady()
    }

    // ------------------------------------------------------------------ 账号：登录、注册、找回密码

    fun setAuthMode(mode: AuthMode) {
        update { it.copy(authMode = mode, authError = null, authInfo = null) }
    }

    /** 检查服务器地址，返回账号接口的根地址；不合法时在账号页显示原因 */
    private fun resolveServer(serverInput: String): ServerAddress.Result.Ok? =
        when (val r = ServerAddress.parse(serverInput.trim(), BuildConfig.ALLOW_CLEARTEXT)) {
            is ServerAddress.Result.Ok -> r
            is ServerAddress.Result.Invalid -> {
                update { it.copy(authError = r.reason, authInfo = null) }
                null
            }
        }

    private val device: AuthApi.DeviceInfo
        get() = AuthApi.DeviceInfo(deviceId, deviceName())

    fun login(serverInput: String, email: String, password: String) {
        val server = resolveServer(serverInput) ?: return
        if (email.isBlank() || password.isEmpty()) {
            update { it.copy(authError = "请填写邮箱和密码") }
            return
        }
        runAuth {
            when (val r = api.login(server.httpBase, email.trim(), password, device)) {
                is ApiResult.Ok -> signedIn(serverInput.trim(), server, r.value.token, r.value.email)
                is ApiResult.Err -> update { it.copy(authError = r.message) }
            }
        }
    }

    fun register(serverInput: String, email: String, code: String, password: String) {
        val server = resolveServer(serverInput) ?: return
        if (!checkCodeForm(email, code, password)) return
        runAuth {
            when (val r = api.register(server.httpBase, email.trim(), code.trim(), password, device)) {
                is ApiResult.Ok -> signedIn(serverInput.trim(), server, r.value.token, r.value.email)
                is ApiResult.Err -> update { it.copy(authError = r.message) }
            }
        }
    }

    fun resetPassword(serverInput: String, email: String, code: String, password: String) {
        val server = resolveServer(serverInput) ?: return
        if (!checkCodeForm(email, code, password)) return
        runAuth {
            when (val r = api.resetPassword(server.httpBase, email.trim(), code.trim(), password)) {
                is ApiResult.Ok -> update {
                    it.copy(authMode = AuthMode.Login, authError = null, authInfo = "密码已重置，请用新密码登录")
                }
                is ApiResult.Err -> update { it.copy(authError = r.message) }
            }
        }
    }

    fun sendCode(serverInput: String, email: String) {
        val server = resolveServer(serverInput) ?: return
        if (email.isBlank()) {
            update { it.copy(authError = "请先填写邮箱") }
            return
        }
        val forgot = _state.value.authMode == AuthMode.Forgot
        update { it.copy(codeSending = true, authError = null, authInfo = null) }
        scope.launch {
            val r = api.sendCode(server.httpBase, email.trim(), if (forgot) "reset" else "register")
            val now = SystemClock.elapsedRealtime()
            update {
                when (r) {
                    is ApiResult.Ok -> it.copy(
                        codeSending = false,
                        codeCooldownUntil = now + r.value * 1000L,
                        authInfo = if (forgot) "如果这个邮箱注册过，验证码已经发出，请查收" else "验证码已发出，请查收邮件（也看看垃圾邮件）",
                    )
                    is ApiResult.Err -> it.copy(
                        codeSending = false,
                        codeCooldownUntil = r.retryAfter?.let { s -> now + s * 1000L } ?: it.codeCooldownUntil,
                        authError = r.message,
                    )
                }
            }
        }
    }

    private fun checkCodeForm(email: String, code: String, password: String): Boolean {
        val error = when {
            email.isBlank() -> "请填写邮箱"
            !Regex("^\\d{6}$").matches(code.trim()) -> "请填写邮件里的 6 位验证码"
            password.length < 8 -> "密码至少 8 位"
            else -> null
        }
        if (error != null) update { it.copy(authError = error, authInfo = null) }
        return error == null
    }

    private fun runAuth(block: suspend () -> Unit) {
        if (_state.value.authBusy) return
        update { it.copy(authBusy = true, authError = null, authInfo = null) }
        scope.launch {
            try {
                block()
            } finally {
                update { it.copy(authBusy = false) }
            }
        }
    }

    private fun signedIn(serverInput: String, server: ServerAddress.Result.Ok, token: String, email: String) {
        wsUrl = server.url
        httpBase = server.httpBase
        session = token
        backoffMs = INITIAL_BACKOFF_MS
        scope.launch {
            store.saveServer(serverInput)
            store.saveSession(token)
            store.saveEmail(email)
        }
        update {
            it.copy(
                screen = Screen.Sessions,
                serverInput = serverInput,
                email = email,
                authError = null,
                authInfo = null,
                hosts = emptyList(),
                windows = emptyList(),
                windowsLoaded = false,
            )
        }
        openSocket()
        syncBackgroundService()
    }

    fun logout() {
        // 断开前先 stop 关画面，再告诉正在控制的电脑不控制了（换服务器也走这里）；连接是正常关闭，排在前面的消息会先发出去
        stopStreaming(sendStop = true)
        closeFileLink(sendStop = true)
        releaseHost()
        disconnect()
        ApprovalService.stop(app)
        approvalsByHost.clear()
        syncApprovalNotifications(emptyList())
        val token = session
        val base = httpBase
        session = null
        wantHwnd = 0L
        wantCodexSession = null
        wantScreen = 0
        guardConfirmed = false
        // 开机器、正在开的电脑都是这个账号的（AppState 下面整个换掉）
        wakeJob?.cancel()
        wakerCodeAsked = false
        scope.launch {
            store.saveSession(null)
            store.saveLastView("", 0L)
            if (token != null && base != null) api.logout(base, token)
        }
        update {
            AppState(
                screen = Screen.Auth,
                serverInput = it.serverInput,
                email = it.email,
                settings = it.settings,
                collapsedGroups = it.collapsedGroups,
                canLock = it.canLock,
            )
        }
    }

    /**
     * 设置里更换服务器：先退出旧服务器上的登录（通知旧服务器作废令牌），再记下新地址，回到登录页用新服务器上的账号登录，
     * 登录后连新服务器。地址和现在的一样时什么都不做。返回不合法的原因，换好了（或没变）返回 null
     */
    fun changeServer(serverInput: String): String? {
        val input = serverInput.trim()
        val server = when (val r = ServerAddress.parse(input, BuildConfig.ALLOW_CLEARTEXT)) {
            is ServerAddress.Result.Ok -> r
            is ServerAddress.Result.Invalid -> return r.reason
        }
        if (server.url == wsUrl) return null
        logout()
        wsUrl = server.url
        httpBase = server.httpBase
        scope.launch { store.saveServer(input) }
        update { it.copy(serverInput = input, authError = null, authInfo = "已换到 $input，请用这个服务器上的账号登录") }
        return null
    }

    /** 令牌被服务器拒绝（在别处退出、重置了密码、过期）：清掉登录状态，回到登录页 */
    private fun signedOutByServer(message: String) {
        forgetHostStates()
        stopStreaming(sendStop = false)
        closeFileLink(sendStop = false)
        session = null
        wantCodexSession = null
        wakeJob?.cancel()
        wakerCodeAsked = false
        ApprovalService.stop(app)
        approvalsByHost.clear()
        syncApprovalNotifications(emptyList())
        scope.launch { store.saveSession(null) }
        update {
            AppState(
                screen = Screen.Auth,
                serverInput = it.serverInput,
                email = it.email,
                settings = it.settings,
                collapsedGroups = it.collapsedGroups,
                canLock = it.canLock,
                authError = message,
            )
        }
    }

    private fun deviceName(): String {
        val model = Build.MODEL.orEmpty()
        val maker = Build.MANUFACTURER.orEmpty()
        val name = if (model.startsWith(maker, ignoreCase = true)) model else "$maker $model"
        return name.trim().ifEmpty { "安卓手机" }.take(64)
    }

    // ------------------------------------------------------------------ 信令连接

    private fun connectIfLoggedIn() {
        // App 锁着时界面上看不到东西，但后台接收审批要照常连着（审批面板在解锁后才显示）
        if (!wantConnection || (_state.value.locked && !keepAlive)) return
        if (session != null && wsUrl != null && !signaling.isActive) openSocket()
    }

    private fun openSocket() {
        val url = wsUrl ?: return
        retryJob?.cancel()
        authed = false
        update { it.copy(link = Link.Connecting) }
        signaling.connect(url)
    }

    private fun disconnect() {
        retryJob?.cancel()
        refreshJob?.cancel()
        // 信令一断，电脑那边就把这个控制端的连接都关了：文件连接这边也关掉，正在下的文件就下不完了
        closeFileLink(sendStop = false)
        signaling.close()
        authed = false
        forgetHostStates()
        update { it.copy(link = Link.Offline, refreshing = false).withHostState(null) }
    }

    /** 和服务器的连接断了：电脑的状态不再可信（重连后电脑会重新推），等着的解锁回执也等不到了 */
    private fun forgetHostStates() {
        hostStates.clear()
        hostCmdWaiters.values.forEach { it.complete("closed") }
        hostCmdReplies.values.forEach { it.complete(null) }
        hostCmdReplies.clear()
        // 开机指令的回执会回到旧连接上，不会再来了；已经发出去的照样等电脑上线（同网页端）。配对码也回不来了
        if (_state.value.waking?.sent == false) clearWaking()
        wakerCodeAsked = false
    }

    private fun sendAuth() {
        val s = session
        if (s == null) signaling.close() else signaling.send(Protocol.auth(s))
    }

    private fun onSocketClosed() {
        authed = false
        forgetHostStates()
        // 服务器会通知电脑这个控制端已离开，电脑随即关掉对应的画面连接，这边也一起清理（暂停着的画面也一样）
        stopStreaming(sendStop = false)
        closeFileLink(sendStop = false)
        if (_state.value.opening != null) {
            cancelOpening()
            toast("和服务器的连接断开了，不知道会话打开了没有，重连后看看")
        }
        // 重连后会重新拉窗口列表，关没关掉看列表就知道
        forgetCloseRequests()
        // 断了线，等着的会话列表回不来了：不等了，免得重连后要不了新的（同一时刻只发一个 listSessions）
        catalogJob?.cancel()
        val retry = wantConnection && session != null
        update { it.copy(link = if (retry) Link.Connecting else Link.Offline, refreshing = false, catalogRefreshing = false) }
        if (retry) scheduleReconnect()
    }

    private fun scheduleReconnect() {
        retryJob?.cancel()
        val wait = backoffMs
        backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
        retryJob = scope.launch {
            delay(wait)
            if (wantConnection && session != null) openSocket()
        }
    }

    private fun handle(msg: Incoming) {
        // 电脑回了窗口列表，却一直没推过状态：是不认 host-cmd 的旧版被控端（协议文档 2.9）
        if (msg is Incoming.Windows && msg.host == hostId && msg.host !in hostStates && !_state.value.hostTooOld) {
            update { it.copy(hostTooOld = true) }
        }
        when (msg) {
            is Incoming.AuthOk -> onAuthOk(msg)
            is Incoming.AuthFail -> onAuthFail(msg.reason)
            is Incoming.Hosts -> onHosts(msg.hosts)
            is Incoming.Wakers -> update { it.copy(wakers = msg.wakers) }
            is Incoming.WakerCode -> onWakerCode(msg)
            // 不管是不是当前所选的电脑：正在开的可能是别的那台
            is Incoming.WakeResult -> onWakeResult(msg)
            is Incoming.Windows -> if (msg.host == hostId) onWindows(msg)
            // 带 link 的是文件连接的（不连画面下载，协议文档 4.10），和画面连接各走各的；不认识的 link 不理
            is Incoming.Offer -> when (msg.link) {
                null -> if (msg.host == hostId) onOffer(msg)
                Protocol.LINK_FILE -> onFileLinkOffer(msg)
                else -> Unit
            }
            is Incoming.Ice -> when (msg.link) {
                null -> if (msg.host == peerHost) peer?.addRemoteIce(msg.candidate)
                Protocol.LINK_FILE -> if (msg.host == fileLinkHost) fileLink?.addRemoteIce(msg.candidate)
                else -> Unit
            }
            is Incoming.Selected -> if (msg.host == hostId) {
                if (msg.previousHwnd != null) {
                    val state = _state.value
                    if (peer == null || peerHost != msg.host || state.opening != null || state.current?.codex != true ||
                        !msg.followsCodex(state.current.hwnd, wantHwnd, wantCodexSession)) return
                    // 电脑已经完成换轨，记住新目标供重连使用，不再反向发一次 select。
                    wantHwnd = msg.hwnd
                    wantCodexSession = msg.codexSession
                    scope.launch { store.saveLastView(msg.host, msg.hwnd) }
                }
                update { it.copy(current = CurrentWindow(msg.hwnd, msg.title, msg.screen, msg.codex)) }
            }
            is Incoming.WindowClosed -> if (msg.host == hostId) {
                toast(if (_state.value.current?.isScreen == true) "这块屏幕没有了（显示器拔掉或关了）" else "该窗口已关闭")
                leaveRemoteInternal()
            }
            is Incoming.Sessions -> if (msg.host == hostId) onSessions(msg)
            is Incoming.SessionOpened -> if (msg.host == hostId) onSessionOpened(msg)
            is Incoming.SessionFailed -> if (msg.host == hostId) onSessionFailed(msg)
            is Incoming.CloseWindowResult -> if (msg.host == hostId) onCloseResult(msg)
            is Incoming.HostUpdate -> if (msg.host == hostId) update { it.copy(hostUpdate = msg.state) }
            is Incoming.Approvals -> {
                approvalsByHost[msg.host] = msg.list
                publishApprovals()
            }
            is Incoming.ApprovalResult -> onApprovalResult(msg)
            is Incoming.HostStatePush -> {
                hostStates[msg.host] = msg.state
                if (msg.host == hostId) update { it.withHostState(msg.state) }
                closeUnlockPromptIfUnlocked(msg.host, msg.state.lock.locked)
            }
            is Incoming.HostCmdResult -> if (msg.host == hostId) {
                hostCmdWaiters[msg.req]?.complete(if (msg.ok) HostCommands.OK else msg.code)
                hostCmdReplies.remove(msg.req)?.complete(msg)
                if (msg.op == "new-env") onNewEnvResult(msg)
            }
            is Incoming.Error -> if (msg.host == hostId) {
                if (msg.code == "capture-failed" || msg.code == "host-offline") {
                    val autoPending = selectionWait.autoWindowPending(SystemClock.elapsedRealtime())
                    selectionWait.clear()
                    // App 自己选回的窗口采集不了：多半是窗口已经关了（被控端对不存在的窗口也回 capture-failed）
                    if (autoPending && msg.code == "capture-failed" && msg.screen == 0 && peer == null) {
                        onAutoSelectFailed()
                        return
                    }
                }
                when (msg.code) {
                    // 防录屏盖着要看的屏（列表里没标、或者刚打开的）：先问用户，不提示错误
                    "guard-on" -> onGuardOn(msg.screen)
                    else -> toast(errorText(msg.code))
                }
                when (msg.code) {
                    "capture-failed", "codex-changed" -> leaveRemoteInternal()
                    "host-offline" -> {
                        cancelOpening()
                        stopStreaming(sendStop = false)
                        closeFileLink(sendStop = false)
                    }
                    "desktop-off" -> {
                        update { it.copy(desktopPhase = DesktopPhase.Off, screens = emptyList()) }
                        leaveRemoteInternal()
                    }
                    // 没关掉防录屏：还没有画面就回列表；已经在看别的屏，画面照旧
                    "guard-failed" -> if (peer == null) leaveRemoteInternal()
                }
            }
        }
    }

    private fun onAuthOk(msg: Incoming.AuthOk) {
        authed = true
        backoffMs = INITIAL_BACKOFF_MS
        iceServers = msg.iceServers
        if (msg.email.isNotEmpty() && msg.email != _state.value.email) scope.launch { store.saveEmail(msg.email) }
        update {
            it.copy(
                link = Link.Online,
                hosts = msg.hosts,
                email = msg.email.ifEmpty { it.email },
                agentGroup = msg.agentGroup,
                wakers = msg.wakers,
            )
        }
        // 断线、退到后台期间正在开的电脑可能已经上线了
        checkWaking()
        chooseHost()
        closeUnlockPromptIfOffline()
        // 记着上次看的会话窗口：鉴权一过就选回去，和要列表同时发，不等列表回来（docs/05 的 2.71）
        autoSelectIfReady()
        refreshListWhenForeground()
        val now = SystemClock.elapsedRealtime()
        if (lastUpdateCheck == 0L || now - lastUpdateCheck > UPDATE_CHECK_EVERY_MS) checkAppUpdate(manual = false)
    }

    private fun onAuthFail(reason: String) {
        signaling.close() // 服务器随后会断开，这里先关掉，免得触发普通的断线重连
        authed = false
        when (reason) {
            "locked" -> {
                toast("连接失败次数太多，稍后自动重试")
                update { it.copy(link = Link.Connecting) }
                backoffMs = 60_000L
                scheduleReconnect()
            }
            "bad-proto" -> signedOutByServer("App 版本太旧，和服务器不兼容，请更新")
            "revoked" -> signedOutByServer("账号已在别处退出登录或修改了密码，请重新登录")
            else -> signedOutByServer("登录已过期，请重新登录")
        }
    }

    private fun onHosts(hosts: List<HostInfo>) {
        val wasOnline = _state.value.hostOnline
        update { it.copy(hosts = hosts) }
        checkWaking()
        // 下线了的电脑，它的审批也结束了
        val onlineIds = hosts.filter { it.online }.map { it.id }.toSet()
        if (approvalsByHost.keys.retainAll(onlineIds)) publishApprovals()
        hostStates.keys.retainAll(onlineIds)
        if (hostId != null && hosts.none { it.id == hostId }) setHost(null)
        chooseHost()
        closeUnlockPromptIfOffline()
        val online = _state.value.hostOnline
        if (wasOnline && !online) {
            // 旧被控端已离线，等不到这次打开的回执。重新上线后允许立即恢复画面。
            cancelOpening()
            stopStreaming(sendStop = false)
            closeFileLink(sendStop = false)
        }
        // 电脑下线了：它的锁屏、平铺状态不知道了，等它上线后重新推
        if (!online) update { it.withHostState(null) }
        // 电脑重新上线：直接选回刚才看的窗口，不等列表
        if (online && !wasOnline) autoSelectIfReady()
        if (online && (!wasOnline || _state.value.windows.isEmpty())) refreshListWhenForeground()
    }

    /**
     * 要一次窗口列表（"已打开""全部会话"页签开着时连同会话列表）。在后台（开着后台接收审批）时先不要：被控端会当成手机在控制
     * 这台电脑，防息屏、开虚拟屏（docs/11 第 4.2 节）；记下来，回到前台时补上（[onForeground]）
     */
    private fun refreshListWhenForeground() {
        if (!foreground) {
            listDeferred = true
            return
        }
        requestList()
        refreshCatalogForList()
    }

    /**
     * 刚要了窗口列表：开着 Claude Code 或 Codex 页签时，会话列表也跟着要一次（"已打开"每行第二行的环境名、时间
     * 用它来对，要跟着窗口列表一起更新；"电脑桌面"不要）。在后台不发，记下来回到前台时连窗口列表一起补
     */
    private fun refreshCatalogForList() {
        if (!_state.value.mainTab.wantsCatalog) return
        if (!foreground) {
            listDeferred = true
            return
        }
        refreshCatalog()
    }

    /** "已打开"页签的刷新（进入列表页、下拉、右上角刷新）：窗口列表连同会话列表 */
    fun refreshOpenList() {
        requestList()
        refreshCatalogForList()
    }

    /** 解锁框是为下线了的电脑开的：关掉（密码没发出去） */
    private fun closeUnlockPromptIfOffline() {
        val prompt = _state.value.unlockPrompt ?: return
        if (_state.value.hosts.any { it.id == prompt.host && it.online }) return
        update { it.copy(unlockPrompt = null) }
        toast(HostCommands.promptOfflineText(prompt.name))
    }

    /** [host] 推来了新的锁屏状态：解锁框是为它开的、它却已经解开了（比如电脑前有人输了密码），关掉 */
    private fun closeUnlockPromptIfUnlocked(host: String?, locked: Boolean) {
        val prompt = _state.value.unlockPrompt ?: return
        if (locked || host == null || prompt.host != host) return
        update { it.copy(unlockPrompt = null) }
        toast(HostCommands.promptUnlockedText(prompt.name))
    }

    /** 选电脑：记住的那台还在就用它；否则只有一台（在线）时自动选上 */
    private fun chooseHost() {
        val hosts = _state.value.hosts
        if (hostId != null && hosts.any { it.id == hostId }) return
        val online = hosts.filter { it.online }
        val pick = when {
            online.size == 1 -> online[0]
            hosts.size == 1 -> hosts[0]
            else -> null
        }
        setHost(pick?.id)
    }

    /** 用户在会话列表上方点选另一台电脑 */
    fun selectHost(id: String) {
        if (id == hostId) return
        setHost(id)
        requestList()
        refreshCatalogForList()
    }

    /**
     * 告诉当前这台电脑不控制了：换到别的电脑、退出登录时发，被控端马上关虚拟屏（0.9.32 还会把开着的隐私屏先锁屏再撤，0.9.33 起隐私屏一直盖着，docs/11 第 4.2、4.4 节）。
     * 只发给在线、推过状态（认 host-cmd）的电脑；App 退到后台时不发，见 [onBackground]
     */
    private fun releaseHost() {
        val host = hostId ?: return
        if (authed && host in hostStates && _state.value.hostOnline) signaling.send(Protocol.hostCmd(host, "release"))
    }

    private fun setHost(id: String?) {
        if (id == hostId) return
        // 换到别的电脑：先 stop 关画面，再告诉原来那台不控制了（和网页、鸿蒙端一样的顺序）。原来那台下线、被删掉了就不发
        stopStreaming(sendStop = true)
        // 正从原来那台下载的文件也不下了（那边收到下面的 release 也会关掉文件连接）
        closeFileLink(sendStop = true)
        releaseHost()
        // 解锁框是为原来那台开的：关掉，连同输了一半的密码（提交时还会再核对一次）
        if (_state.value.unlockPrompt.let { it != null && it.host != id }) {
            update { it.copy(unlockPrompt = null) }
            toast(HostCommands.PROMPT_CLOSED_TEXT)
        }
        // "新建环境""下载电脑上的文件"界面浏览的是原来那台的文件夹
        if (_state.value.newEnv.let { it != null && it.host != id }) closeNewEnv()
        if (_state.value.downloadBrowse.let { it != null && it.host != id }) closeDownloads()
        wantHwnd = 0L
        wantCodexSession = null
        wantScreen = 0
        guardConfirmed = false
        connectTimer.cancel()
        desktopProbeJob?.cancel()
        // 还在等原来那台的会话列表：不等了。否则新电脑的会话列表要不了（同一时刻只发一个），
        // 等它超时还会把新电脑记成"没有回应"
        catalogJob?.cancel()
        scope.launch { store.saveLastView(id.orEmpty(), 0L) }
        if (_state.value.opening != null) cancelOpening()
        forgetCloseRequests()
        update {
            it.copy(
                hostId = id,
                windows = emptyList(),
                windowsLoaded = false,
                codexTab = null,
                current = null,
                catalog = emptyList(),
                catalogPhase = CatalogPhase.None,
                catalogRefreshing = false,
                hostUpdate = null,
                screens = emptyList(),
                desktopPhase = DesktopPhase.None,
                guardPrompt = null,
            ).withHostState(id?.let { h -> hostStates[h] })
        }
    }

    fun refreshWindows() = requestList()

    /** 这次要不要连显示器列表一起要：开着"电脑桌面"页签、正在看或想看某块屏时要 */
    private fun wantsScreens(): Boolean =
        _state.value.mainTab == MainTab.Desktop || wantScreen != 0 || _state.value.current?.isScreen == true

    private fun requestList() {
        val host = hostId
        if (!authed || host == null || !_state.value.hostOnline) return
        signaling.send(Protocol.list(host, screens = wantsScreens()))
        update { it.copy(refreshing = true) }
        refreshJob?.cancel()
        refreshJob = scope.launch {
            delay(REFRESH_TIMEOUT_MS)
            update { it.copy(refreshing = false) }
        }
    }

    /**
     * 电脑发来窗口列表。被控端 0.9.7 起分两次回（协议文档 2.4）：先是不带缩略图的一份（[thumbs] 为
     * [Protocol.THUMBS_PENDING]），几十毫秒就到，这时标题、个数就对了、刷新的转圈也停，图先沿用手上的；
     * 电脑截完图再来一份带图的（[Protocol.THUMBS_DONE]）。旧版被控端只回一份带图的，[thumbs] 为 null
     */
    private fun onWindows(msg: Incoming.Windows) {
        val list = msg.list
        val thumbs = msg.thumbs
        scope.launch {
            val pending = thumbs == Protocol.THUMBS_PENDING
            val items = if (pending) {
                // 这一段不挂起，保证比随后那份带图的先生效
                val old = _state.value.windows.associate { it.hwnd to it.thumb }
                list.map { it.toItem(old[it.hwnd], loading = true) }
            } else {
                withContext(Dispatchers.Default) {
                    list.map { it.toItem(decodeThumb(it.thumb)) }
                }
            }
            // 显示器列表（协议文档 2.11）：要了才有，缩略图和窗口的一样后补
            val screenItems = if (msg.desktop == null) {
                null
            } else if (pending) {
                val old = _state.value.screens.associate { it.screen to it.thumb }
                msg.screens.map { it.toItem(if (it.guarded) null else old[it.screen], loading = !it.guarded) }
            } else {
                withContext(Dispatchers.Default) { msg.screens.map { it.toItem(decodeThumb(it.thumb), loading = false) } }
            }
            // 解码缩略图时可能已经换了电脑，原来的窗口不能覆盖新列表或选中新电脑的页签。
            if (msg.host != hostId) return@launch
            refreshJob?.cancel()
            windowsSeq++
            update { state ->
                val selected = state.codexTab ?: items.firstOrNull { it.hwnd == state.current?.hwnd }?.isCodex
                    ?: items.firstOrNull()?.isCodex
                state.copy(windows = items, windowsLoaded = true, refreshing = false, codexTab = selected)
            }
            if (screenItems != null) {
                desktopProbeJob?.cancel()
                val phase = if (msg.desktop == "off") DesktopPhase.Off else DesktopPhase.On
                update { it.copy(screens = screenItems, desktopPhase = phase) }
            } else if (!pending && wantsScreens() && _state.value.desktopPhase == DesktopPhase.None) {
                // 要了显示器、回的却不带：可能只是之前那次没要的请求的回复，再等一会儿；一直不来就是旧版被控端
                if (desktopProbeJob?.isActive != true) {
                    desktopProbeJob = scope.launch {
                        delay(DESKTOP_PROBE_MS)
                        if (_state.value.desktopPhase == DesktopPhase.None) update { it.copy(desktopPhase = DesktopPhase.Unsupported) }
                    }
                }
            }
            // 补图不重新选择。打开会话或等待 offer 时，迟到的列表不能把画面切回旧窗口。
            if (thumbs == Protocol.THUMBS_DONE || waitingForSelection()) return@launch

            // 还没有画面时，自动回到想看的那块屏（断线重连、回到前台）。这份列表没带显示器时等下一份
            if (peer == null && wantScreen != 0) {
                if (screenItems == null) return@launch
                val target = screenItems.firstOrNull { it.screen == wantScreen }
                when {
                    target != null -> openScreen(target.screen, target.title, guardOff = guardConfirmed, byUser = false)
                    _state.value.screen == Screen.Remote -> {
                        toast("刚才查看的屏幕已经不在了")
                        leaveRemoteInternal()
                    }
                    else -> forgetWindow()
                }
                return@launch
            }

            // 还没有画面时，自动回到想看的那个窗口（断线重连、回到前台、冷启动）。鉴权一过多半已经直接选过了（autoSelectIfReady），
            // 还没回话时不再选一次；窗口不在了由电脑回的 capture-failed 处理（onAutoSelectFailed）
            if (peer != null || wantHwnd == 0L) return@launch
            val target = items.firstOrNull { it.hwnd == wantHwnd }
            when {
                target != null -> select(target.hwnd, target.title, byUser = false, auto = true)
                _state.value.screen == Screen.Remote -> {
                    toast("刚才查看的窗口已经不在了")
                    leaveRemoteInternal()
                }
                else -> forgetWindow()
            }
        }
    }

    // ------------------------------------------------------------------ 浏览、打开、新建 Claude 会话（协议文档 2.5）

    /** 换上面一行页签。Claude Code 和 Codex 的列表是一起要来的，互相切换只是换着看，不用再要 */
    fun setMainTab(tab: MainTab) {
        val old = _state.value.mainTab
        update { it.withMainTab(tab) }
        if (old != tab && (old == MainTab.Desktop || tab == MainTab.Desktop)) refreshShown()
    }

    /** 换下面一行页签 */
    fun setListTab(tab: ListTab) {
        if (tab == _state.value.listTab) return
        update { it.copy(listTab = tab) }
        refreshShown()
    }

    /**
     * 刷新正在看的列表（切页签、右上角刷新、下拉）："已打开"连同会话列表一起要（第二行的环境名、时间要新的）；
     * "全部会话"只要会话列表；"电脑桌面"只要窗口列表（带着显示器）
     */
    fun refreshShown() {
        val state = _state.value
        when {
            state.mainTab == MainTab.Desktop -> requestList()
            state.listTab == ListTab.Open -> refreshOpenList()
            else -> refreshCatalog()
        }
    }

    // ------------------------------------------------------------------ 看整个桌面（协议文档 2.11）

    private fun RemoteScreen.toItem(thumb: ImageBitmap?, loading: Boolean) =
        ScreenItem(screen, title, name, primary, width, height, guarded, thumb, thumbLoading = loading && thumb == null)

    /** 用户点了"电脑桌面"里的一块屏：被防录屏盖着就先问一句，同意了再看 */
    fun selectScreen(item: ScreenItem) {
        if (item.guarded) {
            update { it.copy(guardPrompt = GuardPrompt(item.screen, item.title)) }
            return
        }
        guardConfirmed = false
        openScreen(item.screen, item.title, guardOff = false, byUser = true)
    }

    /** 确认框里点了"关掉并查看" */
    fun confirmGuardOff() {
        val prompt = _state.value.guardPrompt ?: return
        update { it.copy(guardPrompt = null) }
        guardConfirmed = true
        openScreen(prompt.screen, prompt.title, guardOff = true, byUser = true)
    }

    /**
     * 确认框里点了"取消"：已经在画面页等这块屏（电脑回了 guard-on）就回列表。
     * 从别的屏切过来时电脑上还是原来那块屏的画面，标题却已经换了，也回列表，免得对不上
     */
    fun cancelGuardPrompt() {
        val prompt = _state.value.guardPrompt ?: return
        update { it.copy(guardPrompt = null) }
        val cur = _state.value.current
        if (_state.value.screen == Screen.Remote && cur?.screen == prompt.screen) leaveRemoteInternal()
    }

    /** 电脑说这块屏被防录屏盖着（列表里没标出来，比如列表拉到之后才打开的防录屏）：问用户 */
    private fun onGuardOn(screen: Int) {
        val cur = _state.value.current
        if (screen == 0 || cur?.screen != screen) return
        guardConfirmed = false
        update { it.copy(guardPrompt = GuardPrompt(screen, cur.title)) }
    }

    private fun openScreen(screen: Int, title: String, guardOff: Boolean, byUser: Boolean) {
        val host = hostId ?: return
        wantHwnd = 0L
        wantCodexSession = null
        wantScreen = screen
        // 看桌面不记成"上次看的"，冷启动不自动回来；记着的窗口清掉，免得冷启动跳回更早看过的窗口
        scope.launch { store.saveLastView(host, 0L) }
        update {
            it.copy(
                current = CurrentWindow(0L, title, screen),
                screen = Screen.Remote,
                rtc = if (peer == null) RtcPhase.Connecting else it.rtc,
            )
        }
        if (authed) {
            if (peer == null) connectTimer.start(if (byUser) ConnectWhy.Tap else ConnectWhy.Auto, SystemClock.elapsedRealtime())
            sendSelection(Protocol.select(host, 0L, unlock = byUser, screen = screen, guardOff = guardOff))
        }
    }

    fun refreshCatalog() {
        val host = hostId
        if (!authed || host == null || !_state.value.hostOnline) return
        // 上一次的还在等回话（回了或超时 catalogJob 就结束了）：不重发，同一时刻只有一个 listSessions
        if (catalogJob?.isActive == true) return
        signaling.send(Protocol.listSessions(host))
        update { it.copy(catalogRefreshing = true) }
        catalogJob?.cancel()
        catalogJob = scope.launch {
            delay(REFRESH_TIMEOUT_MS)
            // 旧版被控端不认这个请求，不会回话
            update {
                it.copy(
                    catalogRefreshing = false,
                    catalogPhase = if (it.catalogPhase == CatalogPhase.None) CatalogPhase.NoReply else it.catalogPhase,
                )
            }
        }
    }

    private fun onSessions(msg: Incoming.Sessions) {
        catalogJob?.cancel()
        update {
            it.copy(
                catalog = msg.groups,
                // 还没定看哪个应用、电脑上又只有 Codex 的会话：直接停在 Codex
                codexTab = if (it.codexTab == null && msg.groups.isNotEmpty() && msg.groups.all { g -> g.isCodex }) true else it.codexTab,
                catalogPhase = if (msg.available) CatalogPhase.Loaded else CatalogPhase.Unavailable,
                catalogRefreshing = false,
            )
        }
    }

    /** 打开一个会话：电脑上已经开着就直接看，没开就先在电脑上开成单独窗口 */
    fun openSession(entry: SessionEntry) {
        val name = entry.title.ifEmpty { "会话" }
        startOpening(if (entry.open) "正在切到「$name」…" else "正在电脑上打开「$name」…", entry.id) { host, req ->
            Protocol.openSession(host, entry.id, req)
        }
    }

    /** 开、关一个会话的托管（docs/09 第 12 节），它的子会话跟着变 */
    fun setManaged(entry: SessionEntry, on: Boolean) {
        val host = hostCommandTarget() ?: return
        val req = "g${++hostCmdSeq}"
        scope.launch {
            val r = hostCmdReply(host, req, Protocol.hostCmd(host, "managed", req, on = on, session = entry.id), Managed.TIMEOUT_MS)
            toast(Managed.resultText(on, r?.ok == true, r?.code))
            if (r?.ok != true) return@launch
            // 正等着的那份列表可能是改之前的：不等它，重新要一份
            catalogJob?.cancel()
            refreshCatalog()
        }
    }

    /** 在这个环境下新建会话：电脑上开一个新的会话窗口并选好环境，第一句话在画面里输入 */
    fun newSession(group: SessionGroup) {
        val env = group.env ?: return
        startOpening("正在电脑上新建会话（${group.name}）…") { host, req -> Protocol.newSession(host, env, req) }
    }

    private fun startOpening(label: String, sessionId: String? = null, build: (host: String, req: String) -> String) {
        if (_state.value.opening != null) return
        val host = hostId
        if (!authed || host == null || !_state.value.hostOnline) {
            toast("这台电脑不在线")
            return
        }
        val req = "s${++openSeq}"
        signaling.send(build(host, req))
        update { it.copy(opening = OpeningSession(req, label, sessionId)) }
        openJob?.cancel()
        openJob = scope.launch {
            delay(if (sessionId?.startsWith("codex:") == true) CODEX_OPEN_TIMEOUT_MS else OPEN_TIMEOUT_MS)
            if (_state.value.opening?.req == req) {
                update { it.copy(opening = null) }
                toast("电脑没有回应（被控端可能是旧版本），没能打开")
            }
        }
    }

    /** 不等了。电脑那边可能还是会把窗口开出来，但回话来了也不再跳过去 */
    fun cancelOpening() {
        openJob?.cancel()
        update { it.copy(opening = null) }
    }

    private fun onSessionOpened(msg: Incoming.SessionOpened) {
        val opening = _state.value.opening?.takeIf { it.req == msg.req } ?: return
        openJob?.cancel()
        update { it.copy(opening = null) }
        if (msg.codexSession != null && msg.codexSession != opening.sessionId) {
            toast(errorText("codex-changed"))
            return
        }
        if (!msg.envOk) toast("没能自动选上环境，请在画面里手动选")
        select(msg.hwnd, msg.title, byUser = false, auto = false, codexSession = msg.codexSession)
    }

    private fun onSessionFailed(msg: Incoming.SessionFailed) {
        if (_state.value.opening?.req != msg.req) return
        openJob?.cancel()
        update { it.copy(opening = null) }
        toast(sessionErrorText(msg.code))
    }

    private fun sessionErrorText(code: String): String = when (code) {
        "codex-changed" -> errorText(code)
        "busy" -> "电脑正在打开另一个会话，稍等再试"
        "locked" -> "电脑锁屏了，解锁后再试"
        "not-found" -> "电脑上找不到这个会话了，下拉刷新一下"
        "no-title" -> "这个会话还没有标题，没法自动打开，请在电脑上操作"
        "no-claude" -> "电脑上没找到 Claude 桌面端"
        "no-codex" -> "未能切换到 Codex 窗口，请确认已安装并打开 Codex 桌面版"
        "no-main" -> "Claude 主窗口没有出来，请确认 Claude 在运行"
        "ui-missing" -> "没在 Claude 界面里找到要点的菜单（可能 Claude 升级了），请在电脑上操作"
        "no-window" -> "电脑上没等到新窗口出来，请在电脑上看看"
        "timeout" -> "电脑上的操作超时了"
        "stuck" -> "Claude 给的会话窗口卡住了，没能显示这个会话，请在电脑上重启 Claude"
        else -> "没能打开（$code）"
    }

    // ------------------------------------------------------------------ 新建环境（docs/07 第 9 节，协议文档 2.9）

    /**
     * 打开"新建环境"界面：从最上一层（常用位置、磁盘）开始浏览电脑上的文件夹。
     * 走信令通道的 host-cmd，要被控端 0.9.36 起；旧版回 bad-op，界面里提示升级
     */
    fun openNewEnv() {
        val host = hostCommandTarget() ?: return
        update { it.copy(newEnv = NewEnvBrowse(host)) }
        browseDir("")
    }

    fun closeNewEnv() {
        dirListReq = ""
        update { it.copy(newEnv = null) }
    }

    /** 在"新建环境"界面里打开电脑上的一个目录（[path] 为空串是最上一层） */
    fun browseDir(path: String) {
        val nb = _state.value.newEnv ?: return
        val req = "d${++hostCmdSeq}"
        dirListReq = req
        update { it.copy(newEnv = nb.copy(loadingPath = path, lastPath = path, error = null)) }
        scope.launch {
            val r = hostCmdReply(nb.host, req, Protocol.listDirs(nb.host, path, req), DIR_REPLY_TIMEOUT_MS)
            if (dirListReq != req) return@launch
            val cur = _state.value.newEnv?.takeIf { it.host == nb.host } ?: return@launch
            val listing = r?.takeIf { it.ok }?.let { NewEnv.parseListing(it.body) }
            update {
                it.copy(
                    newEnv = if (listing != null) {
                        cur.copy(listing = listing, loadingPath = null, error = null)
                    } else {
                        cur.copy(loadingPath = null, error = NewEnv.listErrorText(r?.code))
                    },
                )
            }
        }
    }

    /** 上一级；已经在最上一层就关掉界面 */
    fun newEnvUp() {
        val listing = _state.value.newEnv?.listing
        val parent = listing?.parent
        if (listing == null || parent == null) closeNewEnv() else browseDir(parent)
    }

    /** 在正在看的目录下新建文件夹 [name]，建好就进去 */
    fun makeDir(name: String) {
        val nb = _state.value.newEnv ?: return
        val dir = nb.listing?.path?.takeIf { it.isNotEmpty() } ?: return
        if (nb.makingDir) return
        val req = "m${++hostCmdSeq}"
        update { it.copy(newEnv = nb.copy(makingDir = true)) }
        scope.launch {
            val r = hostCmdReply(nb.host, req, Protocol.makeDir(nb.host, dir, name.trim(), req), DIR_REPLY_TIMEOUT_MS)
            update { s -> s.copy(newEnv = s.newEnv?.copy(makingDir = false)) }
            val path = r?.takeIf { it.ok }?.body?.string("path")
            if (path != null) browseDir(path) else toast(NewEnv.mkdirErrorText(r?.code))
        }
    }

    /**
     * 用 [folder] 新建环境 [name] 并在它下面新建会话：电脑开出新会话窗口、建好环境后进它的画面。
     * [trust]：用户确认过信任这个文件夹（没信任过的才问），电脑替用户点 Claude 的"信任工作区"
     */
    fun createEnv(folder: String, name: String, trust: Boolean) {
        startOpening("正在电脑上新建环境「${name.trim()}」…") { host, req -> Protocol.newEnv(host, folder, name.trim(), trust, req) }
    }

    private fun onNewEnvResult(msg: Incoming.HostCmdResult) {
        if (_state.value.opening?.req != msg.req) return
        openJob?.cancel()
        update { it.copy(opening = null) }
        val r = if (msg.ok) NewEnv.parseResult(msg.body) else null
        if (r == null) {
            // 没建成：选文件夹的界面留着，改个名字之类的再试
            toast(NewEnv.createErrorText(if (msg.ok) "failed" else msg.code))
            return
        }
        closeNewEnv()
        NewEnv.doneText(r)?.let(::toast)
        // "全部会话"里多了一个环境
        if (_state.value.catalogPhase != CatalogPhase.None) refreshCatalog()
        select(r.hwnd, r.title)
    }

    /** 经信令通道发一条带 req 的 host-cmd，等它的回执；发不出去、超时、连接断了都返回 null */
    private suspend fun hostCmdReply(host: String, req: String, cmd: String, timeoutMs: Long): Incoming.HostCmdResult? {
        val waiter = CompletableDeferred<Incoming.HostCmdResult?>().also { hostCmdReplies[req] = it }
        if (host != hostId || !signaling.send(cmd)) {
            hostCmdReplies.remove(req)
            return null
        }
        val r = withTimeoutOrNull(timeoutMs) { waiter.await() }
        hostCmdReplies.remove(req)
        return r
    }

    // ------------------------------------------------------------------ 关闭会话窗口（协议文档 2.8）

    /**
     * 关掉电脑上的一个会话窗口，不用确认（用户定的），会话不删。
     * 被控端是旧版本（列表里没有 closable）时弹说明，请它升级。
     */
    fun closeWindow(item: WindowItem) {
        val host = hostId ?: return
        if (!authed || !_state.value.hostOnline) {
            toast("这台电脑不在线")
            return
        }
        if (!WindowClose.showButton(item.isCodex, item.closable)) return
        if (item.closable == null) {
            update { it.copy(closeUnsupported = true) }
            return
        }
        if (item.hwnd in _state.value.closingWindows) return
        val req = "c${++closeSeq}"
        closeRequests[req] = item
        signaling.send(Protocol.closeWindow(host, item.hwnd, item.title, req))
        update { it.copy(closingWindows = it.closingWindows + item.hwnd) }
        scope.launch {
            delay(WindowClose.TIMEOUT_MS)
            if (closeRequests.remove(req) != null) {
                update { it.copy(closingWindows = it.closingWindows - item.hwnd) }
                toast("电脑没有回应，没能关掉「${item.title}」")
                requestList()
                refreshCatalogForList()
            }
        }
    }

    fun dismissCloseUnsupported() = update { it.copy(closeUnsupported = false) }

    private fun onCloseResult(msg: Incoming.CloseWindowResult) {
        val item = closeRequests.remove(msg.req) ?: return
        update { it.copy(closingWindows = it.closingWindows - item.hwnd) }
        if (WindowClose.removesCard(msg.ok, msg.code)) {
            // 卡片先拿掉，电脑随后会推新的窗口列表；会话列表（"已打开"标记）跟着要一次
            update { it.copy(windows = it.windows.filterNot { w -> w.hwnd == item.hwnd }) }
            refreshCatalogForList()
            // 这个句柄以后可能被 Claude 拿去开别的会话，别再自动选回它
            if (wantHwnd == item.hwnd) forgetWindow()
            if (_state.value.current?.hwnd == item.hwnd) {
                stopStreaming(sendStop = true)
                update { it.copy(current = null, screen = Screen.Sessions) }
            }
        } else if (item.isCodex && (msg.code == "not-closable" || msg.code == "codex-changed")) {
            requestList()
        }
        toast(WindowClose.resultText(msg.ok, msg.code, item.title, item.isCodex))
    }

    private fun forgetCloseRequests() {
        closeRequests.clear()
        if (_state.value.closingWindows.isNotEmpty()) update { it.copy(closingWindows = emptySet()) }
    }

    // ------------------------------------------------------------------ 审批（docs/09）

    private fun publishApprovals() {
        val hosts = _state.value.hosts
        val list = approvalsByHost.flatMap { (h, items) ->
            val name = hosts.firstOrNull { it.id == h }?.name ?: "电脑"
            items.map { PendingApproval(h, name, it) }
        }.sortedBy { it.item.createdAt }
        val ids = list.map { it.item.id }.toSet()
        update {
            it.copy(
                approvals = list,
                answering = it.answering.intersect(ids),
                // 都处理完了就收起面板
                showApprovals = it.showApprovals && list.isNotEmpty(),
            )
        }
        syncApprovalNotifications(list)
    }

    /**
     * 按审批列表增删系统通知。通知推迟 60 秒（docs/09 第 6 节）：还有没到点的，到点时再来一次；
     * 等的这一会儿让手机别睡（最多一分钟多），息屏后 CPU 睡着了计时会停，通知就晚了
     */
    private fun syncApprovalNotifications(list: List<PendingApproval>) {
        approvalAlertJob?.cancel()
        approvalAlertJob = null
        val wait = ApprovalNotifier.sync(app, list, foreground, SystemClock.elapsedRealtime())
        val lock = alertWakeLock
        if (wait == null) {
            if (lock?.isHeld == true) runCatching { lock.release() }
            return
        }
        runCatching { lock?.acquire(wait + ALERT_WAKE_SLACK_MS) }.onFailure { Log.w(TAG, "拿不到唤醒锁", it) }
        approvalAlertJob = scope.launch {
            delay(wait)
            approvalAlertJob = null
            syncApprovalNotifications(_state.value.approvals)
        }
    }

    fun openApprovals() = update { it.copy(showApprovals = it.approvals.isNotEmpty()) }

    /** 从通知打开 App 时：审批列表可能还没从电脑推过来（刚重连），等一会儿再打开面板 */
    fun openApprovalsWhenReady() {
        scope.launch {
            repeat(20) {
                if (_state.value.approvals.isNotEmpty()) {
                    openApprovals()
                    return@launch
                }
                delay(250)
            }
        }
    }

    fun closeApprovals() = update { it.copy(showApprovals = false) }

    /**
     * 回答一条审批：[choice] 是 allow 或 deny，拒绝时 [text] 是说明；回答提问时 [answers] 是
     * 问题原文 -> 选项或自己填的文字（多选给列表）。没连上服务器时返回 false。
     */
    fun answerApproval(hostId: String, id: String, choice: String, text: String, answers: Map<String, Any>?): Boolean {
        if (!authed) return false
        val req = "a${++approvalSeq}"
        if (!signaling.send(Protocol.approvalAnswer(hostId, id, req, choice, text, answers))) return false
        update { it.copy(answering = it.answering + id) }
        return true
    }

    private fun onApprovalResult(msg: Incoming.ApprovalResult) {
        update { it.copy(answering = it.answering - msg.id) }
        if (msg.ok) return
        toast(
            when (msg.code) {
                "gone" -> "这个审批已经在别处答了或已经结束"
                "bad" -> "答案不完整，请每个问题都选一下"
                "codex-stale" -> "Codex 的问题已变更或已结束，请查看最新会话"
                "codex-unavailable" -> "无法连接电脑上的 Codex，请确认桌面版已打开后重试"
                "codex-unsupported" -> "这道题暂不支持手机作答，请在 Codex 原会话中回答"
                "busy" -> "电脑正在处理其他请求，请稍后重试"
                "locked" -> "电脑已锁定，请先解锁再提交"
                else -> "没能提交（${msg.code}）"
            },
        )
    }

    // ------------------------------------------------------------------ 群组管理（协议文档 1.8）

    /**
     * 会话列表页菜单里的"群组管理"：用登录令牌向服务器换一张一次性票据，再用系统浏览器打开 `<控制台地址>/#sso=<票据>`，
     * 控制台拿票据登录，不用再输密码。登录令牌只发给自己的服务器，不放进地址、不交给浏览器；
     * 票据只经手一下，不写日志、不存盘。请求期间再点不理；出错给一句提示
     */
    fun openAgentGroup() {
        val base = httpBase
        val token = session
        if (base == null || token == null || _state.value.agentGroupOpening) return
        update { it.copy(agentGroupOpening = true) }
        scope.launch {
            try {
                val r = api.agentGroupTicket(base, token)
                // 等回话的时候退出了登录或换了服务器：不打开
                if (session != token || httpBase != base) return@launch
                when (r) {
                    is ApiResult.Err -> toast(AgentGroupLink.errorText(r.code, r.message))
                    is ApiResult.Ok -> {
                        val link = AgentGroupLink.browserUrl(r.value.url, r.value.ticket, BuildConfig.ALLOW_CLEARTEXT)
                        if (link == null) toast(AgentGroupLink.BAD_REPLY_TEXT) else openInBrowser(link)
                    }
                }
            } finally {
                update { it.copy(agentGroupOpening = false) }
            }
        }
    }

    /** 用系统浏览器打开（地址里带着票据，出错时不把地址和异常信息写进日志） */
    private fun openInBrowser(link: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(link))
            .addCategory(Intent.CATEGORY_BROWSABLE)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            app.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            toast(AgentGroupLink.NO_BROWSER_TEXT)
        } catch (e: Exception) {
            Log.w(TAG, "打开群组管理失败：${e.javaClass.simpleName}")
            toast(AgentGroupLink.NO_BROWSER_TEXT)
        }
    }

    // ------------------------------------------------------------------ 升级（docs/08）

    /** 查服务器上有没有新的 App 安装包；[manual] 为真时把"已是最新"之类的结果也提示出来 */
    fun checkAppUpdate(manual: Boolean) {
        val base = httpBase
        val token = session
        if (base == null || token == null) return
        lastUpdateCheck = SystemClock.elapsedRealtime()
        scope.launch {
            when (val r = updater.check(base, token, BuildConfig.VERSION_CODE)) {
                is AppUpdater.Check.Found -> update {
                    // 服务器上又出了更新的版本：之前下好的作废
                    if (it.appUpdate?.versionCode != r.info.versionCode) it.copy(appUpdate = r.info, appUpdateReady = false) else it
                }
                AppUpdater.Check.None -> {
                    update { it.copy(appUpdate = null) }
                    if (manual) toast("已是最新版本")
                }
                is AppUpdater.Check.Failed -> if (manual) toast("检查更新失败：${r.message}")
            }
        }
    }

    /** 下载新安装包并打开系统安装界面 */
    fun startAppUpdate() {
        val info = _state.value.appUpdate ?: return
        val base = httpBase ?: return
        val token = session ?: return
        if (updateJob?.isActive == true) return
        val ready = downloadedApk?.takeIf { it.first == info.versionCode && it.second.exists() }?.second
        if (ready != null) {
            installApk(ready)
            return
        }
        update { it.copy(appUpdateProgress = 0) }
        updateJob = scope.launch {
            try {
                val file = updater.download(base, token, info) { p -> update { it.copy(appUpdateProgress = p) } }
                downloadedApk = info.versionCode to file
                update { it.copy(appUpdateProgress = null, appUpdateReady = true) }
                installApk(file)
            } catch (e: CancellationException) {
                update { it.copy(appUpdateProgress = null) }
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "下载新版本失败", e)
                update { it.copy(appUpdateProgress = null) }
                toast("下载新版本失败：${e.message ?: "网络出错"}")
            }
        }
    }

    /** 交给系统安装；第一次要用户在系统设置里允许本 App 安装应用，允许后回来再点"安装" */
    private fun installApk(file: java.io.File) {
        if (updater.canInstall()) {
            updater.install(file)
        } else {
            toast("新版本已下载。请在接下来的设置里允许 RemoteClaude 安装应用，然后回来点「安装」")
            updater.openInstallPermission()
        }
    }

    /** 电脑被控端升级：status 只问状态、check 检查更新、install 马上升级（协议文档 2.6） */
    fun hostUpdate(op: String) {
        val host = hostId ?: return
        if (!authed || !_state.value.hostOnline) return
        signaling.send(Protocol.hostUpdate(host, op))
        when (op) {
            "install" -> toast("电脑上的被控端会重启升级，稍后自动重连")
            "check" -> toast("已让电脑检查更新")
        }
    }

    // ------------------------------------------------------------------ 选择窗口与画面连接

    /** [byUser]：用户亲手点的（列表、切换窗口），电脑锁着时让它用记下的密码先解开；重连、回前台自己选的不带 */
    fun select(hwnd: Long, title: String, byUser: Boolean = false) = select(hwnd, title, byUser, auto = false)

    /**
     * [auto]：App 自己选回 [wantHwnd]（回到前台、冷启动、断线重连），不是用户点的、也不是刚在电脑上打开的会话窗口。
     * 记成 vtiming 的 auto；电脑回 capture-failed 时按"刚才查看的窗口已经不在了"处理
     */
    private fun select(hwnd: Long, title: String, byUser: Boolean, auto: Boolean, codexSession: String? = null) {
        val host = hostId ?: return
        if (!auto || hwnd != wantHwnd) wantCodexSession = codexSession
        wantHwnd = hwnd
        wantScreen = 0
        guardConfirmed = false
        scope.launch { store.saveLastView(host, hwnd) }
        if (authed) {
            val now = SystemClock.elapsedRealtime()
            // 没有画面连接时电脑会新建连接、回 offer：从这里开始计建连用时。已有连接时只是换画面，不计
            if (peer == null) connectTimer.start(if (auto) ConnectWhy.Auto else ConnectWhy.Tap, now)
            if (auto && peer == null) {
                // 自动选回时，窗口不在了按 onAutoSelectFailed 处理。
                autoSelectFromRemote = _state.value.screen == Screen.Remote
                autoSelectListSeq = windowsSeq
            }
        }
        update {
            it.copy(
                current = CurrentWindow(hwnd, title),
                screen = Screen.Remote,
                rtc = if (peer == null) RtcPhase.Connecting else it.rtc,
            )
        }
        // 已有画面连接时，电脑直接换画面，回 selected；否则新建连接，回 offer
        if (authed) sendSelection(Protocol.select(host, hwnd, unlock = byUser, codexSession = wantCodexSession), auto)
    }

    private fun sendSelection(message: String, autoWindow: Boolean = false) {
        selectionWait.clear()
        if (signaling.send(message) && peer == null) selectionWait.sent(SystemClock.elapsedRealtime(), autoWindow)
    }

    private fun waitingForSelection() = selectionWait.blocksAuto(SystemClock.elapsedRealtime(), _state.value.opening != null)

    /**
     * 不等窗口列表，直接选回上次看的会话窗口（docs/05 的 2.71）：鉴权过了、选定的电脑在线、记着上次的会话窗口（不含整块屏，
     * 桌面照旧等列表）、没有画面连接、没有正在等回话的自动 select、App 在前台且没上锁。和以前列表回来后选的一样不带 unlock（协议文档 2.3）
     */
    private fun autoSelectIfReady() {
        val s = _state.value
        if (!authed || !foreground || s.locked || !s.hostOnline) return
        if (peer != null || wantHwnd == 0L || wantScreen != 0 || waitingForSelection()) return
        // 标题先用手上有的，冷启动时还不知道，offer 里带着
        val title = s.current?.takeIf { it.hwnd == wantHwnd && !it.isScreen }?.title
            ?: s.windows.firstOrNull { it.hwnd == wantHwnd }?.title.orEmpty()
        Log.i(TAG, "直接选回上次的窗口，不等列表")
        select(wantHwnd, title, byUser = false, auto = true)
    }

    /**
     * 自动选回的窗口电脑采集不了（回了 capture-failed）。发 select 之后来的新列表里还有它，说明是真的采集失败，照旧提示、回列表；
     * 列表里没有（或新列表还没回来），按以前"刚才查看的窗口已经不在了"处理：在画面页时提示、回列表，冷启动时不声不响地忘掉
     */
    private fun onAutoSelectFailed() {
        val s = _state.value
        val inList = windowsSeq > autoSelectListSeq && s.windows.any { it.hwnd == wantHwnd }
        connectTimer.cancel()
        when {
            inList -> {
                toast(errorText("capture-failed"))
                leaveRemoteInternal()
            }
            autoSelectFromRemote -> {
                toast("刚才查看的窗口已经不在了")
                leaveRemoteInternal()
            }
            else -> {
                forgetWindow()
                // 自动选回时已经切到了画面页，退回列表（以前是列表回来后才发现不在了，一直停在列表页）
                if (s.screen == Screen.Remote) leaveRemoteInternal()
            }
        }
    }

    /** 从画面页返回会话列表：停止看画面，之后不再自动选回这个窗口 */
    fun leaveRemote() = leaveRemoteInternal()

    private fun leaveRemoteInternal() {
        stopStreaming(sendStop = true)
        connectTimer.cancel()
        forgetWindow()
        // 下载的进度、刚下完的那一条（带"打开"）会话列表页下面也显示，留着；浏览界面是在画面页打开的，关掉
        closeDownloads()
        update { it.copy(current = null, screen = Screen.Sessions) }
        // 暂停着画面在后台时窗口被关了也会走到这里：在后台先不要列表（docs/11 第 4.2 节），回到前台补上
        if (foreground) requestList() else listDeferred = true
        // 刚才可能打开了新的会话窗口、会话里也可能有了新动静：全部会话里的"已打开"标记、已打开里的时间都要跟着变
        refreshCatalogForList()
    }

    private fun forgetWindow() {
        wantHwnd = 0L
        wantCodexSession = null
        wantScreen = 0
        guardConfirmed = false
        val host = hostId.orEmpty()
        scope.launch { store.saveLastView(host, 0L) }
    }

    private fun onOffer(msg: Incoming.Offer) {
        // 电脑发来新的 offer 时，它那边的旧连接已经关了
        stopStreaming(sendStop = false)
        val session = try {
            PeerSession(rtc, iceServers, peerCallbacks)
        } catch (e: Exception) {
            Log.e(TAG, "创建画面连接失败", e)
            if (authed) signaling.send(Protocol.stop(msg.host))
            update { it.copy(rtc = RtcPhase.Failed) }
            toast("创建画面连接失败")
            return
        }
        peer = session
        peerHost = msg.host
        connectTimer.onOffer(SystemClock.elapsedRealtime())
        pendingTiming = null
        _connectTimes.value = null
        statsReader.reset()
        vstatsGate.reset()
        update { it.copy(current = CurrentWindow(msg.hwnd, msg.title, msg.screen, msg.codex), rtc = RtcPhase.Connecting, hasVideo = false) }
        session.acceptOffer(
            msg.sdp,
            onAnswer = { sdp -> if (peer === session) signaling.send(Protocol.answer(msg.host, sdp)) },
            onError = { err ->
                Log.e(TAG, err)
                if (peer === session) {
                    toast("建立画面连接失败")
                    // 电脑也要丢弃失败的连接，下一次选择才能重新发来 offer。
                    stopStreaming(sendStop = true)
                    update { it.copy(rtc = RtcPhase.Failed) }
                }
            },
        )
        startStats()
    }

    private val peerCallbacks = object : PeerSession.Callbacks {
        override fun onLocalIce(session: PeerSession, candidate: IceCandidateSpec) {
            val host = peerHost
            if (session === peer && host != null) signaling.send(Protocol.ice(host, candidate))
        }

        override fun onVideoTrack(session: PeerSession, track: VideoTrack) {
            if (session !== peer) return
            videoTrack = track
            val probe = FirstFrameProbe { onFrameShown(session) }
            frameProbe = probe
            runCatching { track.addSink(probe) }
            renderer?.let { runCatching { track.addSink(it) } }
        }

        override fun onConnectionState(session: PeerSession, state: PeerConnection.PeerConnectionState) {
            if (session !== peer) return
            val phase = when (state) {
                PeerConnection.PeerConnectionState.CONNECTED -> RtcPhase.Connected
                PeerConnection.PeerConnectionState.FAILED -> RtcPhase.Failed
                else -> RtcPhase.Connecting
            }
            update { it.copy(rtc = phase) }
            reselectJob?.cancel()
            if (state == PeerConnection.PeerConnectionState.CONNECTED) connectTimer.onConnected(SystemClock.elapsedRealtime())
            if (videoPaused) {
                // 暂停着（在后台，或回来时上了锁）不自己重连。正在恢复时断了：马上重建，不等 1.5 秒；
                // 没在恢复时彻底断了就照切到后台的老办法关掉，回到前台（解锁）后重新选回
                val broken = state == PeerConnection.PeerConnectionState.FAILED ||
                    state == PeerConnection.PeerConnectionState.CLOSED
                if (resumeJob?.isActive == true) {
                    if (broken || state == PeerConnection.PeerConnectionState.DISCONNECTED) {
                        Log.i(TAG, "恢复画面时连接断了，重建")
                        rebuildVideo()
                    }
                } else if (broken) {
                    Log.i(TAG, "暂停着的画面连接断了，关掉")
                    dropPausedVideo(sendStop = true)
                }
                return
            }
            when (state) {
                PeerConnection.PeerConnectionState.FAILED -> scheduleReselect(300)
                PeerConnection.PeerConnectionState.DISCONNECTED -> scheduleReselect(5000)
                else -> Unit
            }
        }

        override fun onInputError(session: PeerSession, code: String) {
            if (session === peer) toast(errorText(code))
        }

        override fun onImageReply(session: PeerSession, reply: ImageReply) {
            if (session === peer) imageWaiters[reply.id]?.complete(reply.code ?: IMAGE_OK)
        }

        override fun onLockState(session: PeerSession, state: LockState) {
            if (session === peer) {
                update {
                    it.copy(
                        pcLocked = state.locked,
                        unlockAvailable = state.unlockAvailable,
                        unlockUntrusted = state.unlockUntrusted,
                        unlockSaved = state.saved,
                    )
                }
                closeUnlockPromptIfUnlocked(peerHost, state.locked)
            }
        }

        override fun onUnlockResult(session: PeerSession, result: UnlockResult) {
            if (session === peer) unlockWaiters[result.id]?.complete(result.code ?: IMAGE_OK)
        }

        override fun onTileState(session: PeerSession, state: TileState) {
            if (session === peer) update { it.copy(tileAvailable = state.available, tilePaused = state.paused) }
        }

        override fun onFileCaps(session: PeerSession, max: Long, getMax: Long?) {
            if (session === peer) update { it.copy(fileMax = max, getMax = getMax) }
        }

        override fun onInputCaps(session: PeerSession, caps: InputCaps) {
            if (session !== peer) return
            peerCaps = caps
            update { it.copy(touchPan = caps.pan) }
            // 电脑收统计：浮层关着也要读（每 5 秒一次）；出画面比这条早到时，建连用时现在补发
            startStats()
            flushTiming()
        }

        override fun onVideoAck(session: PeerSession, on: Boolean) {
            if (session !== peer) return
            Log.i(TAG, "电脑${if (on) "恢复" else "暂停"}了画面")
            if (on) onVideoResumed()
        }

        override fun onFileReply(session: PeerSession, reply: FileReply) {
            if (session === peer) fileWaiters[reply.id]?.complete(reply)
        }

        override fun onClipboardText(session: PeerSession, text: String) {
            if (session === peer) receiveClipboard(text)
        }

        override fun onClipboardSkipped(session: PeerSession, code: String) {
            if (session !== peer || !_state.value.settings.syncClipboard) return
            if (code == "too-large") toast("电脑上复制的文字太长，没有同步到手机")
        }
    }

    /**
     * 电脑上新复制的文字（协议文档 4.9）：放进手机剪贴板，在别的 App 里就能直接粘贴。
     * 每次都提示一下：这次复制是电脑那边发生的，不提示的话手机上看不出剪贴板换了内容。
     */
    private fun receiveClipboard(text: String) {
        if (!_state.value.settings.syncClipboard || text.isEmpty()) return
        val ok = runCatching {
            val cm = app.getSystemService(ClipboardManager::class.java) ?: error("没有剪贴板服务")
            cm.setPrimaryClip(ClipData.newPlainText("RemoteClaude", text))
        }.onFailure { Log.w(TAG, "写手机剪贴板失败", it) }.isSuccess
        toast(if (ok) "已复制电脑上的文字" else "电脑上复制的文字没能放进手机剪贴板")
    }

    /**
     * 画面连接断了且自己恢复不了：关掉两边的旧连接，重新向电脑要一次画面。
     * 先发 stop 让电脑也关掉旧连接，否则它可能以为连接还在，只换画面不重新协商。
     */
    private fun scheduleReselect(delayMs: Long) {
        reselectJob = scope.launch {
            delay(delayMs)
            val cur = _state.value.current ?: return@launch
            val host = hostId ?: return@launch
            val p = peer ?: return@launch
            if (p.connectionState == PeerConnection.PeerConnectionState.CONNECTED) return@launch
            if (!authed || !_state.value.hostOnline) return@launch
            stopStreaming(sendStop = true)
            if (_state.value.opening != null) return@launch
            Log.i(TAG, "画面连接已断开，重新请求")
            update { it.copy(rtc = RtcPhase.Connecting) }
            connectTimer.start(ConnectWhy.Auto, SystemClock.elapsedRealtime())
            sendSelection(Protocol.select(host, cur.hwnd, screen = cur.screen, guardOff = cur.isScreen && guardConfirmed,
                codexSession = wantCodexSession.takeIf { cur.hwnd == wantHwnd }))
        }
    }

    /** 画面连接上来了一帧：第一帧（或恢复画面后的第一帧）。记出画面用时，恢复画面时算恢复成功 */
    private fun onFrameShown(session: PeerSession) {
        if (session !== peer) return
        update { it.copy(hasVideo = true) }
        onVideoResumed()
        val t = connectTimer.onFrame(SystemClock.elapsedRealtime()) ?: return
        Log.i(TAG, "出画面：${t.why.wire} offer ${t.offerMs} connected ${t.connectedMs} frame ${t.frameMs}")
        _connectTimes.value = t
        pendingTiming = t
        flushTiming()
    }

    /** 出画面的用时发给电脑写日志（协议文档 4.12）：电脑说收统计（input-caps 的 stats）才发，旧版被控端不发 */
    private fun flushTiming() {
        val t = pendingTiming ?: return
        if (!peerCaps.stats) return
        if (peer?.sendInput(InputEvents.vtiming(t.why.wire, t.offerMs, t.connectedMs, t.frameMs)) == true) pendingTiming = null
    }

    /** 关掉画面连接，但保留"想看哪个窗口"，以便之后自动恢复。暂停着的画面也一起关掉 */
    private fun stopStreaming(sendStop: Boolean) {
        selectionWait.clear()
        reselectJob?.cancel()
        statsJob?.cancel()
        _stats.value = null
        input.reset()
        if (videoPaused && !foreground && !keepAlive) {
            // 暂停着的画面因为别的原因关掉了（电脑下线、窗口关了……）：信令连接只是为它留的，照切到后台的老办法断开。
            // 放到这一轮处理完再断，免得在处理服务器消息的半中间断开
            scope.launch { if (!foreground && !keepAlive && !videoPaused) disconnect() }
        }
        videoPaused = false
        pauseJob?.cancel()
        pauseJob = null
        resumeJob?.cancel()
        resumeJob = null
        peerCaps = InputCaps()
        pendingTiming = null
        val p = peer ?: run {
            update { it.copy(rtc = RtcPhase.None, hasVideo = false).withHostState(hostStates[hostId]) }
            return
        }
        val host = peerHost
        if (sendStop && authed && host != null) signaling.send(Protocol.stop(host))
        // 先把渲染器从轨道上摘下来，轨道会随连接一起释放
        val t = videoTrack
        if (t != null) {
            renderer?.let { r -> runCatching { t.removeSink(r) } }
            frameProbe?.let { probe -> runCatching { t.removeSink(probe) } }
        }
        videoTrack = null
        frameProbe = null
        peer = null
        peerHost = null
        imageWaiters.values.forEach { it.complete("closed") }
        unlockWaiters.values.forEach { it.complete("closed") }
        fileWaiters.forEach { (id, w) -> w.complete(FileReply(id, null, null, false, "closed")) }
        p.close()
        // 锁屏、平铺状态：新版被控端经信令通道也推（协议文档 2.9），没有画面也知道；旧版的就不知道了
        update {
            it.copy(rtc = RtcPhase.None, hasVideo = false, fileMax = null, getMax = null, touchPan = false)
                .withHostState(hostStates[hostId])
        }
    }

    // ------------------------------------------------------------------ 画面显示与输入

    fun attachRenderer(sink: VideoSink) {
        renderer = sink
        videoTrack?.let { runCatching { it.addSink(sink) } }
    }

    fun detachRenderer(sink: VideoSink) {
        if (renderer !== sink) return
        videoTrack?.let { runCatching { it.removeSink(sink) } }
        renderer = null
    }

    val stageListener = object : RemoteStageView.Listener {
        override fun onTap(point: RemotePoint) {
            if (!input.click(point, InputEvents.BUTTON_LEFT)) toast(NOT_READY)
        }

        override fun onLongPress(point: RemotePoint) {
            if (!input.click(point, InputEvents.BUTTON_RIGHT)) toast(NOT_READY)
        }

        override fun onScroll(point: RemotePoint, dx: Double, dy: Double) = input.wheel(point, dx, dy)

        // 触摸滚动（协议文档 4.11）：电脑支持、看的是会话窗口时，手指拖动照原样发过去，惯性交给 Claude
        override fun onPanStart(down: RemotePoint, point: RemotePoint, time: Long): Boolean {
            val ok = input.panStart(down, point, time)
            if (!ok) toast(NOT_READY)
            return ok
        }

        override fun onPanMove(point: RemotePoint, time: Long) = input.panMove(point, time)

        override fun onPanEnd(point: RemotePoint, time: Long, fling: Boolean) = input.panEnd(point, time, fling)

        override fun onTouchTap(point: RemotePoint) {
            if (!input.touchTap(point)) toast(NOT_READY)
        }

        // 长按后拖动（只在看整个桌面时有）：按住左键拖窗口、框选文字
        override fun onDragStart(point: RemotePoint) {
            if (!input.press(point, InputEvents.BUTTON_LEFT)) toast(NOT_READY)
        }

        override fun onDragMove(point: RemotePoint) = input.moveTo(point)

        override fun onDragEnd(point: RemotePoint) {
            input.release(point, InputEvents.BUTTON_LEFT)
        }

        // 接在手机上的鼠标（docs/04"实体键盘和鼠标"）：照电脑上的鼠标发，指针移动合并成每 16 毫秒最多一条
        override fun onMouseMove(point: RemotePoint) = input.moveTo(point)

        override fun onMouseButton(point: RemotePoint, button: Int, down: Boolean) {
            if (down) {
                if (!input.press(point, button)) toast(NOT_READY)
            } else {
                input.release(point, button)
            }
        }

        override fun onMouseWheel(point: RemotePoint, dx: Double, dy: Double) = input.wheel(point, dx, dy)

        // 是否已出画面由 FirstFrameProbe 判断，这里不需要处理
        override fun onVideoSize(width: Int, height: Int) = Unit
    }

    fun sendKey(key: String, mods: Int) {
        if (!input.key(key, mods)) toast(NOT_READY)
    }

    /**
     * 手机输入框空着时按了删除键（docs/04"输入框空着时的删除键"）：删电脑上光标前的字，发一次退格；按住时输入法会连着调。
     * 画面没连上时发不出去，提示一下，连着按不刷屏
     */
    fun composerBackspace(mods: Int) {
        if (input.key("Backspace", mods)) return
        val now = SystemClock.elapsedRealtime()
        if (now - backspaceToastAt < BACKSPACE_TOAST_GAP_MS) return
        backspaceToastAt = now
        toast(NOT_READY)
    }

    private var backspaceToastAt = -BACKSPACE_TOAST_GAP_MS

    /** 只有 Codex 窗口的字号按钮带专用标记，实体键盘和普通快捷键仍走 sendKey。 */
    fun fontZoom(step: FontZoom) {
        val window = _state.value.current ?: return
        if (window.isScreen) return
        if (!input.fontZoom(step, window.isCodex)) toast(NOT_READY)
    }

    // ------------------------------------------------------------------ 实体键盘、手机剪贴板

    /**
     * 画面页登记的实体键盘处理（docs/04"实体键盘和鼠标"）：MainActivity 收到按键时先交给它，返回 true 表示已经发给电脑，
     * 不再交给界面。画面页在显示时登记、离开时撤掉；输入框有焦点时它返回 false，字照常打进输入框
     */
    var hardwareKeys: ((KeyEvent) -> Boolean)? = null

    /**
     * 实体键盘（蓝牙、USB）的一个按键事件：连着画面时直接发给电脑，返回是否处理了。
     * 软键盘、adb 注入的（虚拟设备）、音量键这类非字母键盘的、不认识的键都不管，交给系统
     */
    fun onHardwareKey(e: KeyEvent): Boolean {
        val device = e.device ?: return false
        if (device.isVirtual || !e.isFromSource(InputDevice.SOURCE_KEYBOARD)) return false
        if (device.keyboardType != InputDevice.KEYBOARD_TYPE_ALPHABETIC) return false
        if (peer?.inputOpen != true) return false
        val ctrl = e.isCtrlPressed
        val alt = e.isAltPressed
        // Ctrl+Alt 同按是 AltGr，带着它们算出打的字；否则去掉 Ctrl、Alt、Win，只留 Shift、大写锁定、数字锁定
        val typed = if (ctrl && alt) e.getUnicodeChar(e.metaState) else e.getUnicodeChar(e.metaState and SHORTCUT_META.inv())
        val action = HardwareKeys.map(e.keyCode, ctrl, e.isShiftPressed, alt, e.isMetaPressed, e.getUnicodeChar(0), typed)
            ?: return false
        // 松开：按下时已经发过了，这里只吞掉，免得系统再拿它做别的（比如 Esc 当返回）
        if (e.action != KeyEvent.ACTION_DOWN) return true
        when (action) {
            is KeyAction.Key -> input.key(action.key, action.mods)
            is KeyAction.Text -> input.text(action.text)
            KeyAction.Paste -> if (e.repeatCount == 0) pastePhoneClipboard()
        }
        return true
    }

    /**
     * 实体键盘上按 Ctrl+V：把手机剪贴板里的内容发到电脑，同网页端的粘贴。是图片就当图片发、粘贴进输入框（协议文档 4.5），
     * 是文字就打进去
     */
    private fun pastePhoneClipboard() {
        val clip = readPhoneClipboard()
        if (clip == null) {
            toast("手机剪贴板是空的")
            return
        }
        clipImageUri(clip)?.let {
            sendImage(it)
            return
        }
        val text = runCatching { clip.getItemAt(0).coerceToText(app)?.toString() }.getOrNull().orEmpty()
        when {
            text.isEmpty() -> toast("手机剪贴板里没有文字或图片")
            !input.text(text) -> toast(NOT_READY)
        }
    }

    /** 手机剪贴板里有没有图片：只看说明、不读内容，不会让系统弹"已粘贴"的提示。打开"+"菜单时用来决定显不显示那一项 */
    fun phoneClipboardHasImage(): Boolean = runCatching {
        val d = app.getSystemService(ClipboardManager::class.java)?.primaryClipDescription ?: return false
        (0 until d.mimeTypeCount).any { d.getMimeType(it).startsWith("image/") }
    }.getOrDefault(false)

    /** "+"菜单里的"剪贴板里的图片"：把手机剪贴板里的图片发到电脑，同网页端在页面上粘贴图片 */
    fun pasteClipboardImage() {
        val uri = readPhoneClipboard()?.let(::clipImageUri)
        if (uri == null) toast("手机剪贴板里没有图片") else sendImage(uri)
    }

    /** 读手机剪贴板（安卓 12 起系统会提示一下"已粘贴"），空的返回 null */
    private fun readPhoneClipboard(): ClipData? = runCatching {
        app.getSystemService(ClipboardManager::class.java)?.primaryClip
    }.onFailure { Log.w(TAG, "读手机剪贴板失败", it) }.getOrNull()?.takeIf { it.itemCount > 0 }

    /** 剪贴板第一项是指向图片的地址时返回它（读剪贴板时系统已经给了读这个地址的权限） */
    private fun clipImageUri(clip: ClipData): Uri? {
        val uri = clip.getItemAt(0).uri ?: return null
        val d = clip.description
        val image = (0 until d.mimeTypeCount).any { d.getMimeType(it).startsWith("image/") } ||
            runCatching { app.contentResolver.getType(uri) }.getOrNull()?.startsWith("image/") == true
        return uri.takeIf { image }
    }

    /** 发送文字，[pressEnter] 为真时再按一次回车。返回是否已发出（发出后调用方清空输入框） */
    fun sendText(text: String, pressEnter: Boolean): Boolean {
        if (peer?.inputOpen != true) {
            toast(NOT_READY)
            return false
        }
        // 文件走单独的通道，文字不会排在它后面：这时发出去，路径就落在文字之后了。留在输入框里，等路径粘贴好再发
        if (fileUploading) {
            toast("文件还在发送，等路径粘贴好再发文字")
            return false
        }
        if (text.isNotEmpty()) input.text(text)
        if (pressEnter) input.key("Enter", 0)
        return true
    }

    // ------------------------------------------------------------------ 发图片（协议文档 4.5）

    /** 打开系统选图或选文件界面之前调用 */
    fun beginPick() {
        picking = true
    }

    /** 选图界面返回后调用；[uri] 为 null 表示用户取消了 */
    fun endPickImage(uri: Uri?) {
        picking = false
        pickGuardJob?.cancel()
        if (uri != null) sendImage(uri)
    }

    private fun sendImage(uri: Uri) {
        if (downloading) {
            toast("文件还在下载")
            return
        }
        if (uploadJob?.isActive == true) {
            toast(if (fileUploading) "文件还在发送" else "上一张图片还在发送")
            return
        }
        if (peer?.inputOpen != true) {
            toast(NOT_READY)
            return
        }
        uploadJob = scope.launch {
            update { it.copy(upload = UploadProgress(preparing = true)) }
            try {
                val image = try {
                    withContext(Dispatchers.Default) { ImagePrep.prepare(app, uri) }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Log.w(TAG, "读取图片失败", e)
                    toast("读取图片失败")
                    return@launch
                }
                if (image.bytes.size > ImagePrep.MAX_BYTES) {
                    toast("图片太大了")
                    return@launch
                }
                Log.i(TAG, "发送图片 ${image.width}x${image.height} ${image.mime} ${image.bytes.size / 1024} KB")
                toast(transferImage(image.bytes, image.mime))
            } finally {
                update { it.copy(upload = null) }
            }
        }
    }

    /** 分块发出图片并等电脑的回执，返回给用户看的结果 */
    private suspend fun transferImage(bytes: ByteArray, mime: String): String {
        val s = peer?.takeIf { it.inputOpen } ?: return NOT_READY
        val id = java.lang.Long.toString(System.nanoTime() and 0xffffffffffL, 36)
        val waiter = CompletableDeferred<String>()
        imageWaiters[id] = waiter
        try {
            if (!s.sendInput(InputEvents.imageBegin(id, mime, bytes.size))) return NOT_READY
            var offset = 0
            while (offset < bytes.size) {
                if (peer !== s || !s.inputOpen) return errorText("closed")
                // 排队的数据太多就等一等，既不撑爆通道的缓冲，进度条也更接近实际
                if (s.bufferedAmount() > MAX_BUFFERED) {
                    delay(10)
                    continue
                }
                val n = minOf(IMAGE_CHUNK, bytes.size - offset)
                if (!s.sendBinary(bytes, offset, n)) return errorText("closed")
                offset += n
                update { it.copy(upload = UploadProgress(offset.toLong(), bytes.size.toLong())) }
            }
            if (!s.sendInput(InputEvents.imageEnd(id))) return errorText("closed")
            update { it.copy(upload = UploadProgress(bytes.size.toLong(), bytes.size.toLong(), pasting = true)) }
            val code = withTimeoutOrNull(IMAGE_REPLY_TIMEOUT_MS) { waiter.await() }
                ?: return "电脑没有回应，电脑上的被控端可能需要更新"
            return if (code == IMAGE_OK) "图片已粘贴到输入框" else errorText(code)
        } finally {
            imageWaiters.remove(id)
        }
    }

    // ------------------------------------------------------------------ 发文件（协议文档 4.8）

    /** 正在发文件，还没等到电脑的回执 */
    private val fileUploading: Boolean get() = uploadJob?.isActive == true && _state.value.upload?.fileName != null

    /** 选文件之前检查：电脑上的被控端能不能收。不能时提示原因，返回 false */
    fun canSendFile(): Boolean {
        val reason = transferBusyText() ?: when {
            peer?.inputOpen != true -> NOT_READY
            _state.value.fileMax == null -> "电脑上的被控端版本太旧，更新到 0.9.0 以后才能发文件"
            else -> null
        }
        reason?.let(::toast)
        return reason == null
    }

    /** 选文件界面返回后调用；[uri] 为 null 表示用户取消了 */
    fun endPickFile(uri: Uri?) {
        picking = false
        pickGuardJob?.cancel()
        if (uri != null) sendFile(uri)
    }

    /** 进度条上的"取消"：不发了，电脑删掉已经收到的部分 */
    fun cancelUpload() {
        val job = uploadJob ?: return
        if (!job.isActive || _state.value.upload?.fileName == null || _state.value.upload?.pasting == true) return
        job.cancel()
        toast("已取消发送")
    }

    private fun sendFile(uri: Uri) {
        if (!canSendFile()) return
        val s = peer ?: return
        val max = _state.value.fileMax ?: return
        uploadJob = scope.launch {
            update { it.copy(upload = UploadProgress(preparing = true, fileName = "")) }
            var source: FileSource? = null
            try {
                source = try {
                    withContext(Dispatchers.IO) { FileSource.from(app, uri, max) }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: FileSource.TooLarge) {
                    toast("「${e.name}」太大了，最大 ${FileUploads.limitText(max)}")
                    return@launch
                } catch (e: Exception) {
                    ensureActive()
                    Log.w(TAG, "读取文件失败", e)
                    toast("读取文件失败")
                    return@launch
                }
                Log.i(TAG, "发送文件，${source.size / 1024} KB")
                toast(transferFile(s, source))
            } finally {
                source?.release()
                update { it.copy(upload = null) }
            }
        }
    }

    /**
     * 经 file 通道分块发出文件并等电脑的回执，返回给用户看的结果。
     * 一边发一边算 SHA-256，发完交给电脑核对。中途取消、出错时告诉电脑删掉收到的部分。
     */
    private suspend fun transferFile(s: PeerSession, src: FileSource): String {
        val total = src.size
        val name = src.name
        var shown = UploadProgress(0, total, fileName = name)
        update { it.copy(upload = shown) }
        var lastShown = 0L
        fun progress(done: Long, force: Boolean = false) {
            val now = SystemClock.elapsedRealtime()
            if (!force && now - lastShown < 100) return
            lastShown = now
            shown = shown.copy(sent = done)
            update { it.copy(upload = shown) }
        }

        if (!s.openFileChannel()) return "没能和电脑建立传文件的通道"
        val openBy = SystemClock.elapsedRealtime() + FileUploads.OPEN_TIMEOUT_MS
        while (!s.fileOpen) {
            if (peer !== s || s.fileClosed) return FILE_CLOSED
            if (SystemClock.elapsedRealtime() > openBy) return "没能和电脑建立传文件的通道"
            delay(20)
        }

        val id = "f" + java.lang.Long.toString(System.nanoTime() and 0xffffffffffL, 36)
        val waiter = CompletableDeferred<FileReply>()
        fileWaiters[id] = waiter
        var ended = false
        try {
            if (!s.sendFileText(InputEvents.fileBegin(id, name, total))) return FILE_CLOSED
            val digest = MessageDigest.getInstance("SHA-256")
            val stall = StallWatch(FileUploads.STALL_MS)
            val buf = ByteArray(FileUploads.READ_BLOCK)
            var handed = 0L
            src.open().use { input ->
                while (true) {
                    val n = withContext(Dispatchers.IO) { input.read(buf) }
                    if (n < 0) break
                    if (handed + n > total) return "文件在发送过程中变了，没有发完"
                    digest.update(buf, 0, n)
                    var off = 0
                    while (off < n) {
                        if (peer !== s || !s.fileOpen) return FILE_CLOSED
                        // 电脑可能中途就回了错误（比如磁盘不够），不用再发了
                        if (waiter.isCompleted) return fileReplyText(waiter.await())
                        val buffered = s.fileBufferedAmount()
                        val delivered = FileUploads.delivered(handed, buffered)
                        if (stall.stalled(delivered, SystemClock.elapsedRealtime())) return "传输卡住了，文件没有发完"
                        if (buffered > FileUploads.MAX_BUFFERED) {
                            progress(delivered)
                            delay(10)
                            continue
                        }
                        val len = minOf(FileUploads.CHUNK, n - off)
                        if (!s.sendFileBinary(buf, off, len)) return FILE_CLOSED
                        off += len
                        handed += len
                    }
                    progress(FileUploads.delivered(handed, s.fileBufferedAmount()))
                }
            }
            if (handed != total) return "文件在发送过程中变了，没有发完"
            if (!s.sendFileText(InputEvents.fileEnd(id, FileUploads.hex(digest.digest())))) return FILE_CLOSED
            ended = true
            // 通道里排着的还在往外发，进度条跟着走到头
            while (!waiter.isCompleted) {
                val buffered = s.fileBufferedAmount()
                if (buffered == 0L) break
                if (peer !== s || !s.fileOpen) return FILE_CLOSED
                val delivered = FileUploads.delivered(handed, buffered)
                if (stall.stalled(delivered, SystemClock.elapsedRealtime())) return "传输卡住了，文件没有发完"
                progress(delivered)
                delay(20)
            }
            progress(total, force = true)
            shown = shown.copy(pasting = true)
            update { it.copy(upload = shown) }
            val reply = withTimeoutOrNull(FileUploads.REPLY_TIMEOUT_MS) { waiter.await() }
                ?: return "电脑没有回应，不知道文件存好没有"
            if (reply.code == "closed") return "画面连接断开了，没等到电脑确认文件存好没有"
            return fileReplyText(reply)
        } finally {
            fileWaiters.remove(id)
            // 走输入通道：file 通道里可能还排着上百 KB 的数据，取消排在后面要等它们发完才到
            if (!ended && peer === s) s.sendInput(InputEvents.fileCancel(id))
        }
    }

    private fun fileReplyText(r: FileReply): String {
        val path = r.path ?: return when (r.code) {
            "closed" -> FILE_CLOSED
            else -> errorText(r.code ?: "unknown")
        }
        val shown = r.name ?: path.substringAfterLast('\\')
        if (r.pasted) return "「$shown」已存到电脑，路径已粘贴到输入框"
        if (r.code == "codex-changed") return "「$shown」已存到电脑，路径未粘贴。${errorText(r.code)}"
        // 放进手机上的输入框：电脑能操作了（比如解锁以后），用户接着写要说的话，点"发送"连路径一起发出去
        _inputFill.tryEmit(FileUploads.pathForInput(path))
        return "「$shown」已存到电脑，但路径没能粘贴（${FileUploads.pasteFailureText(r.code)}），已放进下面的输入框，接着写要说的话再点发送"
    }

    // ------------------------------------------------------------------ 下载电脑上的文件（协议文档 4.10）

    private val downloading: Boolean get() = downloadJob?.isActive == true

    /** 正在发图片、发文件或者下载文件时的提示（同一时间只做一件），都没在做时为 null */
    private fun transferBusyText(): String? = when {
        downloading -> "文件还在下载"
        uploadJob?.isActive == true -> if (fileUploading) "上一个文件还在发送" else "图片还在发送"
        else -> null
    }

    /**
     * 能拿来下载的画面连接：连着、input 通道开着。有它就用它的 file 通道（0.9.54 以前的被控端只认这条路，也省一次建连接）；
     * 没有（停在会话列表、画面还没连上）就为下载另建一条文件连接（[receiveViaLink]）
     */
    private fun videoPeerForDownload(): PeerSession? = peer?.takeIf { it.inputOpen }

    /** 连着画面时电脑经 file-caps 说的能不能下：被控端太旧（0.9.43 以前）、电脑上关了下载时提示原因，返回 false */
    private fun videoCanDownload(): Boolean {
        val reason = when (_state.value.getMax) {
            null -> "电脑上的被控端版本太旧，更新到 ${FileDownloads.MIN_HOST_VERSION} 以后才能下载文件"
            0L -> FileDownloads.DISABLED_TEXT
            else -> return true
        }
        toast(reason)
        return false
    }

    /**
     * 这台电脑的操作菜单里的"下载电脑上的文件"（会话列表页、画面页都有）：打开浏览界面，从上次看的目录（没有就从最上一层）开始。
     * 浏览走信令通道，不用连着画面。连着画面时先看 file-caps，不能下就不打开；没连着时能不能下看列表回执（[browseFiles]）
     */
    fun openDownloads() {
        transferBusyText()?.let {
            toast(it)
            return
        }
        val host = hostCommandTarget() ?: return
        if (videoPeerForDownload() != null && !videoCanDownload()) return
        if (host != downloadDirHost) {
            downloadDir = ""
            downloadDirHost = host
        }
        update { it.copy(downloadBrowse = DownloadBrowse(host, byTime = downloadByTime)) }
        browseFiles(downloadDir, fallbackTop = downloadDir.isNotEmpty())
    }

    fun closeDownloads() {
        fileListReq = ""
        if (_state.value.downloadBrowse != null) update { it.copy(downloadBrowse = null) }
    }

    /**
     * 在"下载电脑上的文件"界面里打开电脑上的一个目录（[path] 为空串是最上一层）。
     * [fallbackTop]：打不开时（删掉了）改从最上一层开始，用于回到上次看的目录
     */
    fun browseFiles(path: String, fallbackTop: Boolean = false) {
        val b = _state.value.downloadBrowse ?: return
        val req = "f${++hostCmdSeq}"
        fileListReq = req
        update { it.copy(downloadBrowse = b.copy(loadingPath = path, lastPath = path, error = null)) }
        scope.launch {
            val r = hostCmdReply(b.host, req, Protocol.listDirs(b.host, path, req, files = true), DIR_REPLY_TIMEOUT_MS)
            if (fileListReq != req) return@launch
            val cur = _state.value.downloadBrowse?.takeIf { it.host == b.host } ?: return@launch
            val ok = r?.takeIf { it.ok }
            val old = ok != null && FileDownloads.hostTooOld(ok.body)
            val listing = if (old) null else ok?.let { FileDownloads.parseListing(it.body) }
            if (listing == null && fallbackTop && !old && r?.code != "bad-op") {
                browseFiles("")
                return@launch
            }
            // 没连着画面、电脑又不认文件连接（0.9.54 以前的被控端）：在这里下不了，直接说明，不让用户翻了半天点了文件才知道
            if (listing != null && FileDownloads.linkUnsupported(listing, viaVideo = videoPeerForDownload() != null)) {
                val text = FileDownloads.linkUnsupportedText(remotePage = _state.value.screen == Screen.Remote)
                update { it.copy(downloadBrowse = cur.copy(listing = null, loadingPath = null, error = text)) }
                return@launch
            }
            if (listing != null) downloadDir = listing.path
            val error = when {
                listing != null -> null
                old -> FileDownloads.UNSUPPORTED_TEXT
                else -> FileDownloads.listErrorText(if (ok != null) "failed" else r?.code)
            }
            update { it.copy(downloadBrowse = cur.copy(listing = listing ?: cur.listing, loadingPath = null, error = error)) }
        }
    }

    /** 上一级；正在打开、打开失败时先回到正在看的目录；已经在最上一层就关掉界面 */
    fun downloadsUp() {
        val b = _state.value.downloadBrowse ?: return
        val listing = b.listing
        if ((b.error != null || b.loadingPath != null) && listing != null) {
            fileListReq = ""
            update { it.copy(downloadBrowse = b.copy(error = null, loadingPath = null)) }
            return
        }
        val parent = listing?.parent
        if (listing == null || parent == null) closeDownloads() else browseFiles(parent)
    }

    fun setDownloadSort(byTime: Boolean) {
        downloadByTime = byTime
        update { s -> s.copy(downloadBrowse = s.downloadBrowse?.copy(byTime = byTime)) }
    }

    /**
     * 在浏览界面里点了目录 [dir] 下的文件 [f]：关掉界面，下载到手机。
     * 连着画面就走画面连接的 file 通道；没连着就为它建一条文件连接，下完关掉（协议文档 4.10"不连画面下载"）
     */
    fun downloadFile(dir: String, f: RemoteFile) {
        transferBusyText()?.let {
            toast(it)
            return
        }
        val b = _state.value.downloadBrowse ?: return
        val host = b.host
        if (host != hostId || !authed || !_state.value.hostOnline) {
            toast("这台电脑不在线")
            return
        }
        val video = videoPeerForDownload()
        if (video != null && !videoCanDownload()) return
        val listingMax = b.listing?.getMax
        if (video == null && listingMax == null) {
            // 打开浏览界面以后画面断了，电脑又不认文件连接
            toast(FileDownloads.linkUnsupportedText(remotePage = _state.value.screen == Screen.Remote))
            return
        }
        if (video == null && listingMax == 0L) {
            toast(FileDownloads.DISABLED_TEXT)
            return
        }
        val max = FileDownloads.browseMax(video != null, _state.value.getMax, listingMax)
        if (max > 0 && f.size > max) {
            toast("「${f.name}」太大了，最大 ${FileUploads.limitText(max)}")
            return
        }
        val path = NewEnv.join(dir, f.name)
        val viaLink = video == null
        closeDownloads()
        savedDownload = null
        downloadJob = scope.launch {
            update { it.copy(download = DownloadProgress(f.name, viaLink = viaLink)) }
            var saved = false
            try {
                Log.i(TAG, "下载文件，${f.size / 1024} KB${if (viaLink) "，走文件连接" else ""}")
                val r = if (video != null) {
                    receiveFile(video, path, max, viaLink = false) { peer === video }
                } else {
                    receiveViaLink(host, path, f.size)
                }
                val file = r.file
                if (file == null) {
                    toast(r.text)
                } else {
                    saved = true
                    savedDownload = file
                    update { it.copy(download = DownloadProgress(r.name, r.size, r.size, started = true, done = true, where = file.whereText)) }
                }
            } finally {
                if (!saved) update { it.copy(download = null) }
            }
        }
    }

    /** 进度条上的"取消" */
    fun cancelDownload() {
        val job = downloadJob ?: return
        if (!job.isActive) return
        job.cancel()
        toast("已取消下载")
    }

    /** 下完的那一条上的"打开"：交给手机上能打开这种文件的 App */
    fun openDownloaded() {
        val d = savedDownload ?: return
        try {
            app.startActivity(d.openIntent())
            dismissDownloaded()
        } catch (e: Exception) {
            Log.w(TAG, "打开下载的文件失败", e)
            toast("手机上没有能打开这种文件的 App，可以到${d.whereText}里找它")
        }
    }

    /** 下完的那一条上的"关闭" */
    fun dismissDownloaded() {
        savedDownload = null
        update { it.copy(download = it.download?.takeIf { d -> !d.done }) }
    }

    /** 下载的结果：[file] 不为 null 时存好了（[name] 是实际存下的文件名，[size] 是大小），否则 [text] 是给用户看的原因 */
    private class Received(val file: PhoneDownload?, val text: String, val name: String = "", val size: Long = 0)

    /** 建文件连接的结果：[session] 不为 null 时建好了，[getMax] 是电脑说的下载上限；否则 [text] 是给用户看的原因 */
    private class LinkOpened(val session: PeerSession?, val getMax: Long = 0L, val text: String = "")

    /**
     * 没连着画面时下载 [path]（[size] 是列表里写的大小）：向 [host] 要一条文件连接，经它收文件，
     * 收完、没成、取消了都把它关掉（协议文档 4.10"不连画面下载"）
     */
    private suspend fun receiveViaLink(host: String, path: String, size: Long): Received {
        try {
            val opened = openFileLink(host)
            val s = opened.session ?: return Received(null, opened.text)
            val max = opened.getMax
            if (max == 0L) return Received(null, FileDownloads.DISABLED_TEXT)
            if (size > max) return Received(null, FileDownloads.errorText("file-too-large", max))
            return receiveFile(s, path, max, viaLink = true) { fileLink === s }
        } finally {
            closeFileLink(sendStop = true)
        }
    }

    /**
     * 向 [host] 发 file-link，等它的回执和带 link 的 offer（谁先到不一定，offer 在 [onFileLinkOffer] 里接），
     * 再等连接连通、电脑经 input 通道发来 file-caps。从发出算起最多等 [FileDownloads.LINK_OPEN_TIMEOUT_MS]
     */
    private suspend fun openFileLink(host: String): LinkOpened {
        closeFileLink(sendStop = true)
        val req = "k${++hostCmdSeq}"
        val opening = FileLinkOpening(host, req)
        fileLinkOpening = opening
        val started = SystemClock.elapsedRealtime()
        val r = hostCmdReply(host, req, Protocol.hostCmd(host, "file-link", req), FileDownloads.LINK_REPLY_TIMEOUT_MS)
        // 等回执的时候不要了（换了电脑、断线、切到后台太久）
        if (fileLinkOpening !== opening) return LinkOpened(null, text = FileDownloads.LINK_CLOSED_TEXT)
        if (r == null) return LinkOpened(null, text = FileDownloads.linkErrorText(if (authed) null else "closed"))
        if (!r.ok) return LinkOpened(null, text = FileDownloads.linkErrorText(r.code))
        fileLinkConfirmed = true
        val left = FileDownloads.LINK_OPEN_TIMEOUT_MS - (SystemClock.elapsedRealtime() - started)
        val getMax = withTimeoutOrNull(left.coerceAtLeast(1L)) { opening.ready.await() }
        val s = fileLink
        // 没连通、等的时候被关掉了（电脑下线、和服务器断了）都算没建起来
        if (getMax == null || s == null || fileLinkOpening !== opening) return LinkOpened(null, text = FileDownloads.LINK_FAILED_TEXT)
        fileLinkOpening = null
        return LinkOpened(s, getMax)
    }

    /**
     * 电脑发来文件连接的 offer（带 link）：是正在等的那一次（req 对得上）就接上。
     * 不是在等的（取消了、迟到的）不理：电脑那条 2 分钟没有下载会自己关掉
     */
    private fun onFileLinkOffer(msg: Incoming.Offer) {
        val opening = fileLinkOpening ?: return
        if (msg.host != opening.host || msg.req != opening.req || fileLink != null) return
        fileLinkConfirmed = true
        val session = try {
            PeerSession(rtc, iceServers, fileLinkCallbacks)
        } catch (e: Exception) {
            Log.e(TAG, "创建文件连接失败", e)
            opening.ready.complete(null)
            return
        }
        fileLink = session
        fileLinkHost = msg.host
        session.acceptOffer(
            msg.sdp,
            onAnswer = { sdp -> if (fileLink === session) signaling.send(Protocol.answer(msg.host, sdp, Protocol.LINK_FILE)) },
            onError = { err ->
                Log.e(TAG, "文件连接：$err")
                if (fileLink === session) opening.ready.complete(null)
            },
        )
    }

    /** 文件连接的回调：只管 ICE、连没连上、电脑说的下载上限；它没有画面，也不发输入，别的都用不着 */
    private val fileLinkCallbacks = object : PeerSession.Callbacks {
        override fun onLocalIce(session: PeerSession, candidate: IceCandidateSpec) {
            val host = fileLinkHost
            if (session === fileLink && host != null) signaling.send(Protocol.ice(host, candidate, Protocol.LINK_FILE))
        }

        override fun onConnectionState(session: PeerSession, state: PeerConnection.PeerConnectionState) {
            if (session !== fileLink) return
            Log.i(TAG, "文件连接：$state")
            if (state != PeerConnection.PeerConnectionState.FAILED && state != PeerConnection.PeerConnectionState.CLOSED) return
            // 没建起来：不等了。建好以后断的：关掉，正在收文件的那边（receiveFile）随即发现、提示"连接断开了"
            fileLinkOpening?.ready?.complete(null)
            scope.launch { if (fileLink === session) closeFileLink(sendStop = true) }
        }

        override fun onFileCaps(session: PeerSession, max: Long, getMax: Long?) {
            if (session === fileLink) fileLinkOpening?.ready?.complete(getMax ?: 0L)
        }

        override fun onVideoTrack(session: PeerSession, track: VideoTrack) = Unit
        override fun onInputError(session: PeerSession, code: String) = Unit
        override fun onImageReply(session: PeerSession, reply: ImageReply) = Unit
        override fun onLockState(session: PeerSession, state: LockState) = Unit
        override fun onUnlockResult(session: PeerSession, result: UnlockResult) = Unit
        override fun onTileState(session: PeerSession, state: TileState) = Unit
        override fun onInputCaps(session: PeerSession, caps: InputCaps) = Unit
        override fun onVideoAck(session: PeerSession, on: Boolean) = Unit
        override fun onFileReply(session: PeerSession, reply: FileReply) = Unit
        override fun onClipboardText(session: PeerSession, text: String) = Unit
        override fun onClipboardSkipped(session: PeerSession, code: String) = Unit
    }

    /**
     * 关掉文件连接（没有就什么都不做）；正在建的也不等了。[sendStop]：告诉电脑也关掉，
     * 只在知道它认文件连接以后才发（见 [fileLinkConfirmed]）；信令已经断了、电脑下线了的不用发
     */
    private fun closeFileLink(sendStop: Boolean) {
        val opening = fileLinkOpening
        fileLinkOpening = null
        opening?.ready?.complete(null)
        val s = fileLink
        val host = fileLinkHost ?: opening?.host
        fileLink = null
        fileLinkHost = null
        if (sendStop && fileLinkConfirmed && authed && host != null) signaling.send(Protocol.stop(host, Protocol.LINK_FILE))
        fileLinkConfirmed = false
        s?.close()
    }

    /**
     * 经 [s] 的 file 通道向电脑要文件 [path]，边收边写进手机（写文件在 IO 线程上），收齐、核对过再存好。
     * [s] 是画面连接，或者文件连接（[viaLink]）；[alive] 说它还是不是现在用着的那条。
     * [max] 是能下载的上限（文件太大时的提示里用）。中途取消、出错时告诉电脑别发了，删掉写了一半的
     */
    private suspend fun receiveFile(s: PeerSession, path: String, max: Long, viaLink: Boolean, alive: () -> Boolean): Received {
        val closedText = if (viaLink) FileDownloads.LINK_CLOSED_TEXT else FileDownloads.CLOSED_TEXT
        if (!s.openFileChannel()) return Received(null, "没能和电脑建立传文件的通道")
        val openBy = SystemClock.elapsedRealtime() + FileUploads.OPEN_TIMEOUT_MS
        while (!s.fileOpen) {
            if (!alive() || s.fileClosed) return Received(null, closedText)
            if (SystemClock.elapsedRealtime() > openBy) return Received(null, "没能和电脑建立传文件的通道")
            delay(20)
        }

        val getId = "g" + java.lang.Long.toString(System.nanoTime() and 0xffffffffffL, 36)
        val events = Channel<DownloadEvent>(Channel.UNLIMITED)
        val sink = object : PeerSession.DownloadSink {
            override val id: String = getId
            override fun onEvent(event: DownloadEvent) {
                events.trySend(event)
            }
        }
        val receiver = DownloadReceiver { name, _ -> PhoneDownload.create(app, name) }
        var ok = false
        if (!s.startDownload(sink, InputEvents.get(getId, path))) return Received(null, closedText)
        try {
            var lastAt = SystemClock.elapsedRealtime()
            var lastShown = 0L
            var result: DownloadResult? = null
            while (result == null) {
                // 没有新消息时隔一会儿再看。不用带超时的 receive：超时取消的那一刻刚好到的一块会被丢掉，文件就对不上了
                val first = events.tryReceive().getOrNull() ?: run {
                    delay(15)
                    events.tryReceive().getOrNull()
                }
                val now = SystemClock.elapsedRealtime()
                if (first == null) {
                    if (!alive() || !s.fileOpen) return Received(null, closedText)
                    if (now - lastAt > FileDownloads.STALL_MS) {
                        return Received(null, if (receiver.started) "传输卡住了，文件没有下完" else "电脑没有回应，电脑上的被控端可能需要更新")
                    }
                    continue
                }
                lastAt = now
                // 把队列里已经到了的一起处理（最多约 1 MB），省得每 16 KB 切一次线程
                result = withContext(Dispatchers.IO) {
                    var e: DownloadEvent? = first
                    var r: DownloadResult? = null
                    var n = 0
                    while (e != null && r == null) {
                        r = try {
                            receiver.accept(e)
                        } catch (x: Exception) {
                            Log.w(TAG, "写下载的文件失败", x)
                            DownloadResult.Failed("save-failed")
                        }
                        e = if (r == null && ++n < 64) events.tryReceive().getOrNull() else null
                    }
                    r
                }
                if (receiver.started && (now - lastShown >= 100 || result != null)) {
                    lastShown = now
                    update { it.copy(download = DownloadProgress(receiver.name, receiver.got, receiver.size, started = true, viaLink = viaLink)) }
                }
            }
            val r = result
            if (r is DownloadResult.Failed) return Received(null, FileDownloads.errorText(r.code, max))
            val target = receiver.target ?: return Received(null, FileDownloads.errorText("file-bad"))
            try {
                withContext(Dispatchers.IO) { receiver.finish(true) }
            } catch (e: Exception) {
                Log.w(TAG, "存下载的文件失败", e)
                return Received(null, FileDownloads.errorText("save-failed"))
            }
            ok = true
            val name = withContext(Dispatchers.IO) { target.savedName() }
            return Received(target, "", name, receiver.size)
        } finally {
            s.endDownload(sink)
            events.close()
            if (!ok) {
                // 走输入通道：file 通道里可能还排着电脑发来的数据
                if (alive()) s.sendInput(InputEvents.getCancel(getId))
                withContext(NonCancellable + Dispatchers.IO) { receiver.finish(false) }
            }
        }
    }

    // ------------------------------------------------------------------ 操作电脑：窗口平铺、锁定与解锁（协议文档 4.6、4.7、2.9）

    /**
     * 给电脑发一条和具体窗口无关的命令。连着画面时走数据通道（[viaPeer]，旧版被控端只认这条路）；
     * 没连画面时走信令通道（协议文档 2.9，被控端 0.9.6 起），停在会话列表也能用。
     * 发不出去时提示原因，返回 false
     */
    private fun sendHostCommand(op: String, viaPeer: String): Boolean {
        if (peer?.sendInput(viaPeer) == true) return true
        val host = hostCommandTarget() ?: return false
        if (signaling.send(Protocol.hostCmd(host, op))) return true
        toast("这台电脑不在线")
        return false
    }

    /** 能经信令通道收命令的那台电脑；不行时提示原因（或者交给 [onFail]），返回 null */
    private fun hostCommandTarget(onFail: (String) -> Unit = ::toast): String? {
        val host = hostId
        val reason = when {
            host == null || !authed || !_state.value.hostOnline -> "这台电脑不在线"
            host in hostStates -> return host
            // 旧版被控端只能走画面连接：在画面页是画面还没连上，在会话列表是它不认这种命令
            _state.value.screen == Screen.Remote -> NOT_READY
            else -> HostCommands.UNSUPPORTED_TOAST
        }
        onFail(reason)
        return null
    }

    /** [op]：arrange 立即重排、raise 全部提到最前、pause 暂停、resume 恢复 */
    fun tile(op: String) {
        if (!sendHostCommand(op, InputEvents.tile(op))) return
        when (op) {
            "arrange" -> toast("已让电脑重排窗口")
            "raise" -> toast("已把所有会话窗口提到最前")
        }
    }

    /** 锁定 [host]（确认框打开时选的电脑）。只在用户明确点了才发；断开连接不会锁定。选的电脑换了就不发 */
    fun lockPc(host: String) {
        if (host != hostId) {
            toast(HostCommands.HOST_CHANGED_TEXT)
            return
        }
        sendHostCommand("lock", InputEvents.lockNow())
    }

    /**
     * 开、关隐私屏（docs/11 第 4.4 节，被控端 0.9.32 起）：开是电脑的显示器盖上黑幕、挡住电脑前的键盘鼠标，
     * 关只撤黑幕。被控端 0.9.33 起把开关记在电脑上，锁着时也接受：开着的话下次从手机解锁时盖上。
     * 经信令通道发，等回执；开着没有以电脑推来的 host-state 为准
     */
    fun setPrivacy(on: Boolean) {
        val host = hostCommandTarget() ?: return
        val locked = _state.value.pcLocked
        val req = "p${++hostCmdSeq}"
        val waiter = CompletableDeferred<String>().also { hostCmdWaiters[req] = it }
        if (!signaling.send(Protocol.hostCmd(host, "privacy", req, on = on))) {
            hostCmdWaiters.remove(req)
            toast("这台电脑不在线")
            return
        }
        scope.launch {
            val code = withTimeoutOrNull(PRIVACY_REPLY_TIMEOUT_MS) { waiter.await() }
            hostCmdWaiters.remove(req)
            toast(HostCommands.privacyText(on, code, locked))
        }
    }

    /**
     * 用户点了"解锁"（锁屏提示条、菜单）。电脑记着密码（lock.saved）就直接让它用记下的解锁，不弹输入框；
     * 否则弹输入框。输入框绑定点的这一刻选的电脑，免得解错了（协议文档 2.9"记住解锁密码"）
     */
    fun requestUnlock() {
        val s = _state.value
        val host = s.hostId ?: return
        if (s.unlocking) return
        if (s.unlockSaved) unlockWithSaved(host) else showUnlockPrompt(host, note = null)
    }

    fun dismissUnlockPrompt() = update { it.copy(unlockPrompt = null) }

    private fun showUnlockPrompt(host: String, note: String?) {
        val canRemember = hostStates[host]?.canRemember == true
        update { it.copy(unlockPrompt = UnlockPrompt(host, hostName(host), note, canRemember, ++unlockPromptSeq)) }
    }

    private fun hostName(host: String): String? = _state.value.hosts.firstOrNull { it.id == host }?.name

    /**
     * 把用户在输入框里输的 Windows 密码或 PIN 发给 [host] 解锁，手机不保存。[host] 是打开输入框时选的电脑，
     * 现在选的已经不是它就什么都不发（换电脑时输入框已经关掉，这里再核对一次）。[save]：解开以后让电脑记住这个密码
     * （加密后存在服务器上，只有这台电脑解得开），false 时连原来记下的一起删掉，null 时不带（被控端太旧、不认）
     */
    fun unlockPc(host: String, password: String, save: Boolean?) {
        if (password.isEmpty() || _state.value.unlocking) return
        update { it.copy(unlockPrompt = null) }
        if (host != hostId) {
            toast(HostCommands.HOST_CHANGED_TEXT)
            return
        }
        // 记下这次"记住密码"勾没勾，下次打开解锁框照这个来（同网页端）。没显示那个勾时（save 为 null）不动
        if (save != null && save != _state.value.settings.rememberUnlock) {
            val next = _state.value.settings.copy(rememberUnlock = save)
            update { it.copy(settings = next) }
            scope.launch { store.saveSettings(next) }
        }
        val s = peer?.takeIf { it.inputOpen && peerHost == host }
        // 没发出去（公钥还没到、密码太长、电脑不在线…）：把框重新打开，写上原因。输了的密码不留，要重新输
        val reopen: (String) -> Unit = { reason -> showUnlockPrompt(host, reason) }
        // 连着画面：密码走数据通道，端到端加密。没连画面：用电脑给的公钥加密后经服务器转发（协议文档 2.9）
        val waiter = if (s != null) {
            unlockViaPeer(s, reopen) { id -> InputEvents.unlock(id, password, save) }
        } else {
            unlockViaServer(password, save, reopen)
        } ?: return
        awaitUnlock(waiter, viaSaved = false) { code -> toast(unlockResultText(code)) }
    }

    /**
     * 让电脑用记下的密码解锁，不带密码。只试一次（Windows 和解锁服务都限制输错的次数）：
     * 记下的不对了或者没有了就弹输入框让用户手动输，别的错误照常提示、记下的留着
     */
    private fun unlockWithSaved(host: String) {
        val s = peer?.takeIf { it.inputOpen && peerHost == host }
        // 优先走信令通道；电脑没推过状态（连不了信令命令）而画面连着时走数据通道，同样不带密码
        val waiter = if (host !in hostStates && s != null) {
            unlockViaPeer(s, ::toast) { id -> InputEvents.unlockSaved(id) }
        } else {
            unlockViaServer(password = null, save = null, onFail = ::toast)
        } ?: return
        toast("正在用记下的密码解锁${HostCommands.pcLabel(hostName(host))}…")
        awaitUnlock(waiter, viaSaved = true) { code ->
            when {
                // 选的电脑换了就不弹，免得把输入框套到别的电脑上
                HostCommands.needsPassword(code) && hostId == host -> showUnlockPrompt(host, HostCommands.unlockText(code))
                else -> toast(unlockResultText(code))
            }
        }
    }

    private fun unlockResultText(code: String?): String = HostCommands.unlockText(code) ?: errorText(code.orEmpty())

    /** 等解锁的回执，最多 [UNLOCK_REPLY_TIMEOUT_MS]；[onResult] 收到错误码，成功时是 [HostCommands.OK]，没等到是 null */
    private fun awaitUnlock(waiter: CompletableDeferred<String>, viaSaved: Boolean, onResult: (String?) -> Unit) {
        update { it.copy(unlocking = true, unlockingSaved = viaSaved) }
        scope.launch {
            try {
                onResult(withTimeoutOrNull(UNLOCK_REPLY_TIMEOUT_MS) { waiter.await() })
            } finally {
                unlockWaiters.values.remove(waiter)
                hostCmdWaiters.values.remove(waiter)
                update { it.copy(unlocking = false, unlockingSaved = false) }
            }
        }
    }

    /** [message] 按请求 id 生成数据通道上的解锁消息；没发出去时把原因交给 [onFail]、返回 null */
    private fun unlockViaPeer(s: PeerSession, onFail: (String) -> Unit, message: (String) -> String): CompletableDeferred<String>? {
        val id = "u" + java.lang.Long.toString(System.nanoTime() and 0xffffffffffL, 36)
        if (!s.sendInput(message(id))) {
            onFail(NOT_READY)
            return null
        }
        return CompletableDeferred<String>().also { unlockWaiters[id] = it }
    }

    /**
     * 经信令通道解锁当前这台电脑；[password] 为 null 时用电脑记下的密码（不带密文）。
     * 没发出去时把原因交给 [onFail]、返回 null
     */
    private fun unlockViaServer(password: String?, save: Boolean?, onFail: (String) -> Unit): CompletableDeferred<String>? {
        val host = hostCommandTarget(onFail) ?: return null
        val enc = password?.let { p -> encryptPassword(host, p, onFail) ?: return null }
        val req = "u${++hostCmdSeq}"
        val cmd = Protocol.hostCmd(
            host,
            "unlock",
            req,
            enc,
            save = save,
            saved = password == null,
        )
        if (!signaling.send(cmd)) {
            onFail("这台电脑不在线")
            return null
        }
        return CompletableDeferred<String>().also { hostCmdWaiters[req] = it }
    }

    /** 用电脑给的公钥加密密码；不行时把原因交给 [onFail]，返回 null */
    private fun encryptPassword(host: String, password: String, onFail: (String) -> Unit): String? {
        val key = hostStates[host]?.key
        if (key == null) {
            onFail("电脑上的被控端刚启动，还没准备好，过几秒再试")
            return null
        }
        return when (val r = UnlockCipher.encrypt(key, password)) {
            is UnlockCipher.Result.Ok -> r.enc
            UnlockCipher.Result.TooLong -> {
                onFail("密码太长，在这里发不了。请打开一个会话窗口，在画面页解锁")
                null
            }
            UnlockCipher.Result.Failed -> {
                onFail("没能加密密码。请打开一个会话窗口，在画面页解锁")
                null
            }
        }
    }

    /** 删掉电脑记下的解锁密码（被控端 0.9.32 起），经信令通道发、等回执 */
    fun forgetUnlockPassword() {
        val host = hostCommandTarget() ?: return
        val req = "f${++hostCmdSeq}"
        val waiter = CompletableDeferred<String>().also { hostCmdWaiters[req] = it }
        if (!signaling.send(Protocol.hostCmd(host, "forget-password", req))) {
            hostCmdWaiters.remove(req)
            toast("这台电脑不在线")
            return
        }
        scope.launch {
            val code = withTimeoutOrNull(FORGET_REPLY_TIMEOUT_MS) { waiter.await() }
            hostCmdWaiters.remove(req)
            toast(HostCommands.forgetText(code))
        }
    }

    /**
     * 让 [host]（确认框打开时选的电脑）关机（协议文档 2.9 的 shutdown，被控端 0.9.49 起）。只走信令通道，等回执 [SHUTDOWN_REPLY_TIMEOUT_MS]。
     * 选的电脑换了就不发。关机成功后不用做别的：几秒后电脑下线，hosts 里看得到，不在线的提示条（能开机时带"开机"）自己会出来
     */
    fun shutdownPc(host: String) = powerPc(host, HostCommands.Power.Shutdown)

    /**
     * 让 [host]（确认框打开时选的电脑）重启（协议文档 2.9 的 restart，被控端 0.9.50 起），其余同 [shutdownPc]。
     * 重启后电脑先下线，等 Windows 自动登录、被控端自己启动后再上线
     */
    fun restartPc(host: String) = powerPc(host, HostCommands.Power.Restart)

    /** 关机、重启共用：只走信令通道、必须带 req，等回执期间 [AppState.powerPending] 是这台，菜单里这两项不能点 */
    private fun powerPc(host: String, power: HostCommands.Power) {
        if (host != hostId) {
            toast(HostCommands.HOST_CHANGED_TEXT)
            return
        }
        // 上一个关机、重启还在等回执（菜单里已经不能点，这里兜底）
        if (_state.value.powerPending != null) return
        val target = hostCommandTarget() ?: return
        val name = hostName(target)
        val req = "h${++hostCmdSeq}"
        val waiter = CompletableDeferred<String>().also { hostCmdWaiters[req] = it }
        if (!signaling.send(Protocol.hostCmd(target, power.op, req))) {
            hostCmdWaiters.remove(req)
            toast("这台电脑不在线")
            return
        }
        update { it.copy(powerPending = target) }
        scope.launch {
            try {
                val code = withTimeoutOrNull(SHUTDOWN_REPLY_TIMEOUT_MS) { waiter.await() }
                toast(HostCommands.powerText(power, code, name))
            } finally {
                hostCmdWaiters.remove(req)
                update { if (it.powerPending == target) it.copy(powerPending = null) else it }
            }
        }
    }

    // ------------------------------------------------------------------ 开机器（远程开机，docs/14、协议文档 2.12）

    /** 用户在"不在线"的提示条上点了"开机"：让账号下的开机器把 [host] 打开，之后最多等 [Wake.WAIT_MS] 它上线 */
    fun startWake(host: String) {
        if (!authed) {
            toast(Wake.DISCONNECTED_TEXT)
            return
        }
        val s = _state.value
        val h = s.hosts.firstOrNull { it.id == host } ?: return
        if (h.online || s.waking?.host == h.id) return
        clearWaking()
        val req = "w${++wakeSeq}"
        update { it.copy(waking = WakingHost(h.id, req), wakeFailedHost = null) }
        wakeDeadline = SystemClock.elapsedRealtime() + Wake.WAIT_MS
        wakeJob = scope.launch {
            delay(Wake.WAIT_MS)
            // 和服务器断着（在后台、断线）：手上的电脑列表不新，它可能已经上线了。先不下结论，waking 留着，
            // 重连后收到电脑列表时由 checkWaking 按截止时刻判断
            if (authed) wakeGaveUp(h.id)
        }
        if (!signaling.send(Protocol.wake(h.id, req))) {
            clearWaking()
            toast(Wake.DISCONNECTED_TEXT)
        }
    }

    private fun clearWaking() {
        wakeJob?.cancel()
        wakeJob = null
        if (_state.value.waking != null) update { it.copy(waking = null) }
    }

    private fun wakeGaveUp(host: String) {
        if (_state.value.waking?.host != host) return
        clearWaking()
        update { it.copy(wakeFailedHost = host) }
        toast(Wake.gaveUpText(hostName(host)))
    }

    private fun onWakeResult(msg: Incoming.WakeResult) {
        val w = _state.value.waking ?: return
        if (msg.req != w.req) return
        if (msg.ok) {
            update { it.copy(waking = w.copy(sent = true)) }
            toast(Wake.SENT_TEXT)
        } else {
            clearWaking()
            toast(Wake.errorText(msg.code))
        }
    }

    /**
     * 电脑列表变了：正在开的那台上线了就算开好了，没了就不等了；到点时断着线、现在还没上线且过了截止时刻的，算没等到。
     * "上次没等到"的那台后来上线了、或者没了，也不再记着
     */
    private fun checkWaking() {
        val s = _state.value
        val failed = Wake.keepFailedHost(s.wakeFailedHost, s.hosts)
        if (failed != s.wakeFailedHost) update { it.copy(wakeFailedHost = failed) }
        val w = s.waking ?: return
        val h = s.hosts.firstOrNull { it.id == w.host }
        when (Wake.waitOutcome(h, SystemClock.elapsedRealtime(), wakeDeadline)) {
            Wake.WaitOutcome.Gone -> clearWaking()
            Wake.WaitOutcome.Online -> {
                clearWaking()
                toast(Wake.onlineText(h?.name.orEmpty()))
            }
            Wake.WaitOutcome.TimedOut -> wakeGaveUp(w.host)
            Wake.WaitOutcome.Waiting -> Unit
        }
    }

    /** 设置里点了"添加"开机器：向服务器要一个配对码，拿到后弹框说怎么配 */
    fun requestWakerCode() {
        if (!authed) {
            toast(Wake.DISCONNECTED_TEXT)
            return
        }
        wakerCodeAsked = true
        if (!signaling.send(Protocol.wakerCode())) {
            wakerCodeAsked = false
            toast(Wake.DISCONNECTED_TEXT)
        }
    }

    private fun onWakerCode(msg: Incoming.WakerCode) {
        if (!wakerCodeAsked) return
        wakerCodeAsked = false
        if (!msg.ok) {
            toast(Wake.codeErrorText(msg.error))
            return
        }
        update { it.copy(pairingCode = PairingCode(msg.code, msg.expiresIn)) }
    }

    fun dismissPairingCode() = update { it.copy(pairingCode = null) }

    /** 配对码弹框上点了"复制配对码"：放进手机剪贴板，弹框留着（配网时还要看步骤） */
    fun copyPairingCode(code: String) {
        val ok = runCatching {
            val cm = app.getSystemService(ClipboardManager::class.java) ?: error("没有剪贴板服务")
            cm.setPrimaryClip(ClipData.newPlainText("RemoteClaude", code))
        }.onFailure { Log.w(TAG, "写手机剪贴板失败", it) }.isSuccess
        toast(if (ok) "已复制配对码" else "没能复制，请长按文字手动复制")
    }

    /** 设置里确认了移除开机器 [id]：服务器作废它的令牌，再发一份新的开机器列表 */
    fun removeWaker(id: String) {
        if (!authed || !signaling.send(Protocol.wakerRemove(id))) toast(Wake.DISCONNECTED_TEXT)
    }

    // ------------------------------------------------------------------ "全部会话"里折叠环境

    /** 点环境那一行：折叠或展开它下面的会话，记在本机 */
    fun toggleGroup(key: String) {
        val next = _state.value.collapsedGroups.let { if (key in it) it - key else it + key }
        update { it.copy(collapsedGroups = next) }
        scope.launch { store.saveCollapsedGroups(next) }
    }

    // ------------------------------------------------------------------ 设置与统计

    fun updateSettings(transform: (AppSettings) -> AppSettings) {
        val next = transform(_state.value.settings)
        update { it.copy(settings = next) }
        scope.launch { store.saveSettings(next) }
        startStats()
        syncBackgroundService()
    }

    /**
     * 读画面统计：开着统计浮层时每秒一次；关着浮层、电脑收统计（input-caps 的 stats）时每 5 秒一次，只为发 vstats；
     * 两样都不要时不读（旧版被控端、浮层关着时和以前一样）
     */
    private fun startStats() {
        statsJob?.cancel()
        val show = _state.value.settings.showStats
        if (!show) _stats.value = null
        if (peer == null || (!show && !peerCaps.stats)) return
        statsJob = scope.launch {
            while (isActive) {
                val p = peer
                p?.getStats { report -> if (peer === p) onStatsReport(report) }
                delay(if (_state.value.settings.showStats) 1000L else VstatsGate.PERIOD_MS)
            }
        }
    }

    private fun onStatsReport(report: org.webrtc.RTCStatsReport) {
        val s = statsReader.read(report)
        _stats.value = if (_state.value.settings.showStats) s else null
        // 暂停着不发：这段时间本来就没有画面
        if (s == null || !peerCaps.stats || videoPaused) return
        val sample = s.sample ?: return
        val w = vstatsGate.offer(sample, SystemClock.elapsedRealtime()) ?: return
        peer?.sendInput(
            InputEvents.vstats(
                w = s.width,
                h = s.height,
                fps = w.fps,
                kbps = w.kbps,
                rtt = s.rttMs,
                relay = s.relayed,
                codec = s.codec,
                jb = w.jbMs,
                dec = w.decMs,
                impl = s.decoder,
                hw = s.hardware,
                drop = w.drop,
                lost = w.lost,
                freeze = w.freeze,
            )
        )
    }

    // ------------------------------------------------------------------ 工具

    private inline fun update(transform: (AppState) -> AppState) {
        _state.value = transform(_state.value)
    }

    private fun toast(text: String) {
        _messages.tryEmit(text)
    }

    private fun errorText(code: String): String = when (code) {
        "codex-changed" -> "无法核对当前 Codex 聊天，请从「全部会话」重新打开，或从「已打开」手动确认窗口"
        "front-failed" -> "电脑上无法把该窗口切到前台"
        "locked" -> "电脑锁屏了，解锁后才能操作"
        "not-locked" -> "电脑没有锁屏"
        "no-service" -> "电脑上没装解锁服务"
        "bad-service" -> "电脑上的解锁服务要重新安装（版本太旧或没通过核实）"
        "rate-limited" -> "失败次数太多，15 分钟后再试"
        "still-locked" -> "没解开，请检查密码或 PIN"
        "no-logon-screen" -> "没找到电脑的登录界面，没有输入密码"
        "busy" -> "正在解锁，请稍候"
        "failed" -> "解锁失败"
        "covered" -> "点击位置被电脑上的其它窗口挡住了"
        "elevated" -> "电脑上以管理员身份运行的窗口（比如任务管理器）收不到手机的操作；点一下别的窗口会把它最小化"
        "window-gone" -> if (_state.value.current?.isScreen == true) "这块屏幕没有了" else "该窗口已关闭"
        "desktop-off" -> "电脑上关了查看整个桌面（被控端配置里的 desktop）"
        "guard-failed" -> "电脑上没能关掉防录屏，看不了这块屏"
        "guard-on" -> "这块屏被防录屏盖着"
        "capture-failed" -> "采集该窗口失败"
        "host-offline" -> "这台电脑不在线"
        "image-too-large" -> "图片太大了"
        "image-bad" -> "图片数据有误，没能粘贴"
        "image-timeout" -> "图片传输中断了"
        "closed" -> "画面连接断开了，图片没有发出去"
        "file-too-large" -> "文件太大了，电脑不收"
        "file-bad" -> "文件传输出错，电脑没有保存"
        "file-timeout" -> "文件传输中断了"
        "disk-full" -> "电脑的磁盘空间不够了"
        "file-failed" -> "电脑上保存文件失败"
        else -> "操作失败（$code）"
    }

    private fun decodeThumb(dataUrl: String?): ImageBitmap? {
        val comma = dataUrl?.indexOf(',') ?: return null
        if (comma < 0) return null
        return runCatching {
            val bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }.getOrNull()
    }

    private companion object {
        const val TAG = "RemoteController"
        const val NOT_READY = "还没有连上画面"
        /** 输入框空着按删除键、画面又没连上时，"还没有连上画面"隔这么久才再提示一次 */
        const val BACKSPACE_TOAST_GAP_MS = 3000L
        /** 快捷键用的修饰键（Ctrl、Alt、Win）：算打出来的字时去掉 */
        const val SHORTCUT_META = KeyEvent.META_CTRL_MASK or KeyEvent.META_ALT_MASK or KeyEvent.META_META_MASK
        const val INITIAL_BACKOFF_MS = 1000L
        const val MAX_BACKOFF_MS = 10_000L
        const val REFRESH_TIMEOUT_MS = 6000L
        /** 要了显示器列表、电脑回的列表却不带，再等这么久还没有就当被控端是旧版本 */
        const val DESKTOP_PROBE_MS = 2500L
        /** 在后台超过这么久，回来时要重新验证身份 */
        const val LOCK_AFTER_MS = 30_000L
        /** 在选图界面里最多保持连接这么久 */
        const val PICK_GRACE_MS = 120_000L
        /** 正在发文件时切到后台，最多再保持连接这么久，等它发完 */
        const val UPLOAD_GRACE_MS = 10 * 60_000L
        const val FILE_CLOSED = "画面连接断开了，文件没有发完"
        const val IMAGE_CHUNK = 16 * 1024
        const val MAX_BUFFERED = 256 * 1024L
        const val IMAGE_REPLY_TIMEOUT_MS = 20_000L
        const val IMAGE_OK = "ok"
        const val UNLOCK_REPLY_TIMEOUT_MS = 30_000L
        /** 隐私屏：被控端先锁屏再撤最多十几秒 */
        const val PRIVACY_REPLY_TIMEOUT_MS = 20_000L
        const val FORGET_REPLY_TIMEOUT_MS = 15_000L
        /** 关机：被控端让系统 5 秒后关机，马上回执（协议文档 2.9） */
        const val SHUTDOWN_REPLY_TIMEOUT_MS = 10_000L
        /** 等推迟的审批通知时，唤醒锁比到点多拿这么久，免得到点前就放掉 */
        const val ALERT_WAKE_SLACK_MS = 5_000L
        /** 电脑上打开会话最慢要等 Claude 启动、再点几级菜单 */
        const val OPEN_TIMEOUT_MS = 60_000L
        /** Codex 历史聊天打开独立窗口时，电脑可能还在等待新页面载入和核对。 */
        const val CODEX_OPEN_TIMEOUT_MS = 190_000L
        /** 新建环境时列目录、建文件夹等电脑回话最多多久 */
        const val DIR_REPLY_TIMEOUT_MS = 15_000L
        /** 自动检查 App 更新的间隔 */
        const val UPDATE_CHECK_EVERY_MS = 6 * 60 * 60 * 1000L
    }
}
