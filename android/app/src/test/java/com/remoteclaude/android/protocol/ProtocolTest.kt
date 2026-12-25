package com.remoteclaude.android.protocol

import com.remoteclaude.android.input.RemotePoint
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 消息样例取自 docs/03-protocol.md（协议版本 2）和服务器的实际输出 */
class ProtocolTest {
    private fun obj(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject
    private fun JsonObject.str(k: String) = getValue(k).jsonPrimitive.content

    @Test
    fun parsesAuthOkWithHostsAndTurnServer() {
        val msg = Protocol.parse(
            """{"type":"auth-ok","role":"viewer","id":"a1b2c3d4e5f6","email":"a@example.com",
               "iceServers":[{"urls":["turn:rc.example.com:3478?transport=udp"],"username":"1794990000","credential":"abc="},
                             {"urls":"stun:rc.example.com:3478"}],
               "hosts":[{"id":"k3J9","name":"办公室电脑","online":true},{"id":"home","name":"家里","online":false},{"name":"缺 id，应忽略"}]}"""
        )
        assertTrue(msg is Incoming.AuthOk)
        msg as Incoming.AuthOk
        assertEquals("a@example.com", msg.email)
        assertEquals(listOf(HostInfo("k3J9", "办公室电脑", true), HostInfo("home", "家里", false)), msg.hosts)
        assertEquals(2, msg.iceServers.size)
        assertEquals("1794990000", msg.iceServers[0].username)
        assertEquals(listOf("stun:rc.example.com:3478"), msg.iceServers[1].urls)
        assertNull(msg.iceServers[1].credential)
    }

    @Test
    fun authOkAgentGroupDefaultsToFalse() {
        val base = """"type":"auth-ok","role":"viewer","id":"a1","email":"a@example.com","iceServers":[],"hosts":[]"""
        assertEquals(false, (Protocol.parse("{$base}") as Incoming.AuthOk).agentGroup)
        assertEquals(true, (Protocol.parse("""{$base,"agentGroup":true}""") as Incoming.AuthOk).agentGroup)
        assertEquals(false, (Protocol.parse("""{$base,"agentGroup":false}""") as Incoming.AuthOk).agentGroup)
        // 类型不对的不认
        assertEquals(false, (Protocol.parse("""{$base,"agentGroup":"true"}""") as Incoming.AuthOk).agentGroup)
        assertEquals(false, (Protocol.parse("""{$base,"agentGroup":1}""") as Incoming.AuthOk).agentGroup)
        assertEquals(false, (Protocol.parse("""{$base,"agentGroup":null}""") as Incoming.AuthOk).agentGroup)
    }

    @Test
    fun parsesAuthFailAndHosts() {
        assertEquals(Incoming.AuthFail("revoked"), Protocol.parse("""{"type":"auth-fail","reason":"revoked"}"""))
        assertEquals(
            Incoming.Hosts(listOf(HostInfo("pc", "电脑", false))),
            Protocol.parse("""{"type":"hosts","hosts":[{"id":"pc","name":"","online":false}]}"""),
        )
    }

    @Test
    fun parsesWakeFlagOnHostsAndWakersInAuthOk() {
        // 协议文档 2.12：能开机的电脑多一个 "wake": true，auth-ok 多一个 wakers
        val msg = Protocol.parse(
            """{"type":"auth-ok","role":"viewer","id":"a1","email":"a@example.com","iceServers":[],
               "hosts":[{"id":"k3J9","name":"书房电脑","online":false,"wake":true},{"id":"pc","name":"办公室","online":true}],
               "wakers":[{"id":"esp32-a1b2c3d4e5f6","name":"书房开机器","online":true},{"id":"w2","name":"","online":false},{"name":"缺 id"}]}"""
        ) as Incoming.AuthOk
        assertEquals(listOf(HostInfo("k3J9", "书房电脑", false, wake = true), HostInfo("pc", "办公室", true)), msg.hosts)
        assertEquals(
            listOf(WakerInfo("esp32-a1b2c3d4e5f6", "书房开机器", true), WakerInfo("w2", "开机器", false)),
            msg.wakers,
        )
        // 旧版服务器：没有 wakers、没有 wake，和原来一样
        val old = Protocol.parse(
            """{"type":"auth-ok","role":"viewer","id":"a1","email":"a@example.com","iceServers":[],"hosts":[{"id":"pc","name":"x","online":false}]}"""
        ) as Incoming.AuthOk
        assertEquals(emptyList<WakerInfo>(), old.wakers)
        assertFalse(old.hosts.single().wake)
        // 类型不对的 wake 不认
        assertFalse((Protocol.parse("""{"type":"hosts","hosts":[{"id":"pc","name":"x","online":false,"wake":"true"}]}""") as Incoming.Hosts).hosts.single().wake)
    }

    @Test
    fun parsesWakersMessage() {
        assertEquals(
            Incoming.Wakers(listOf(WakerInfo("esp32-a1b2c3d4e5f6", "书房开机器", false))),
            Protocol.parse("""{"type":"wakers","wakers":[{"id":"esp32-a1b2c3d4e5f6","name":"书房开机器","online":false}]}"""),
        )
        assertEquals(Incoming.Wakers(emptyList()), Protocol.parse("""{"type":"wakers"}"""))
    }

    @Test
    fun parsesWakerCodeReplies() {
        assertEquals(
            Incoming.WakerCode(ok = true, code = "K7QM-3XPA", expiresIn = 600, error = ""),
            Protocol.parse("""{"type":"waker-code","ok":true,"code":"K7QM-3XPA","expiresIn":600}"""),
        )
        assertEquals(
            Incoming.WakerCode(ok = false, code = "", expiresIn = 600, error = "too-many"),
            Protocol.parse("""{"type":"waker-code","ok":false,"error":"too-many","retryAfter":1800}"""),
        )
        assertEquals(
            Incoming.WakerCode(ok = false, code = "", expiresIn = 600, error = "unsupported"),
            Protocol.parse("""{"type":"waker-code","ok":false,"error":"unsupported"}"""),
        )
        // 说成功却没给码：当失败
        assertEquals(false, (Protocol.parse("""{"type":"waker-code","ok":true}""") as Incoming.WakerCode).ok)
        assertEquals(300L, (Protocol.parse("""{"type":"waker-code","ok":true,"code":"A","expiresIn":300}""") as Incoming.WakerCode).expiresIn)
    }

    @Test
    fun parsesWakeResult() {
        assertEquals(
            Incoming.WakeResult("k3J9", "w1", ok = true, code = ""),
            Protocol.parse("""{"type":"wake-result","host":"k3J9","req":"w1","ok":true,"waker":"esp32-a1b2c3d4e5f6"}"""),
        )
        assertEquals(
            Incoming.WakeResult("k3J9", "w1", ok = false, code = "no-waker"),
            Protocol.parse("""{"type":"wake-result","host":"k3J9","req":"w1","ok":false,"code":"no-waker"}"""),
        )
        assertEquals(Incoming.WakeResult("", "", ok = false, code = ""), Protocol.parse("""{"type":"wake-result","ok":false}"""))
    }

    @Test
    fun buildsWakeMessages() {
        val wake = obj(Protocol.wake("k3J9", "w1"))
        assertEquals(setOf("type", "host", "req"), wake.keys)
        assertEquals("wake", wake.str("type"))
        assertEquals("k3J9", wake.str("host"))
        assertEquals("w1", wake.str("req"))
        assertEquals(mapOf("type" to "waker-code"), obj(Protocol.wakerCode()).mapValues { it.value.jsonPrimitive.content })
        val rm = obj(Protocol.wakerRemove("esp32-a1b2c3d4e5f6"))
        assertEquals(setOf("type", "id"), rm.keys)
        assertEquals("waker-remove", rm.str("type"))
        assertEquals("esp32-a1b2c3d4e5f6", rm.str("id"))
    }

    @Test
    fun buildsShutdownCommand() {
        // 协议文档 2.9：shutdown 必须带 req，别的参数都不带
        val cmd = obj(Protocol.hostCmd("k3J9", "shutdown", "h1"))
        assertEquals(setOf("type", "host", "op", "req"), cmd.keys)
        assertEquals("host-cmd", cmd.str("type"))
        assertEquals("shutdown", cmd.str("op"))
        assertEquals("h1", cmd.str("req"))
        val result = Protocol.parse("""{"type":"host-cmd-result","host":"k3J9","req":"h1","op":"shutdown","ok":false,"code":"mac-unsupported"}""")
            as Incoming.HostCmdResult
        assertEquals("shutdown", result.op)
        assertEquals("mac-unsupported", result.code)
    }

    @Test
    fun buildsRestartCommand() {
        // 协议文档 2.9：restart 同 shutdown，必须带 req，别的参数都不带
        val cmd = obj(Protocol.hostCmd("k3J9", "restart", "h2"))
        assertEquals(setOf("type", "host", "op", "req"), cmd.keys)
        assertEquals("restart", cmd.str("op"))
        assertEquals("h2", cmd.str("req"))
    }

    @Test
    fun parsesWindowListWithHost() {
        val msg = Protocol.parse(
            """{"type":"windows","host":"pc-1","list":[
                {"hwnd":40571112,"title":"Claude窗口远程控制工具","minimized":false,"width":854,"height":1380,"thumb":"data:image/jpeg;base64,AAAA"},
                {"hwnd":3150534,"title":"已最小化的会话","minimized":true,"width":0,"height":0,"thumb":null},
                {"title":"缺少句柄，应被忽略"}]}"""
        ) as Incoming.Windows
        assertEquals("pc-1", msg.host)
        assertEquals(2, msg.list.size)
        assertEquals(40571112L, msg.list[0].hwnd)
        assertEquals(854, msg.list[0].width)
        assertTrue(msg.list[1].minimized)
        assertNull(msg.list[1].thumb)
        // 一次回完的列表（旧版被控端）没有 thumbs
        assertNull(msg.thumbs)
    }

    @Test
    fun windowListCanArriveBeforeItsThumbnails() {
        // 要列表时告诉被控端缩略图可以后补
        val list = obj(Protocol.list("pc"))
        assertEquals("list", list.str("type"))
        assertEquals("later", list.str("thumbs"))

        // 0.9.7 起的被控端先回不带图的一份，截完图再补一份
        val first = Protocol.parse(
            """{"type":"windows","host":"pc-1","thumbs":"pending","list":[
                {"hwnd":7,"title":"会话","minimized":false,"width":854,"height":1380,"thumb":null,"closable":true}]}"""
        ) as Incoming.Windows
        assertEquals(Protocol.THUMBS_PENDING, first.thumbs)
        assertEquals("会话", first.list[0].title)
        assertNull(first.list[0].thumb)

        val second = Protocol.parse(
            """{"type":"windows","host":"pc-1","thumbs":"done","list":[
                {"hwnd":7,"title":"会话","minimized":false,"width":854,"height":1380,"thumb":"data:image/jpeg;base64,AAAA","closable":true}]}"""
        ) as Incoming.Windows
        assertEquals(Protocol.THUMBS_DONE, second.thumbs)
        assertEquals("data:image/jpeg;base64,AAAA", second.list[0].thumb)
    }

    @Test
    fun parsesHostMessages() {
        val offer = Protocol.parse("""{"type":"offer","host":"h","sdp":{"type":"offer","sdp":"v=0\r\n"},"hwnd":7,"title":"T"}""")
        assertEquals(Incoming.Offer("h", "v=0\r\n", 7, "T"), offer)

        val ice = Protocol.parse("""{"type":"ice","host":"h","candidate":{"candidate":"candidate:1 1 udp 1 1.2.3.4 5 typ host","sdpMid":"0","sdpMLineIndex":0}}""")
        assertEquals(Incoming.Ice("h", IceCandidateSpec("candidate:1 1 udp 1 1.2.3.4 5 typ host", "0", 0)), ice)

        assertEquals(Incoming.Selected("h", 9, "S"), Protocol.parse("""{"type":"selected","host":"h","hwnd":9,"title":"S"}"""))
        assertEquals(Incoming.WindowClosed("h"), Protocol.parse("""{"type":"window-closed","host":"h"}"""))
        assertEquals(Incoming.Error("h", "host-offline"), Protocol.parse("""{"type":"error","code":"host-offline","host":"h"}"""))
    }

    @Test
    fun ignoresUnknownAndMalformed() {
        assertNull(Protocol.parse("""{"type":"something-new"}"""))
        assertNull(Protocol.parse("not json"))
        assertNull(Protocol.parse("""["array"]"""))
        assertNull(Protocol.parse("""{"type":"offer","sdp":"wrong shape"}"""))
    }

    @Test
    fun parsesInputErrorFromDataChannel() {
        assertEquals("covered", Protocol.parseInputError("""{"t":"err","code":"covered"}"""))
        assertNull(Protocol.parseInputError("""{"t":"m","x":0.5,"y":0.5}"""))
    }

    @Test
    fun buildsAuthAndSignalingMessages() {
        val auth = obj(Protocol.auth("tok"))
        assertEquals("auth", auth.str("type"))
        assertEquals("viewer", auth.str("role"))
        assertEquals("tok", auth.str("token"))
        assertEquals(2, auth.getValue("proto").jsonPrimitive.int)
        assertTrue(auth.str("client").startsWith("android/"))

        assertEquals("pc", obj(Protocol.list("pc")).str("host"))
        val select = obj(Protocol.select("pc", 40571112L))
        assertEquals("pc", select.str("host"))
        assertEquals(40571112L, select.getValue("hwnd").jsonPrimitive.long)
        assertFalse("自己发的 select 不带 unlock", select.containsKey("unlock"))
        assertTrue(obj(Protocol.select("pc", 1L, unlock = true)).getValue("unlock").jsonPrimitive.boolean)
        assertEquals("pc", obj(Protocol.stop("pc")).str("host"))

        val answer = obj(Protocol.answer("pc", "v=0\r\na=x\r\n"))
        assertEquals("pc", answer.str("host"))
        assertEquals("answer", answer.getValue("sdp").jsonObject.str("type"))
        assertEquals("v=0\r\na=x\r\n", answer.getValue("sdp").jsonObject.str("sdp"))

        val ice = obj(Protocol.ice("pc", IceCandidateSpec("candidate:x", "0", 0)))
        assertEquals("pc", ice.str("host"))
        assertEquals("candidate:x", ice.getValue("candidate").jsonObject.str("candidate"))
    }

    @Test
    fun inputEventsMatchProtocol() {
        val p = RemotePoint(0.123456789, 0.5)
        val click = obj(InputEvents.down(p, InputEvents.BUTTON_RIGHT))
        assertEquals("d", click.str("t"))
        assertEquals("0.12346", click.str("x"))
        assertEquals(2, click.getValue("b").jsonPrimitive.int)

        val wheel = obj(InputEvents.wheel(p, 0, -120))
        assertEquals(-120, wheel.getValue("dy").jsonPrimitive.int)

        val key = obj(InputEvents.key("Enter", InputEvents.MOD_SHIFT))
        assertEquals("Enter", key.str("k"))
        assertEquals(2, key.getValue("m").jsonPrimitive.int)
    }

    @Test
    fun touchPanEventsMatchSection411() {
        val start = obj(InputEvents.panStart(RemotePoint(0.5, 0.6), RemotePoint(0.5, 0.623456789), 81_234_567L))
        assertEquals("ps", start.str("t"))
        assertEquals("0.5", start.str("x0"))
        assertEquals("0.6", start.str("y0"))
        assertEquals("0.62346", start.str("y"))
        assertEquals(81_234_567L, start.getValue("ts").jsonPrimitive.long)

        // 拖到画面外：坐标可以超出 0～1，不夹
        val move = obj(InputEvents.panMove(RemotePoint(0.5, 1.25), 81_234_583L))
        assertEquals("pm", move.str("t"))
        assertEquals("1.25", move.str("y"))
        assertEquals(81_234_583L, move.getValue("ts").jsonPrimitive.long)

        val end = obj(InputEvents.panEnd(RemotePoint(0.5, -0.1), 81_234_590L, true))
        assertEquals("pe", end.str("t"))
        assertEquals("-0.1", end.str("y"))
        assertTrue(end.getValue("fling").jsonPrimitive.boolean)
        assertFalse(obj(InputEvents.panEnd(RemotePoint(0.5, 0.5), 1L, false)).getValue("fling").jsonPrimitive.boolean)

        val tap = obj(InputEvents.touchTap(RemotePoint(0.25, 0.75)))
        assertEquals("pt", tap.str("t"))
        assertEquals("0.25", tap.str("x"))
        assertFalse(tap.containsKey("b"))
    }

    @Test
    fun parsesInputCaps() {
        // 0.9.44～0.9.50 的被控端只带 pan：stats、pause 当成不能
        assertEquals(InputCaps(pan = true), Protocol.parseInputCaps("""{"t":"input-caps","pan":true}"""))
        assertEquals(InputCaps(), Protocol.parseInputCaps("""{"t":"input-caps","pan":false}"""))
        // 以后多了别的能力、没带 pan：当成不能触摸滚动
        assertEquals(InputCaps(), Protocol.parseInputCaps("""{"t":"input-caps"}"""))
        assertNull(Protocol.parseInputCaps("""{"t":"file-caps","max":52428800}"""))
        // 0.9.51 起带 stats、pause（协议文档 4.12）
        assertEquals(
            InputCaps(pan = false, stats = true, pause = true),
            Protocol.parseInputCaps("""{"t":"input-caps","pan":false,"stats":true,"pause":true}"""),
        )
        assertEquals(InputCaps(stats = true), Protocol.parseInputCaps("""{"t":"input-caps","stats":true,"pause":"yes"}"""))
        // 别的解析不会把它当成自己的消息
        val caps = """{"t":"input-caps","pan":true}"""
        assertNull(Protocol.parseFileCaps(caps))
        assertNull(Protocol.parseImageReply(caps))
        assertNull(Protocol.parseInputError(caps))
        assertNull(Protocol.parseVideoAck(caps))
    }

    @Test
    fun parsesVideoAck() {
        assertEquals(false, Protocol.parseVideoAck("""{"t":"video","on":false}"""))
        assertEquals(true, Protocol.parseVideoAck("""{"t":"video","on":true}"""))
        assertNull(Protocol.parseVideoAck("""{"t":"video"}"""))
        assertNull(Protocol.parseVideoAck("""{"t":"vstats","on":true}"""))
        // 别的解析不会把回执当成自己的消息
        val ack = """{"t":"video","on":true}"""
        assertNull(Protocol.parseInputCaps(ack))
        assertNull(Protocol.parseImageReply(ack))
        assertNull(Protocol.parseInputError(ack))
        assertNull(Protocol.parseLockState(ack))
    }

    @Test
    fun encodesVideoPauseAndStats() {
        assertEquals("""{"t":"video","on":false}""", InputEvents.video(false))
        assertEquals("""{"t":"video","on":true}""", InputEvents.video(true))

        val full = obj(
            InputEvents.vstats(
                w = 640, h = 1032, fps = 28.46, kbps = 3200, rtt = 12, relay = false, codec = "VP9",
                jb = 35, dec = 6.04, impl = "c2.qti.vp9.decoder", hw = true, drop = 0, lost = 0, freeze = 0,
            )
        )
        assertEquals("vstats", full.str("t"))
        assertEquals("640", full.str("w"))
        assertEquals("1032", full.str("h"))
        assertEquals("28.5", full.str("fps"))
        assertEquals("3200", full.str("kbps"))
        assertEquals("12", full.str("rtt"))
        assertEquals("false", full.str("relay"))
        assertEquals("VP9", full.str("codec"))
        assertEquals("35", full.str("jb"))
        assertEquals("6.0", full.str("dec"))
        assertEquals("c2.qti.vp9.decoder", full.str("impl"))
        assertEquals("true", full.str("hw"))
        assertEquals("0", full.str("drop"))
        assertEquals("0", full.str("lost"))
        assertEquals("0", full.str("freeze"))

        // 读不到的项不带；字符串最长 64 个字符
        val bare = obj(
            InputEvents.vstats(
                w = 0, h = 0, fps = Double.NaN, kbps = 0, rtt = null, relay = null, codec = null,
                jb = null, dec = null, impl = "x".repeat(100), hw = null, drop = null, lost = null, freeze = null,
            )
        )
        assertEquals("0.0", bare.str("fps"))
        for (k in listOf("rtt", "relay", "codec", "jb", "dec", "hw", "drop", "lost", "freeze")) assertFalse(k, bare.containsKey(k))
        assertEquals(64, bare.str("impl").length)

        assertEquals(
            """{"t":"vtiming","why":"tap","offer":850,"connected":1400,"frame":1900}""",
            InputEvents.vtiming("tap", 850, 1400, 1900),
        )
        // 恢复画面没有 offer、connected 两个阶段
        assertEquals("""{"t":"vtiming","why":"resume","frame":300}""", InputEvents.vtiming("resume", null, null, 300))
    }

    @Test
    fun textEventKeepsChineseEmojiAndNewlines() {
        val s = "你好，Claude! abc 123 😀\n第二行"
        assertEquals(s, obj(InputEvents.text(s)).str("s"))
    }

    @Test
    fun imageMessagesMatchSection45() {
        val begin = obj(InputEvents.imageBegin("k3f9a2", "image/jpeg", 345678))
        assertEquals("img", begin.str("t"))
        assertEquals("k3f9a2", begin.str("id"))
        assertEquals("image/jpeg", begin.str("mime"))
        assertEquals(345678, begin.getValue("size").jsonPrimitive.int)
        val end = obj(InputEvents.imageEnd("k3f9a2"))
        assertEquals("img-end", end.str("t"))
        assertEquals("k3f9a2", end.str("id"))
    }

    @Test
    fun fileMessagesMatchSection48() {
        val begin = obj(InputEvents.fileBegin("f1a2", "季度报告 v2.pdf", 123_456_789L))
        assertEquals("file", begin.str("t"))
        assertEquals("f1a2", begin.str("id"))
        assertEquals("季度报告 v2.pdf", begin.str("name"))
        assertEquals(123_456_789L, begin.getValue("size").jsonPrimitive.long)
        val end = obj(InputEvents.fileEnd("f1a2", "ab".repeat(32)))
        assertEquals("file-end", end.str("t"))
        assertEquals("f1a2", end.str("id"))
        assertEquals("ab".repeat(32), end.str("sha256"))
        val cancel = obj(InputEvents.fileCancel("f1a2"))
        assertEquals("file-cancel", cancel.str("t"))
        assertEquals("f1a2", cancel.str("id"))
    }

    @Test
    fun parsesFileRepliesAndCaps() {
        assertEquals(
            FileReply("f1", "C:\\Users\\a\\Downloads\\RemoteClaude\\x (1).pdf", "x (1).pdf", true, null),
            Protocol.parseFileReply(
                """{"t":"file-ok","id":"f1","path":"C:\\Users\\a\\Downloads\\RemoteClaude\\x (1).pdf","name":"x (1).pdf","pasted":true}""",
            ),
        )
        // 存下了但没粘贴上
        assertEquals(
            FileReply("f1", "C:\\d\\x.pdf", "x.pdf", false, "locked"),
            Protocol.parseFileReply("""{"t":"file-ok","id":"f1","path":"C:\\d\\x.pdf","name":"x.pdf","pasted":false,"code":"locked"}"""),
        )
        assertEquals(FileReply("f1", null, null, false, "disk-full"), Protocol.parseFileReply("""{"t":"err","code":"disk-full","id":"f1"}"""))
        assertNull(Protocol.parseFileReply("""{"t":"file-ok","id":"f1"}"""))
        assertNull(Protocol.parseFileReply("""{"t":"err","code":"covered"}"""))

        assertEquals(52_428_800L, Protocol.parseFileCaps("""{"t":"file-caps","max":52428800}"""))
        assertNull(Protocol.parseFileCaps("""{"t":"file-caps"}"""))
        assertNull(Protocol.parseFileCaps("""{"t":"tile-state","available":true}"""))
        // 输入通道上的其它解析不会把 file-caps 当成自己的消息
        val caps = """{"t":"file-caps","max":52428800}"""
        assertNull(Protocol.parseImageReply(caps))
        assertNull(Protocol.parseInputError(caps))
        assertNull(Protocol.parseLockState(caps))
    }

    @Test
    fun parsesDownloadCapAndReplies() {
        // file-caps 的 get：0.9.43 起才带；0 是电脑上不让下载
        assertEquals(209_715_200L, Protocol.parseGetCap("""{"t":"file-caps","max":104857600,"get":209715200}"""))
        assertEquals(0L, Protocol.parseGetCap("""{"t":"file-caps","max":104857600,"get":0}"""))
        assertNull(Protocol.parseGetCap("""{"t":"file-caps","max":104857600}"""))
        assertNull(Protocol.parseGetCap("""{"t":"file-caps","max":104857600,"get":-1}"""))
        assertNull(Protocol.parseGetCap("""{"t":"lock","locked":false}"""))

        assertEquals(
            DownloadEvent.Begin("报告.pdf", 1234L, 1700000000000L),
            Protocol.parseDownloadReply("""{"t":"get-begin","id":"g1","name":"报告.pdf","size":1234,"mtime":1700000000000}""", "g1"),
        )
        assertEquals(DownloadEvent.Begin("", -1L, 0L), Protocol.parseDownloadReply("""{"t":"get-begin","id":"g1"}""", "g1"))
        assertEquals(DownloadEvent.End("ab12"), Protocol.parseDownloadReply("""{"t":"get-end","id":"g1","sha256":"ab12"}""", "g1"))
        assertEquals(DownloadEvent.End(null), Protocol.parseDownloadReply("""{"t":"get-end","id":"g1","sha256":""}""", "g1"))
        assertEquals(DownloadEvent.Failed("not-found"), Protocol.parseDownloadReply("""{"t":"err","code":"not-found","id":"g1"}""", "g1"))
        assertEquals(DownloadEvent.Failed("file-failed"), Protocol.parseDownloadReply("""{"t":"err","id":"g1"}""", "g1"))
        // 别的 id（比如正在发的文件的回执）、别的消息不认
        assertNull(Protocol.parseDownloadReply("""{"t":"err","code":"not-found","id":"g2"}""", "g1"))
        assertNull(Protocol.parseDownloadReply("""{"t":"file-ok","id":"g1","path":"C:\\x"}""", "g1"))
        assertNull(Protocol.parseDownloadReply("not json", "g1"))
    }

    @Test
    fun buildsDownloadMessages() {
        assertEquals("""{"t":"get","id":"g1","path":"C:\\Users\\me\\报告.pdf"}""", InputEvents.get("g1", "C:\\Users\\me\\报告.pdf"))
        assertEquals("""{"t":"get-cancel","id":"g1"}""", InputEvents.getCancel("g1"))
        assertEquals(
            """{"type":"host-cmd","host":"pc-1","op":"list-dirs","req":"f1","path":"","files":true}""",
            Protocol.listDirs("pc-1", "", "f1", files = true),
        )
    }

    @Test
    fun parsesImageReplies() {
        assertEquals(ImageReply("k3f9a2", null), Protocol.parseImageReply("""{"t":"img-ok","id":"k3f9a2"}"""))
        assertEquals(
            ImageReply("k3f9a2", "image-bad"),
            Protocol.parseImageReply("""{"t":"err","code":"image-bad","id":"k3f9a2"}"""),
        )
        // 不带 id 的错误是普通输入错误，交给 parseInputError
        assertNull(Protocol.parseImageReply("""{"t":"err","code":"covered"}"""))
        assertNull(Protocol.parseImageReply("""{"t":"img-ok"}"""))
    }

    @Test
    fun lockAndUnlockMessagesMatchSection46() {
        assertEquals(LockState(locked = true, unlockAvailable = false), Protocol.parseLockState("""{"t":"lock","locked":true,"unlock":false}"""))
        assertEquals(LockState(locked = false, unlockAvailable = true), Protocol.parseLockState("""{"t":"lock","locked":false,"unlock":true}"""))
        // 解锁服务核实不过（旧版要重新安装）：和"没装"分开；能解锁时 untrusted 不算数
        assertEquals(
            LockState(locked = true, unlockAvailable = false, unlockUntrusted = true),
            Protocol.parseLockState("""{"t":"lock","locked":true,"unlock":false,"untrusted":true}"""),
        )
        assertEquals(
            LockState(locked = true, unlockAvailable = true, unlockUntrusted = false),
            Protocol.parseLockState("""{"t":"lock","locked":true,"unlock":true,"untrusted":true}"""),
        )
        assertNull(Protocol.parseLockState("""{"t":"err","code":"locked"}"""))
        // 电脑记着解锁密码（被控端 0.9.32 起）：要解锁服务能用才算；旧版没有这个字段，当作没记
        assertEquals(
            LockState(locked = true, unlockAvailable = true, saved = true),
            Protocol.parseLockState("""{"t":"lock","locked":true,"unlock":true,"saved":true}"""),
        )
        assertEquals(false, Protocol.parseLockState("""{"t":"lock","locked":true,"unlock":false,"saved":true}""")?.saved)
        assertEquals(false, Protocol.parseLockState("""{"t":"lock","locked":true,"unlock":true}""")?.saved)

        assertEquals(UnlockResult("u1", null), Protocol.parseUnlockResult("""{"t":"unlock-result","id":"u1","ok":true}"""))
        assertEquals(
            UnlockResult("u2", "saved-wrong"),
            Protocol.parseUnlockResult("""{"t":"unlock-result","id":"u2","ok":false,"code":"saved-wrong"}"""),
        )
        assertEquals(
            UnlockResult("u1", "still-locked"),
            Protocol.parseUnlockResult("""{"t":"unlock-result","id":"u1","ok":false,"code":"still-locked"}"""),
        )
        // 解锁回执不能被当成图片回执
        assertNull(Protocol.parseImageReply("""{"t":"unlock-result","id":"u1","ok":true}"""))

        assertEquals(TileState(available = true, paused = true), Protocol.parseTileState("""{"t":"tile-state","available":true,"paused":true}"""))
        assertNull(Protocol.parseTileState("""{"t":"lock","locked":true}"""))
        val tile = obj(InputEvents.tile("arrange"))
        assertEquals("tile", tile.str("t"))
        assertEquals("arrange", tile.str("op"))

        assertEquals("lock-now", obj(InputEvents.lockNow()).str("t"))
        val unlock = obj(InputEvents.unlock("u1", "p@ss 中文\"引号", save = true))
        assertEquals("unlock", unlock.str("t"))
        assertEquals("u1", unlock.str("id"))
        assertEquals("p@ss 中文\"引号", unlock.str("p"))
        // 解开以后记不记住密码：记、不记都明说，旧版被控端忽略
        assertEquals("true", unlock["save"].toString())
        // 不再带 privacy：盖不盖隐私屏由被控端记下的开关定（docs/11 第 4.4 节，0.9.33 起）
        assertEquals(setOf("t", "id", "p", "save"), unlock.keys)
        val plain = obj(InputEvents.unlock("u2", "x", save = false))
        assertEquals("false", plain["save"].toString())
        assertNull("手动输密码时不带 saved", plain["saved"])
        assertNull("不带 privacy", plain["privacy"])
        // 被控端太旧、不认记住密码：不带 save
        assertEquals(setOf("t", "id", "p"), obj(InputEvents.unlock("u5", "x", save = null)).keys)

        // 用记下的密码解锁：不带密码，带 saved: true，也不带 privacy
        val saved = obj(InputEvents.unlockSaved("u3"))
        assertEquals(setOf("t", "id", "saved"), saved.keys)
        assertEquals(listOf("unlock", "u3"), listOf(saved.str("t"), saved.str("id")))
        assertEquals("true", saved["saved"].toString())
    }

    @Test
    fun approvalMessagesMatchSection27() {
        val list = Protocol.parse(
            """{"type":"approvals","host":"pc-1","list":[
              {"id":"aaaa","kind":"permission","title":"会话","cwd":"F:\\p","agent":"","tool":"Bash","description":"删目录",
               "params":[{"key":"command","value":"rm -rf build"}],"complete":false,"questions":[],"createdAt":5},
              {"id":"bbbb","kind":"ask","title":"t","questions":[{"question":"选哪个？","header":"方案","multiSelect":true,
               "options":[{"label":"A","description":"甲"}]}]},
              {"kind":"ask"}]}""",
        ) as Incoming.Approvals
        assertEquals("pc-1", list.host)
        assertEquals(2, list.list.size)
        val p = list.list[0]
        assertEquals(false, p.isAsk)
        assertEquals(listOf(ApprovalParam("command", "rm -rf build")), p.params)
        assertEquals(false, p.complete)
        assertEquals(5L, p.createdAt)
        val q = list.list[1]
        assertTrue(q.isAsk)
        assertEquals(ApprovalQuestion("选哪个？", "方案", true, listOf(ApprovalOption("A", "甲"))), q.questions[0])

        // 托管的会话里到点会自动处理（被控端 0.9.72 起）；没带、格式不对的是 null
        val auto = Protocol.parse(
            """{"type":"approvals","host":"pc-1","list":[{"id":"a","auto":{"at":1795051127204,"text":"自动允许"}},
              {"id":"b"},{"id":"c","auto":{"at":"x","text":"y"}},{"id":"d","auto":{"at":5}},{"id":"e","auto":"y"}]}""",
        ) as Incoming.Approvals
        assertEquals(listOf(AutoAnswer(1795051127204L, "自动允许"), null, null, null, null), auto.list.map { it.auto })

        val allow = obj(Protocol.approvalAnswer("pc-1", "aaaa", "r1", "allow", "", null))
        assertEquals("approval-answer", allow.str("type"))
        assertEquals("allow", allow.str("choice"))
        assertTrue("answers" !in allow)
        val ans = obj(Protocol.approvalAnswer("pc-1", "bbbb", "r2", "allow", "", mapOf("单选？" to "A", "多选？" to listOf("甲", "乙"))))
        val answers = ans.getValue("answers").jsonObject
        assertEquals("A", answers.getValue("单选？").jsonPrimitive.content)
        assertEquals(listOf("甲", "乙"), (answers.getValue("多选？") as kotlinx.serialization.json.JsonArray).map { it.jsonPrimitive.content })

        assertEquals(
            Incoming.ApprovalResult("pc-1", "aaaa", "r1", false, "gone"),
            Protocol.parse("""{"type":"approval-result","host":"pc-1","id":"aaaa","req":"r1","ok":false,"code":"gone"}"""),
        )
    }

    @Test
    fun updateMessages() {
        val sha = "a".repeat(64)
        assertEquals(
            AppUpdateInfo("com.remoteclaude.android", 8, "0.7.0", "修了些问题", 1234L, sha, "/download/android/RemoteClaude-0.7.0.apk"),
            Protocol.parseAppUpdate(
                """{"package":"com.remoteclaude.android","versionCode":8,"versionName":"0.7.0","notes":"修了些问题","size":1234,"sha256":"${sha.uppercase()}","url":"/download/android/RemoteClaude-0.7.0.apk"}""",
            ),
        )
        // 没有哈希、地址不是本服务器的下载路径，都不认
        assertNull(Protocol.parseAppUpdate("""{"package":"p","versionCode":8,"url":"/download/android/x.apk"}"""))
        assertNull(Protocol.parseAppUpdate("""{"package":"p","versionCode":8,"sha256":"$sha","url":"https://evil.example/x.apk"}"""))
        assertNull(Protocol.parseAppUpdate("""{"versionCode":8,"sha256":"$sha","url":"/download/android/x.apk"}"""))

        val op = obj(Protocol.hostUpdate("pc-1", "install"))
        assertEquals("host-update", op.str("type"))
        assertEquals("install", op.str("op"))
        assertEquals(
            Incoming.HostUpdate("pc-1", HostUpdateState("0.7.0", "downloading", "0.7.1", 35)),
            Protocol.parse("""{"type":"host-update-state","host":"pc-1","version":"0.7.0","status":"downloading","newVersion":"0.7.1","percent":35}"""),
        )
    }

    @Test
    fun sessionMessagesMatchSection25() {
        val list = obj(Protocol.listSessions("pc-1"))
        assertEquals("list-sessions", list.str("type"))
        assertEquals("pc-1", list.str("host"))
        val open = obj(Protocol.openSession("pc-1", "local_ab-12", "s1"))
        assertEquals("open-session", open.str("type"))
        assertEquals("local_ab-12", open.str("session"))
        assertEquals("s1", open.str("req"))
        val create = obj(Protocol.newSession("pc-1", "env-9", "s2"))
        assertEquals("new-session", create.str("type"))
        assertEquals("env-9", create.str("env"))
        assertEquals("s2", create.str("req"))

        val sessions = Protocol.parse(
            """{"type":"sessions","host":"pc-1","available":true,"groups":[
              {"key":"env:e1","name":"RemoteClaude","folder":"F:\\SVN\\RC","env":"e1","sessions":[
                {"id":"local_1","title":"远程控制","at":1795051127204,"open":true},{"title":"缺 id 的跳过"},
                {"id":"local_2","title":"托管的","at":2,"open":false,"managed":"self"},
                {"id":"local_3","title":"跟着的","at":1,"open":false,"managed":"parent","managedBy":"托管的"}]},
              {"key":"dir:x","name":"GitProjects","folder":"E:\\Git","env":null,"sessions":[]},
              {"name":"缺 key 的组跳过"}]}""",
        ) as Incoming.Sessions
        assertEquals("pc-1", sessions.host)
        assertTrue(sessions.available)
        assertEquals(
            listOf(
                SessionGroup(
                    "env:e1", "RemoteClaude", "F:\\SVN\\RC", "e1",
                    listOf(
                        SessionEntry("local_1", "远程控制", 1795051127204L, true),
                        SessionEntry("local_2", "托管的", 2L, false, managed = "self"),
                        SessionEntry("local_3", "跟着的", 1L, false, managed = "parent", managedBy = "托管的"),
                    ),
                ),
                SessionGroup("dir:x", "GitProjects", "E:\\Git", null, emptyList()),
            ),
            sessions.groups,
        )
        val none = Protocol.parse("""{"type":"sessions","host":"pc-1","available":false,"reason":"no-claude","groups":[]}""") as Incoming.Sessions
        assertEquals("no-claude", none.reason)

        assertEquals(
            Incoming.SessionOpened("pc-1", "s2", 42L, "新会话", created = true, envOk = false),
            Protocol.parse("""{"type":"session-opened","host":"pc-1","req":"s2","hwnd":42,"title":"新会话","created":true,"envOk":false}"""),
        )
        // 打开已有会话的回执不带 envOk，当作选好了
        assertEquals(
            Incoming.SessionOpened("pc-1", "s1", 7L, "t", created = false, envOk = true),
            Protocol.parse("""{"type":"session-opened","host":"pc-1","req":"s1","hwnd":7,"title":"t","created":false}"""),
        )
        assertNull(Protocol.parse("""{"type":"session-opened","host":"pc-1","req":"s1"}"""))
        assertEquals(
            Incoming.SessionFailed("pc-1", "s1", "locked"),
            Protocol.parse("""{"type":"session-failed","host":"pc-1","req":"s1","code":"locked"}"""),
        )
    }

    @Test
    fun closeWindowMessages() {
        // 0.9.1 起的被控端在窗口列表里标出能不能关；旧版本没有这个字段，解析成 null
        val list = Protocol.parse(
            """{"type":"windows","host":"pc-1","list":[
                {"hwnd":1,"title":"Claude","minimized":false,"width":900,"height":700,"thumb":null,"closable":false},
                {"hwnd":2,"title":"通知声音提醒功能","minimized":false,"width":850,"height":1391,"thumb":null,"closable":true},
                {"hwnd":3,"title":"旧被控端","minimized":false,"width":850,"height":1391,"thumb":null}]}"""
        ) as Incoming.Windows
        assertEquals(listOf(false, true, null), list.list.map { it.closable })

        val close = obj(Protocol.closeWindow("pc-1", 4524954L, "已打开卡片加关闭按钮", "c3"))
        assertEquals("close-window", close.str("type"))
        assertEquals("pc-1", close.str("host"))
        assertEquals(4524954L, close.getValue("hwnd").jsonPrimitive.long)
        assertEquals("已打开卡片加关闭按钮", close.str("title"))
        assertEquals("c3", close.str("req"))

        assertEquals(
            Incoming.CloseWindowResult("pc-1", "c3", 4524954L, ok = true, code = ""),
            Protocol.parse("""{"type":"close-window-result","host":"pc-1","req":"c3","hwnd":4524954,"ok":true}"""),
        )
        assertEquals(
            Incoming.CloseWindowResult("pc-1", "c4", 9L, ok = false, code = "changed"),
            Protocol.parse("""{"type":"close-window-result","host":"pc-1","req":"c4","hwnd":9,"ok":false,"code":"changed"}"""),
        )
        // 失败却没给原因的，当作 failed
        assertEquals(
            Incoming.CloseWindowResult("pc-1", "c5", 0L, ok = false, code = "failed"),
            Protocol.parse("""{"type":"close-window-result","host":"pc-1","req":"c5","ok":false}"""),
        )
    }

    @Test
    fun hostStateAndCommandsMatchSection29() {
        assertEquals(
            Incoming.HostStatePush(
                "pc-1",
                HostState(LockState(locked = true, unlockAvailable = true), TileState(available = true, paused = false), key = "MIIB"),
            ),
            Protocol.parse(
                """{"type":"host-state","host":"pc-1","lock":{"locked":true,"unlock":true},"tile":{"available":true,"paused":false},"key":"MIIB"}"""
            ),
        )
        // 被控端刚启动、公钥还没生成好时不带 key；缺的字段都当 false
        assertEquals(
            Incoming.HostStatePush("pc-1", HostState(LockState(false, false), TileState(available = false, paused = false), key = null)),
            Protocol.parse("""{"type":"host-state","host":"pc-1","lock":{"locked":false},"key":""}"""),
        )
        assertEquals(
            TileState(available = false, paused = true),
            (Protocol.parse("""{"type":"host-state","host":"pc-1","tile":{"paused":true}}""") as Incoming.HostStatePush).state.tile,
        )

        val arrange = obj(Protocol.hostCmd("pc-1", "arrange"))
        assertEquals(setOf("type", "host", "op"), arrange.keys)
        assertEquals("host-cmd", arrange.str("type"))
        assertEquals("pc-1", arrange.str("host"))
        assertEquals("arrange", arrange.str("op"))
        val unlock = obj(Protocol.hostCmd("pc-1", "unlock", req = "u1", enc = "QUJD"))
        assertEquals(listOf("unlock", "u1", "QUJD"), listOf(unlock.str("op"), unlock.str("req"), unlock.str("enc")))
        // 解锁不带 privacy：盖不盖隐私屏由被控端记下的开关定（docs/11 第 4.4 节，0.9.33 起）
        assertEquals(setOf("type", "host", "op", "req", "enc"), unlock.keys)
        // 隐私屏开关、结束控制（被控端 0.9.32 起，docs/11）
        val privacyOn = obj(Protocol.hostCmd("pc-1", "privacy", req = "p1", on = true))
        assertEquals(setOf("type", "host", "op", "req", "on"), privacyOn.keys)
        assertEquals("true", privacyOn["on"].toString())
        assertEquals("false", obj(Protocol.hostCmd("pc-1", "privacy", req = "p2", on = false))["on"].toString())
        assertEquals(setOf("type", "host", "op"), obj(Protocol.hostCmd("pc-1", "release")).keys)
        // 开关一个会话的托管（被控端 0.9.72 起，docs/09 第 12 节）
        val managed = obj(Protocol.hostCmd("pc-1", "managed", req = "g1", on = true, session = "local_1"))
        assertEquals(setOf("type", "host", "op", "req", "on", "session"), managed.keys)
        assertEquals(listOf("managed", "g1", "local_1", "true"), listOf(managed.str("op"), managed.str("req"), managed.str("session"), managed["on"].toString()))

        // 记住解锁密码（被控端 0.9.32 起，2.9"记住解锁密码"）：手动输的带 save，用记下的带 saved、不带 enc
        val unlockSave = obj(Protocol.hostCmd("pc-1", "unlock", req = "u1", enc = "QUJD", save = true))
        assertEquals(setOf("type", "host", "op", "req", "enc", "save"), unlockSave.keys)
        assertEquals("true", unlockSave["save"].toString())
        assertEquals("false", obj(Protocol.hostCmd("pc-1", "unlock", req = "u1", enc = "QUJD", save = false))["save"].toString())
        val unlockSaved = obj(Protocol.hostCmd("pc-1", "unlock", req = "u2", saved = true))
        assertEquals(setOf("type", "host", "op", "req", "saved"), unlockSaved.keys)
        assertEquals("true", unlockSaved["saved"].toString())
        val forget = obj(Protocol.hostCmd("pc-1", "forget-password", req = "f1"))
        assertEquals(setOf("type", "host", "op", "req"), forget.keys)
        assertEquals(listOf("forget-password", "f1"), listOf(forget.str("op"), forget.str("req")))

        // host-state 的 lock.saved：电脑记着密码；要解锁服务能用才算，旧版没有这个字段
        assertEquals(
            true,
            (Protocol.parse("""{"type":"host-state","host":"pc-1","lock":{"locked":true,"unlock":true,"saved":true}}""") as Incoming.HostStatePush)
                .state.lock.saved,
        )
        assertEquals(
            false,
            (Protocol.parse("""{"type":"host-state","host":"pc-1","lock":{"locked":true,"unlock":false,"saved":true}}""") as Incoming.HostStatePush)
                .state.lock.saved,
        )
        assertEquals(
            false,
            (Protocol.parse("""{"type":"host-state","host":"pc-1","lock":{"locked":true,"unlock":true}}""") as Incoming.HostStatePush).state.lock.saved,
        )

        // 认不认"记住解锁密码"：0.9.32 起的 host-state 总带布尔的 privacy（开、关都算），旧版没有
        fun canRemember(json: String) = (Protocol.parse(json) as Incoming.HostStatePush).state.canRemember
        assertEquals(true, canRemember("""{"type":"host-state","host":"pc-1","lock":{"locked":true},"privacy":false}"""))
        assertEquals(true, canRemember("""{"type":"host-state","host":"pc-1","lock":{"locked":true},"privacy":true}"""))
        assertEquals(false, canRemember("""{"type":"host-state","host":"pc-1","lock":{"locked":true}}"""))
        assertEquals(false, canRemember("""{"type":"host-state","host":"pc-1","lock":{"locked":true},"privacy":"true"}"""))
        assertEquals(false, canRemember("""{"type":"host-state","host":"pc-1","lock":{"locked":true},"privacy":null}"""))

        // host-state 的 privacy：开着时 true（0.9.33 起是记下的开关，锁着时也带），旧版被控端没有这个字段，当作没开
        assertEquals(
            true,
            (Protocol.parse("""{"type":"host-state","host":"pc-1","lock":{"locked":true},"privacy":true}""") as Incoming.HostStatePush).state.privacy,
        )
        assertEquals(
            true,
            (Protocol.parse("""{"type":"host-state","host":"pc-1","lock":{"locked":false},"privacy":true}""") as Incoming.HostStatePush).state.privacy,
        )
        assertEquals(
            false,
            (Protocol.parse("""{"type":"host-state","host":"pc-1","lock":{"locked":false}}""") as Incoming.HostStatePush).state.privacy,
        )

        // body 是整条回执（新建环境的命令把结果放在里面），这里只比其余字段
        fun cmd(text: String) = (Protocol.parse(text) as Incoming.HostCmdResult).copy(body = JsonObject(emptyMap()))
        assertEquals(
            Incoming.HostCmdResult("pc-1", "u1", "unlock", ok = true, code = ""),
            cmd("""{"type":"host-cmd-result","host":"pc-1","req":"u1","op":"unlock","ok":true}"""),
        )
        assertEquals(
            Incoming.HostCmdResult("pc-1", "u2", "unlock", ok = false, code = "still-locked"),
            cmd("""{"type":"host-cmd-result","host":"pc-1","req":"u2","op":"unlock","ok":false,"code":"still-locked"}"""),
        )
        assertEquals(
            Incoming.HostCmdResult("pc-1", "u3", "", ok = false, code = "failed"),
            cmd("""{"type":"host-cmd-result","host":"pc-1","req":"u3","ok":false}"""),
        )
        val body = (Protocol.parse("""{"type":"host-cmd-result","host":"pc-1","req":"d1","op":"list-dirs","ok":true,"path":"F:\\Work"}""") as Incoming.HostCmdResult).body
        assertEquals("F:\\Work", body.string("path"))
    }

    @Test
    fun buildsNewEnvCommands() {
        assertEquals(
            """{"type":"host-cmd","host":"pc-1","op":"list-dirs","req":"d1","path":"F:\\Work"}""",
            Protocol.listDirs("pc-1", "F:\\Work", "d1"),
        )
        assertEquals(
            """{"type":"host-cmd","host":"pc-1","op":"mkdir","req":"m1","path":"F:\\Work","name":"新项目"}""",
            Protocol.makeDir("pc-1", "F:\\Work", "新项目", "m1"),
        )
        assertEquals(
            """{"type":"host-cmd","host":"pc-1","op":"new-env","req":"s1","folder":"F:\\Work\\新项目","name":"新项目","trust":true}""",
            Protocol.newEnv("pc-1", "F:\\Work\\新项目", "新项目", trust = true, req = "s1"),
        )
        // 信任过的文件夹不带 trust
        assertEquals(
            """{"type":"host-cmd","host":"pc-1","op":"new-env","req":"s2","folder":"F:\\Work","name":"Work"}""",
            Protocol.newEnv("pc-1", "F:\\Work", "Work", trust = false, req = "s2"),
        )
    }

    // ------------------------------------------------------------------ 看整个桌面（协议文档 2.11）

    @Test
    fun parsesScreensInWindowList() {
        val msg = Protocol.parse(
            """{"type":"windows","host":"pc-1","thumbs":"done","list":[],"desktop":"on","screens":[
                {"screen":3,"title":"屏幕 3","name":"Q2490W1","primary":true,"width":2560,"height":1440,"x":0,"y":0,"thumb":"data:image/jpeg;base64,AAAA"},
                {"screen":1,"title":"屏幕 1","name":"U2790B","primary":false,"width":3840,"height":2160,"x":2560,"y":-234,"guarded":true,"thumb":null},
                {"title":"缺编号，应忽略"}]}"""
        ) as Incoming.Windows
        assertEquals("on", msg.desktop)
        assertEquals(listOf(3, 1), msg.screens.map { it.screen })
        assertTrue(msg.screens[0].primary)
        assertFalse(msg.screens[0].guarded)
        assertEquals("data:image/jpeg;base64,AAAA", msg.screens[0].thumb)
        assertTrue(msg.screens[1].guarded)
        assertNull(msg.screens[1].thumb)
        assertEquals(3840, msg.screens[1].width)
        assertEquals("U2790B", msg.screens[1].name)
    }

    @Test
    fun windowListWithoutScreensHasNoDesktop() {
        val msg = Protocol.parse("""{"type":"windows","host":"pc-1","list":[]}""") as Incoming.Windows
        assertNull(msg.desktop)
        assertTrue(msg.screens.isEmpty())
        val off = Protocol.parse("""{"type":"windows","host":"pc-1","list":[],"desktop":"off","screens":[]}""") as Incoming.Windows
        assertEquals("off", off.desktop)
    }

    @Test
    fun listAsksForScreensOnlyWhenWanted() {
        assertFalse(obj(Protocol.list("pc")).containsKey("screens"))
        assertTrue(obj(Protocol.list("pc", screens = true)).getValue("screens").jsonPrimitive.boolean)
    }

    @Test
    fun selectScreenSendsScreenInsteadOfHwnd() {
        val o = obj(Protocol.select("pc", 0L, unlock = true, screen = 2, guardOff = true))
        assertEquals("select", o.str("type"))
        assertEquals(2, o.getValue("screen").jsonPrimitive.int)
        assertFalse(o.containsKey("hwnd"))
        assertTrue(o.getValue("guardOff").jsonPrimitive.boolean)
        assertTrue(o.getValue("unlock").jsonPrimitive.boolean)
        // 没同意关防录屏时不带 guardOff；看窗口时也不带
        assertFalse(obj(Protocol.select("pc", 0L, screen = 2)).containsKey("guardOff"))
        val w = obj(Protocol.select("pc", 123L, guardOff = true))
        assertEquals(123L, w.getValue("hwnd").jsonPrimitive.long)
        assertFalse(w.containsKey("screen"))
        assertFalse(w.containsKey("guardOff"))
    }

    @Test
    fun parsesScreenInOfferSelectedAndError() {
        val offer = Protocol.parse("""{"type":"offer","host":"pc","sdp":{"type":"offer","sdp":"v=0"},"hwnd":0,"title":"屏幕 1","screen":1}""") as Incoming.Offer
        assertEquals(1, offer.screen)
        assertEquals(0L, offer.hwnd)
        assertEquals(Incoming.Selected("pc", 0L, "屏幕 3", 3), Protocol.parse("""{"type":"selected","host":"pc","hwnd":0,"title":"屏幕 3","screen":3}"""))
        assertEquals(Incoming.Selected("pc", 9L, "会话", 0), Protocol.parse("""{"type":"selected","host":"pc","hwnd":9,"title":"会话"}"""))
        assertEquals(Incoming.Error("pc", "guard-on", 1), Protocol.parse("""{"type":"error","host":"pc","code":"guard-on","screen":1}"""))
        assertEquals(Incoming.Error("pc", "capture-failed", 0), Protocol.parse("""{"type":"error","host":"pc","code":"capture-failed"}"""))
    }

    @Test
    fun winKeyModifier() {
        assertEquals(8, InputEvents.MOD_WIN)
        val o = obj(InputEvents.key("d", InputEvents.MOD_WIN))
        assertEquals("d", o.str("k"))
        assertEquals(8, o.getValue("m").jsonPrimitive.int)
    }

    @Test
    fun fileLinkSignaling() {
        // 文件连接（协议文档 4.10"不连画面下载"）：电脑发来的 offer、ice 带 link，offer 还带引出它的 file-link 的 req
        val offer = Protocol.parse("""{"type":"offer","host":"pc","link":"file","req":"k7","sdp":{"type":"offer","sdp":"v=0"}}""") as Incoming.Offer
        assertEquals(Protocol.LINK_FILE, offer.link)
        assertEquals("k7", offer.req)
        assertEquals("v=0", offer.sdp)
        assertEquals(0L, offer.hwnd)
        val ice = Protocol.parse("""{"type":"ice","host":"pc","link":"file","candidate":{"candidate":"candidate:1","sdpMid":"0","sdpMLineIndex":0}}""") as Incoming.Ice
        assertEquals(Protocol.LINK_FILE, ice.link)
        // 画面连接的不带
        val video = Protocol.parse("""{"type":"offer","host":"pc","sdp":{"type":"offer","sdp":"v=0"},"hwnd":7,"title":"T"}""") as Incoming.Offer
        assertNull(video.link)
        assertNull(video.req)
        assertNull((Protocol.parse("""{"type":"ice","host":"pc","candidate":{"candidate":"candidate:1","sdpMid":"0","sdpMLineIndex":0}}""") as Incoming.Ice).link)

        // 发给电脑的 answer、ice、stop：说的是文件连接时带 link，画面连接的照旧不带（旧版被控端不看这个字段）
        val answer = obj(Protocol.answer("pc", "v=0", Protocol.LINK_FILE))
        assertEquals("file", answer.str("link"))
        assertEquals("answer", answer.getValue("sdp").jsonObject.str("type"))
        assertEquals("file", obj(Protocol.ice("pc", IceCandidateSpec("candidate:x", "0", 0), Protocol.LINK_FILE)).str("link"))
        val stop = obj(Protocol.stop("pc", Protocol.LINK_FILE))
        assertEquals("stop", stop.str("type"))
        assertEquals("pc", stop.str("host"))
        assertEquals("file", stop.str("link"))
        assertFalse(obj(Protocol.answer("pc", "v=0")).containsKey("link"))
        assertFalse(obj(Protocol.ice("pc", IceCandidateSpec("candidate:x", "0", 0))).containsKey("link"))
        assertFalse(obj(Protocol.stop("pc")).containsKey("link"))

        val cmd = obj(Protocol.hostCmd("pc", "file-link", "k7"))
        assertEquals("host-cmd", cmd.str("type"))
        assertEquals("file-link", cmd.str("op"))
        assertEquals("k7", cmd.str("req"))
    }
}
