package com.remoteclaude.android.input

import com.remoteclaude.android.CurrentWindow
import com.remoteclaude.android.protocol.InputEvents
import org.junit.Assert.assertEquals
import org.junit.Test

class FontZoomTest {
    /** 发给电脑的就是 Claude 的三个缩放快捷键：Ctrl+=、Ctrl+-、Ctrl+0（协议文档 4.3 的按键事件） */
    @Test
    fun sendsClaudeZoomShortcuts() {
        fun event(z: FontZoom) = z.event(codex = false)
        assertEquals("""{"t":"k","k":"=","m":1}""", event(FontZoom.Larger))
        assertEquals("""{"t":"k","k":"-","m":1}""", event(FontZoom.Smaller))
        assertEquals("""{"t":"k","k":"0","m":1}""", event(FontZoom.Reset))
    }

    @Test
    fun marksOnlyCodexFontBarCommands() {
        val codex = CurrentWindow(123, "项目", codex = true)
        val claude = CurrentWindow(124, "Codex", codex = false)
        val screen = CurrentWindow(0, "屏幕", screen = 1, codex = true)
        for ((button, key) in listOf(FontZoom.Larger to "=", FontZoom.Smaller to "-", FontZoom.Reset to "0")) {
            val plain = """{"t":"k","k":"$key","m":1}"""
            val marked = """{"t":"k","k":"$key","m":1,"font":true}"""
            assertEquals(marked, button.event(codex.isCodex))
            assertEquals(marked, button.event(CurrentWindow(12, "Codex · 会话").isCodex))
            assertEquals(plain, button.event(claude.isCodex))
            assertEquals(plain, button.event(screen.isCodex))
            assertEquals(plain, InputEvents.key(key, InputEvents.MOD_CTRL))
        }
    }

    /** 按钮从左到右：缩小、默认、放大 */
    @Test
    fun buttonsOrder() {
        assertEquals(listOf("缩小", "默认", "放大"), FontZoom.entries.map { it.label })
    }
}
