package com.remoteclaude.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.remoteclaude.android.AppState
import com.remoteclaude.android.Link
import com.remoteclaude.android.RemoteController
import com.remoteclaude.android.RtcPhase
import com.remoteclaude.android.UnlockPrompt
import com.remoteclaude.android.wake.Wake
import com.remoteclaude.android.windows.HostCommands

/**
 * 某一台电脑的操作菜单（会话列表页电脑栏上每台电脑的"⋮"、画面页右上角菜单里的"电脑「名字」"）：开机、重排窗口、
 * 所有会话提到最前、暂停或恢复自动平铺、锁定或解锁电脑、隐私屏、忘掉记下的解锁密码、新建环境、重启、关机，
 * 以及锁屏提示条、锁定和关机重启的确认、输入密码的对话框。两个页面共用，免得两边不一致；哪几项只在哪个页面有由 [HostMenuPage] 定。
 * 平铺、锁定这几项和具体哪个窗口无关：连着画面时走数据通道，没连画面时走信令通道（协议文档 2.9）。
 * 菜单操作的总是当前选的电脑（[AppState.hostId]）
 */

/** 关机或重启的确认框是为哪台电脑开的 */
data class PowerConfirm(val host: String, val power: HostCommands.Power)

/**
 * 锁定确认是为哪台电脑开的，没开时为 null；每个页面各有一份。换了电脑就关掉。
 * 解锁输入框由 RemoteController 管（[AppState.unlockPrompt]），它要绑定是哪台电脑
 */
@Stable
class HostDialogs {
    var lockConfirm by mutableStateOf<String?>(null)
    /** 关机、重启确认是为哪台电脑开的，同 [lockConfirm] */
    var powerConfirm by mutableStateOf<PowerConfirm?>(null)
}

@Composable
fun rememberHostDialogs(): HostDialogs = remember { HostDialogs() }

/** 电脑操作菜单在哪个页面：会话列表页多"开机""新建环境"和升级被控端那一项；"下载电脑上的文件"两个页面都有 */
enum class HostMenuPage { List, Remote }

/**
 * 当前这台电脑的操作菜单，是一个完整的 DropdownMenu，锚在调用处外面那个 Box 上。
 * [onDismiss] 收起菜单（点了某一项也会先调它）；[onUpgrade] 是点了升级被控端那一项（只在会话列表页有）
 */
@Composable
fun HostActionsMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    state: AppState,
    controller: RemoteController,
    dialogs: HostDialogs,
    page: HostMenuPage,
    onUpgrade: () -> Unit = {},
) {
    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss) {
        HostActionItems(state, controller, dialogs, page, onDismiss, onUpgrade)
    }
}

