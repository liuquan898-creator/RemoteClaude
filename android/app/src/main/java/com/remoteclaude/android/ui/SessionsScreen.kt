package com.remoteclaude.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.remoteclaude.android.AppState
import com.remoteclaude.android.CatalogPhase
import com.remoteclaude.android.DesktopPhase
import com.remoteclaude.android.Link
import com.remoteclaude.android.ListTab
import com.remoteclaude.android.RemoteController
import com.remoteclaude.android.ScreenItem
import com.remoteclaude.android.WindowItem
import com.remoteclaude.android.managed.Managed
import com.remoteclaude.android.protocol.HostInfo
import com.remoteclaude.android.protocol.SessionEntry
import com.remoteclaude.android.protocol.SessionGroup
import com.remoteclaude.android.wake.Wake
import com.remoteclaude.android.windows.HostCommands
import com.remoteclaude.android.windows.WindowClose

/** 每组先显示这么多个会话，其余的点"显示全部"再展开 */
private const val SHOW_FIRST = 5

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionsScreen(state: AppState, controller: RemoteController) {
    var showSettings by remember { mutableStateOf(false) }
    var menuOpen by remember { mutableStateOf(false) }
    var showHostUpgrade by remember { mutableStateOf(false) }
    val hostDialogs = rememberHostDialogs()
    var confirmNew by remember { mutableStateOf<SessionGroup?>(null) }
    // 长按了哪个会话：问要不要开、关它的托管
    var confirmManaged by remember { mutableStateOf<SessionEntry?>(null) }
    var selectedCodex by rememberSaveable(state.hostId) { mutableStateOf<Boolean?>(null) }

    // 进入页面时拉一次列表（未连上服务器时会在连上后自动拉）
    // "已打开""全部会话"页签连同会话列表一起要（"已打开"每行第二行的环境名、时间靠它对）
    LaunchedEffect(Unit) { controller.refreshOpenList() }
    val refresh = {
        when (state.listTab) {
            ListTab.Open -> controller.refreshOpenList()
            ListTab.All -> controller.refreshCatalog()
            ListTab.Desktop -> controller.refreshWindows()
        }
    }

    Column(Modifier.fillMaxSize().systemBarsPadding()) {
        Row(
            modifier = Modifier.fillMaxWidth().height(56.dp).padding(start = 16.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                state.currentHost?.name ?: "选择会话",
                fontSize = 20.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = refresh) { Icon(Icons.Default.Refresh, contentDescription = "刷新") }
            // 右上角只放和哪台电脑无关的：群组管理、设置。针对某一台电脑的操作在下面电脑栏上那台电脑的"⋮"里
            Box {
                IconButton(onClick = { menuOpen = true }) { Icon(Icons.Default.MoreVert, contentDescription = "更多") }
                DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                    // 服务器开通了群组管理才有（协议文档 2.1、1.8）：用浏览器打开 AgentGroup 的控制台，免登录
                    if (state.agentGroup) {
                        DropdownMenuItem(
                            text = { Text(if (state.agentGroupOpening) "正在打开群组管理…" else "群组管理") },
                            enabled = !state.agentGroupOpening,
                            onClick = {
                                menuOpen = false
                                controller.openAgentGroup()
                            },
                        )
                    }
                    DropdownMenuItem(text = { Text("设置") }, onClick = {
                        menuOpen = false
                        showSettings = true
                    })
                }
            }
        }

        // 账号下有电脑就显示电脑栏：点名字换电脑，点名字右边的"⋮"弹出这台电脑的操作菜单
        if (state.hosts.isNotEmpty()) {
            HostBar(state, controller, hostDialogs, onUpgrade = { showHostUpgrade = true })
        }
        // 电脑不在线、能远程开机（或者账号下有开机器）时换成开机提示条：它的标题已经写着不在线，状态条就不重复了
        val wake = wakeBanner(state)
        if (wake != null) {
            WakeBanner(wake, onWake = { state.hostId?.let(controller::startWake) })
        } else {
            StatusBanner(state)
        }
        if (state.pcLocked) LockBanner(state, onUnlock = controller::requestUnlock)
        ApprovalBanner(state, onOpen = controller::openApprovals)
        UpdateBanner(state, onUpdate = controller::startAppUpdate)

        PrimaryTabRow(selectedTabIndex = state.listTab.ordinal, containerColor = RcColors.Bg) {
            Tab(
                selected = state.listTab == ListTab.Open,
                onClick = { controller.setListTab(ListTab.Open) },
                text = { Text(if (state.windows.isEmpty()) "已打开" else "已打开 ${state.windows.size}") },
                selectedContentColor = RcColors.Accent,
                unselectedContentColor = RcColors.Muted,
            )
            Tab(
                selected = state.listTab == ListTab.All,
                onClick = { controller.setListTab(ListTab.All) },
                text = { Text("全部会话") },
                selectedContentColor = RcColors.Accent,
                unselectedContentColor = RcColors.Muted,
            )
            Tab(
                selected = state.listTab == ListTab.Desktop,
                onClick = { controller.setListTab(ListTab.Desktop) },
                text = { Text("电脑桌面") },
                selectedContentColor = RcColors.Accent,
                unselectedContentColor = RcColors.Muted,
            )
        }

        when (state.listTab) {
            ListTab.Open -> PullToRefreshBox(
                isRefreshing = state.refreshing,
                onRefresh = controller::refreshOpenList,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                OpenWindows(state, controller)
            }
            ListTab.All -> PullToRefreshBox(
                isRefreshing = state.catalogRefreshing,
                onRefresh = controller::refreshCatalog,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                val notice = catalogEmptyText(state)
                if (notice != null) {
                    EmptyList(notice)
                } else {
                    val (codex, claude) = remember(state.catalog) { state.catalog.partition { it.isCodex } }
                    val showCodex = codex.isNotEmpty() && (claude.isEmpty() || (selectedCodex ?: state.catalog.first().isCodex))
                    Column(Modifier.fillMaxSize()) {
                        if (codex.isNotEmpty()) {
                            ProviderTabs(
                                showCodex = showCodex,
                                claudeCount = claude.sumOf { it.sessions.size },
                                codexCount = codex.sumOf { it.sessions.size },
                                claudeEnabled = claude.isNotEmpty(),
                                onSelect = { selectedCodex = it },
                            )
                        }
                        CatalogList(
                            groups = if (showCodex) codex else claude,
                            collapsed = state.collapsedGroups,
                            onToggle = controller::toggleGroup,
                            onOpen = controller::openSession,
                            onNew = { confirmNew = it },
                            onManaged = { confirmManaged = it },
                        )
                    }
                }
            }
            ListTab.Desktop -> PullToRefreshBox(
                isRefreshing = state.refreshing,
                onRefresh = controller::refreshWindows,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                val notice = desktopEmptyText(state)
                if (notice != null) {
                    EmptyList(notice)
                } else {
                    // 一行一块屏，宽的屏缩略图横着放得下；平板上一行放几块
                    LazyVerticalGrid(
                        columns = GridCells.Adaptive(300.dp),
                        contentPadding = PaddingValues(12.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        items(state.screens, key = { it.screen }) { s ->
                            ScreenCard(s, onClick = { controller.selectScreen(s) })
                        }
                    }
                }
            }
        }
        // 从这台电脑的菜单里下载文件（不用打开窗口）的进度，下完后显示存在哪、"打开"和"关闭"；和画面页下面的是同一条
        state.download?.let {
            HorizontalDivider(color = RcColors.Line)
            DownloadBar(
                it,
                onCancel = controller::cancelDownload,
                onOpen = controller::openDownloaded,
                onDismiss = controller::dismissDownloaded,
            )
        }
    }

    if (showSettings) SettingsSheet(state, controller, onDismiss = { showSettings = false })
    HostDialogsHost(state, controller, hostDialogs)
    DownloadHost(state, controller)
    // 放在"正在打开"的转圈框前面：新建环境时转圈框要盖在选文件夹界面上面
    NewEnvHost(state, controller)

    if (showHostUpgrade) {
        AlertDialog(
            onDismissRequest = { showHostUpgrade = false },
            title = { Text("电脑上的被控端版本太旧") },
            text = { Text(HostCommands.UNSUPPORTED_TEXT) },
            confirmButton = {
                TextButton(onClick = {
                    showHostUpgrade = false
                    controller.hostUpdate("install")
                }) { Text("升级被控端") }
            },
            dismissButton = { TextButton(onClick = { showHostUpgrade = false }) { Text("以后再说") } },
        )
    }

    confirmNew?.let { group ->
        AlertDialog(
            onDismissRequest = { confirmNew = null },
            title = { Text("在「${group.name}」新建会话？") },
            text = { Text("电脑上会开一个新的会话窗口并选好这个环境，你在画面里输入第一句话就开始了。") },
            confirmButton = {
                TextButton(onClick = {
                    confirmNew = null
                    controller.newSession(group)
                }) { Text("新建") }
            },
            dismissButton = { TextButton(onClick = { confirmNew = null }) { Text("取消") } },
        )
    }

    confirmManaged?.let { entry ->
        val prompt = Managed.prompt(entry)
        AlertDialog(
            onDismissRequest = { confirmManaged = null },
            title = { Text(prompt.title) },
            text = { Text(prompt.text) },
            confirmButton = {
                TextButton(onClick = {
                    confirmManaged = null
                    controller.setManaged(entry, prompt.on)
                }) { Text(prompt.ok) }
            },
            dismissButton = { TextButton(onClick = { confirmManaged = null }) { Text("取消") } },
        )
    }

    if (state.closeUnsupported) {
        AlertDialog(
            onDismissRequest = controller::dismissCloseUnsupported,
            title = { Text("电脑上的被控端版本太旧") },
            text = { Text(WindowClose.UNSUPPORTED_TEXT) },
            confirmButton = {
                TextButton(onClick = {
                    controller.dismissCloseUnsupported()
                    controller.hostUpdate("install")
                }) { Text("升级被控端") }
            },
            dismissButton = { TextButton(onClick = controller::dismissCloseUnsupported) { Text("以后再说") } },
        )
    }

    state.opening?.let { opening ->
        AlertDialog(
            onDismissRequest = {},
            title = null,
            text = {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.5.dp)
                    Spacer(Modifier.width(16.dp))
                    Text(opening.label)
                }
            },
            confirmButton = { TextButton(onClick = controller::cancelOpening) { Text("不等了") } },
        )
    }
}

