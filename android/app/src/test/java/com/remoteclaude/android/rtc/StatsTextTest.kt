package com.remoteclaude.android.rtc

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.webrtc.RTCStats
import org.webrtc.RTCStatsReport

class StatsTextTest {
    private val base = StreamStats(
        width = 640, height = 1032, fps = 29.0, kbps = 3200, rttMs = 12, relayed = false,
        localType = "host", remoteType = "srflx", codec = "VP9",
    )
    private fun window(jb: Int? = 35, dec: Double? = 6.2, drop: Long? = 0, lost: Long? = 0, freeze: Long? = 0) =
        VideoWindow(seconds = 1.0, frames = 29, kbps = 3200, fps = 29.0, jbMs = jb, decMs = dec, drop = drop, lost = lost, freeze = freeze)

    @Test
    fun fullOverlay() {
        val s = base.copy(decoder = "c2.qti.vp9.decoder", hardware = true, window = window())
        assertEquals(
            listOf(
                "640×1032 · 29 fps · 3200 kbps",
                "延迟 12 ms · 直连 (host/srflx)",
                "编码 VP9 · c2.qti.vp9.decoder",
                "缓冲 35ms · 解码 6ms 硬解 · 丢帧 0",
                "建连 1.9s",
            ),
            StatsText.lines(s, ConnectTimes(ConnectWhy.Tap, 850, 1400, 1900)),
        )
    }

    @Test
    fun receiveLineShowsOnlyWhatIsKnown() {
        // 第一次读（还没有增量）、读不到解码器：这一行不显示
        assertNull(StatsText.receiveLine(base))
        assertEquals("软解", StatsText.receiveLine(base.copy(hardware = false)))
        assertEquals("缓冲 0ms · 丢帧 2", StatsText.receiveLine(base.copy(window = window(jb = 0, dec = null, drop = 2))))
        // 丢包、卡住只在有的时候才显示
        assertEquals(
            "缓冲 80ms · 解码 12ms · 丢帧 1 · 丢包 7 · 卡住 1",
            StatsText.receiveLine(base.copy(window = window(jb = 80, dec = 11.6, drop = 1, lost = 7, freeze = 1))),
        )
    }

    @Test
    fun shortensLongDecoderAndShowsResume() {
        val lines = StatsText.lines(base.copy(decoder = "libvpx (fallback from c2.android.vp9.decoder)"), ConnectTimes(ConnectWhy.Resume, null, null, 260))
        assertEquals("编码 VP9 · libvpx (fallback from c2.…", lines[2])
        assertEquals("恢复 0.3s", lines.last())
        // 没有建连用时：不多一行
        assertEquals(3, StatsText.lines(base, null).size)
    }

    @Test
    fun readerComputesDeltasFromReports() {
        fun report(sec: Double, frames: Long, jb: Double, decode: Double): RTCStatsReport {
            val us = (sec * 1_000_000).toLong()
            val inbound = RTCStats(
                us, "inbound-rtp", "IT01V",
                mapOf(
                    "kind" to "video",
                    "bytesReceived" to java.math.BigInteger.valueOf(frames * 1000),
                    "framesReceived" to frames,
                    "framesDecoded" to frames,
                    "framesDropped" to 0L,
                    "packetsLost" to 3,
                    "freezeCount" to 0L,
                    "jitterBufferDelay" to jb,
                    "jitterBufferEmittedCount" to java.math.BigInteger.valueOf(frames),
                    "totalDecodeTime" to decode,
                    "decoderImplementation" to "c2.qti.vp9.decoder",
                    "powerEfficientDecoder" to true,
                    "frameWidth" to 640L,
                    "frameHeight" to 1032L,
                    "framesPerSecond" to 30.0,
                    "codecId" to "CIT01_98",
                ),
            )
            val codec = RTCStats(us, "codec", "CIT01_98", mapOf("mimeType" to "video/VP9"))
            return RTCStatsReport(us, mapOf(inbound.id to inbound, codec.id to codec))
        }
        val reader = StatsReader()
        val first = reader.read(report(1.0, 30, 0.9, 0.18))!!
        assertNull(first.window)
        assertEquals("VP9", first.codec)
        assertEquals("c2.qti.vp9.decoder", first.decoder)
        assertEquals(true, first.hardware)
        val second = reader.read(report(2.0, 60, 0.9 + 30 * 0.035, 0.18 + 30 * 0.006))!!
        assertEquals(35, second.window!!.jbMs)
        assertEquals(6.0, second.window!!.decMs!!, 1e-6)
        assertEquals(0L, second.window!!.drop)
        assertEquals(0L, second.window!!.lost)
        assertEquals(240, second.kbps)
        assertEquals(60L, second.sample!!.framesReceived)
        // 换了连接要 reset，第一份又没有增量
        reader.reset()
        assertNull(reader.read(report(10.0, 5, 0.1, 0.01))!!.window)
    }
}
