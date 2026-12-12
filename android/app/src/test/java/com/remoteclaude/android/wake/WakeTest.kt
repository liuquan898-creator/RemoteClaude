package com.remoteclaude.android.wake

import com.remoteclaude.android.protocol.HostInfo
import com.remoteclaude.android.protocol.WakerInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 条件和字句对照网页端 web/app.js 的 offlineBanner、renderHostUi、onWakeResult、onWakerCode */
class WakeTest {
    private val off = HostInfo("pc", "书房电脑", online = false, wake = true)
    private val onlineWaker = WakerInfo("esp32-a1", "书房开机器", true)
    private val offlineWaker = WakerInfo("esp32-a1", "书房开机器", false)

    private fun banner(
        linked: Boolean = true,
        host: HostInfo? = off,
        wakers: List<WakerInfo> = listOf(onlineWaker),
        wakingHost: String? = null,
        wakingSent: Boolean = false,
        failedHost: String? = null,
    ) = Wake.banner(linked, host, wakers, wakingHost, wakingSent, failedHost)

    @Test
    fun canWakeShowsTheButton() {
        assertEquals(
            Wake.Banner("电脑「书房电脑」不在线", "可以让家里的开机器把它打开", button = true, buttonText = "开机", buttonEnabled = true),
            banner(),
        )
        // 服务器说能开机就有按钮，开机器列表（比如刚连上还没收到）不影响
        assertTrue(banner(wakers = emptyList())!!.button)
    }

    @Test
    fun hiddenWhenOnlineOrNothingToWakeWith() {
        assertNull(banner(host = off.copy(online = true)))
        // 电脑在线时也可能带着 wake，照样不显示
        assertNull(banner(host = off.copy(online = true), wakingHost = "pc"))
        assertNull(banner(host = null))
        assertNull(banner(linked = false))
        // 旧服务器、没用开机器的账号：没有 wake、没有开机器，和原来一样不显示
        assertNull(banner(host = off.copy(wake = false), wakers = emptyList()))
    }

    @Test
    fun explainsWhyItCannotWake() {
        // 账号下有开机器在线，但服务器不知道这台的网卡地址
        val noMac = banner(host = off.copy(wake = false))!!
        assertEquals("电脑「书房电脑」不在线", noMac.title)
        assertEquals("服务器还不知道它的网卡地址：电脑开着时运行一次新版被控端就行", noMac.note)
        assertFalse(noMac.button)
        // 开机器都不在线
        val noWaker = banner(host = off.copy(wake = false), wakers = listOf(offlineWaker))!!
        assertEquals("开机器不在线，开不了机", noWaker.note)
        assertFalse(noWaker.button)
    }

    @Test
    fun wakingShowsBusyButton() {
        val sending = banner(wakingHost = "pc")!!
        assertEquals("电脑「书房电脑」正在开机", sending.title)
        assertEquals("正在让开机器发开机信号…", sending.note)
        assertTrue(sending.button)
        assertEquals("开机中…", sending.buttonText)
        assertFalse(sending.buttonEnabled)
        assertEquals("开机信号已发出，等电脑开机、被控端上线（一般一两分钟）", banner(wakingHost = "pc", wakingSent = true)!!.note)
        // 正在开时即使服务器那边 wake 变成了 false（开机器刚掉线），按钮还在、不能点
        val stillBusy = banner(host = off.copy(wake = false), wakingHost = "pc", wakingSent = true)!!
        assertTrue(stillBusy.button)
        assertFalse(stillBusy.buttonEnabled)
        // 正在开的是别的电脑：这台照常能点
        val other = banner(wakingHost = "other")!!
        assertEquals("开机", other.buttonText)
        assertTrue(other.buttonEnabled)
    }

    @Test
    fun afterGivingUpExplainsWhatToCheck() {
        val b = banner(failedHost = "pc")!!
        assertEquals("上次发了开机信号，3 分钟没等到它上线。看看 BIOS 里的网络唤醒、Windows 的快速启动和网线，见说明文档", b.note)
        assertTrue(b.buttonEnabled)
        assertEquals("可以让家里的开机器把它打开", banner(failedHost = "other")!!.note)
        // 又在开了：说正在开
        assertEquals("正在让开机器发开机信号…", banner(failedHost = "pc", wakingHost = "pc")!!.note)
    }

    @Test
    fun resultTexts() {
        assertEquals("电脑已经在线了", Wake.errorText("online"))
        assertEquals("账号下没有这台电脑", Wake.errorText("no-host"))
        assertEquals("服务器还不知道这台电脑的网卡地址：电脑开着时运行一次新版被控端，就会报上来", Wake.errorText("no-mac"))
        assertEquals("开机器不在线：看看它通着电、连着家里的 Wi-Fi 没有", Wake.errorText("no-waker"))
        assertEquals("开机太频繁了，稍后再试", Wake.errorText("rate-limited"))
        assertEquals("开机器没能发出开机信号", Wake.errorText("send-failed"))
        assertEquals("开机器没有回应，稍后再试", Wake.errorText("timeout"))
        assertEquals("服务器版本太旧，还不支持开机器", Wake.errorText("unsupported"))
        assertEquals("开机失败（boom）", Wake.errorText("boom"))
        assertEquals("开机失败（未知错误）", Wake.errorText(""))
        assertEquals("开机信号已经发出，等电脑开机…", Wake.SENT_TEXT)
        assertEquals("电脑「书房电脑」已经开机上线", Wake.onlineText("书房电脑"))
        assertEquals("等了 3 分钟，电脑「书房电脑」还没上线", Wake.gaveUpText("书房电脑"))
        assertEquals("等了 3 分钟，电脑「」还没上线", Wake.gaveUpText(null))
        assertEquals("和服务器的连接断开了，稍后再试", Wake.DISCONNECTED_TEXT)
        assertEquals(3 * 60 * 1000L, Wake.WAIT_MS)
    }

