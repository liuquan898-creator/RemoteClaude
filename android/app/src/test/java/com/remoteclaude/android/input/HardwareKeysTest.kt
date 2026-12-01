package com.remoteclaude.android.input

import android.view.KeyEvent
import android.view.MotionEvent
import com.remoteclaude.android.protocol.InputEvents
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HardwareKeysTest {
    private fun map(
        keyCode: Int,
        base: Char? = null,
        typed: Char? = base,
        ctrl: Boolean = false,
        shift: Boolean = false,
        alt: Boolean = false,
        meta: Boolean = false,
    ) = HardwareKeys.map(keyCode, ctrl, shift, alt, meta, base?.code ?: 0, typed?.code ?: 0)

    /** 特殊键发按键事件，带上按着的修饰键（同网页端 SPECIAL_KEYS） */
    @Test
    fun specialKeys() {
        assertEquals(KeyAction.Key("Enter", 0), map(KeyEvent.KEYCODE_ENTER, '\n'))
        assertEquals(KeyAction.Key("Enter", InputEvents.MOD_SHIFT), map(KeyEvent.KEYCODE_ENTER, '\n', shift = true))
        assertEquals(KeyAction.Key("Enter", 0), map(KeyEvent.KEYCODE_NUMPAD_ENTER))
        assertEquals(KeyAction.Key("Backspace", 0), map(KeyEvent.KEYCODE_DEL))
        assertEquals(KeyAction.Key("Delete", 0), map(KeyEvent.KEYCODE_FORWARD_DEL))
        assertEquals(KeyAction.Key("Tab", InputEvents.MOD_SHIFT), map(KeyEvent.KEYCODE_TAB, '\t', shift = true))
        assertEquals(KeyAction.Key("Escape", 0), map(KeyEvent.KEYCODE_ESCAPE))
        assertEquals(KeyAction.Key("ArrowLeft", InputEvents.MOD_CTRL or InputEvents.MOD_SHIFT), map(KeyEvent.KEYCODE_DPAD_LEFT, ctrl = true, shift = true))
        assertEquals(KeyAction.Key("Home", 0), map(KeyEvent.KEYCODE_MOVE_HOME))
        assertEquals(KeyAction.Key("PageDown", 0), map(KeyEvent.KEYCODE_PAGE_DOWN))
        assertEquals(KeyAction.Key("F5", 0), map(KeyEvent.KEYCODE_F5))
        assertEquals(KeyAction.Key("F12", InputEvents.MOD_ALT), map(KeyEvent.KEYCODE_F12, alt = true))
        assertEquals(KeyAction.Key("ContextMenu", 0), map(KeyEvent.KEYCODE_MENU))
    }

    /** 普通字符发文字事件，大小写、Shift 出的符号照打出来的发 */
    @Test
    fun typedCharactersAreText() {
        assertEquals(KeyAction.Text("a"), map(KeyEvent.KEYCODE_A, 'a'))
        assertEquals(KeyAction.Text("A"), map(KeyEvent.KEYCODE_A, 'a', 'A', shift = true))
        assertEquals(KeyAction.Text("!"), map(KeyEvent.KEYCODE_1, '1', '!', shift = true))
        assertEquals(KeyAction.Text(" "), map(KeyEvent.KEYCODE_SPACE, ' '))
    }

    /** 按着 Ctrl、Alt、Win 的是快捷键：键名用不带修饰键的字符、小写，Shift 算在修饰键里 */
    @Test
    fun shortcutsAreKeys() {
        assertEquals(KeyAction.Key("a", InputEvents.MOD_CTRL), map(KeyEvent.KEYCODE_A, 'a', ctrl = true))
        assertEquals(KeyAction.Key("z", InputEvents.MOD_CTRL or InputEvents.MOD_SHIFT), map(KeyEvent.KEYCODE_Z, 'z', 'Z', ctrl = true, shift = true))
        assertEquals(KeyAction.Key("=", InputEvents.MOD_CTRL or InputEvents.MOD_SHIFT), map(KeyEvent.KEYCODE_EQUALS, '=', '+', ctrl = true, shift = true))
        assertEquals(KeyAction.Key("f", InputEvents.MOD_ALT), map(KeyEvent.KEYCODE_F, 'f', alt = true))
        assertEquals(KeyAction.Key("e", InputEvents.MOD_WIN), map(KeyEvent.KEYCODE_E, 'e', meta = true))
        assertEquals(KeyAction.Key(" ", InputEvents.MOD_CTRL), map(KeyEvent.KEYCODE_SPACE, ' ', ctrl = true))
    }

    /** Ctrl+Alt 同按是 AltGr（欧洲键盘打 @、€ 用），打出来的字照样当文字 */
    @Test
    fun altGrTypesText() {
        assertEquals(KeyAction.Text("€"), map(KeyEvent.KEYCODE_E, 'e', '€', ctrl = true, alt = true))
        assertNull(map(KeyEvent.KEYCODE_E, 'e', null, ctrl = true, alt = true))
    }

    /** Ctrl+V（带不带 Shift）粘贴手机剪贴板；Ctrl+Alt+V、Win+V 不算 */
    @Test
    fun ctrlVPastes() {
        assertEquals(KeyAction.Paste, map(KeyEvent.KEYCODE_V, 'v', ctrl = true))
        assertEquals(KeyAction.Paste, map(KeyEvent.KEYCODE_V, 'v', 'V', ctrl = true, shift = true))
        assertEquals(KeyAction.Key("v", InputEvents.MOD_WIN), map(KeyEvent.KEYCODE_V, 'v', meta = true))
        assertEquals(KeyAction.Text("v"), map(KeyEvent.KEYCODE_V, 'v'))
    }

    /** 单按修饰键、打不出字的键、死键都交给系统 */
    @Test
    fun ignoresKeysWithoutCharacters() {
        assertNull(map(KeyEvent.KEYCODE_CTRL_LEFT, ctrl = true))
        assertNull(map(KeyEvent.KEYCODE_SHIFT_LEFT, shift = true))
        assertNull(map(KeyEvent.KEYCODE_VOLUME_UP))
        assertNull(map(KeyEvent.KEYCODE_BACK))
        assertNull(HardwareKeys.map(KeyEvent.KEYCODE_GRAVE, false, false, false, false, 0x80000060.toInt(), 0x80000060.toInt()))
        assertNull(map(KeyEvent.KEYCODE_A, '\u0001', '\u0001'))
    }

    /** 鼠标的左、中、右键对应协议里的 0、1、2；侧键不转发 */
    @Test
    fun mouseButtons() {
        assertEquals(InputEvents.BUTTON_LEFT, MouseInput.button(MotionEvent.BUTTON_PRIMARY))
        assertEquals(InputEvents.BUTTON_MIDDLE, MouseInput.button(MotionEvent.BUTTON_TERTIARY))
        assertEquals(InputEvents.BUTTON_RIGHT, MouseInput.button(MotionEvent.BUTTON_SECONDARY))
        assertNull(MouseInput.button(MotionEvent.BUTTON_BACK))
        assertNull(MouseInput.button(MotionEvent.BUTTON_FORWARD))
    }

    /** 滚轮一格是 Windows 的 120，方向不用反（安卓向上、向右为正，Windows 也是） */
    @Test
    fun mouseWheel() {
        assertEquals(120.0, MouseInput.wheel(1f), 0.0)
        assertEquals(-240.0, MouseInput.wheel(-2f), 0.0)
        assertEquals(60.0, MouseInput.wheel(0.5f), 0.0)
    }
}