/** 服务器上有新的 App 安装包时提示（docs/08）；点"更新"下载后交给系统安装 */
@Composable
private fun UpdateBanner(state: AppState, onUpdate: () -> Unit) {
    val info = state.appUpdate ?: return
    val progress = state.appUpdateProgress
    Surface(
        color = RcColors.Card,
        shape = RoundedCornerShape(8.dp),
        border = BorderStroke(1.dp, RcColors.Accent),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
    ) {
        Row(Modifier.padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("有新版本 ${info.versionName}", fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                if (info.notes.isNotBlank()) {
                    Text(info.notes, color = RcColors.Muted, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }
            if (progress != null) {
                Text("下载中 $progress%", color = RcColors.Muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 12.dp))
            } else {
                TextButton(onClick = onUpdate) { Text(if (state.appUpdateReady) "安装" else "更新") }
            }
        }
    }
}

@Composable
private fun EmptyList(text: String) {
    // 空状态也要能下拉，所以放在可滚动的列表里
    LazyColumn(Modifier.fillMaxSize()) {
        item {
            Box(Modifier.fillParentMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                Text(text, color = RcColors.Muted, textAlign = TextAlign.Center)
            }
        }
    }
}

@Composable
private fun ProviderTabs(
    showCodex: Boolean,
    claudeCount: Int,
    codexCount: Int,
    claudeEnabled: Boolean = true,
    onSelect: (Boolean) -> Unit,
) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)
        .clip(RoundedCornerShape(10.dp)).background(RcColors.Card).padding(3.dp).selectableGroup()) {
        listOf(false, true).forEach { isCodex ->
            val chosen = showCodex == isCodex
            Text(
                if (isCodex) "Codex  $codexCount" else "Claude Code  $claudeCount",
                color = if (chosen) RcColors.Accent else RcColors.Muted,
                fontSize = 14.sp,
                fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal,
                textAlign = TextAlign.Center,
                modifier = Modifier.weight(1f).clip(RoundedCornerShape(8.dp))
                    .background(if (chosen) RcColors.Bg else RcColors.Card)
                    .selectable(selected = chosen, enabled = isCodex || claudeEnabled, role = Role.Tab) { onSelect(isCodex) }
                    .padding(vertical = 11.dp),
            )
        }
    }
}

