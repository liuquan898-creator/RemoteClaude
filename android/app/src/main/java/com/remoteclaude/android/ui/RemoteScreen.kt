package com.remoteclaude.android.ui

import android.content.ActivityNotFoundException
import android.os.SystemClock
import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.remoteclaude.android.AppState
import com.remoteclaude.android.Link
import com.remoteclaude.android.RemoteController
import com.remoteclaude.android.RtcPhase
import com.remoteclaude.android.ScreenItem
import com.remoteclaude.android.UploadProgress
import com.remoteclaude.android.files.FileUploads
import com.remoteclaude.android.input.ComposerBackspace
import com.remoteclaude.android.input.FontZoom
import com.remoteclaude.android.protocol.InputEvents
import com.remoteclaude.android.rtc.ConnectTimes
import com.remoteclaude.android.rtc.StatsText
import com.remoteclaude.android.rtc.StreamStats
import com.remoteclaude.android.video.RemoteStageView
import com.remoteclaude.android.windows.HostCommands

/**
 * 按键栏先不显示（用户 2026-11-19："现在感觉没有太大的用处，先把那一条隐藏掉"）。代码都留着，改成 true 就回来。
 * 没有它时：回车是输入框空着点"发送"；换行在手机输入框里直接换；Esc、退格、方向键、Tab、全选、复制、撤销没有替代，
 * 只能在画面上点 Claude 自己的按钮（比如停止按钮）。见 docs/04"远程画面页"
 */
private const val SHOW_KEY_BAR = false

/**
 * 输入栏的"填入"（只填文字、不按回车）看会话窗口时不显示（用户同日："感觉也没有什么太大的作用，也先去掉"）。
 * 看整个桌面时一直显示（用户 2026-12-05："远程电脑桌面的时候，输入框除了发送还要有个填入"，"claude 窗口时候不需要"）：
 * 电脑上当前的窗口不一定是 Claude，搜索框、地址栏这些往往只想填字、不想按回车。改成 true 就两种都显示
 */
private const val SHOW_FILL_BUTTON = false

/** 按键栏，事件见 docs/04-android-client.md 的按键栏表格 */
private data class KeySpec(val label: String, val key: String, val mods: Int = 0)

private val KEYS = listOf(
    KeySpec("Esc", "Escape"),
    KeySpec("回车", "Enter"),
    KeySpec("换行", "Enter", InputEvents.MOD_SHIFT),
    KeySpec("退格", "Backspace"),
    KeySpec("↑", "ArrowUp"),
    KeySpec("↓", "ArrowDown"),
    KeySpec("←", "ArrowLeft"),
    KeySpec("→", "ArrowRight"),
    KeySpec("Tab", "Tab"),
    KeySpec("Shift+Tab", "Tab", InputEvents.MOD_SHIFT),
    KeySpec("Del", "Delete"),
    KeySpec("全选", "a", InputEvents.MOD_CTRL),
    KeySpec("复制", "c", InputEvents.MOD_CTRL),
    KeySpec("粘贴", "v", InputEvents.MOD_CTRL),
    KeySpec("撤销", "z", InputEvents.MOD_CTRL),
)

/**
 * 看整个桌面时（协议文档 2.11）一直显示的按键栏：电脑上没有 Claude 的按钮可点，Esc、Win、切窗口这些只能靠它。
 * Win、Alt+Tab、Win+D 要被控端 0.9.35 起才认
 */
private val DESKTOP_KEYS = listOf(
    KeySpec("Esc", "Escape"),
    KeySpec("Win", "Meta"),
    KeySpec("回车", "Enter"),
    KeySpec("退格", "Backspace"),
    KeySpec("Tab", "Tab"),
    KeySpec("切窗口", "Tab", InputEvents.MOD_ALT),
    KeySpec("显示桌面", "d", InputEvents.MOD_WIN),
    KeySpec("↑", "ArrowUp"),
    KeySpec("↓", "ArrowDown"),
    KeySpec("←", "ArrowLeft"),
    KeySpec("→", "ArrowRight"),
    KeySpec("Del", "Delete"),
    KeySpec("全选", "a", InputEvents.MOD_CTRL),
    KeySpec("复制", "c", InputEvents.MOD_CTRL),
    KeySpec("粘贴", "v", InputEvents.MOD_CTRL),
    KeySpec("撤销", "z", InputEvents.MOD_CTRL),
    KeySpec("右键菜单", "ContextMenu"),
)