    @Test
    fun waitOutcomeOnNewHostList() {
        val deadline = 1_000L + Wake.WAIT_MS
        assertEquals(Wake.WaitOutcome.Gone, Wake.waitOutcome(null, 2_000L, deadline))
        assertEquals(Wake.WaitOutcome.Online, Wake.waitOutcome(off.copy(online = true), 2_000L, deadline))
        // 过了截止时刻才上线（到点时断着线，重连后才看到）：照样算开好了
        assertEquals(Wake.WaitOutcome.Online, Wake.waitOutcome(off.copy(online = true), deadline + 60_000L, deadline))
        assertEquals(Wake.WaitOutcome.Waiting, Wake.waitOutcome(off, deadline - 1, deadline))
        assertEquals(Wake.WaitOutcome.TimedOut, Wake.waitOutcome(off, deadline, deadline))
        assertEquals(Wake.WaitOutcome.TimedOut, Wake.waitOutcome(off, deadline + 60_000L, deadline))
    }

    @Test
    fun failedHostIsForgottenOnceItComesOnlineOrDisappears() {
        assertEquals("pc", Wake.keepFailedHost("pc", listOf(off)))
        // 后来自己开起来了：以后关机再下线时不该再说"上次没等到"
        assertNull(Wake.keepFailedHost("pc", listOf(off.copy(online = true))))
        assertNull(Wake.keepFailedHost("pc", listOf(HostInfo("other", "x", false))))
        assertNull(Wake.keepFailedHost(null, listOf(off)))
        assertEquals("电脑开机、被控端上线后，这里会显示它的内容", Wake.EMPTY_TEXT)
    }

    @Test
    fun offlineNotice() {
        assertEquals("电脑「书房电脑」不在线", Wake.offlineNotice("书房电脑", waking = false))
        assertEquals("电脑「书房电脑」正在开机…", Wake.offlineNotice("书房电脑", waking = true))
    }

    @Test
    fun pairingTexts() {
        assertEquals("配对码 K7QM-3XPA", Wake.pairingTitle("K7QM-3XPA"))
        assertEquals(
            "10 分钟内有效，用一次就作废。\n" +
                "1. 给开机器通上电。还没配过的开机器会开一个名字以“RC-Waker”开头的 Wi-Fi 热点。\n" +
                "2. 手机连上这个热点，会自动弹出设置页（没弹出就在浏览器里打开 192.168.4.1）。\n" +
                "3. 选家里的 Wi-Fi、填密码，服务器填 rc.example.com，再填这个配对码，保存。\n" +
                "开机器连上以后，这里的列表会显示它“在线”。",
            Wake.pairingText(600, "rc.example.com"),
        )
        // 服务器照登录页上填的写，本机测试的明文地址照写
        assertTrue(Wake.pairingText(600, "http://192.168.1.5:8787").contains("服务器填 http://192.168.1.5:8787，"))
        assertTrue(Wake.pairingText(300, "rc.example.com").startsWith("5 分钟内有效"))
        assertTrue(Wake.pairingText(0, "rc.example.com").startsWith("10 分钟内有效"))

        assertEquals("配对码要得太频繁了，过一会儿再试", Wake.codeErrorText("too-many"))
        assertEquals("服务器版本太旧，还不支持开机器", Wake.codeErrorText("unsupported"))
        assertEquals("没能拿到配对码", Wake.codeErrorText("failed"))
        assertEquals("移除开机器「书房开机器」？", Wake.removeTitle("书房开机器"))
        assertEquals("移除后它就收不到开机指令了，它自己会回到配网模式；想再用，在这里重新添加、填新的配对码就行。", Wake.REMOVE_TEXT)
        assertTrue(Wake.SETTINGS_NOTE.contains("在“电脑不在线”的提示上点“开机”"))
    }

    @Test
    fun menuItemFollowsTheBanner() {
        assertEquals(Wake.MenuItem("开机", enabled = true, note = null), Wake.menuItem(banner()!!))
        // 正在开：不能点的"开机中…"
        assertEquals(Wake.MenuItem("开机中…", enabled = false, note = null), Wake.menuItem(banner(wakingHost = "pc")!!))
        // 不能远程开机：不能点，下面写提示条里那句原因
        assertEquals(
            Wake.MenuItem("开机", enabled = false, note = "服务器还不知道它的网卡地址：电脑开着时运行一次新版被控端就行"),
            Wake.menuItem(banner(host = off.copy(wake = false))!!),
        )
    }
}
