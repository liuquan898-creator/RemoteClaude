package com.remoteclaude.android.input

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ComposerBackspaceTest {
    private val quiet = ComposerBackspace.QUIET_MS

    @Test
    fun emptyComposerSendsEveryDeleteToTheComputer() {
        // 输入框一直空着：按一下删一个，按住时输入法连着发，每一次都删电脑上的字，不用停
        val b = ComposerBackspace()
        assertTrue(b.onDeleteWhenEmpty(1000))
        assertTrue(b.onDeleteWhenEmpty(1400))
        assertTrue(b.onDeleteWhenEmpty(1450))
        assertTrue(b.onDeleteWhenEmpty(1500))
    }

    @Test
    fun holdingDeleteToClearTheDraftDoesNotRunOnIntoTheComputer() {
        val b = ComposerBackspace()
        // 打了三个字
        b.onTextChanged(wasEmpty = true, empty = false, now = 0)
        // 按住删除：先删掉两个，第三下删空（输入法每 50 毫秒发一次）
        b.onTextChanged(wasEmpty = false, empty = false, now = 1000)
        b.onTextChanged(wasEmpty = false, empty = false, now = 1050)
        b.onTextChanged(wasEmpty = false, empty = true, now = 1100)
        // 手还没松，删除还在来：都吞掉，不删电脑上的字
        var t = 1100L
        repeat(40) {
            t += 50
            assertFalse("草稿删空后还没松手，第 ${it + 1} 次", b.onDeleteWhenEmpty(t))
        }
        // 松手，停够了再按：删电脑上的字；这以后按住连删也不用再停
        t += quiet + 1
        assertTrue(b.onDeleteWhenEmpty(t))
        assertTrue(b.onDeleteWhenEmpty(t + 400))
        assertTrue(b.onDeleteWhenEmpty(t + 450))
    }

    @Test
    fun oneCharacterDraftHeldDeleteIsCoveredByTheLongPressDelay() {
        // 草稿只有一个字、按住删除：第一下删空，输入法过三五百毫秒才开始连删，这第一下连删也得吞掉
        val b = ComposerBackspace()
        b.onTextChanged(wasEmpty = true, empty = false, now = 0)
        b.onTextChanged(wasEmpty = false, empty = true, now = 2000)
        assertFalse(b.onDeleteWhenEmpty(2500))
        assertFalse(b.onDeleteWhenEmpty(2550))
        // 正好等于时限的还算同一串，超过才算松了手
        assertFalse(b.onDeleteWhenEmpty(2550 + quiet))
        assertTrue(b.onDeleteWhenEmpty(2550 + quiet + quiet + 1))
    }

    @Test
    fun tappingPastTheEndOfTheDraftIsSwallowedUntilAPause() {
        // 一下一下点着删草稿，点多了几下：多出来的也不删电脑上的字（间隔比时限短的都算同一串）
        val b = ComposerBackspace()
        b.onTextChanged(wasEmpty = true, empty = false, now = 0)
        b.onTextChanged(wasEmpty = false, empty = true, now = 1000)
        assertFalse(b.onDeleteWhenEmpty(1200))
        assertFalse(b.onDeleteWhenEmpty(1400))
        assertTrue(b.onDeleteWhenEmpty(1400 + quiet + 1))
    }

    @Test
    fun typingAgainOrClearingByTheAppResetsTheGuard() {
        val b = ComposerBackspace()
        // 删空以后又打了字：前面那一串作废
        b.onTextChanged(wasEmpty = true, empty = false, now = 0)
        b.onTextChanged(wasEmpty = false, empty = true, now = 100)
        b.onTextChanged(wasEmpty = true, empty = false, now = 150)
        // 这时点"发送"，程序自己清空输入框（不经 onTextChanged）：马上按删除就该删电脑上的字
        assertTrue(b.onDeleteWhenEmpty(200))

        // 输入法组字时把拼音删光（setComposingText("")）也是"删空"，后面紧跟着的同样吞掉
        b.onTextChanged(wasEmpty = true, empty = false, now = 1000)
        b.onTextChanged(wasEmpty = false, empty = true, now = 1100)
        assertFalse(b.onDeleteWhenEmpty(1150))

        // 空着没变的回调（比如只动了光标）不算删空
        val c = ComposerBackspace()
        c.onTextChanged(wasEmpty = true, empty = true, now = 0)
        assertTrue(c.onDeleteWhenEmpty(10))
    }

    @Test
    fun quietTimeIsLongerThanTheUsualKeyRepeatDelay() {
        // 输入法"按住多久开始连删"常见 300～500 毫秒：时限要比它长
        assertTrue(ComposerBackspace.QUIET_MS > 500)
        // 可以换时限（测试、以后调参用）
        val b = ComposerBackspace(quietMs = 100)
        b.onTextChanged(wasEmpty = false, empty = true, now = 0)
        assertFalse(b.onDeleteWhenEmpty(100))
        assertTrue(b.onDeleteWhenEmpty(201))
        assertEquals(600L, ComposerBackspace.QUIET_MS)
    }
}
