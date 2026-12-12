package com.remoteclaude.android.windows

/**
 * 右上角菜单里"操作电脑"的几项：重排窗口、所有会话提到最前、暂停或恢复自动平铺、锁定或解锁电脑。
 * 连着画面时走数据通道（协议文档 4.6、4.7）；停在会话列表、没连画面时走信令通道（协议文档 2.9），
 * 要电脑上的被控端 0.9.6 或更新的版本。这里只管哪几项显示、能不能点、提示什么，不依赖 Android。
 */
object HostCommands {
    /** 电脑上的被控端从这个版本起认不连画面的命令 */
    const val MIN_HOST_VERSION = "0.9.6"

    /** 锁定那一项现在是什么 */
    enum class LockItem { Lock, Unlock }

    /**
     * @param tile 显示平铺的三项（重排、提到最前、暂停或恢复）
     * @param lock 电脑没锁时是"锁定电脑"，锁着时是"解锁电脑"
     * @param lockEnabled 锁定或解锁那一项能不能点
     * @param privacy 显示"打开隐私屏/关闭隐私屏"（能不能点跟 [lockEnabled]）
     * @param shutdown 显示"关机"（协议文档 2.9 的 shutdown，只走信令通道）：电脑锁着时也显示、能点
     */
    data class Menu(
        val tile: Boolean,
        val lock: LockItem,
        val lockEnabled: Boolean,
        val privacy: Boolean = false,
        val shutdown: Boolean = false,
    )

    /**
     * @param online 连着服务器，而且当前这台电脑在线
     * @param commands 电脑的被控端认不连画面的命令（收到过它的 host-state）
     * @param rtcConnected 画面连接是通的（数据通道能用）
     * @param tileAvailable 电脑上的窗口平铺在运行
     * @param unlockAvailable 电脑上装了解锁服务
     * @param canRemember 被控端 0.9.32 起（认"记住解锁密码"，也认隐私屏的开关）
     */
    fun menu(
        online: Boolean,
        commands: Boolean,
        rtcConnected: Boolean,
        tileAvailable: Boolean,
        pcLocked: Boolean,
        unlockAvailable: Boolean,
        canRemember: Boolean,
    ): Menu {
        val ready = online && (commands || rtcConnected)
        return Menu(
            tile = ready && tileAvailable,
            lock = if (pcLocked) LockItem.Unlock else LockItem.Lock,
            lockEnabled = ready && (!pcLocked || unlockAvailable),
            // 隐私屏（docs/11 第 4.4 节）走信令通道的 host-cmd、要靠解锁服务：被控端 0.9.32 起才认（旧版回 bad-op），
            // 服务装了且核实过才显示。锁着时也显示：被控端记下开关，开着的话下次从手机解锁时盖上（0.9.33 起）
            privacy = commands && canRemember && unlockAvailable,
            // 关机只走信令通道的 host-cmd（被控端 0.9.49 起；旧版回 bad-op，提示升级）：电脑在线、推过 host-state 就显示
            shutdown = online && commands,
        )
    }

    // ------------------------------------------------------------------ 关机（协议文档 2.9 的 shutdown）

    /** 关机确认框的标题 */
    fun shutdownTitle(name: String?): String = "让${pcLabel(name)}关机？"

    /** 关机确认框正文的第一段 */
    const val SHUTDOWN_WARNING = "电脑会在几秒后关机：没保存的内容会丢失，正在运行的 Claude 任务会中断。"

    /** 关机确认框正文的第二段：[canWake] 是这台电脑的 hosts 里带着 "wake": true（协议文档 2.12） */
    fun shutdownWakeNote(canWake: Boolean): String = if (canWake) {
        "关机后可以在这里点“开机”把它再打开。"
    } else {
        "这台电脑现在不能远程开机（没有在线的开机器，或者服务器还不知道它的网卡地址），关机后只能回到电脑前开机。"
    }

    /** 关机回执对应的提示；[code] 为 null 表示没等到回执，[OK] 表示电脑接受了，"closed" 是等回执时连接断了 */
    fun shutdownText(code: String?, name: String?): String = when (code) {
        OK -> "${pcLabel(name)}正在关机"
        null -> "电脑没有回应，不知道关机了没有"
        "closed" -> "连接断开了，不知道关机了没有"
        "bad-op" -> "电脑上的被控端版本太旧，升级到 0.9.49 以后才能关机"
        "mac-unsupported" -> "Mac 版被控端还不支持远程关机"
        else -> "没能关机（$code）"
    }

    /**
     * 会话列表页要不要提示升级被控端。
     * @param tooOld 这次连上以后电脑回过窗口列表，却没推过 host-state：是旧版本。
     *   host-state 在控制端一连上时就推，总比窗口列表先到，所以回了列表还没有状态就不会再有了
     */
    fun needsUpgrade(online: Boolean, tooOld: Boolean): Boolean = online && tooOld

