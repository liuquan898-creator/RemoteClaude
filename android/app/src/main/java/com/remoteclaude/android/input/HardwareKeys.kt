package com.remoteclaude.android.input

import android.view.KeyEvent
import com.remoteclaude.android.protocol.InputEvents

/** 实体键盘上按的一个键要做的事，见 [HardwareKeys.map] */
sealed interface KeyAction {
    /** 按键事件（协议文档 4.3）：特殊键、组合键 */
    data class Key(val key: String, val mods: Int) : KeyAction

    /** 文字事件（协议文档 4.4）：打出来的字符 */
    data class Text(val text: String) : KeyAction

    /** Ctrl+V：把手机剪贴板里的内容（文字或图片）发过去，和网页端一样粘贴的是本机的剪贴板 */
    data object Paste : KeyAction
}

/**
 * 实体键盘（蓝牙、USB 键盘）的按键直接发给电脑，和网页控制端在电脑浏览器里的做法一样（web/app.js 的 keydown）：
 * 特殊键（回车、退格、方向键、F1～F12 等）发按键事件；按着 Ctrl、Alt 或 Win 的是快捷键，也发按键事件；
 * 其它打出来的字符发文字事件；Ctrl+Alt 同按是 AltGr，打出来的字符也当文字。Ctrl+V 粘贴手机剪贴板里的内容。
 *
 * 只是纯换算，参数都是整数，方便单元测试。键码是 [KeyEvent] 的常量（编译时内联，测试里也能用）。
 */
object HardwareKeys {
    /** 安卓键码 -> 协议里的键名（协议文档 4.3 的表） */
    private val SPECIAL = mapOf(
        KeyEvent.KEYCODE_ENTER to "Enter",
        KeyEvent.KEYCODE_NUMPAD_ENTER to "Enter",
        KeyEvent.KEYCODE_DEL to "Backspace",
        KeyEvent.KEYCODE_FORWARD_DEL to "Delete",
        KeyEvent.KEYCODE_TAB to "Tab",
        KeyEvent.KEYCODE_ESCAPE to "Escape",
        KeyEvent.KEYCODE_INSERT to "Insert",
        KeyEvent.KEYCODE_DPAD_UP to "ArrowUp",
        KeyEvent.KEYCODE_DPAD_DOWN to "ArrowDown",
        KeyEvent.KEYCODE_DPAD_LEFT to "ArrowLeft",
        KeyEvent.KEYCODE_DPAD_RIGHT to "ArrowRight",
        KeyEvent.KEYCODE_MOVE_HOME to "Home",
        KeyEvent.KEYCODE_MOVE_END to "End",
        KeyEvent.KEYCODE_PAGE_UP to "PageUp",
        KeyEvent.KEYCODE_PAGE_DOWN to "PageDown",
        // 电脑键盘上的菜单键，等于右键菜单（被控端 0.9.35 起认）
        KeyEvent.KEYCODE_MENU to "ContextMenu",
        KeyEvent.KEYCODE_F1 to "F1",
        KeyEvent.KEYCODE_F2 to "F2",
        KeyEvent.KEYCODE_F3 to "F3",
        KeyEvent.KEYCODE_F4 to "F4",
        KeyEvent.KEYCODE_F5 to "F5",
        KeyEvent.KEYCODE_F6 to "F6",
        KeyEvent.KEYCODE_F7 to "F7",
        KeyEvent.KEYCODE_F8 to "F8",
        KeyEvent.KEYCODE_F9 to "F9",
        KeyEvent.KEYCODE_F10 to "F10",
        KeyEvent.KEYCODE_F11 to "F11",
        KeyEvent.KEYCODE_F12 to "F12",
    )

    /**
     * 换算一个按下的键；不该转发的（单按修饰键、音量键、不认识的键、打不出字符的键）返回 null，交给系统处理。
     *
     * @param baseChar 不带任何修饰键时这个键打出的字符（`KeyEvent.getUnicodeChar(0)`），快捷键用它当键名，
     *   比如 Ctrl+Shift+= 发的是 "=" 加 Ctrl、Shift，而不是 "+"
     * @param typedChar 带上 Shift、大写锁定（Ctrl+Alt 同按时还有 AltGr）打出的字符，打字用它
     */
    fun map(
        keyCode: Int,
        ctrl: Boolean,
        shift: Boolean,
        alt: Boolean,
        meta: Boolean,
        baseChar: Int,
        typedChar: Int,
    ): KeyAction? {
        val mods = (if (ctrl) InputEvents.MOD_CTRL else 0) or
            (if (shift) InputEvents.MOD_SHIFT else 0) or
            (if (alt) InputEvents.MOD_ALT else 0) or
            (if (meta) InputEvents.MOD_WIN else 0)
        SPECIAL[keyCode]?.let { return KeyAction.Key(it, mods) }
        val altGr = ctrl && alt
        // Ctrl+Shift+V 也是粘贴（浏览器里是粘贴成纯文字，这里本来就只粘文字或图片）
        if (ctrl && !alt && !meta && keyCode == KeyEvent.KEYCODE_V) return KeyAction.Paste
        if ((ctrl || alt || meta) && !altGr) {
            val c = printable(baseChar) ?: return null
            return KeyAction.Key(c.lowercase(), mods)
        }
        return printable(typedChar)?.let { KeyAction.Text(it) }
    }

    /** 能打出来的一个字符；控制字符、死键（带 [android.view.KeyCharacterMap.COMBINING_ACCENT] 标记）和 0 返回 null */
    private fun printable(c: Int): String? {
        if (c <= 0 || c and COMBINING_ACCENT != 0 || !Character.isValidCodePoint(c) || Character.isISOControl(c)) return null
        return String(Character.toChars(c))
    }

    /** 同 KeyCharacterMap.COMBINING_ACCENT，写成常量免得单元测试碰到安卓类 */
    private const val COMBINING_ACCENT = 0x80000000.toInt()
}