@Composable
private fun OpenWindows(state: AppState, controller: RemoteController) {
    val (codex, claude) = remember(state.windows) { state.windows.partition { it.isCodex } }
    val showCodex = state.openCodexTab == true
    val windows = if (showCodex) codex else claude
    val codexScroll = rememberLazyListState()
    val claudeScroll = rememberLazyListState()
    Column(Modifier.fillMaxSize()) {
        ProviderTabs(showCodex, claude.size, codex.size, onSelect = controller::setOpenCodexTab)
        if (windows.isEmpty()) {
            EmptyList(emptyText(state, showCodex))
        } else {
            // 同名历史聊天只用于补充 Claude 会话窗口的环境名和时间。
            val catalog = if (!showCodex && state.catalogPhase == CatalogPhase.Loaded) state.catalog else emptyList()
            val index = remember(catalog) { OpenWindowText.index(catalog) }
            val now = System.currentTimeMillis()
            LazyColumn(
                Modifier.fillMaxSize(),
                state = if (showCodex) codexScroll else claudeScroll,
                contentPadding = PaddingValues(top = 6.dp, bottom = 16.dp),
            ) {
                items(windows, key = { it.hwnd }) { w ->
                    WindowRow(
                        w,
                        subtitle = OpenWindowText.subtitle(w.minimized, OpenWindowText.match(w.title, w.closable, index), now),
                        closing = w.hwnd in state.closingWindows,
                        onClick = { controller.select(w.hwnd, w.title, byUser = true) },
                        onClose = { controller.closeWindow(w) },
                    )
                }
            }
        }
    }
}