/** 供「适应」及调整电脑字号前恢复完整画面使用。 */
private class StageHolder {
    var view: RemoteStageView? = null
}

@Composable
fun RemoteScreen(state: AppState, controller: RemoteController) {
    val stats by controller.stats.collectAsStateWithLifecycle()
    val connectTimes by controller.connectTimes.collectAsStateWithLifecycle()
    var toolsVisible by rememberSaveable { mutableStateOf(true) }
    var showSwitcher by remember { mutableStateOf(false) }
    var showSettings by remember { mutableStateOf(false) }
    var menuOpen by remember { mutableStateOf(false) }
    // 当前这台电脑的操作菜单（从"更多"菜单里的"电脑「名字」"叫出来）
    var hostMenuOpen by remember { mutableStateOf(false) }
    // 调字体大小的那一条：从"更多"菜单里叫出来，点"完成"收起
    var showFontBar by rememberSaveable { mutableStateOf(false) }
    val hostDialogs = rememberHostDialogs()
    var showLeaveConfirm by remember { mutableStateOf(false) }
    var attachOpen by remember { mutableStateOf(false) }
    // 打开"+"菜单时手机剪贴板里有没有图片，有才显示"剪贴板里的图片"
    var clipHasImage by remember { mutableStateOf(false) }
    var text by rememberSaveable { mutableStateOf("") }
    // 输入框空着时按删除键，删的是电脑上的字（docs/04"输入框空着时的删除键"）；把草稿删空的那一串里多出来的不发
    val composerBackspace = remember { ComposerBackspace() }
    val deleteOnEmptyComposer = { mods: Int ->
        if (text.isEmpty() && composerBackspace.onDeleteWhenEmpty(SystemClock.uptimeMillis())) controller.composerBackspace(mods)
    }
    // 输入框有没有焦点：没有时实体键盘打的字直接发给电脑（docs/04"实体键盘和鼠标"）
    var composerFocused by remember { mutableStateOf(false) }
    val focusManager = LocalFocusManager.current
    val stage = remember { StageHolder() }
    val view = LocalView.current
    // 看的是整块显示器（协议文档 2.11），不是某个 Claude 窗口
    val desktop = state.current?.isScreen == true
    val codex = state.current?.isCodex == true
    // 换轨后视频分辨率可能完全相同，此时不能沿用上个窗口的平移和缩放。
    LaunchedEffect(state.hostId, state.current?.hwnd, state.current?.screen, codex) {
        stage.view?.resetZoom()
    }
    val showKeys = SHOW_KEY_BAR || desktop
    // 系统的照片选择器：不用申请相册权限，选完回到这里把图片发给电脑
    val pickImage = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        controller.endPickImage(uri)
    }
    // 系统的文件选择器，任意类型（协议文档 4.8）：也不用申请存储权限
    val pickFile = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        controller.endPickFile(uri)
    }
    // 文件存到电脑了、路径没能粘贴时，控制器把路径放进这个输入框
    LaunchedEffect(Unit) {
        controller.inputFill.collect { path -> text = if (text.isEmpty() || text.endsWith(" ")) text + path else "$text $path" }
    }
    val downloading = state.download?.done == false
    // 正在发文件、经画面连接下载文件时离开画面会断开连接，文件就传不完了，先问一下。
    // 经文件连接下的（在会话列表页开始的、画面没连上时开始的）不受影响，不用问
    val leaveStopsDownload = state.download?.let { !it.done && !it.viaLink } == true
    val leave = {
        if (state.upload?.let { it.fileName != null && !it.pasting } == true || leaveStopsDownload) showLeaveConfirm = true else controller.leaveRemote()
    }

    BackHandler { leave() }

    DisposableEffect(state.settings.keepScreenOn) {
        view.keepScreenOn = state.settings.keepScreenOn
        onDispose { view.keepScreenOn = false }
    }

    // 实体键盘：输入框没有焦点（或收起了）时，按键直接发给电脑；有焦点时照常打进输入框
    val typingInComposer by rememberUpdatedState(composerFocused && toolsVisible)
    DisposableEffect(controller) {
        val handler: (KeyEvent) -> Boolean = { e -> !typingInComposer && controller.onHardwareKey(e) }
        controller.hardwareKeys = handler
        onDispose { if (controller.hardwareKeys === handler) controller.hardwareKeys = null }
    }

    Column(Modifier.fillMaxSize().background(RcColors.Bg).systemBarsPadding().imePadding()) {
        // ---------------------------------------------------------------- 顶栏
        Row(
            modifier = Modifier.fillMaxWidth().height(52.dp).padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = leave) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回会话列表")
            }
            Row(
                modifier = Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable {
                        showSwitcher = true
                        controller.refreshWindows()
                    }
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                StatusDot(statusColor(state))
                Spacer(Modifier.width(8.dp))
                Text(
                    state.current?.title ?: "选择会话",
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Icon(Icons.Default.ArrowDropDown, contentDescription = if (desktop) "切换屏幕" else "切换会话", tint = RcColors.Muted)
            }
            TextButton(onClick = { stage.view?.resetZoom() }) { Text("适应") }
            TextButton(onClick = { toolsVisible = !toolsVisible }) { Text(if (toolsVisible) "收起" else "键盘") }
            Box {
                IconButton(onClick = { menuOpen = true }) { Icon(Icons.Default.MoreVert, contentDescription = "更多") }
                DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                    DropdownMenuItem(
                        text = { Text(if (state.settings.showStats) "隐藏统计信息" else "显示统计信息") },
                        onClick = {
                            menuOpen = false
                            controller.updateSettings { it.copy(showStats = !it.showStats) }
                        },
                    )
                    // 字号快捷键只发给正在查看的应用窗口。
                    // 看整个桌面时不显示：快捷键会发给电脑上当前的窗口，不一定是 Claude
                    if (!desktop) {
                        DropdownMenuItem(text = { Text("字体大小") }, onClick = {
                            menuOpen = false
                            showFontBar = true
                        })
                    }
                    // 针对这台电脑的操作（下载文件、重排窗口、锁定、重启、关机…）收在它自己的操作菜单里，
                    // 和会话列表页电脑栏上的是同一套（HostMenu.kt）：收起这个菜单，在同一个位置弹出那个
                    DropdownMenuItem(text = { Text(HostCommands.hostMenuLabel(state.currentHost?.name)) }, onClick = {
                        menuOpen = false
                        hostMenuOpen = true
                    })
                    DropdownMenuItem(text = { Text("设置") }, onClick = {
                        menuOpen = false
                        showSettings = true
                    })
                }
                HostActionsMenu(
                    expanded = hostMenuOpen,
                    onDismiss = { hostMenuOpen = false },
                    state = state,
                    controller = controller,
                    dialogs = hostDialogs,
                    page = HostMenuPage.Remote,
                )
            }
        }

        if (state.pcLocked) LockBanner(state, onUnlock = controller::requestUnlock)
        ApprovalBanner(state, onOpen = controller::openApprovals)

        // ---------------------------------------------------------------- 画面区
        Box(Modifier.weight(1f).fillMaxWidth().background(RcColors.Stage)) {
            AndroidView(
                factory = { ctx ->
                    RemoteStageView(ctx).also { s ->
                        s.video.init(controller.rtc.eglBase.eglBaseContext)
                        s.listener = controller.stageListener
                        controller.attachRenderer(s.video)
                        stage.view = s
                    }
                },
                update = { s ->
                    s.hapticsEnabled = state.settings.haptics
                    // 看整个桌面时长按后能拖（拖窗口、框选），看 Claude 窗口时长按照旧是右键
                    s.dragEnabled = desktop
                    // 电脑支持时，看会话窗口的拖动改发触摸拖动（协议文档 4.11）；看整个桌面照旧发滚轮
                    s.touchPan = state.touchPan && !desktop
                    // 用鼠标点了画面：输入框交出焦点，之后实体键盘打的字直接发给电脑（同网页端）
                    s.onMousePress = { focusManager.clearFocus() }
                },
                onRelease = { s ->
                    controller.detachRenderer(s.video)
                    s.video.release()
                    if (stage.view === s) stage.view = null
                },
                modifier = Modifier.fillMaxSize(),
            )
            stageHint(state)?.let {
                Text(
                    it,
                    color = RcColors.Muted,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                )
            }
            if (state.settings.showStats) {
                stats?.let { StatsOverlay(it, connectTimes, Modifier.align(Alignment.TopStart).padding(8.dp)) }
            }
        }

        state.upload?.let { UploadBar(it, onCancel = controller::cancelUpload) }
        state.download?.let {
            DownloadBar(
                it,
                onCancel = controller::cancelDownload,
                onOpen = controller::openDownloaded,
                onDismiss = controller::dismissDownloaded,
            )
        }
        // 放在画面下面而不是压在画面上：调的时候整个窗口都看得见。底部工具栏收起时也照常显示
        if (showFontBar && !desktop) {
            FontBar(
                codex = codex,
                onStep = { step ->
                    if (codex) stage.view?.resetZoom()
                    controller.fontZoom(step)
                },
                onClose = { showFontBar = false },
            )
        }

        // ---------------------------------------------------------------- 按键栏与输入栏
        if (toolsVisible) {
            if (showKeys) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    (if (desktop) DESKTOP_KEYS else KEYS).forEach { k -> KeyButton(k.label) { controller.sendKey(k.key, k.mods) } }
                }
            }
            Row(
                // 按键栏不显示时，上边也留出和下边一样的空隙，输入栏不贴着画面
                modifier = Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, top = if (showKeys) 0.dp else 8.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box {
                    IconButton(
                        onClick = {
                            clipHasImage = controller.phoneClipboardHasImage()
                            attachOpen = true
                        },
                        enabled = state.upload == null && !downloading,
                        modifier = Modifier.size(40.dp),
                    ) {
                        Icon(Icons.Default.Add, contentDescription = "发送图片或文件")
                    }
                    DropdownMenu(expanded = attachOpen, onDismissRequest = { attachOpen = false }) {
                        DropdownMenuItem(
                            text = { Text("图片") },
                            onClick = {
                                attachOpen = false
                                controller.beginPick()
                                try {
                                    pickImage.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                                } catch (e: ActivityNotFoundException) {
                                    controller.endPickImage(null)
                                }
                            },
                        )
                        // 手机上复制了一张图片（比如在浏览器、相册里点了"复制图片"）：直接发过去，同网页端在页面上粘贴图片
                        if (clipHasImage) {
                            DropdownMenuItem(
                                text = { Text("剪贴板里的图片") },
                                onClick = {
                                    attachOpen = false
                                    controller.pasteClipboardImage()
                                },
                            )
                        }
                        DropdownMenuItem(
                            text = {
                                Column {
                                    Text("文件")
                                    Text(
                                        "存到电脑上，把路径粘贴进输入框" + (state.fileMax?.let { "，最大 ${FileUploads.limitText(it)}" } ?: ""),
                                        fontSize = 12.sp,
                                        color = RcColors.Muted,
                                    )
                                }
                            },
                            onClick = {
                                attachOpen = false
                                if (controller.canSendFile()) {
                                    controller.beginPick()
                                    try {
                                        pickFile.launch(arrayOf("*/*"))
                                    } catch (e: ActivityNotFoundException) {
                                        controller.endPickFile(null)
                                    }
                                }
                            },
                        )
                    }
                }
                val composerModifier = Modifier
                    .weight(1f)
                    .onFocusChanged { composerFocused = it.isFocused }
                    // 实体键盘：Ctrl+回车发送（同网页端），Esc 让输入框交出焦点，之后打的字直接发给电脑
                    .onPreviewKeyEvent { e ->
                        if (e.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                        when {
                            (e.key == Key.Enter || e.key == Key.NumPadEnter) && e.isCtrlPressed -> {
                                if (controller.sendText(text, pressEnter = true)) text = ""
                                true
                            }
                            e.key == Key.Escape -> {
                                focusManager.clearFocus()
                                true
                            }
                            // 输入框空着时的退格：发按键事件的输入法（搜狗、百度这类）和实体键盘走这里，删电脑上的字。
                            // 有字时不拦，照常删输入框里的
                            e.key == Key.Backspace && text.isEmpty() -> {
                                deleteOnEmptyComposer(if (e.isCtrlPressed) InputEvents.MOD_CTRL else 0)
                                true
                            }
                            else -> false
                        }
                    }
                // 调 deleteSurroundingText 的输入法（谷歌系的键盘）在输入框空着时删不到东西，Compose 不会回调，要在输入连接上接
                WatchImeDelete(onDelete = { deleteOnEmptyComposer(0) }) {
                    OutlinedTextField(
                        value = text,
                        onValueChange = {
                            composerBackspace.onTextChanged(wasEmpty = text.isEmpty(), empty = it.isEmpty(), now = SystemClock.uptimeMillis())
                            text = it
                        },
                        placeholder = { Text(if (desktop) "打字发到电脑上当前的窗口" else "在这里打字，再发到远程窗口", fontSize = 14.sp) },
                        maxLines = 4,
                        modifier = composerModifier,
                    )
                }
                if (SHOW_FILL_BUTTON || desktop) {
                    FilledTonalButton(
                        onClick = { if (text.isNotEmpty() && controller.sendText(text, pressEnter = false)) text = "" },
                    ) { Text("填入") }
                }
                Button(onClick = { if (controller.sendText(text, pressEnter = true)) text = "" }) { Text("发送") }
            }
        }
    }

    if (showSwitcher) {
        SwitcherSheet(
            state = state,
            onRefresh = controller::refreshWindows,
            onPick = { hwnd, title ->
                showSwitcher = false
                controller.select(hwnd, title, byUser = true)
            },
            onPickScreen = { s ->
                showSwitcher = false
                controller.selectScreen(s)
            },
            onDismiss = { showSwitcher = false },
        )
    }
    if (showSettings) SettingsSheet(state, controller, onDismiss = { showSettings = false })
    HostDialogsHost(state, controller, hostDialogs)
    DownloadHost(state, controller)
    if (showLeaveConfirm) {
        AlertDialog(
            onDismissRequest = { showLeaveConfirm = false },
            title = { Text(if (leaveStopsDownload) "文件还没下完" else "文件还没发完") },
            text = { Text(if (leaveStopsDownload) "离开画面会断开连接，这个文件就不下载了。" else "离开画面会断开连接，这个文件就不发了。") },
            confirmButton = {
                TextButton(onClick = {
                    showLeaveConfirm = false
                    if (leaveStopsDownload) controller.cancelDownload() else controller.cancelUpload()
                    controller.leaveRemote()
                }) { Text(if (leaveStopsDownload) "不下了，离开" else "不发了，离开") }
            },
            dismissButton = { TextButton(onClick = { showLeaveConfirm = false }) { Text(if (leaveStopsDownload) "接着下" else "接着发") } },
        )
    }
}

