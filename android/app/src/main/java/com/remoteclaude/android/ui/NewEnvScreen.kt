package com.remoteclaude.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.remoteclaude.android.AppState
import com.remoteclaude.android.NewEnvBrowse
import com.remoteclaude.android.RemoteController
import com.remoteclaude.android.envs.DirListing
import com.remoteclaude.android.envs.DirPlace
import com.remoteclaude.android.envs.NewEnv

/**
 * 会话列表页电脑栏上那台电脑的"⋮"操作菜单里的"新建环境"（docs/07 第 9 节）：浏览电脑上的文件夹（可以新建一个），
 * 选好后填环境名；文件夹没被 Claude 信任过时，这里先问"信任此工作区？"，确认了电脑替用户在 Claude 里点"信任工作区"。
 * 电脑在 Claude 里建好环境、开出新会话窗口后进它的画面，第一句话在画面里输入。
 */
@Composable
fun NewEnvHost(state: AppState, controller: RemoteController) {
    // 浏览的是打开时选的那台电脑；换了电脑界面就关了（控制器里也会关）
    val nb = state.newEnv?.takeIf { it.host == state.hostId } ?: return
    val taken = state.catalog.filter { it.env != null && !it.isCodex }.map { it.name }
    NewEnvBrowser(nb, taken, controller)
}

@Composable
private fun NewEnvBrowser(nb: NewEnvBrowse, takenNames: List<String>, controller: RemoteController) {
    var confirm by remember { mutableStateOf<DirListing?>(null) }
    var newFolder by remember { mutableStateOf(false) }
    val listing = nb.listing
    val loading = nb.loadingPath != null

    Dialog(
        onDismissRequest = controller::closeNewEnv,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        BackHandler { controller.newEnvUp() }
        Surface(color = RcColors.Bg, modifier = Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize().systemBarsPadding()) {
                Row(
                    modifier = Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = controller::newEnvUp) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "上一级")
                    }
                    Column(Modifier.weight(1f)) {
                        Text("新建环境", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            listing?.path?.takeIf { it.isNotEmpty() } ?: "选一个电脑上的文件夹",
                            color = RcColors.Muted,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.StartEllipsis,
                        )
                    }
                    IconButton(onClick = controller::closeNewEnv) { Icon(Icons.Default.Close, contentDescription = "关闭") }
                }
                if (loading && listing != null) LinearProgressIndicator(Modifier.fillMaxWidth()) else HorizontalDivider(color = RcColors.Line)
                nb.error?.takeIf { listing != null }?.let { err ->
                    Text(err, color = RcColors.Warn, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
                }

                Box(Modifier.weight(1f).fillMaxWidth()) {
                    when {
                        listing == null && loading -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                        listing == null -> Column(
                            Modifier.align(Alignment.Center).padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Text(nb.error ?: "没能打开", color = RcColors.Muted)
                            Spacer(Modifier.height(12.dp))
                            OutlinedButton(onClick = { controller.browseDir(nb.lastPath) }) { Text("重试") }
                        }
                        listing.isTop -> PlacesList(listing.places, onOpen = controller::browseDir)
                        else -> FolderList(listing, onOpen = { controller.browseDir(NewEnv.join(listing.path, it)) })
                    }
                }

                if (listing != null && !listing.isTop) {
                    HorizontalDivider(color = RcColors.Line)
                    if (!NewEnv.canUse(listing.path)) {
                        Text(
                            "磁盘的根目录不能作环境，进到某个文件夹里再选",
                            color = RcColors.Muted,
                            fontSize = 12.sp,
                            modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp),
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(12.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        OutlinedButton(onClick = { newFolder = true }, enabled = !nb.makingDir && !loading, modifier = Modifier.weight(1f)) {
                            Text(if (nb.makingDir) "正在新建…" else "新建文件夹")
                        }
                        Button(
                            onClick = { confirm = listing },
                            enabled = NewEnv.canUse(listing.path) && !loading,
                            modifier = Modifier.weight(1f),
                        ) { Text("用这个文件夹") }
                    }
                }
            }
        }

        if (newFolder && listing != null) {
            NewFolderDialog(
                parent = listing.path,
                onCreate = { name ->
                    newFolder = false
                    controller.makeDir(name)
                },
                onDismiss = { newFolder = false },
            )
        }
        confirm?.let { dir ->
            ConfirmEnvDialog(
                dir = dir,
                takenNames = takenNames,
                onCreate = { name ->
                    confirm = null
                    // 没信任过的才问，确认了让电脑替用户点"信任工作区"；信任过的 Claude 不会问
                    controller.createEnv(dir.path, name, trust = !dir.trusted)
                },
                onDismiss = { confirm = null },
            )
        }
    }
}

