package com.remoteclaude.android.rtc

import kotlin.math.roundToInt

/**
 * 一次读到的画面接收统计（inbound-rtp）里的累计值，都是从这条连接建立起累加的。
 * 读不到的项为 null（旧手机上的 WebRTC 不一定都有）。时间单位照 WebRTC：[jitterBufferDelay]、[totalDecodeTime] 是秒
 */
data class InboundSample(
    val timeUs: Double,
    val bytes: Long,
    val framesReceived: Long? = null,
    val framesDecoded: Long? = null,
    val framesDropped: Long? = null,
    val packetsLost: Long? = null,
    val freezeCount: Long? = null,
    val jitterBufferDelay: Double? = null,
    val jitterBufferEmittedCount: Long? = null,
    val totalDecodeTime: Double? = null,
)

/**
 * 两次读数之间这段时间的画面情况（docs/05 的 2.71、协议文档 4.12 的 vstats）：
 * [frames] 收到几帧，[jbMs] 平均每帧在抖动缓冲里等了多少毫秒，[decMs] 平均每帧解码多少毫秒，
 * [drop]、[lost]、[freeze] 这段时间丢的帧、丢的包、卡住的次数。算不出的项为 null
 */
data class VideoWindow(
    val seconds: Double,
    val frames: Long,
    val kbps: Int,
    val fps: Double,
    val jbMs: Int?,
    val decMs: Double?,
    val drop: Long?,
    val lost: Long?,
    val freeze: Long?,
) {
    companion object {
        /**
         * 从 [a] 到 [b] 的增量。[b] 不比 [a] 晚，或者累计值变小了（换了一条连接）时返回 null。
         * 平均值的分母（帧数）是 0 时那一项为 null，不显示也不发
         */
        fun between(a: InboundSample, b: InboundSample): VideoWindow? {
            val seconds = (b.timeUs - a.timeUs) / 1_000_000.0
            if (seconds <= 0.0 || b.bytes < a.bytes) return null
            if (shrank(a.framesReceived, b.framesReceived) || shrank(a.framesDecoded, b.framesDecoded)) return null
            val decoded = delta(a.framesDecoded, b.framesDecoded)
            val received = delta(a.framesReceived, b.framesReceived)
            // 也有的版本没有 framesReceived：拿解出来的帧数顶
            val frames = received ?: decoded ?: 0L
            val emitted = delta(a.jitterBufferEmittedCount, b.jitterBufferEmittedCount)
            val jbDelay = deltaD(a.jitterBufferDelay, b.jitterBufferDelay)
            val decodeTime = deltaD(a.totalDecodeTime, b.totalDecodeTime)
            return VideoWindow(
                seconds = seconds,
                frames = frames,
                kbps = ((b.bytes - a.bytes) * 8.0 / seconds / 1000.0).roundToInt(),
                fps = (decoded ?: frames) / seconds,
                jbMs = if (emitted != null && emitted > 0 && jbDelay != null) (jbDelay * 1000.0 / emitted).roundToInt() else null,
                decMs = if (decoded != null && decoded > 0 && decodeTime != null) decodeTime * 1000.0 / decoded else null,
                drop = delta(a.framesDropped, b.framesDropped),
                lost = delta(a.packetsLost, b.packetsLost),
                freeze = delta(a.freezeCount, b.freezeCount),
            )
        }

        private fun shrank(a: Long?, b: Long?): Boolean = a != null && b != null && b < a

        /** 两次都读到、而且没有变小时才算增量 */
        private fun delta(a: Long?, b: Long?): Long? = if (a == null || b == null || b < a) null else b - a

        private fun deltaD(a: Double?, b: Double?): Double? = if (a == null || b == null || b < a) null else b - a
    }
}

/**
 * 什么时候发 vstats（协议文档 4.12）：每隔 [periodMs] 拿这段时间的增量发一条，这段时间一帧都没收到就不发。
 * 统计每秒读一次（开着浮层）或每 5 秒读一次（关着），每次读到都交给 [offer]
 */
class VstatsGate(private val periodMs: Long = PERIOD_MS) {
    private var base: InboundSample? = null
    private var baseAt = 0L