/** 发图片、文件的进度：处理、传输、等电脑存好并粘贴。发文件时右边有"取消" */
@Composable
private fun UploadBar(u: UploadProgress, onCancel: () -> Unit) {
    val file = u.fileName
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            val percent = FileUploads.percent(u.sent, u.total)
            val label = when {
                file == null && u.pasting -> "图片已传到电脑，正在粘贴…"
                file == null && u.preparing -> "正在处理图片…"
                file == null -> "正在发送图片 $percent%（${FileUploads.sizeText(u.sent)} / ${FileUploads.sizeText(u.total)}）"
                u.pasting -> "「$file」已传到电脑，正在保存、粘贴路径…"
                u.preparing -> "正在读取文件…"
                else -> "正在发送「$file」$percent%（${FileUploads.sizeText(u.sent)} / ${FileUploads.sizeText(u.total)}）"
            }
            Text(label, fontSize = 13.sp, color = RcColors.Muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.height(4.dp))
            if (u.preparing || u.pasting) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
            } else {
                LinearProgressIndicator(progress = { percent / 100f }, modifier = Modifier.fillMaxWidth())
            }
        }
        if (file != null && !u.pasting) TextButton(onClick = onCancel) { Text("取消") }
    }
}

private fun stageHint(state: AppState): String? = when {
    state.link != Link.Online || !state.hostOnline -> connectionNotice(state)
    state.current == null -> "请选择要查看的会话"
    state.guardPrompt != null && !state.hasVideo -> "等你确认关掉防录屏…"
    state.rtc == RtcPhase.Failed -> "画面连接失败，正在重试…"
    state.pcLocked && !state.hasVideo -> "电脑锁屏了，解锁后显示画面"
    state.rtc != RtcPhase.Connected || !state.hasVideo -> "正在连接画面…"
    else -> null
}