@Composable
private fun CatalogList(
    groups: List<SessionGroup>,
    collapsed: Set<String>,
    onToggle: (String) -> Unit,
    onOpen: (SessionEntry) -> Unit,
    onNew: (SessionGroup) -> Unit,
    onManaged: (SessionEntry) -> Unit,
) {
    val expanded = remember { mutableStateMapOf<String, Boolean>() }
    val now = System.currentTimeMillis()
    val codexScroll = rememberLazyListState()
    val claudeScroll = rememberLazyListState()
    LazyColumn(Modifier.fillMaxSize(), state = if (groups.firstOrNull()?.isCodex == true) codexScroll else claudeScroll,
        contentPadding = PaddingValues(bottom = 16.dp)) {
        groups.forEach { g ->
            val folded = g.key in collapsed
            item(key = "h:" + g.key) { GroupHeader(g, folded, onToggle = { onToggle(g.key) }, onNew = onNew) }
            // 折叠起来的环境只留这一行
            if (folded) return@forEach
            val showAll = expanded[g.key] == true
            val shown = if (showAll) g.sessions else g.sessions.take(SHOW_FIRST)
            items(shown, key = { "s:" + it.id }) { s ->
                // Codex 的会话不能托管
                SessionRow(s, now, onClick = { onOpen(s) }, onLongClick = if (g.isCodex) null else { { onManaged(s) } })
            }
            when {
                g.sessions.isEmpty() -> item(key = "e:" + g.key) {
                    Text("还没有会话", color = RcColors.Muted, fontSize = 13.sp, modifier = Modifier.padding(start = 16.dp, top = 2.dp, bottom = 8.dp))
                }
                g.sessions.size > SHOW_FIRST -> item(key = "m:" + g.key) {
                    Text(
                        if (showAll) "收起" else "显示全部 ${g.sessions.size} 个",
                        color = RcColors.Accent,
                        fontSize = 13.sp,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { expanded[g.key] = !showAll }
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                    )
                }
            }
        }
    }
}

