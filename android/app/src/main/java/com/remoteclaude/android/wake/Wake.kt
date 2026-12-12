package com.remoteclaude.android.wake

import com.remoteclaude.android.protocol.HostInfo
import com.remoteclaude.android.protocol.WakerInfo

/**
 * 开机器（远程开机，docs/14、协议文档 2.12）：电脑不在线时的提示条、开机的各种提示、配对码弹框的文字。
 * 条件和字句同网页端（web/app.js 的 offlineBanner、startWake、onWakeResult、onWakerCode）。只管显示什么，不依赖 Android
 */
object Wake {
    /** 发出开机信号以后最多等多久电脑上线 */
    const val WAIT_MS = 3 * 60 * 1000L

    /**
     * 电脑不在线时顶栏下面的提示条。
     * @param button 右边有没有按钮；[buttonText] 是"开机"或"开机中…"，[buttonEnabled] 为 false 时不能点
     */
    data class Banner(
        val title: String,
        val note: String,
        val button: Boolean,
        val buttonText: String,
        val buttonEnabled: Boolean,
    )

    /**
     * 当前这台电脑 [host] 的提示条，不用显示时返回 null：连着服务器、电脑不在线、而且它能开机或者账号下有开机器时才显示。
     * @param linked 和服务器连着、鉴权过了
     * @param wakingHost 正在开的电脑（发了 wake、还没上线），没有时为 null
     * @param wakingSent 开机器回了"信号发出去了"
     * @param failedHost 上次开机等了 3 分钟也没上线的那台电脑
     */
    fun banner(
        linked: Boolean,
        host: HostInfo?,
        wakers: List<WakerInfo>,
        wakingHost: String?,
        wakingSent: Boolean,
        failedHost: String?,
    ): Banner? {
        if (!linked || host == null || host.online || !(host.wake || wakers.isNotEmpty())) return null
        val busy = wakingHost == host.id
        val note = when {
            busy -> if (wakingSent) "开机信号已发出，等电脑开机、被控端上线（一般一两分钟）" else "正在让开机器发开机信号…"
            failedHost == host.id -> "上次发了开机信号，3 分钟没等到它上线。看看 BIOS 里的网络唤醒、Windows 的快速启动和网线，见说明文档"
            host.wake -> "可以让家里的开机器把它打开"
            wakers.any { it.online } -> "服务器还不知道它的网卡地址：电脑开着时运行一次新版被控端就行"
            else -> "开机器不在线，开不了机"
        }
        return Banner(
            title = if (busy) "电脑「${host.name}」正在开机" else "电脑「${host.name}」不在线",
            note = note,
            button = host.wake || busy,
            buttonText = if (busy) "开机中…" else "开机",
            buttonEnabled = !busy,
        )
    }

    /**
     * 电脑操作菜单里的"开机"那一项，由同一台电脑的提示条 [banner] 得来：正在开时是不能点的"开机中…"；
     * 这台电脑不能远程开机（hosts 里没带 "wake": true）时不能点，[note] 是提示条里那句原因，能点时为 null
     */
    data class MenuItem(val text: String, val enabled: Boolean, val note: String?)

    fun menuItem(banner: Banner): MenuItem = MenuItem(
        text = banner.buttonText,
        enabled = banner.button && banner.buttonEnabled,
        note = if (banner.button) null else banner.note,
    )

    /** 正在开的电脑，收到电脑列表时怎么处理（[waitOutcome]） */
    enum class WaitOutcome {
        /** 电脑已经不在列表里：不等了，不提示 */
        Gone,
        /** 上线了：提示"已经开机上线" */
        Online,
        /** 还没上线，没到时候：接着等 */
        Waiting,
        /** 还没上线，已经过了截止时刻（到点时和服务器断着，当时没下结论）：算没等到 */
        TimedOut,
    }

    /**
     * 收到电脑列表（auth-ok、hosts）时正在开的那台怎么处理。[host] 是列表里的它（不在了为 null），
     * [now]、[deadline] 是同一种时钟的毫秒数，[deadline] 是发出开机指令时刻加 [WAIT_MS]
     */
    fun waitOutcome(host: HostInfo?, now: Long, deadline: Long): WaitOutcome = when {
        host == null -> WaitOutcome.Gone
        host.online -> WaitOutcome.Online
        now >= deadline -> WaitOutcome.TimedOut
        else -> WaitOutcome.Waiting
    }

