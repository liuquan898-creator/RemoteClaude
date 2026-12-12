package com.remoteclaude.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.layout.Box
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.remoteclaude.android.AppState
import com.remoteclaude.android.DownloadBrowse
import com.remoteclaude.android.DownloadProgress
import com.remoteclaude.android.RemoteController
import com.remoteclaude.android.envs.DirPlace
import com.remoteclaude.android.envs.NewEnv
import com.remoteclaude.android.files.FileDownloads
import com.remoteclaude.android.files.FileListing
import com.remoteclaude.android.files.FileUploads
import com.remoteclaude.android.files.RemoteFile

/**
 * 电脑操作菜单里的"下载电脑上的文件"（协议文档 4.10；会话列表页、画面页都有）：浏览电脑上的文件夹和文件，
 * 点一个文件就下载到手机的"下载/RemoteClaude"。界面和"新建环境"选文件夹的一样（NewEnvScreen.kt），列表行也共用
 */
@Composable
fun DownloadHost(state: AppState, controller: RemoteController) {
    // 浏览的是打开时选的那台电脑；换了电脑界面就关了（控制器里也会关）
    val b = state.downloadBrowse?.takeIf { it.host == state.hostId } ?: return
    // 下载上限：连着画面（收到过 file-caps）用它说的，没连着用电脑随列表给的
    val max = FileDownloads.browseMax(viaVideo = state.getMax != null, videoMax = state.getMax, listingMax = b.listing?.getMax)
    DownloadBrowser(b, max, controller)
}

@Composable
private fun DownloadBrowser(b: DownloadBrowse, max: Long, controller: RemoteController) {
    val listing = b.listing
    val loading = b.loadingPath != null
    val atTop = listing == null || listing.isTop

    Dialog(
        onDismissRequest = controller::closeDownloads,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        BackHandler { controller.downloadsUp() }
        Surface(color = RcColors.Bg, modifier = Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize().systemBarsPadding()) {
                Row(
                    modifier = Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = controller::downloadsUp) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "上一级")
                    }
                    Column(Modifier.weight(1f)) {
                        Text("下载电脑上的文件", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                        val shown = b.loadingPath ?: listing?.path
                        Text(
                            shown?.takeIf { it.isNotEmpty() } ?: "选电脑上的一个文件，下载到手机",
                            color = RcColors.Muted,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.StartEllipsis,
                        )
                    }
                    if (!atTop) {
                        TextButton(onClick = { controller.setDownloadSort(!b.byTime) }) {
                            Text(if (b.byTime) "按名字排" else "按时间排", fontSize = 13.sp)
                        }
                    }
                    IconButton(onClick = controller::closeDownloads) { Icon(Icons.Default.Close, contentDescription = "关闭") }
                }
                if (loading && listing != null) LinearProgressIndicator(Modifier.fillMaxWidth()) else HorizontalDivider(color = RcColors.Line)
                b.error?.takeIf { listing != null }?.let { err ->
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(err, color = RcColors.Warn, fontSize = 13.sp, modifier = Modifier.weight(1f).padding(vertical = 8.dp))
                        TextButton(onClick = { controller.browseFiles(b.lastPath) }) { Text("重试") }
                    }
                }

                Box(Modifier.weight(1f).fillMaxWidth()) {
                    when {
                        listing == null && loading -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                        listing == null -> Column(
                            Modifier.align(Alignment.Center).padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Text(b.error ?: "没能打开", color = RcColors.Muted)
                            Spacer(Modifier.height(12.dp))
                            OutlinedButton(onClick = { controller.browseFiles(b.lastPath) }) { Text("重试") }
                        }
                        listing.isTop -> TopPlaces(listing.places, onOpen = { controller.browseFiles(it) })
                        else -> FilesList(
                            listing = listing,
                            byTime = b.byTime,
                            max = max,
                            onOpenDir = { controller.browseFiles(NewEnv.join(listing.path, it)) },
                            onPick = { controller.downloadFile(listing.path, it) },
                        )
                    }
                }
            }
        }
    }
}

