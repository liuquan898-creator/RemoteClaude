package com.remoteclaude.android.ui

import com.remoteclaude.android.AppState
import com.remoteclaude.android.ListTab
import com.remoteclaude.android.MainTab
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 会话列表页的两行页签：上面 Claude Code / Codex / 电脑桌面，下面 已打开 / 全部会话 */
class ListTabsTest {
    @Test
    fun startsAtClaudeOpen() {
        val s = AppState()
        assertEquals(MainTab.Claude, s.mainTab)
        assertEquals(ListTab.Open, s.listTab)
        // 还没定看哪个应用：等第一份窗口列表来了再定
        assertNull(s.codexTab)
    }

    @Test
    fun choosingAnAppIsRemembered() {
        assertEquals(MainTab.Codex, AppState().withMainTab(MainTab.Codex).mainTab)
        // 点了 Claude Code 也算选过，后来的窗口列表不再改它
        assertEquals(false, AppState().withMainTab(MainTab.Claude).codexTab)
    }

    @Test
    fun desktopKeepsAppAndListTab() {
        val s = AppState(listTab = ListTab.All).withMainTab(MainTab.Codex).withMainTab(MainTab.Desktop)
        assertEquals(MainTab.Desktop, s.mainTab)
        assertEquals(true, s.codexTab)
        assertEquals(ListTab.All, s.listTab)
        assertEquals(ListTab.All, s.withMainTab(MainTab.Claude).listTab)
        // 看着桌面时还没选过应用，也不替用户选
        assertNull(AppState().withMainTab(MainTab.Desktop).codexTab)
    }

    @Test
    fun tabsThatWantCatalog() {
        // "已打开"第二行要会话列表，"全部会话"本来就要，"电脑桌面"不要
        assertTrue(MainTab.Claude.wantsCatalog)
        assertTrue(MainTab.Codex.wantsCatalog)
        assertFalse(MainTab.Desktop.wantsCatalog)
    }
}
