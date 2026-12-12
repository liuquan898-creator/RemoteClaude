package com.remoteclaude.android.rtc

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoTelemetryTest {
    private fun sample(
        sec: Double,
        bytes: Long = 0,
        received: Long? = null,
        decoded: Long? = null,
        dropped: Long? = null,
        lost: Long? = null,
        freeze: Long? = null,
        jbDelay: Double? = null,
        jbCount: Long? = null,
        decodeTime: Double? = null,
    ) = InboundSample(
        timeUs = sec * 1_000_000.0,
        bytes = bytes,
        framesReceived = received,
        framesDecoded = decoded,
        framesDropped = dropped,
        packetsLost = lost,
        freezeCount = freeze,
        jitterBufferDelay = jbDelay,
        jitterBufferEmittedCount = jbCount,
        totalDecodeTime = decodeTime,
    )

    @Test
    fun windowAveragesPerFrame() {
        val a = sample(10.0, bytes = 1_000_000, received = 100, decoded = 100, dropped = 2, lost = 5, freeze = 1, jbDelay = 3.5, jbCount = 100, decodeTime = 0.6)
        // 5 秒里 150 帧，缓冲累计多了 150 × 35ms，解码多了 150 × 6ms
        val b = sample(15.0, bytes = 3_000_000, received = 250, decoded = 250, dropped = 3, lost = 5, freeze = 1, jbDelay = 3.5 + 5.25, jbCount = 250, decodeTime = 0.6 + 0.9)
        val w = VideoWindow.between(a, b)!!
        assertEquals(5.0, w.seconds, 1e-9)
        assertEquals(150L, w.frames)
        assertEquals(3200, w.kbps)
        assertEquals(30.0, w.fps, 1e-9)
        assertEquals(35, w.jbMs)
        assertEquals(6.0, w.decMs!!, 1e-9)
        assertEquals(1L, w.drop)
        assertEquals(0L, w.lost)
        assertEquals(0L, w.freeze)
    }

    @Test
    fun windowLeavesOutWhatItCannotCompute() {
        // 只有字节数：别的项都算不出
        val w = VideoWindow.between(sample(0.0, bytes = 0), sample(1.0, bytes = 125_000))!!
        assertEquals(1000, w.kbps)
        assertEquals(0L, w.frames)
        assertNull(w.jbMs)
        assertNull(w.decMs)
        assertNull(w.drop)
        assertNull(w.lost)
        assertNull(w.freeze)
        // 没有新帧：平均值没有分母，不算
        val still = VideoWindow.between(
            sample(0.0, decoded = 10, jbDelay = 1.0, jbCount = 10, decodeTime = 0.1),
            sample(1.0, decoded = 10, jbDelay = 1.0, jbCount = 10, decodeTime = 0.1),
        )!!
        assertNull(still.jbMs)
        assertNull(still.decMs)
        // 没有 framesReceived 时拿 framesDecoded 当收到的帧数
        assertEquals(10L, VideoWindow.between(sample(0.0, decoded = 0), sample(1.0, decoded = 10))!!.frames)
    }

    @Test
    fun windowRejectsResetCounters() {
        // 时间没往前走、累计值变小（换了连接）：不算
        assertNull(VideoWindow.between(sample(5.0), sample(5.0)))
        assertNull(VideoWindow.between(sample(5.0, bytes = 100), sample(6.0, bytes = 50)))
        assertNull(VideoWindow.between(sample(5.0, received = 100), sample(6.0, received = 10)))
        // 单独一项变小只丢那一项
        val w = VideoWindow.between(sample(5.0, received = 1, dropped = 9), sample(6.0, received = 2, dropped = 3))!!
        assertNull(w.drop)
        assertEquals(1L, w.frames)
    }

    @Test
    fun vstatsGateSendsEveryFiveSecondsWithFrames() {
        val gate = VstatsGate()
        // 第一次只记下起点
        assertNull(gate.offer(sample(0.0, received = 0), 0))
        // 不到 5 秒不发（浮层开着时每秒读一次）
        assertNull(gate.offer(sample(1.0, received = 30), 1000))
        assertNull(gate.offer(sample(4.0, received = 120), 4000))
        // 读的时刻有抖动，差一点点也算到了
        val w = gate.offer(sample(4.9, received = 147), 4900)
        assertNotNull(w)
        assertEquals(147L, w!!.frames)
        // 这 5 秒一帧都没收到（暂停着、画面没动）：不发，但从这里重新计
        assertNull(gate.offer(sample(9.9, received = 147), 9900))
        assertNull(gate.offer(sample(12.0, received = 200), 12000))
        assertEquals(53L, gate.offer(sample(14.9, received = 200), 14900)!!.frames)
        // reset 后重新从下一份读数算起
        gate.reset()
        assertNull(gate.offer(sample(100.0, received = 1000), 100_000))
        assertEquals(100L, gate.offer(sample(105.0, received = 1100), 105_000)!!.frames)
    }

    @Test
    fun connectTimerMeasuresFromSelect() {
        val t = ConnectTimer()
        t.start(ConnectWhy.Tap, 1000)
        t.onOffer(1850)
        t.onConnected(2400)
        t.onConnected(2600) // 只记第一次
        assertEquals(ConnectTimes(ConnectWhy.Tap, 850, 1400, 1900), t.onFrame(2900))
        // 出过画面后的帧（比如恢复后又来一帧）不再算，等下一次 start
        assertNull(t.onFrame(3000))
        t.onOffer(3100)
        assertNull(t.onFrame(3200))
    }

    @Test
    fun connectTimerResumeHasOnlyFrame() {
        val t = ConnectTimer()
        t.start(ConnectWhy.Resume, 50_000)
        assertEquals(ConnectTimes(ConnectWhy.Resume, null, null, 300), t.onFrame(50_300))
        assertEquals("resume", ConnectWhy.Resume.wire)
        assertEquals("auto", ConnectWhy.Auto.wire)
        assertEquals("tap", ConnectWhy.Tap.wire)
    }

    @Test
    fun connectTimerDropsStaleOrCancelled() {
        val t = ConnectTimer()
        t.start(ConnectWhy.Auto, 0)
        assertNull(t.onFrame(ConnectTimer.MAX_AGE_MS + 1))
        t.start(ConnectWhy.Auto, 0)
        t.cancel()
        t.onOffer(10)
        assertNull(t.onFrame(20))
        // 重新开始计时时，上一次的阶段不带过来
        t.start(ConnectWhy.Tap, 0)
        t.onOffer(100)
        t.start(ConnectWhy.Auto, 1000)
        assertEquals(ConnectTimes(ConnectWhy.Auto, null, null, 500), t.onFrame(1500))
    }

    @Test
    fun pauseOnlyWhenWatchingWindowAndHostCan() {
        assertTrue(VideoPause.canPause(watchingWindow = true, hostCanPause = true, peerConnected = true, inputOpen = true, signalingUp = true))
        // 看整块屏、旧版被控端、连接没通、数据通道没开、信令断了：都不暂停，照旧马上停
        assertFalse(VideoPause.canPause(watchingWindow = false, hostCanPause = true, peerConnected = true, inputOpen = true, signalingUp = true))
        assertFalse(VideoPause.canPause(watchingWindow = true, hostCanPause = false, peerConnected = true, inputOpen = true, signalingUp = true))
        assertFalse(VideoPause.canPause(watchingWindow = true, hostCanPause = true, peerConnected = false, inputOpen = true, signalingUp = true))
        assertFalse(VideoPause.canPause(watchingWindow = true, hostCanPause = true, peerConnected = true, inputOpen = false, signalingUp = true))
        assertFalse(VideoPause.canPause(watchingWindow = true, hostCanPause = true, peerConnected = true, inputOpen = true, signalingUp = false))

        assertTrue(VideoPause.canResume(peerConnected = true, inputOpen = true, signalingUp = true))
        assertFalse(VideoPause.canResume(peerConnected = false, inputOpen = true, signalingUp = true))
        assertFalse(VideoPause.canResume(peerConnected = true, inputOpen = false, signalingUp = true))
        assertFalse(VideoPause.canResume(peerConnected = true, inputOpen = true, signalingUp = false))
        assertEquals(120_000L, VideoPause.KEEP_MS)
        assertEquals(1500L, VideoPause.RESUME_WAIT_MS)
    }
}
