package com.remoteclaude.android.windows

/** 只阻止重复的自动选择。手选始终可以立即替换当前请求，出错或断线后立即允许恢复。 */
internal class SelectionWait {
    private var until = 0L
    private var autoWindow = false

    fun sent(now: Long, autoWindow: Boolean) {
        this.autoWindow = autoWindow
        // 自动选回窗口沿用原来的 15 秒。手机打开或新建后，电脑最多留 30 秒等待首次画面连接。
        until = now + if (autoWindow) 15_000L else 30_000L
    }

    fun clear() {
        until = 0L
    }

    fun blocksAuto(now: Long, opening: Boolean): Boolean = opening || now < until

    /** 只有自动选回的窗口采集失败时才按“上次的窗口不在了”处理。 */
    fun autoWindowPending(now: Long): Boolean = autoWindow && now < until
}
