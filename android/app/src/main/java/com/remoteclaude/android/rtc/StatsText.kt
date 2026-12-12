package com.remoteclaude.android.rtc

import java.util.Locale
import kotlin.math.roundToInt

/** 统计浮层上的几行字（docs/04"统计信息浮层"）。每行都要短，手机竖着也放得下 */
object StatsText {
    fun lines(s: StreamStats, connect: ConnectTimes?): List<String> {
        val path = when (s.relayed) {
            true -> "经中继"
            false -> "直连"
            null -> "—"
        }
        val types = listOfNotNull(s.localType, s.remoteType).joinToString("/")
        val codec = listOfNotNull(s.codec ?: "—", s.decoder?.let { shorten(it) }).joinToString(" · ")
        return listOfNotNull(
            "${s.width}×${s.height} · ${String.format(Locale.US, "%.0f", s.fps)} fps · ${s.kbps} kbps",
            "延迟 ${s.rttMs?.let { "$it ms" } ?: "—"} · $path${if (types.isNotEmpty()) " ($types)" else ""}",
            "编码 $codec",
            receiveLine(s),
            connect?.let { connectLine(it) },
        )
    }

    /** "缓冲 35ms · 解码 6ms 硬解 · 丢帧 0"；丢包、卡住只在有的时候才显示。一项都没有时整行不显示 */
    fun receiveLine(s: StreamStats): String? {
        val w = s.window
        val parts = ArrayList<String>()
        w?.jbMs?.let { parts += "缓冲 ${it}ms" }
        val dec = listOfNotNull(
            w?.decMs?.let { "解码 ${it.roundToInt()}ms" },
            when (s.hardware) {
                true -> "硬解"
                false -> "软解"
                null -> null
            },
        ).joinToString(" ")
        if (dec.isNotEmpty()) parts += dec
        w?.drop?.let { parts += "丢帧 $it" }
        w?.lost?.takeIf { it > 0 }?.let { parts += "丢包 $it" }
        w?.freeze?.takeIf { it > 0 }?.let { parts += "卡住 $it" }
        return parts.takeIf { it.isNotEmpty() }?.joinToString(" · ")
    }

    /** "建连 1.9s"（恢复画面时是"恢复 0.3s"） */
    fun connectLine(t: ConnectTimes): String {
        val label = if (t.why == ConnectWhy.Resume) "恢复" else "建连"
        return "$label ${String.format(Locale.US, "%.1f", t.frameMs / 1000.0)}s"
    }

    /** 解码器的名字有的很长（c2.android.vp9.decoder 之类），浮层上只留前面一段 */
    private fun shorten(name: String): String = if (name.length <= MAX_DECODER) name else name.take(MAX_DECODER - 1) + "…"

    private const val MAX_DECODER = 26
}