    /**
     * 收到电脑列表后"上次没等到"的那台还要不要记着：它已经上线（后来自己开起来了）或者不在列表里了就不记，
     * 免得下次关机后提示条还说"上次 3 分钟没等到"。返回还要记着的那台，不记了返回 null
     */
    fun keepFailedHost(failedHost: String?, hosts: List<HostInfo>): String? {
        val id = failedHost ?: return null
        val h = hosts.firstOrNull { it.id == id } ?: return null
        return if (h.online) null else id
    }

    /** 开机提示条显示着时，列表区（已打开、全部会话、电脑桌面）的空状态 */
    const val EMPTY_TEXT = "电脑开机、被控端上线后，这里会显示它的内容"

    /** 顶栏下面状态条（和网页顶上的提示）里，电脑不在线时的那句 */
    fun offlineNotice(name: String, waking: Boolean): String = if (waking) "电脑「$name」正在开机…" else "电脑「$name」不在线"

    /** 点"开机"时和服务器断着 */
    const val DISCONNECTED_TEXT = "和服务器的连接断开了，稍后再试"

    /** 开机器回了"发出去了" */
    const val SENT_TEXT = "开机信号已经发出，等电脑开机…"

    /** 正在开的电脑上线了 */
    fun onlineText(name: String): String = "电脑「$name」已经开机上线"

    /** 发出开机信号后等了 [WAIT_MS] 还没上线；[name] 为 null 表示电脑已经不在列表里 */
    fun gaveUpText(name: String?): String = "等了 3 分钟，电脑「${name.orEmpty()}」还没上线"

    /** wake-result 失败时的提示 */
    fun errorText(code: String): String = when (code) {
        "online" -> "电脑已经在线了"
        "no-host" -> "账号下没有这台电脑"
        "no-mac" -> "服务器还不知道这台电脑的网卡地址：电脑开着时运行一次新版被控端，就会报上来"
        "no-waker" -> "开机器不在线：看看它通着电、连着家里的 Wi-Fi 没有"
        "rate-limited" -> "开机太频繁了，稍后再试"
        "send-failed" -> "开机器没能发出开机信号"
        "timeout" -> "开机器没有回应，稍后再试"
        "unsupported" -> "服务器版本太旧，还不支持开机器"
        else -> "开机失败（${code.ifEmpty { "未知错误" }}）"
    }

    // ------------------------------------------------------------------ 设置里的开机器

    /** 设置里"开机器"一栏的说明（同网页设置里的那句） */
    const val SETTINGS_NOTE = "家里一直开着的小设备（ESP32）。电脑关机后，在“电脑不在线”的提示上点“开机”，由它把电脑叫醒"

    /** 移除确认框的标题 */
    fun removeTitle(name: String): String = "移除开机器「$name」？"

    /** 移除确认框的正文 */
    const val REMOVE_TEXT = "移除后它就收不到开机指令了，它自己会回到配网模式；想再用，在这里重新添加、填新的配对码就行。"

    /** 要配对码没要到（waker-code 回了 ok: false） */
    fun codeErrorText(error: String): String = when (error) {
        "too-many" -> "配对码要得太频繁了，过一会儿再试"
        "unsupported" -> "服务器版本太旧，还不支持开机器"
        else -> "没能拿到配对码"
    }

    /** 配对码弹框的标题 */
    fun pairingTitle(code: String): String = "配对码 $code"

    /**
     * 配对码弹框的正文：有效期和配对步骤（docs/14 第 3.3 节）。
     * [server] 是 App 现在登录的服务器，照登录页上填的写（开机器的配网页上写法一样，`http://` 开头的本机测试地址照写）
     */
    fun pairingText(expiresIn: Long, server: String): String {
        val mins = Math.round((if (expiresIn > 0) expiresIn else 600L) / 60.0)
        return "$mins 分钟内有效，用一次就作废。\n" +
            "1. 给开机器通上电。还没配过的开机器会开一个名字以“RC-Waker”开头的 Wi-Fi 热点。\n" +
            "2. 手机连上这个热点，会自动弹出设置页（没弹出就在浏览器里打开 192.168.4.1）。\n" +
            "3. 选家里的 Wi-Fi、填密码，服务器填 $server，再填这个配对码，保存。\n" +
            "开机器连上以后，这里的列表会显示它“在线”。"
    }
}
