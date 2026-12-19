package com.remoteclaude.android.ui

import com.remoteclaude.android.ListTab
import com.remoteclaude.android.protocol.SessionEntry
import com.remoteclaude.android.protocol.SessionGroup
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.TimeZone

class OpenWindowTextTest {
    private val tz = TimeZone.getTimeZone("Asia/Shanghai")
    private val now = 1_800_000_000_000L

    private fun group(name: String, vararg s: SessionEntry) = SessionGroup("env:$name", name, "D:\\$name", name, s.toList())

    @Test
    fun matchesUniqueTitle() {
        val index = OpenWindowText.index(listOf(group("RemoteClaude", SessionEntry("a", "修登录", now - 5 * 60_000, true))))
        val m = OpenWindowText.match("修登录", true, index)
        assertEquals(OpenWindowText.Match("RemoteClaude", now - 5 * 60_000), m)
        assertEquals("RemoteClaude · 5 分钟前", OpenWindowText.subtitle(false, m, now, tz))
        // 旧版被控端没有 closable，照样能对
        assertEquals(m, OpenWindowText.match("修登录", null, index))
        // 会话列表里没标"已打开"，但名字唯一，也认（被控端也是按标题认的）
        val idx2 = OpenWindowText.index(listOf(group("Web", SessionEntry("b", "写文档", now, false))))
        assertEquals("Web", OpenWindowText.match("写文档", true, idx2)?.env)
    }

    @Test
    fun claudeWindowSubtitleIgnoresCodexHistory() {
        val claude = group("Claude 项目", SessionEntry("a", "同名", now, false))
        val codex = group(
            "Codex 项目",
            SessionEntry("codex:b", "同名", now, false),
            SessionEntry("codex:c", "仅在 Codex", now, true),
        ).copy(key = "codex:project:work")
        val index = OpenWindowText.index(listOf(claude, codex))
        assertEquals("Claude 项目", index["同名"]?.env)
        assertNull(index["仅在 Codex"])
    }

    @Test
    fun duplicateTitlesPreferOpenOtherwiseNoMatch() {
        val index = OpenWindowText.index(
            listOf(
                group("A", SessionEntry("1", "同名", now - 3_600_000, false), SessionEntry("2", "两个都开着", now, true)),
                group("B", SessionEntry("3", "同名", now - 60_000, true), SessionEntry("4", "两个都开着", now, true)),
                group("C", SessionEntry("5", "都没开", now, false), SessionEntry("6", "都没开", now, false)),
            ),
        )
        assertEquals("B", OpenWindowText.match("同名", true, index)?.env)
        assertNull(OpenWindowText.match("两个都开着", true, index))
        assertNull(OpenWindowText.match("都没开", true, index))
    }

    @Test
    fun noMatchCases() {
        val index = OpenWindowText.index(listOf(group("A", SessionEntry("1", "Claude", now, false), SessionEntry("2", "", now, true))))
        // 主窗口（不能关）不对会话
        assertNull(OpenWindowText.match("Claude", false, index))
        assertNull(OpenWindowText.match("", true, index))
        assertNull(OpenWindowText.match("别的标题", true, index))
        // 会话列表还没加载
        assertTrue(OpenWindowText.index(emptyList()).isEmpty())
        assertNull(OpenWindowText.match("Claude", true, OpenWindowText.index(emptyList())))
    }

    @Test
    fun tabsThatWantCatalog() {
        // "已打开"第二行要会话列表，"全部会话"本来就要，"电脑桌面"不要
        assertTrue(ListTab.Open.wantsCatalog)
        assertTrue(ListTab.All.wantsCatalog)
        assertFalse(ListTab.Desktop.wantsCatalog)
    }

    @Test
    fun subtitleTexts() {
        val m = OpenWindowText.Match("RemoteClaude", now - 2 * 60_000)
        assertEquals("", OpenWindowText.subtitle(false, null, now, tz))
        assertEquals("已最小化", OpenWindowText.subtitle(true, null, now, tz))
        assertEquals("RemoteClaude · 2 分钟前 · 已最小化", OpenWindowText.subtitle(true, m, now, tz))
        // 没有时间的会话只写环境名
        assertEquals("RemoteClaude", OpenWindowText.subtitle(false, m.copy(at = 0L), now, tz))
    }
}