    /** 被控端是旧版本时的说明 */
    val UNSUPPORTED_TEXT =
        "不打开会话窗口就重排窗口、锁定和解锁电脑，要电脑上的被控端 $MIN_HOST_VERSION 或更新的版本。" +
            "可以让它现在升级，升级时被控端会重启，几十秒后自动重连。升级之前，这几项在打开某个会话窗口后的右上角菜单里。"

    /** 被控端是旧版本、又没连画面时点了命令的短提示 */
    const val UNSUPPORTED_TOAST = "电脑上的被控端版本太旧，升级到 $MIN_HOST_VERSION 以后才能在这里操作"

    /** 解锁回执对应的提示；[code] 为 null 表示没等到回执，[OK] 表示解开了 */
    fun unlockText(code: String?): String? = when (code) {
        null -> "电脑没有回应，电脑上的被控端可能需要更新"
        OK -> "电脑已解锁"
        "closed" -> "连接断开了，不知道电脑解锁了没有"
        // 被控端重启后换了密钥，手机手里的还是旧的；新的随后会推过来
        "bad-key", "replayed" -> "电脑上的被控端刚重启过，请再试一次"
        // 隐私屏开着、解锁前要先盖却没盖上，被控端没有解锁（docs/11 第 4.4 节）
        "privacy-failed" -> PRIVACY_FAILED_TEXT
        // 用记下的密码解锁没成（协议文档 2.9"记住解锁密码"）：弹出输入框，这两句写在框里
        SAVED_WRONG -> "记下的密码不对了（可能改过密码），已经删掉，请重新输入"
        NO_SAVED -> "电脑上没有记下的密码了，请输入"
        else -> null
    }

    /** 解锁回了 privacy-failed 的提示（和网页、鸿蒙端同一句） */
    const val PRIVACY_FAILED_TEXT = "隐私屏没盖上，没有解锁。电脑上的解锁服务可能要重新安装；也可以先在菜单里“关闭隐私屏”再解锁"

    /**
     * 开、关隐私屏的回执对应的提示；[code] 为 null 表示没等到回执。[pcLocked]：发命令时电脑锁着，
     * 打开只是记下，下次从手机解锁时才盖上（被控端 0.9.33 起）
     */
    fun privacyText(on: Boolean, code: String?, pcLocked: Boolean): String = when (code) {
        OK -> when {
            !on -> "已关闭隐私屏"
            pcLocked -> "已打开隐私屏：从手机解锁后，电脑的显示器会盖上黑幕"
            else -> "已打开隐私屏：电脑的显示器盖上了黑幕"
        }
        null -> "电脑没有回应"
        "bad-op" -> "电脑上的被控端太旧，不支持隐私屏，请升级"
        else -> if (on) "隐私屏没打开，电脑上的解锁服务可能要重新安装" else "隐私屏没关掉"
    }

    /** 用记下的密码解锁回了这个，要弹出输入框让用户手动输（只试一次，不自动重试） */
    fun needsPassword(code: String?): Boolean = code == SAVED_WRONG || code == NO_SAVED

    /** "忘掉记下的解锁密码"的回执对应的提示；[code] 为 null 表示没等到回执 */
    fun forgetText(code: String?): String = when (code) {
        OK -> "已忘掉记下的解锁密码，下次解锁要重新输入"
        null -> "电脑没有回应"
        "closed" -> "连接断开了，不知道忘掉没有"
        "bad-op" -> "电脑上的被控端太旧，请升级"
        else -> "没能忘掉记下的解锁密码（$code）"
    }

    /** 解锁框开着时换了电脑：框关掉了（和网页、鸿蒙端同一句） */
    const val PROMPT_CLOSED_TEXT = "选的电脑换了，解锁框已经关掉，密码没有发出去"

    /** 解锁框开着时那台电脑下线了：框关掉了 */
    fun promptOfflineText(name: String?): String = "${pcLabel(name)}下线了，解锁框已经关掉，密码没有发出去"

    /** 解锁框开着时那台电脑已经解开了（比如电脑前有人输了密码）：框关掉了 */
    fun promptUnlockedText(name: String?): String = "${pcLabel(name)}已经解锁了，解锁框已经关掉"

    /** 提交解锁、确认锁定时选的已经不是框打开时那台（兜底，换电脑时框一般已经关掉了） */
    const val HOST_CHANGED_TEXT = "选的电脑已经换了，没有发出去"

    /** 提示里怎么称呼这台电脑：有名字就是「名字」，不知道时是"这台电脑" */
    fun pcLabel(name: String?): String = name?.trim()?.takeIf { it.isNotEmpty() }?.let { "「$it」" } ?: "这台电脑"

    const val OK = "ok"
    const val SAVED_WRONG = "saved-wrong"
    const val NO_SAVED = "no-saved"
}
