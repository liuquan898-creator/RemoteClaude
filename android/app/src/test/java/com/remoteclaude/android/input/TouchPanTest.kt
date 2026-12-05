package com.remoteclaude.android.input

import org.junit.Assert.assertEquals
import org.junit.Test

class TouchPanTest {
    @Test
    fun flingWindowGrowsWithSpeedAndIsCapped() {
        // 每 1 远程像素/秒 0.5 毫秒，再加 300 毫秒
        assertEquals(300L, TouchPan.flingWindowMs(0.0))
        assertEquals(1300L, TouchPan.flingWindowMs(2000.0))
        // 往上甩速度是负的，一样算
        assertEquals(1300L, TouchPan.flingWindowMs(-2000.0))
        // 最多 3 秒
        assertEquals(3000L, TouchPan.flingWindowMs(10_000.0))
    }
}
