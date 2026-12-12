package com.remoteclaude.android.rtc

import org.webrtc.RTCStats
import org.webrtc.RTCStatsReport
import kotlin.math.roundToInt

/** 画面连接的统计信息，用于调试浮层（安卓设计文档"建议加的调试功能"一节）和发给被控端的 vstats（协议文档 4.12） */
data class StreamStats(
    val width: Int,
    val height: Int,
    val fps: Double,
    val kbps: Int,
    val rttMs: Int?,
    /** 是否经 TURN 中继；还没选出候选对时为 null */
    val relayed: Boolean?,
    val localType: String?,
    val remoteType: String?,
    val codec: String?,
    /** 解码器的名字（decoderImplementation），读不到为 null */
    val decoder: String? = null,
    /** 是不是硬件解码（powerEfficientDecoder），读不到为 null */
    val hardware: Boolean? = null,
    /** 和上一次读数之间的缓冲、解码、丢帧等（第一次读、换了连接时为 null） */
    val window: VideoWindow? = null,
    /** 这次读到的累计值，算 vstats 用 */
    val sample: InboundSample? = null,
)

/** 从 WebRTC 统计报告里取出关心的几项；码率、缓冲、解码这些按两次读数的差值计算 */
class StatsReader {
    private var last: InboundSample? = null

    fun reset() {
        last = null
    }

    fun read(report: RTCStatsReport): StreamStats? {
        val map = report.statsMap
        val inbound = map.values.firstOrNull {
            it.type == "inbound-rtp" && (it.members["kind"] == "video" || it.members["mediaType"] == "video")
        } ?: return null
        val m = inbound.members

        val sample = InboundSample(
            timeUs = inbound.timestampUs,
            bytes = m.num("bytesReceived")?.toLong() ?: 0L,
            framesReceived = m.num("framesReceived")?.toLong(),
            framesDecoded = m.num("framesDecoded")?.toLong(),
            framesDropped = m.num("framesDropped")?.toLong(),
            packetsLost = m.num("packetsLost")?.toLong(),
            freezeCount = m.num("freezeCount")?.toLong(),
            jitterBufferDelay = m.num("jitterBufferDelay")?.toDouble(),
            jitterBufferEmittedCount = m.num("jitterBufferEmittedCount")?.toLong(),
            totalDecodeTime = m.num("totalDecodeTime")?.toDouble(),
        )
        val window = last?.let { VideoWindow.between(it, sample) }
        last = sample

        val codec = (m["codecId"] as? String)?.let { map[it]?.members?.get("mimeType") as? String }?.removePrefix("video/")

        val transport = map.values.firstOrNull { it.type == "transport" }
        val pair: RTCStats? = (transport?.members?.get("selectedCandidatePairId") as? String)?.let { map[it] }
            ?: map.values.firstOrNull {
                it.type == "candidate-pair" && it.members["state"] == "succeeded" && it.members["nominated"] == true
            }
        val rtt = pair?.members?.num("currentRoundTripTime")?.toDouble()?.let { (it * 1000).roundToInt() }
        val localType = (pair?.members?.get("localCandidateId") as? String)?.let { map[it]?.members?.get("candidateType") as? String }
        val remoteType = (pair?.members?.get("remoteCandidateId") as? String)?.let { map[it]?.members?.get("candidateType") as? String }
        val relayed = if (localType == null && remoteType == null) null else localType == "relay" || remoteType == "relay"

        return StreamStats(
            width = m.num("frameWidth")?.toInt() ?: 0,
            height = m.num("frameHeight")?.toInt() ?: 0,
            fps = m.num("framesPerSecond")?.toDouble() ?: 0.0,
            kbps = (window?.kbps ?: 0).coerceAtLeast(0),
            rttMs = rtt,
            relayed = relayed,
            localType = localType,
            remoteType = remoteType,
            codec = codec,
            decoder = (m["decoderImplementation"] as? String)?.takeIf { it.isNotBlank() && it != "unknown" },
            hardware = m["powerEfficientDecoder"] as? Boolean,
            window = window,
            sample = sample,
        )
    }

    // 统计里的无符号 64 位整数是 BigInteger，其它数值是 Long、Integer 或 Double，统一按 Number 处理
    private fun Map<String, Any>.num(key: String): Number? = this[key] as? Number
}