@Composable
private fun HostActionItems(
    state: AppState,
    controller: RemoteController,
    dialogs: HostDialogs,
    page: HostMenuPage,
    onPicked: () -> Unit,
    onUpgrade: () -> Unit,
) {
    val linked = state.link == Link.Online
    val online = linked && state.hostOnline
    val listPage = page == HostMenuPage.List
    val menu = HostCommands.menu(
        online = online,
        commands = state.hostCommands,
        rtcConnected = state.rtc == RtcPhase.Connected,
        tileAvailable = state.tileAvailable,
        pcLocked = state.pcLocked,
        unlockAvailable = state.unlockAvailable,
        canRemember = state.canRemember,
    )
    // 开机只在会话列表页有，条件同开机提示条
    val wake = if (listPage) wakeBanner(state)?.let(Wake::menuItem) else null
    val entries = HostCommands.hostMenu(
        linked = linked,
        online = online,
        menu = menu,
        unlocking = state.unlocking,
        // 电脑记着解锁密码时（协议文档 2.9"记住解锁密码"）可以让它忘掉，走信令通道的 host-cmd
        forget = state.unlockSaved && state.hostCommands,
        // 浏览电脑上的文件，点一个下载到手机（协议文档 4.10）：连着画面走画面连接，没连着（会话列表页）另建一条文件连接
        download = HostCommands.showDownload(remotePage = !listPage, online = online, commands = state.hostCommands),
        // 选电脑上的一个文件夹作为 Claude 的新本地环境，并在它下面新建会话（docs/07 第 9 节，被控端 0.9.36 起）
        newEnv = listPage && state.hostCommands,
        upgrade = listPage && HostCommands.needsUpgrade(online, state.hostTooOld),
        wake = wake != null,
        wakeEnabled = wake?.enabled == true,
        powerPending = state.powerPending != null,
    )
    val pick = { action: () -> Unit ->
        onPicked()
        action()
    }
    for (e in entries) {
        when (e.item) {
            HostCommands.Item.Download -> DropdownMenuItem(
                text = { Text("下载电脑上的文件") },
                onClick = { pick { controller.openDownloads() } },
            )
            HostCommands.Item.Wake -> DropdownMenuItem(
                text = {
                    Column {
                        Text(wake?.text ?: "开机")
                        wake?.note?.let { Text(it, fontSize = 12.sp, color = RcColors.Muted) }
                    }
                },
                enabled = e.enabled,
                onClick = { pick { state.hostId?.let(controller::startWake) } },
            )
            HostCommands.Item.Offline -> DropdownMenuItem(text = { Text("电脑不在线") }, enabled = false, onClick = {})
            HostCommands.Item.Disconnected -> DropdownMenuItem(text = { Text("还没连上服务器") }, enabled = false, onClick = {})
            HostCommands.Item.NotReady -> DropdownMenuItem(text = { Text(HostCommands.NOT_READY_TEXT) }, enabled = false, onClick = {})
            HostCommands.Item.Tile -> {
                DropdownMenuItem(text = { Text("重排窗口") }, onClick = { pick { controller.tile("arrange") } })
                DropdownMenuItem(text = { Text("所有会话提到最前") }, onClick = { pick { controller.tile("raise") } })
                DropdownMenuItem(
                    text = { Text(if (state.tilePaused) "恢复自动平铺" else "暂停自动平铺") },
                    onClick = { pick { controller.tile(if (state.tilePaused) "resume" else "pause") } },
                )
            }
            HostCommands.Item.Lock -> when (menu.lock) {
                HostCommands.LockItem.Lock -> DropdownMenuItem(
                    text = { Text("锁定电脑") },
                    enabled = e.enabled,
                    onClick = { pick { dialogs.lockConfirm = state.hostId } },
                )
                HostCommands.LockItem.Unlock -> DropdownMenuItem(
                    text = { Text(if (state.unlocking) "正在解锁电脑…" else "解锁电脑") },
                    enabled = e.enabled,
                    onClick = { pick { controller.requestUnlock() } },
                )
            }
            // 隐私屏（docs/11 第 4.4 节）：显示条件见 [HostCommands.menu]。锁着时也显示，开着的话被控端在下次从手机解锁时盖上
            HostCommands.Item.Privacy -> DropdownMenuItem(
                text = { Text(if (state.pcPrivacy) "关闭隐私屏" else "打开隐私屏") },
                enabled = e.enabled,
                onClick = { pick { controller.setPrivacy(!state.pcPrivacy) } },
            )
            HostCommands.Item.ForgetPassword -> DropdownMenuItem(
                text = { Text("忘掉记下的解锁密码") },
                enabled = e.enabled,
                onClick = { pick { controller.forgetUnlockPassword() } },
            )
            HostCommands.Item.NewEnv -> DropdownMenuItem(
                text = { Text("新建环境") },
                enabled = e.enabled,
                onClick = { pick { controller.openNewEnv() } },
            )
            // 重启、关机（协议文档 2.9 的 restart、shutdown）：只走信令通道，电脑锁着时也能点；点了先确认
            HostCommands.Item.Restart -> DropdownMenuItem(
                text = { Text("重启") },
                enabled = e.enabled,
                onClick = { pick { state.hostId?.let { dialogs.powerConfirm = PowerConfirm(it, HostCommands.Power.Restart) } } },
            )
            HostCommands.Item.Shutdown -> DropdownMenuItem(
                text = { Text("关机") },
                enabled = e.enabled,
                onClick = { pick { state.hostId?.let { dialogs.powerConfirm = PowerConfirm(it, HostCommands.Power.Shutdown) } } },
            )
            HostCommands.Item.Upgrade -> DropdownMenuItem(
                text = {
                    Column {
                        Text("重排窗口、锁定电脑…")
                        Text("要先升级电脑上的被控端", fontSize = 12.sp, color = RcColors.Muted)
                    }
                },
                onClick = { pick(onUpgrade) },
            )
        }
    }
}