    fun reset() {
        base = null
    }

    /** [now] 是读到这份统计的时刻（毫秒）。到了该发的时候返回这段时间的增量，否则 null */
    fun offer(sample: InboundSample, now: Long): VideoWindow? {
        val b = base
        if (b == null) {
            base = sample
            baseAt = now
            return null
        }
        // 读统计的间隔有抖动，差一点点也算到了，免得 5 秒一读时每次都晚一轮
        if (now - baseAt < periodMs - SLACK_MS) return null
        base = sample
        baseAt = now
        val w = VideoWindow.between(b, sample) ?: return null
        return w.takeIf { it.frames > 0 }
    }

    companion object {
        const val PERIOD_MS = 5000L
        private const val SLACK_MS = 500L
    }
}

/** 这次出画面是怎么来的（vtiming 的 why，协议文档 4.12） */
enum class ConnectWhy(val wire: String) {
    /** 用户点的窗口或屏 */
    Tap("tap"),
    /** App 自己发的 select：回到前台、冷启动、断线重连 */
    Auto("auto"),
    /** 暂停后恢复（发的是 video） */
    Resume("resume"),
}

/** 一次建连各阶段的用时，从发出 select（恢复时是发出 video）算起的毫秒数；没经过的阶段为 null */
data class ConnectTimes(val why: ConnectWhy, val offerMs: Long?, val connectedMs: Long?, val frameMs: Long)

/**
 * 记一次建连各阶段的时刻（协议文档 4.12 的 vtiming）。时刻都由调用方给（SystemClock.elapsedRealtime），方便测试。
 * 第一帧到了算一次完成，之后的阶段回调不再记，等下一次 [start]
 */
class ConnectTimer(private val maxAgeMs: Long = MAX_AGE_MS) {
    private var why: ConnectWhy? = null
    private var startAt = 0L
    private var offerAt = 0L
    private var connectedAt = 0L

    fun start(why: ConnectWhy, now: Long) {
        this.why = why
        startAt = now
        offerAt = 0L
        connectedAt = 0L
    }

    fun cancel() {
        why = null
    }

    fun onOffer(now: Long) {
        if (why != null && offerAt == 0L) offerAt = now
    }

    fun onConnected(now: Long) {
        if (why != null && connectedAt == 0L) connectedAt = now
    }

    /** 第一帧显示出来了：返回这次的各阶段用时，没在计时（或者开始得太久以前，多半是计时没对上）时返回 null */
    fun onFrame(now: Long): ConnectTimes? {
        val w = why ?: return null
        why = null
        if (now - startAt > maxAgeMs) return null
        fun since(t: Long) = if (t == 0L) null else (t - startAt).coerceAtLeast(0L)
        return ConnectTimes(w, since(offerAt), since(connectedAt), (now - startAt).coerceAtLeast(0L))
    }

    companion object {
        /** 发出 select 一分钟还没出画面，这份计时不要了 */
        const val MAX_AGE_MS = 60_000L
    }
}

/**
 * 切到后台时能不能只暂停画面、把连接留着（协议文档 4.12，docs/04"生命周期与网络"）：
 * 看的是会话窗口（整块屏不留），电脑认 video，画面连接连通、数据通道开着，和服务器连着
 */
object VideoPause {
    fun canPause(
        watchingWindow: Boolean,
        hostCanPause: Boolean,
        peerConnected: Boolean,
        inputOpen: Boolean,
        signalingUp: Boolean,
    ): Boolean = watchingWindow && hostCanPause && peerConnected && inputOpen && signalingUp

    /** 回到前台时能不能发 video 恢复；不能就直接整条重建 */
    fun canResume(peerConnected: Boolean, inputOpen: Boolean, signalingUp: Boolean): Boolean =
        peerConnected && inputOpen && signalingUp

    /** 暂停着最多把连接留这么久，过了还没回来照旧断开 */
    const val KEEP_MS = 120_000L
    /** 发了恢复以后等回执（或者新的一帧）这么久，等不到就整条重建 */
    const val RESUME_WAIT_MS = 1500L
}
