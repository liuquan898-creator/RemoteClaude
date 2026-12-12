package com.remoteclaude.android.windows

import com.remoteclaude.android.windows.HostCommands.LockItem
import com.remoteclaude.android.windows.HostCommands.Menu
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HostCommandsTest {
    private fun menu(
        online: Boolean = true,
        commands: Boolean = true,
        rtcConnected: Boolean = false,
        tileAvailable: Boolean = true,
        pcLocked: Boolean = false,
        unlockAvailable: Boolean = true,
        canRemember: Boolean = false,
    ) = HostCommands.menu(online, commands, rtcConnected, tileAvailable, pcLocked, unlockAvailable, canRemember)

    @Test
    fun listPageWithNewHostShowsEverythingWithoutAVideoConnection() {
        assertEquals(Menu(tile = true, lock = LockItem.Lock, lockEnabled = true, shutdown = true), menu())
        // 平铺没在运行（比如旧的平铺插件还在跑）：只剩锁定
        assertEquals(Menu(tile = false, lock = LockItem.Lock, lockEnabled = true, shutdown = true), menu(tileAvailable = false))
    }

    @Test
    fun oldHostOnlyWorksWhileWatching() {
        // 旧版被控端、没连画面：平铺状态不知道，锁定点不了
        assertEquals(Menu(tile = false, lock = LockItem.Lock, lockEnabled = false), menu(commands = false, tileAvailable = false))
        // 连着画面（数据通道）时和以前一样
        assertEquals(Menu(tile = true, lock = LockItem.Lock, lockEnabled = true), menu(commands = false, rtcConnected = true))
    }

    @Test
    fun offlineDisablesEverything() {
        assertEquals(Menu(tile = false, lock = LockItem.Lock, lockEnabled = false), menu(online = false))
        assertEquals(Menu(tile = false, lock = LockItem.Unlock, lockEnabled = false), menu(online = false, pcLocked = true))
    }

    @Test
    fun lockedPcOffersUnlockWhenTheServiceIsInstalled() {
        assertEquals(Menu(tile = true, lock = LockItem.Unlock, lockEnabled = true, shutdown = true), menu(pcLocked = true))
        // 没装解锁服务：只能回到电脑前解锁，这一项点不了
        assertEquals(Menu(tile = true, lock = LockItem.Unlock, lockEnabled = false, shutdown = true), menu(pcLocked = true, unlockAvailable = false))
    }

    @Test
    fun privacyItemAlsoShowsWhileLocked() {
        // 被控端 0.9.32 起、解锁服务能用：不锁、锁着都显示（0.9.33 起锁着时也接受，开着的话下次从手机解锁时盖上）
        assertTrue(menu(canRemember = true).privacy)
        assertEquals(Menu(tile = true, lock = LockItem.Unlock, lockEnabled = true, privacy = true, shutdown = true), menu(pcLocked = true, canRemember = true))
        // 其他条件不变：被控端太旧（不认记住密码）、没推过状态、解锁服务不能用都不显示
        assertFalse(menu(pcLocked = true, canRemember = false).privacy)
        assertFalse(menu(pcLocked = true, canRemember = true, commands = false, rtcConnected = true).privacy)
        assertFalse(menu(pcLocked = true, canRemember = true, unlockAvailable = false).privacy)
        // 电脑不在线时照样显示，只是点不了（跟锁定那一项）
        assertEquals(Menu(tile = false, lock = LockItem.Unlock, lockEnabled = false, privacy = true), menu(online = false, pcLocked = true, canRemember = true))
    }

    @Test
    fun shutdownItemNeedsAnOnlineHostThatPushedItsState() {
        assertTrue(menu().shutdown)
        // 电脑锁着时也显示（锁着也能关），和解锁服务、平铺、记住密码都没关系
        assertTrue(menu(pcLocked = true, unlockAvailable = false, tileAvailable = false).shutdown)
        // 只走信令通道：没推过 host-state 的旧版被控端，连着画面也不显示
        assertFalse(menu(commands = false, rtcConnected = true).shutdown)
        assertFalse(menu(online = false).shutdown)
        assertFalse(menu(online = false, pcLocked = true).shutdown)
    }

    @Test
    fun shutdownTexts() {
        // 三个控制端一字不差
        assertEquals("让「书房电脑」关机？", HostCommands.shutdownTitle("书房电脑"))
        assertEquals("让这台电脑关机？", HostCommands.shutdownTitle(null))
        assertEquals("电脑会在几秒后关机：没保存的内容会丢失，正在运行的 Claude 任务会中断。", HostCommands.SHUTDOWN_WARNING)
        assertEquals("关机后可以在这里点“开机”把它再打开。", HostCommands.shutdownWakeNote(true))
        assertEquals(
            "这台电脑现在不能远程开机（没有在线的开机器，或者服务器还不知道它的网卡地址），关机后只能回到电脑前开机。",
            HostCommands.shutdownWakeNote(false),
        )
        assertEquals("「书房电脑」正在关机", HostCommands.shutdownText(HostCommands.OK, "书房电脑"))
        assertEquals("这台电脑正在关机", HostCommands.shutdownText(HostCommands.OK, null))
        assertEquals("电脑没有回应，不知道关机了没有", HostCommands.shutdownText(null, "书房电脑"))
        assertEquals("连接断开了，不知道关机了没有", HostCommands.shutdownText("closed", "书房电脑"))
        assertEquals("电脑上的被控端版本太旧，升级到 0.9.49 以后才能关机", HostCommands.shutdownText("bad-op", "书房电脑"))
        assertEquals("Mac 版被控端还不支持远程关机", HostCommands.shutdownText("mac-unsupported", "书房电脑"))
        assertEquals("没能关机（failed）", HostCommands.shutdownText("failed", "书房电脑"))
    }

    @Test
    fun privacyTexts() {
        assertEquals("已打开隐私屏：电脑的显示器盖上了黑幕", HostCommands.privacyText(true, HostCommands.OK, pcLocked = false))
        // 锁着时打开只是记下，下次从手机解锁时才盖上
        assertEquals("已打开隐私屏：从手机解锁后，电脑的显示器会盖上黑幕", HostCommands.privacyText(true, HostCommands.OK, pcLocked = true))
        assertEquals("已关闭隐私屏", HostCommands.privacyText(false, HostCommands.OK, pcLocked = false))
        assertEquals("已关闭隐私屏", HostCommands.privacyText(false, HostCommands.OK, pcLocked = true))
        assertEquals("电脑没有回应", HostCommands.privacyText(true, null, pcLocked = true))
        assertEquals("电脑上的被控端太旧，不支持隐私屏，请升级", HostCommands.privacyText(true, "bad-op", pcLocked = false))
        assertEquals("隐私屏没打开，电脑上的解锁服务可能要重新安装", HostCommands.privacyText(true, "failed", pcLocked = true))
        assertEquals("隐私屏没关掉", HostCommands.privacyText(false, "failed", pcLocked = false))
    }

    @Test
    fun upgradeHintOnlyWhenTheHostAnsweredButNeverPushedItsState() {
        assertTrue(HostCommands.needsUpgrade(online = true, tooOld = true))
        // 还没回过窗口列表：可能只是 host-state 还在路上
        assertFalse(HostCommands.needsUpgrade(online = true, tooOld = false))
        assertFalse(HostCommands.needsUpgrade(online = false, tooOld = true))
    }

    @Test
    fun texts() {
        assertEquals("电脑已解锁", HostCommands.unlockText(HostCommands.OK))
        assertEquals("电脑没有回应，电脑上的被控端可能需要更新", HostCommands.unlockText(null))
        assertEquals("连接断开了，不知道电脑解锁了没有", HostCommands.unlockText("closed"))
        assertEquals("电脑上的被控端刚重启过，请再试一次", HostCommands.unlockText("bad-key"))
        assertEquals("电脑上的被控端刚重启过，请再试一次", HostCommands.unlockText("replayed"))
        // 要先盖隐私屏却没盖上，被控端没解锁：说清楚为什么、怎么办（设置里没有那个开关了，指到菜单里）
        assertEquals(
            "隐私屏没盖上，没有解锁。电脑上的解锁服务可能要重新安装；也可以先在菜单里“关闭隐私屏”再解锁",
            HostCommands.unlockText("privacy-failed"),
        )
        assertFalse(HostCommands.unlockText("privacy-failed").orEmpty().contains("设置"))
        // 其余的错误码（still-locked、rate-limited…）用和画面页一样的提示
        assertNull(HostCommands.unlockText("still-locked"))
        assertTrue(HostCommands.UNSUPPORTED_TEXT.contains(HostCommands.MIN_HOST_VERSION))
        assertTrue(HostCommands.UNSUPPORTED_TOAST.contains(HostCommands.MIN_HOST_VERSION))
    }

    @Test
    fun savedPasswordResults() {
        // 记下的密码不对了、没有了：弹输入框，框里说明为什么要输
        assertEquals("记下的密码不对了（可能改过密码），已经删掉，请重新输入", HostCommands.unlockText("saved-wrong"))
        assertTrue(HostCommands.unlockText("no-saved").orEmpty().contains("请输入"))
        assertTrue(HostCommands.needsPassword("saved-wrong"))
        assertTrue(HostCommands.needsPassword("no-saved"))
        // 别的错误照常提示，不弹输入框（只试一次，记下的留着）
        for (code in listOf(null, HostCommands.OK, "still-locked", "rate-limited", "privacy-failed", "closed")) {
            assertFalse(code.toString(), HostCommands.needsPassword(code))
        }

        assertTrue(HostCommands.forgetText(HostCommands.OK).startsWith("已忘掉"))
        assertEquals("电脑没有回应", HostCommands.forgetText(null))
        assertTrue(HostCommands.forgetText("bad-op").contains("太旧"))
        assertTrue(HostCommands.forgetText("failed").contains("failed"))
    }

    @Test
    fun hostChangedTexts() {
        // 解锁框开着时换了电脑：和网页、鸿蒙端同一句
        assertEquals("选的电脑换了，解锁框已经关掉，密码没有发出去", HostCommands.PROMPT_CLOSED_TEXT)
        assertTrue(HostCommands.HOST_CHANGED_TEXT.contains("没有发出去"))
        // 框开着时那台电脑下线了、已经解开了：说清是哪台
        assertEquals("「办公室电脑」下线了，解锁框已经关掉，密码没有发出去", HostCommands.promptOfflineText("办公室电脑"))
        assertEquals("这台电脑已经解锁了，解锁框已经关掉", HostCommands.promptUnlockedText(null))
    }

    @Test
    fun pcLabelNamesTheComputer() {
        assertEquals("「办公室电脑」", HostCommands.pcLabel("办公室电脑"))
        assertEquals("「家里」", HostCommands.pcLabel("  家里 "))
        // 不知道名字
        assertEquals("这台电脑", HostCommands.pcLabel(null))
        assertEquals("这台电脑", HostCommands.pcLabel(""))
        assertEquals("这台电脑", HostCommands.pcLabel("   "))
    }

    @Test
    fun restartFollowsShutdown() {
        assertTrue(menu().restart)
        assertTrue(menu(pcLocked = true, unlockAvailable = false, tileAvailable = false).restart)
        assertFalse(menu(commands = false, rtcConnected = true).restart)
        assertFalse(menu(online = false).restart)
    }

    @Test
    fun restartTexts() {
        // 三个控制端一字不差
        val r = HostCommands.Power.Restart
        assertEquals("restart", r.op)
        assertEquals("让「书房电脑」重启？", HostCommands.powerTitle(r, "书房电脑"))
        assertEquals("让这台电脑重启？", HostCommands.powerTitle(r, null))
        assertEquals("电脑会在几秒后重启：没保存的内容会丢失，正在运行的 Claude 任务会中断。", HostCommands.powerWarning(r))
        val note = "重启后要等 Windows 自动登录、被控端自己启动，电脑才会重新上线；没设自动登录的话，要回到电脑前登录。"
        assertEquals(note, HostCommands.powerNote(r, true))
        assertEquals(note, HostCommands.powerNote(r, false))
        assertEquals("「书房电脑」正在重启", HostCommands.powerText(r, HostCommands.OK, "书房电脑"))
        assertEquals("电脑没有回应，不知道重启了没有", HostCommands.powerText(r, null, "书房电脑"))
        assertEquals("连接断开了，不知道重启了没有", HostCommands.powerText(r, "closed", "书房电脑"))
        assertEquals("电脑上的被控端版本太旧，升级到 0.9.50 以后才能重启", HostCommands.powerText(r, "bad-op", "书房电脑"))
        assertEquals("Mac 版被控端还不支持远程重启", HostCommands.powerText(r, "mac-unsupported", "书房电脑"))
        assertEquals("没能重启（failed）", HostCommands.powerText(r, "failed", "书房电脑"))
    }

    @Test
    fun shutdownThroughThePowerHelpersIsUnchanged() {
        val s = HostCommands.Power.Shutdown
        assertEquals("shutdown", s.op)
        assertEquals(HostCommands.SHUTDOWN_WARNING, HostCommands.powerWarning(s))
        assertEquals(HostCommands.shutdownWakeNote(true), HostCommands.powerNote(s, true))
        assertEquals(HostCommands.shutdownWakeNote(false), HostCommands.powerNote(s, false))
        assertEquals("让「书房电脑」关机？", HostCommands.powerTitle(s, "书房电脑"))
        assertEquals("电脑上的被控端版本太旧，升级到 0.9.49 以后才能关机", HostCommands.powerText(s, "bad-op", null))
    }

    private fun items(entries: List<HostCommands.Entry>) = entries.map { it.item }

    @Test
    fun hostMenuOrderOnTheListPage() {
        val m = menu(canRemember = true)
        val entries = HostCommands.hostMenu(linked = true, online = true, menu = m, forget = true, newEnv = true, upgrade = true)
        assertEquals(
            listOf(
                HostCommands.Item.Tile, HostCommands.Item.Lock, HostCommands.Item.Privacy, HostCommands.Item.ForgetPassword,
                HostCommands.Item.NewEnv, HostCommands.Item.Restart, HostCommands.Item.Shutdown, HostCommands.Item.Upgrade,
            ),
            items(entries),
        )
        assertTrue(entries.all { it.enabled })
    }

    @Test
    fun hostMenuOnTheRemotePageStartsWithDownload() {
        val entries = HostCommands.hostMenu(linked = true, online = true, menu = menu(), download = true)
        assertEquals(
            listOf(HostCommands.Item.Download, HostCommands.Item.Tile, HostCommands.Item.Lock, HostCommands.Item.Restart, HostCommands.Item.Shutdown),
            items(entries),
        )
    }

    @Test
    fun powerItemsAreDisabledWhileWaitingForAReply() {
        val entries = HostCommands.hostMenu(linked = true, online = true, menu = menu(), powerPending = true)
        assertFalse(entries.first { it.item == HostCommands.Item.Restart }.enabled)
        assertFalse(entries.first { it.item == HostCommands.Item.Shutdown }.enabled)
        assertTrue(entries.first { it.item == HostCommands.Item.Lock }.enabled)
    }

    @Test
    fun unlockItemIsDisabledWhileUnlocking() {
        val entries = HostCommands.hostMenu(linked = true, online = true, menu = menu(pcLocked = true), unlocking = true)
        assertFalse(entries.first { it.item == HostCommands.Item.Lock }.enabled)
        // 正在解锁不影响"锁定电脑"（没锁时不会在解锁）
        assertTrue(HostCommands.hostMenu(linked = true, online = true, menu = menu(), unlocking = true).first { it.item == HostCommands.Item.Lock }.enabled)
    }

    @Test
    fun offlineHostOffersWakeOrSaysItIsOffline() {
        val m = menu(online = false)
        assertEquals(
            listOf(HostCommands.Entry(HostCommands.Item.Wake, true)),
            HostCommands.hostMenu(linked = true, online = false, menu = m, wake = true, wakeEnabled = true, newEnv = true),
        )
        // 不能远程开机：开机那一项不能点
        assertEquals(
            listOf(HostCommands.Entry(HostCommands.Item.Wake, false)),
            HostCommands.hostMenu(linked = true, online = false, menu = m, wake = true, wakeEnabled = false),
        )
        assertEquals(listOf(HostCommands.Entry(HostCommands.Item.Offline, false)), HostCommands.hostMenu(linked = true, online = false, menu = m))
        assertEquals(listOf(HostCommands.Entry(HostCommands.Item.Disconnected, false)), HostCommands.hostMenu(linked = false, online = false, menu = m))
        // 画面页：下载照样在最前面
        assertEquals(
            listOf(HostCommands.Entry(HostCommands.Item.Download), HostCommands.Entry(HostCommands.Item.Offline, false)),
            HostCommands.hostMenu(linked = true, online = false, menu = m, download = true),
        )
    }

    @Test
    fun onlineHostWithNothingToDoShowsANote() {
        // 还没收到 host-state、也没连画面：锁定点不了，别的都不显示
        val entries = HostCommands.hostMenu(linked = true, online = true, menu = menu(commands = false, tileAvailable = false))
        assertEquals(listOf(HostCommands.Entry(HostCommands.Item.NotReady, false)), entries)
        // 有升级那一项能点，就不换成说明
        assertEquals(
            listOf(HostCommands.Item.Lock, HostCommands.Item.Upgrade),
            items(HostCommands.hostMenu(linked = true, online = true, menu = menu(commands = false, tileAvailable = false), upgrade = true)),
        )
    }

    @Test
    fun hostMenuLabel() {
        assertEquals("电脑「书房电脑」", HostCommands.hostMenuLabel("书房电脑"))
        assertEquals("这台电脑", HostCommands.hostMenuLabel(null))
        assertEquals("这台电脑", HostCommands.hostMenuLabel(" "))
    }

    @Test
    fun downloadIsInTheHostMenuOnBothPages() {
        // 画面页一直有（电脑不在线、被控端太旧时点了会说明原因）
        assertTrue(HostCommands.showDownload(remotePage = true, online = true, commands = true))
        assertTrue(HostCommands.showDownload(remotePage = true, online = false, commands = false))
        // 会话列表页：电脑在线、推过 host-state 才有（docs/05 的 2.72：不用先点开窗口就能下载）
        assertTrue(HostCommands.showDownload(remotePage = false, online = true, commands = true))
        assertFalse(HostCommands.showDownload(remotePage = false, online = true, commands = false))
        assertFalse(HostCommands.showDownload(remotePage = false, online = false, commands = true))

        // 会话列表页的菜单：下载排在最前面，后面照旧是平铺、锁定、新建环境、重启、关机
        val list = HostCommands.hostMenu(
            linked = true,
            online = true,
            menu = menu(),
            download = HostCommands.showDownload(remotePage = false, online = true, commands = true),
            newEnv = true,
        )
        assertEquals(HostCommands.Item.Download, list.first().item)
        assertTrue(list.first().enabled)
        assertTrue(HostCommands.Item.NewEnv in items(list))
        // 不在线：只有灰字（或开机），没有下载
        val offline = HostCommands.hostMenu(
            linked = true,
            online = false,
            menu = menu(online = false),
            download = HostCommands.showDownload(remotePage = false, online = false, commands = true),
        )
        assertEquals(listOf(HostCommands.Entry(HostCommands.Item.Offline, false)), offline)
    }
}