/** 锁定确认和输入密码的对话框，放在页面最外层 */
@Composable
fun HostDialogsHost(state: AppState, controller: RemoteController, dialogs: HostDialogs) {
    state.unlockPrompt?.let { prompt ->
        UnlockDialog(
            prompt = prompt,
            rememberDefault = state.settings.rememberUnlock,
            onUnlock = { password, save -> controller.unlockPc(prompt.host, password, save) },
            onDismiss = controller::dismissUnlockPrompt,
        )
    }
    // 锁定确认是为原来那台开的：换了电脑就关掉（确认时还会再核对一次）
    LaunchedEffect(state.hostId) {
        if (dialogs.lockConfirm != null && dialogs.lockConfirm != state.hostId) dialogs.lockConfirm = null
    }
    dialogs.lockConfirm?.let { host ->
        val name = state.hosts.firstOrNull { it.id == host }?.name
        AlertDialog(
            onDismissRequest = { dialogs.lockConfirm = null },
            title = { Text("锁定${HostCommands.pcLabel(name)}？") },
            text = {
                Text(
                    when {
                        state.unlockAvailable -> "效果和在电脑上按 Win+L 一样。之后可以在这里输入 Windows 密码或 PIN 解锁。"
                        state.unlockUntrusted ->
                            "效果和在电脑上按 Win+L 一样。这台电脑上的解锁服务要重新安装（版本太旧或没通过核实），锁定后只能回到电脑前解锁。"
                        else -> "效果和在电脑上按 Win+L 一样。这台电脑没装解锁服务，锁定后只能回到电脑前解锁。"
                    },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    dialogs.lockConfirm = null
                    controller.lockPc(host)
                }) { Text("锁定") }
            },
            dismissButton = { TextButton(onClick = { dialogs.lockConfirm = null }) { Text("取消") } },
        )
    }
    // 关机、重启确认同样是为原来那台开的：换了电脑就关掉（确认时 [RemoteController.shutdownPc]、[RemoteController.restartPc] 还会再核对一次）
    LaunchedEffect(state.hostId) {
        if (dialogs.powerConfirm.let { it != null && it.host != state.hostId }) dialogs.powerConfirm = null
    }
    dialogs.powerConfirm?.let { confirm ->
        val h = state.hosts.firstOrNull { it.id == confirm.host }
        AlertDialog(
            onDismissRequest = { dialogs.powerConfirm = null },
            title = { Text(HostCommands.powerTitle(confirm.power, h?.name)) },
            text = {
                Column {
                    Text(HostCommands.powerWarning(confirm.power))
                    Spacer(Modifier.height(8.dp))
                    Text(HostCommands.powerNote(confirm.power, h?.wake == true))
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    dialogs.powerConfirm = null
                    when (confirm.power) {
                        HostCommands.Power.Shutdown -> controller.shutdownPc(confirm.host)
                        HostCommands.Power.Restart -> controller.restartPc(confirm.host)
                    }
                }) { Text(confirm.power.verb) }
            },
            dismissButton = { TextButton(onClick = { dialogs.powerConfirm = null }) { Text("取消") } },
        )
    }
}

/**
 * 当前这台电脑不在线、而且它能开机或者账号下有开机器时，显示在顶栏下面（docs/14、协议文档 2.12）：
 * 能开机时右边是"开机"按钮，正在开时是不能点的"开机中…"。条件和字句见 [Wake.banner]
 */
@Composable
fun WakeBanner(banner: Wake.Banner, onWake: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().background(RcColors.Card).padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(banner.title, fontWeight = FontWeight.SemiBold)
            Text(banner.note, color = RcColors.Muted, fontSize = 12.sp)
        }
        if (banner.button) {
            Spacer(Modifier.width(8.dp))
            Button(onClick = onWake, enabled = banner.buttonEnabled) { Text(banner.buttonText) }
        }
    }
}