/** 最上一层：常用位置（已有环境所在的上一级目录）、用户目录和桌面、磁盘 */
@Composable
private fun PlacesList(places: List<DirPlace>, onOpen: (String) -> Unit) {
    val sections = listOf(
        "常用位置" to places.filter { it.kind == "recent" },
        "用户文件夹" to places.filter { it.kind == "home" },
        "磁盘" to places.filter { it.kind == "drive" },
    ).filter { it.second.isNotEmpty() }
    LazyColumn(Modifier.fillMaxSize()) {
        for ((title, list) in sections) {
            item(key = "h:$title") { SectionHeader(title) }
            items(list, key = { "p:${it.path}" }) { p ->
                FolderRow(
                    icon = if (p.kind == "drive") "💽" else "📁",
                    name = p.label,
                    sub = p.path.takeIf { it != p.label && p.kind != "drive" },
                    onClick = { onOpen(p.path) },
                )
            }
        }
        if (sections.isEmpty()) item { EmptyHint("电脑上没有能列出来的位置") }
    }
}

/** 一个目录下的子文件夹 */
@Composable
private fun FolderList(listing: DirListing, onOpen: (String) -> Unit) {
    LazyColumn(Modifier.fillMaxSize()) {
        if (listing.envs.isNotEmpty()) {
            item(key = "envs") {
                Text(
                    "这个文件夹已经是环境「${listing.envs.joinToString("」「")}」了，也可以在“全部会话”里直接在它下面新建会话",
                    color = RcColors.Muted,
                    fontSize = 12.sp,
                    modifier = Modifier.fillMaxWidth().background(RcColors.Card).padding(horizontal = 16.dp, vertical = 8.dp),
                )
            }
        }
        items(listing.dirs, key = { "d:$it" }) { name -> FolderRow("📁", name, null) { onOpen(name) } }
        if (listing.more) item(key = "more") { EmptyHint("子文件夹太多，只显示了前面一部分") }
        if (listing.dirs.isEmpty()) item(key = "empty") { EmptyHint("这里没有子文件夹") }
    }
}

@Composable
internal fun SectionHeader(title: String) {
    Text(
        title,
        color = RcColors.Muted,
        fontSize = 13.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp),
    )
}

@Composable
internal fun EmptyHint(text: String) {
    Text(text, color = RcColors.Muted, fontSize = 13.sp, modifier = Modifier.padding(16.dp))
}

@Composable
internal fun FolderRow(icon: String, name: String, sub: String?, onClick: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(icon, fontSize = 18.sp)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(name, maxLines = 1, overflow = TextOverflow.Ellipsis)
            sub?.let { Text(it, color = RcColors.Muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.StartEllipsis) }
        }
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = RcColors.Muted, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun NewFolderDialog(parent: String, onCreate: (String) -> Unit, onDismiss: () -> Unit) {
    var name by remember { mutableStateOf("") }
    val err = NewEnv.folderNameError(name)
    val submit = { if (err == null) onCreate(name.trim()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("新建文件夹") },
        text = {
            Column {
                Text("建在 $parent 下", color = RcColors.Muted, fontSize = 13.sp)
                Spacer(Modifier.height(12.dp))
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("文件夹名") },
                    singleLine = true,
                    isError = name.isNotEmpty() && err != null,
                    supportingText = { if (name.isNotEmpty() && err != null) Text(err) },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = { TextButton(onClick = submit, enabled = err == null) { Text("新建") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
private fun ConfirmEnvDialog(dir: DirListing, takenNames: List<String>, onCreate: (String) -> Unit, onDismiss: () -> Unit) {
    var name by remember(dir.path) { mutableStateOf(NewEnv.leafName(dir.path)) }
    val err = NewEnv.envNameError(name, takenNames)
    val submit = { if (err == null) onCreate(name.trim()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("新建环境") },
        text = {
            Column {
                Text("文件夹", color = RcColors.Muted, fontSize = 12.sp)
                Text(dir.path, fontSize = 14.sp)
                Spacer(Modifier.height(12.dp))
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("环境名") },
                    singleLine = true,
                    isError = err != null,
                    supportingText = { err?.let { Text(it) } },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (!dir.trusted) {
                    Spacer(Modifier.height(8.dp))
                    Text(NewEnv.TRUST_TITLE, color = RcColors.Warn, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(4.dp))
                    Text(NewEnv.TRUST_TEXT, fontSize = 13.sp)
                    Spacer(Modifier.height(4.dp))
                    Text("确认后电脑会替你在 Claude 里点“信任工作区”。", color = RcColors.Muted, fontSize = 12.sp)
                }
                Spacer(Modifier.height(8.dp))
                Text(
                    "电脑上会在 Claude 里建好这个环境，开一个新会话窗口，你在画面里输入第一句话就开始了。",
                    color = RcColors.Muted,
                    fontSize = 12.sp,
                )
            }
        },
        confirmButton = { TextButton(onClick = submit, enabled = err == null) { Text(if (dir.trusted) "新建" else "信任并新建") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}