/**
 * 一个环境（或一个工作目录）的标题行。名字用强调色，和下面白色的会话标题分开；
 * 点这一行折叠或展开它下面的会话，折叠的状态记在本机
 */
@Composable
private fun GroupHeader(group: SessionGroup, folded: Boolean, onToggle: () -> Unit, onNew: (SessionGroup) -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(top = 6.dp)
            .clickable(onClickLabel = if (folded) "展开" else "折叠", onClick = onToggle)
            .heightIn(min = 48.dp)
            .padding(start = 8.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            if (folded) Icons.AutoMirrored.Filled.KeyboardArrowRight else Icons.Default.KeyboardArrowDown,
            contentDescription = if (folded) "已折叠" else "已展开",
            tint = RcColors.Muted,
            modifier = Modifier.size(22.dp),
        )
        Spacer(Modifier.width(4.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    group.projectName,
                    color = RcColors.Accent,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                // 折叠着也能看出里面有几个会话
                if (group.sessions.isNotEmpty()) {
                    Spacer(Modifier.width(8.dp))
                    Text("${group.sessions.size}", color = RcColors.Muted, fontSize = 13.sp)
                }
            }
            if (group.folder.isNotEmpty() && group.folder != group.projectName) {
                Text(group.folder, color = RcColors.Muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        // 只有保存过的环境能新建；按目录分出来的组没有对应的环境
        if (group.env != null) {
            TextButton(onClick = { onNew(group) }) {
                Icon(Icons.Default.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(4.dp))
                Text("新建")
            }
        }
    }
}

/** 列表行卡片的内边距（"全部会话"的会话行、"已打开"的窗口行共用） */
private val ROW_PAD_H = 12.dp
private val ROW_PAD_V = 10.dp

/**
 * "全部会话"里的会话行和"已打开"里的窗口行共用的一行：圆角卡片，左边标题（最多两行）和一行灰色小字，
 * [subtitle] 为空就只有标题。[badge] 是跟在文字后面的小标记（会话的"托管""已打开"）；
 * [longClickLabel] 是读屏时念的"长按做什么"；
 * [action] 是最右边 48dp 的按钮（窗口的关闭），有它时上下、右边的边距让给按钮的触摸区，
 * 文字离卡片边缘的距离和没按钮时一样，两行字的行高也一样
 */
@Composable
private fun ListRowCard(
    title: String,
    subtitle: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    onLongClick: (() -> Unit)? = null,
    longClickLabel: String? = null,
    badge: (@Composable () -> Unit)? = null,
    action: (@Composable () -> Unit)? = null,
) {
    val shape = RoundedCornerShape(8.dp)
    // 带 onClick 的 Surface 不支持长按，点击自己加；行高至少 48dp、水波纹不出圆角，都和它一样
    Surface(
        shape = shape,
        color = RcColors.Card,
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 3.dp)
            .minimumInteractiveComponentSize()
            .clip(shape)
            .combinedClickable(enabled = enabled, onLongClickLabel = longClickLabel, onLongClick = onLongClick, onClick = onClick),
    ) {
        val btnPadV = 4.dp
        Row(
            if (action == null) {
                Modifier.padding(horizontal = ROW_PAD_H, vertical = ROW_PAD_V)
            } else {
                Modifier.padding(start = ROW_PAD_H, top = btnPadV, bottom = btnPadV)
            },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f).padding(vertical = if (action == null) 0.dp else ROW_PAD_V - btnPadV)) {
                Text(title, fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (subtitle.isNotEmpty()) {
                    Text(subtitle, color = RcColors.Muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (badge != null) {
                Spacer(Modifier.width(8.dp))
                badge()
            }
            if (action != null) {
                Spacer(Modifier.width(4.dp))
                action()
            }
        }
    }
}

@Composable
private fun SessionRow(s: SessionEntry, now: Long, onClick: () -> Unit, onLongClick: (() -> Unit)?) {
    ListRowCard(
        title = s.title.ifEmpty { "（未命名会话）" },
        subtitle = TimeText.ago(s.at, now),
        onClick = onClick,
        onLongClick = onLongClick,
        longClickLabel = "开关托管",
        badge = if (!s.open && s.managed.isEmpty()) null else {
            {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (s.managed.isNotEmpty()) RowBadge("托管", RcColors.Accent)
                    if (s.open) RowBadge("已打开", RcColors.Ok)
                }
            }
        },
    )
}

/** 会话行上的小标记 */
@Composable
private fun RowBadge(text: String, color: Color) {
    Surface(shape = RoundedCornerShape(10.dp), color = RcColors.Bg, border = BorderStroke(1.dp, color)) {
        Text(text, color = color, fontSize = 11.sp, modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp))
    }
}

/**
 * "已打开"里的一个窗口：和会话行一样的一行，右边是关闭按钮（Claude 主窗口不能关，没有按钮；
 * 被控端是旧版本时有按钮，点了弹升级说明）。关的时候整行变淡、按钮换成转圈
 */
@Composable
private fun WindowRow(item: WindowItem, subtitle: String, closing: Boolean, onClick: () -> Unit, onClose: () -> Unit) {
    ListRowCard(
        title = if (item.isCodex) item.title.removePrefix("Codex · ").ifBlank { "Codex" } else item.title,
        subtitle = subtitle,
        onClick = onClick,
        enabled = !closing,
        modifier = Modifier.alpha(if (closing) 0.6f else 1f),
        action = if (item.closable == false) null else {
            { CloseButton(item.title, closing, onClose) }
        },
    )
}

/**
 * 电脑栏：每台电脑一个标签，左边状态点和名字（点了换到这台），右边"⋮"（点了先换到这台，再在标签下面弹出这台电脑的操作菜单）。
 * 菜单只对当前选的电脑开：[menuHost] 记着是为哪台开的，当前电脑换成别的（比如这台被删掉了）菜单就收起来
 */
@Composable
private fun HostBar(state: AppState, controller: RemoteController, dialogs: HostDialogs, onUpgrade: () -> Unit) {
    var menuHost by remember { mutableStateOf<String?>(null) }
    // 菜单开着时当前电脑换成了别的（比如这台从账号下消失了）：菜单已经收起，这里把记着的也清掉，免得以后切回那台时菜单自己弹出来
    LaunchedEffect(state.hostId) {
        if (menuHost != null && menuHost != state.hostId) menuHost = null
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        state.hosts.forEach { h ->
            val selected = h.id == state.hostId
            Box {
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = if (selected) RcColors.Card else RcColors.Bg,
                    border = BorderStroke(1.dp, if (selected) RcColors.Accent else RcColors.Line),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Row(
                            Modifier
                                .clickable { controller.selectHost(h.id) }
                                .padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            StatusDot(if (h.online) RcColors.Ok else RcColors.Muted)
                            Spacer(Modifier.width(6.dp))
                            Text(
                                if (h.online) h.name else "${h.name}（离线）",
                                color = if (h.online) RcColors.Text else RcColors.Muted,
                                fontSize = 14.sp,
                                maxLines = 1,
                            )
                        }
                        // 触摸区 36dp，和标签一样高
                        Box(
                            Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .clickable(onClickLabel = "打开操作菜单", role = Role.Button) {
                                    controller.selectHost(h.id)
                                    menuHost = h.id
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Default.MoreVert,
                                contentDescription = "「${h.name}」的操作",
                                tint = RcColors.Muted,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
                HostActionsMenu(
                    expanded = menuHost == h.id && state.hostId == h.id,
                    onDismiss = { menuHost = null },
                    state = state,
                    controller = controller,
                    dialogs = dialogs,
                    page = HostMenuPage.List,
                    onUpgrade = onUpgrade,
                )
            }
        }
    }
}

/** 电脑没连上时两个页签共用的提示；连上了返回 null */
private fun hostNotice(state: AppState): String? = when {
    state.link != Link.Online -> "正在连接服务器…"
    state.hosts.isEmpty() -> "这个账号还没有电脑登录\n请在电脑上运行被控端，用同一个账号登录"
    state.currentHost == null -> "请在上面选一台电脑"
    // 开机提示条显示着时它已经说了不在线、怎么开机，这里不再重复
    !state.hostOnline -> if (wakeBanner(state) != null) Wake.EMPTY_TEXT else "这台电脑不在线\n请确认电脑已开机、被控端在运行"
    else -> null
}

private fun emptyText(state: AppState, showCodex: Boolean): String = hostNotice(state) ?: when {
    !state.windowsLoaded -> "正在获取窗口列表…"
    showCodex -> "电脑上没有打开的 Codex 窗口\n可以到「全部会话」里打开一个"
    else -> "电脑上没有打开的 Claude Code 窗口\n可以到「全部会话」里打开一个"
}

/** "电脑桌面"页签没有屏可列时的提示；有屏时返回 null */
private fun desktopEmptyText(state: AppState): String? = hostNotice(state) ?: when (state.desktopPhase) {
    DesktopPhase.None -> "正在获取显示器列表…"
    DesktopPhase.Unsupported -> "电脑上的被控端版本太旧\n升级到 0.9.35 以后才能看整个桌面"
    DesktopPhase.Off -> "电脑上关了查看整个桌面\n（被控端配置文件里的 desktop 写成了 false）"
    DesktopPhase.On -> if (state.screens.isEmpty()) "电脑上没找到显示器" else null
}

private fun catalogEmptyText(state: AppState): String? = hostNotice(state) ?: when (state.catalogPhase) {
    CatalogPhase.None -> "正在获取会话列表…"
    CatalogPhase.NoReply -> "电脑没有回应\n被控端可能是旧版本，更新到 0.6.0 以后才能浏览会话"
    CatalogPhase.Unavailable -> "电脑上没找到 Claude 桌面端的会话记录"
    CatalogPhase.Loaded -> if (state.catalog.isEmpty()) "Claude 桌面端里还没有会话" else null
}

/** "电脑桌面"里的一块屏：缩略图按屏的宽高比放，被防录屏盖着的显示提示（点进去会先问要不要关） */
@Composable
private fun ScreenCard(item: ScreenItem, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(10.dp),
        color = RcColors.Card,
        border = BorderStroke(1.dp, RcColors.Line),
    ) {
        Column(Modifier.padding(8.dp)) {
            val ratio = if (item.width > 0 && item.height > 0) item.width.toFloat() / item.height else 16f / 9f
            Box(
                Modifier.fillMaxWidth().aspectRatio(ratio).clip(RoundedCornerShape(6.dp)).background(Color.Black),
                contentAlignment = Alignment.Center,
            ) {
                val thumb = item.thumb
                when {
                    thumb != null -> Image(bitmap = thumb, contentDescription = null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize())
                    item.guarded -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Icon(Icons.Default.Lock, contentDescription = null, tint = RcColors.Muted, modifier = Modifier.size(28.dp))
                        Spacer(Modifier.height(6.dp))
                        Text("防录屏开着，点进去先确认关掉", color = RcColors.Muted, fontSize = 12.sp)
                    }
                    !item.thumbLoading -> Text("无预览", color = RcColors.Muted, fontSize = 12.sp)
                }
            }
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(item.title, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                if (item.primary) {
                    Spacer(Modifier.width(6.dp))
                    Text("主屏", fontSize = 11.sp, color = RcColors.Accent)
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    listOf(item.name, if (item.width > 0) "${item.width}×${item.height}" else "").filter { it.isNotEmpty() }.joinToString(" · "),
                    fontSize = 12.sp,
                    color = RcColors.Muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** 窗口行右边的关闭按钮：触摸区 48dp，看得见的是灰色的 ×；关的时候换成转圈 */
@Composable
private fun CloseButton(title: String, closing: Boolean, onClose: () -> Unit, modifier: Modifier = Modifier) {
    IconButton(onClick = onClose, enabled = !closing, modifier = modifier.size(48.dp)) {
        if (closing) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = RcColors.Muted)
        } else {
            Icon(Icons.Default.Close, contentDescription = "关闭「$title」", tint = RcColors.Muted, modifier = Modifier.size(20.dp))
        }
    }
}