/** 调整电脑上应用的字体大小。实际字号由桌面应用控制。 */
@Composable
private fun FontBar(codex: Boolean, onStep: (FontZoom) -> Unit, onClose: () -> Unit) {
    Row(
        // 上下各留 6dp，和发文件的进度条一样：底部工具栏收起时这一条在最下面，不贴着屏幕边
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text("字体大小", fontSize = 14.sp, maxLines = 1)
            Text(if (codex) "调整电脑字号" else "所有窗口一起变", fontSize = 11.sp, color = RcColors.Muted,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        FontZoom.entries.forEach { z -> KeyButton(z.label) { onStep(z) } }
        TextButton(onClick = onClose) { Text("完成") }
    }
}

@Composable
private fun KeyButton(label: String, onClick: () -> Unit) {
    // 普通的可点击控件在触屏模式下不抢焦点，点这些键时输入框保持焦点，软键盘不会收起
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(8.dp),
        color = RcColors.Card,
        border = BorderStroke(1.dp, RcColors.Line),
        modifier = Modifier.heightIn(min = 38.dp).widthIn(min = 46.dp),
    ) {
        Box(contentAlignment = Alignment.Center, modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp)) {
            Text(label, fontSize = 14.sp)
        }
    }
}

@Composable
private fun StatsOverlay(s: StreamStats, connect: ConnectTimes?, modifier: Modifier = Modifier) {
    val lines = StatsText.lines(s, connect)
    Column(
        modifier
            .background(Color(0xB3000000), RoundedCornerShape(6.dp))
            .padding(horizontal = 8.dp, vertical = 6.dp)
    ) {
        lines.forEach { Text(it, color = Color.White, fontSize = 11.sp, fontFamily = FontFamily.Monospace) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SwitcherSheet(
    state: AppState,
    onRefresh: () -> Unit,
    onPick: (Long, String) -> Unit,
    onPickScreen: (ScreenItem) -> Unit,
    onDismiss: () -> Unit,
) {
    val desktop = state.current?.isScreen == true
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = RcColors.Bg) {
        Row(
            Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(if (desktop) "切换屏幕" else "切换会话", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            IconButton(onClick = onRefresh) { Icon(Icons.Default.Refresh, contentDescription = "刷新") }
        }
        // 看整个桌面时列的是各块屏（协议文档 2.11），点一块直接换过去
        if (desktop) {
            LazyColumn(Modifier.fillMaxWidth().padding(bottom = 16.dp)) {
                items(state.screens, key = { it.screen }) { s ->
                    val selected = state.current?.screen == s.screen
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onPickScreen(s) }
                            .background(if (selected) RcColors.Card else Color.Transparent)
                            .padding(horizontal = 20.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            s.title + (if (s.primary) "（主屏）" else ""),
                            color = if (selected) RcColors.Accent else RcColors.Text,
                            modifier = Modifier.weight(1f),
                        )
                        Text(listOf(s.name, "${s.width}×${s.height}").filter { it.isNotBlank() }.joinToString(" · "), fontSize = 12.sp, color = RcColors.Muted)
                    }
                }
            }
            return@ModalBottomSheet
        }
        if (state.windows.isEmpty()) {
            Text(
                connectionNotice(state) ?: "电脑上没有打开的会话窗口",
                color = RcColors.Muted,
                modifier = Modifier.fillMaxWidth().padding(32.dp),
                textAlign = TextAlign.Center,
            )
        }
        LazyColumn(Modifier.fillMaxWidth().padding(bottom = 16.dp)) {
            items(state.windows, key = { it.hwnd }) { w ->
                val selected = state.current?.hwnd == w.hwnd
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onPick(w.hwnd, w.title) }
                        .background(if (selected) RcColors.Card else Color.Transparent)
                        .padding(horizontal = 20.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    WindowThumb(w, Modifier.size(width = 48.dp, height = 64.dp).clip(RoundedCornerShape(4.dp)))
                    Spacer(Modifier.width(12.dp))
                    Text(
                        w.title,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        color = if (selected) RcColors.Accent else RcColors.Text,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}