/** 最上一层：环境的文件夹、用户文件夹（桌面、文档、下载）、磁盘 */
@Composable
private fun TopPlaces(places: List<DirPlace>, onOpen: (String) -> Unit) {
    val known = listOf("env" to "环境的文件夹", "home" to "用户文件夹", "drive" to "磁盘")
    val sections = known.map { (kind, title) -> title to places.filter { it.kind == kind } } +
        listOf("其它" to places.filter { p -> known.none { it.first == p.kind } })
    val shown = sections.filter { it.second.isNotEmpty() }
    LazyColumn(Modifier.fillMaxSize()) {
        for ((title, list) in shown) {
            item(key = "h:$title") { SectionHeader(title) }
            items(list, key = { "p:${it.kind}:${it.path}" }) { p ->
                FolderRow(
                    icon = if (p.kind == "drive") "💽" else "📁",
                    name = p.label,
                    sub = p.path.takeIf { it != p.label && p.kind != "drive" },
                    onClick = { onOpen(p.path) },
                )
            }
        }
        if (shown.isEmpty()) item { EmptyHint("电脑上没有能列出来的位置") }
    }
}

/** 一个目录下的子文件夹和文件；超过上限的文件灰着，点不了 */
@Composable
private fun FilesList(
    listing: FileListing,
    byTime: Boolean,
    max: Long,
    onOpenDir: (String) -> Unit,
    onPick: (RemoteFile) -> Unit,
) {
    val now = System.currentTimeMillis()
    val files = FileDownloads.sorted(listing.files, byTime)
    LazyColumn(Modifier.fillMaxSize()) {
        items(listing.dirs, key = { "d:$it" }) { name -> FolderRow("📁", name, null) { onOpenDir(name) } }
        if (listing.more) item(key = "more") { EmptyHint("子文件夹太多，只显示了前面一部分") }
        items(files, key = { "f:${it.name}" }) { f ->
            val big = max > 0 && f.size > max
            val sub = listOfNotNull(
                FileUploads.sizeText(f.size),
                TimeText.ago(f.mtime, now).takeIf { it.isNotEmpty() },
                if (big) "超过 ${FileUploads.limitText(max)}，下载不了" else null,
            ).joinToString(" · ")
            FileRow(FileDownloads.icon(f.name), f.name, sub, enabled = !big) { onPick(f) }
        }
        if (listing.moreFiles) item(key = "moreFiles") { EmptyHint("文件太多，只显示了前面一部分") }
        if (listing.dirs.isEmpty() && listing.files.isEmpty()) item(key = "empty") { EmptyHint("这个文件夹是空的") }
    }
}

@Composable
private fun FileRow(icon: String, name: String, sub: String, enabled: Boolean, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, onClick = onClick)
            .alpha(if (enabled) 1f else 0.5f)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(icon, fontSize = 18.sp)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            // 文件名太长时省略中间，扩展名看得见
            Text(name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
            Text(sub, color = RcColors.Muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** 画面下面、会话列表下面的下载进度；下完后显示存在哪、"打开"和"关闭" */
@Composable
internal fun DownloadBar(d: DownloadProgress, onCancel: () -> Unit, onOpen: () -> Unit, onDismiss: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            val percent = FileUploads.percent(d.got, d.total)
            val label = when {
                d.done -> "「${d.name}」已存到${d.where}"
                !d.started -> "正在请电脑发送「${d.name}」…"
                else -> "正在下载「${d.name}」$percent%（${FileUploads.sizeText(d.got)} / ${FileUploads.sizeText(d.total)}）"
            }
            Text(label, fontSize = 13.sp, color = RcColors.Muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (!d.done) {
                Spacer(Modifier.height(4.dp))
                if (d.started) {
                    LinearProgressIndicator(progress = { percent / 100f }, modifier = Modifier.fillMaxWidth())
                } else {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            }
        }
        if (d.done) {
            TextButton(onClick = onOpen) { Text("打开") }
            IconButton(onClick = onDismiss) { Icon(Icons.Default.Close, contentDescription = "关闭", tint = RcColors.Muted) }
        } else {
            TextButton(onClick = onCancel) { Text("取消") }
        }
    }
}