/** 当前这台电脑的开机提示条，不用显示时为 null */
fun wakeBanner(state: AppState): Wake.Banner? = Wake.banner(
    linked = state.link == Link.Online,
    host = state.currentHost,
    wakers = state.wakers,
    wakingHost = state.waking?.host,
    wakingSent = state.waking?.sent == true,
    failedHost = state.wakeFailedHost,
)

/** 电脑锁屏时显示在顶栏下面：能解锁时给出"解锁"按钮，否则说明原因 */
@Composable
fun LockBanner(state: AppState, onUnlock: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().background(RcColors.Card).padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text("${HostCommands.pcLabel(state.currentHost?.name)}已锁屏", fontWeight = FontWeight.SemiBold)
            Text(
                when {
                    state.unlockingSaved -> "正在用记下的密码解锁…"
                    state.unlockAvailable && state.unlockSaved -> "解锁后才能操作。记着密码，点解锁不用再输"
                    state.unlockAvailable -> "解锁后才能操作"
                    state.unlockUntrusted -> "电脑上的解锁服务要重新安装（版本太旧或没通过核实），现在要回到电脑前解锁"
                    else -> "电脑上没装解锁服务，要回到电脑前解锁"
                },
                color = RcColors.Muted,
                fontSize = 12.sp,
            )
        }
        if (state.unlockAvailable) {
            Button(onClick = onUnlock, enabled = !state.unlocking) { Text(if (state.unlocking) "解锁中…" else "解锁") }
        }
    }
}

/**
 * 输入 [prompt] 那台电脑的 Windows 密码或 PIN，标题写明是哪台，免得解错。密码只放在这个对话框的内存里，发出去就丢掉；
 * 勾着"记住密码"时由电脑加密后存到服务器上（协议文档 2.9"记住解锁密码"），手机不存。
 * 被控端太旧、不认记住密码时（[UnlockPrompt.canRemember] 为 false）不显示那个勾，也不带 save。
 * 那个勾一开始照上次的选择（[rememberDefault]，没选过时是勾着），同网页端
 */
@Composable
private fun UnlockDialog(prompt: UnlockPrompt, rememberDefault: Boolean, onUnlock: (String, Boolean?) -> Unit, onDismiss: () -> Unit) {
    var password by remember(prompt) { mutableStateOf("") }
    var save by remember(prompt) { mutableStateOf(rememberDefault) }
    val submit = { if (password.isNotEmpty()) onUnlock(password, if (prompt.canRemember) save else null) }
    val label = HostCommands.pcLabel(prompt.name)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("解锁${label}") },
        text = {
            Column {
                prompt.note?.let { note ->
                    Text(note, color = RcColors.Warn, fontSize = 13.sp)
                    Spacer(Modifier.height(8.dp))
                }
                Text(
                    "输入${label}的 Windows 登录密码或 PIN。" + if (prompt.canRemember) "" else "只用这一次，手机和电脑都不保存。",
                    color = RcColors.Muted,
                    fontSize = 13.sp,
                )
                Spacer(Modifier.height(12.dp))
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text("密码或 PIN") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done, autoCorrectEnabled = false),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (prompt.canRemember) {
                    Spacer(Modifier.height(8.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .toggleable(value = save, role = Role.Checkbox, onValueChange = { save = it }),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(checked = save, onCheckedChange = null)
                        Spacer(Modifier.width(8.dp))
                        Text("记住密码")
                    }
                    Text(
                        if (save) {
                            "解开以后由这台电脑加密，存在服务器上，只有这台电脑解得开。下次点解锁不用再输"
                        } else {
                            "只用这一次，不保存。电脑原来记下的也会删掉"
                        },
                        color = RcColors.Muted,
                        fontSize = 12.sp,
                    )
                }
            }
        },
        confirmButton = { TextButton(onClick = submit, enabled = password.isNotEmpty()) { Text("解锁") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}
