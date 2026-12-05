package com.remoteclaude.android.input

import kotlin.math.abs
import kotlin.math.min

/** 触摸滚动（协议文档 4.11）里控制端要算的东西。纯计算，有单元测试 */
object TouchPan {
    /**
     * 甩出去以后，电脑上可能还在惯性滚的时长（毫秒）：每 1 远程像素/秒算 0.5 毫秒，再加 300 毫秒，最多 3 秒。
     * 这段时间里的轻点发触摸轻点（pt），让 Claude 停下而不是点在还在滑的内容上
     */
    fun flingWindowMs(remotePxPerSecond: Double): Long =
        min(FLING_WINDOW_MAX_MS.toDouble(), abs(remotePxPerSecond) * FLING_MS_PER_PX_PER_S + FLING_WINDOW_BASE_MS).toLong()

    private const val FLING_MS_PER_PX_PER_S = 0.5
    private const val FLING_WINDOW_BASE_MS = 300L
    private const val FLING_WINDOW_MAX_MS = 3000L
}
