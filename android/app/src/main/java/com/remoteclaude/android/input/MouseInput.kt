package com.remoteclaude.android.input

import android.view.MotionEvent
import com.remoteclaude.android.protocol.InputEvents

/**
 * 接在手机上的鼠标（蓝牙、USB）怎么换算成远程操作，和网页控制端在电脑浏览器里用鼠标一样（web/app.js 的"鼠标"一节）：
 * 左、中、右键原样按下松开，按着键移动就是拖动；不按键移动（悬停）也移电脑上的指针；滚轮滚电脑上的内容，
 * 按着 Ctrl 滚是缩放手机上的画面。只是纯换算，方便单元测试；事件怎么收见 RemoteStageView。
 */
object MouseInput {
    /** 滚轮转一格（安卓的滚动轴值 1.0）对应 Windows 的一格（120） */
    const val WHEEL_PER_NOTCH = 120.0

    /** 按着 Ctrl 滚一格，本地画面放大或缩小这么多倍的对数（e 的 1/3 次方，约 1.4 倍，同网页端） */
    const val ZOOM_PER_NOTCH = 1f / 3f

    /** 安卓的鼠标键（[MotionEvent.getActionButton]）-> 协议里的键号；侧键（后退、前进）等不转发，返回 null */
    fun button(actionButton: Int): Int? = when (actionButton) {
        MotionEvent.BUTTON_PRIMARY -> InputEvents.BUTTON_LEFT
        MotionEvent.BUTTON_TERTIARY -> InputEvents.BUTTON_MIDDLE
        MotionEvent.BUTTON_SECONDARY -> InputEvents.BUTTON_RIGHT
        else -> null
    }

    /**
     * 滚动轴的值 -> 滚轮增量。安卓竖轴向上为正、横轴向右为正，和 Windows 的 WHEEL、HWHEEL 方向一致，不用反过来。
     * 触控板会给出小数，照样换算，小数部分由 [InputSender] 留到下一次
     */
    fun wheel(axis: Float): Double = axis * WHEEL_PER_NOTCH
}
