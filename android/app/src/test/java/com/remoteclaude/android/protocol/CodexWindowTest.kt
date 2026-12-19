package com.remoteclaude.android.protocol

import com.remoteclaude.android.CurrentWindow
import com.remoteclaude.android.toItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CodexWindowTest {
    @Test
    fun openWindowsKeepProviderAndOriginalTargetsAcrossThumbnailUpdates() {
        for (phase in listOf(Protocol.THUMBS_PENDING, Protocol.THUMBS_DONE)) {
            val windows = Protocol.parse(
                """{"type":"windows","host":"pc","thumbs":"$phase","list":[
                    {"hwnd":1,"title":"Codex","codex":false,"closable":false},
                    {"hwnd":2,"title":"项目","codex":true,"closable":false,"minimized":true},
                    {"hwnd":3,"title":"Codex · 提问","codex":true,"closable":false},
                    {"hwnd":4,"title":"Codex · 聊天","codex":"true","closable":false}
                ]}""",
            ) as Incoming.Windows
            val pending = windows.thumbs == Protocol.THUMBS_PENDING
            val items = windows.list.map { it.toItem(null, loading = pending) }
            val (codex, claude) = items.partition { it.isCodex }
            assertEquals(listOf(2L, 3L), codex.map { it.hwnd })
            assertEquals(listOf(1L, 4L), claude.map { it.hwnd })
            assertEquals("Codex · 提问", codex.last().title)
            assertTrue(codex.all { it.closable == false })
            assertTrue(codex.first().minimized)
            assertTrue(items.all { it.thumbLoading == pending })
        }
    }

    @Test
    fun legacyOpenWindowsDoNotClassifyClosableClaudeSessionsByTitle() {
        val windows = Protocol.parse(
            """{"type":"windows","host":"pc","list":[
                {"hwnd":5,"title":"Codex","closable":false},
                {"hwnd":6,"title":"Codex · Web","closable":false},
                {"hwnd":7,"title":"Codex","closable":true},
                {"hwnd":8,"title":"Codex · 任务","closable":true},
                {"hwnd":9,"title":"Codex 指南"},
                {"hwnd":10,"title":"Claude · Codex"}
            ]}""",
        ) as Incoming.Windows
        assertEquals(listOf(5L, 6L), windows.list.filter { it.isCodex }.map { it.hwnd })
    }

    @Test
    fun offerAndSelectedUseExplicitCodexFlagBeforeTitle() {
        val offer = Protocol.parse(
            """{"type":"offer","host":"pc","sdp":{"sdp":"v=0"},"hwnd":123,"title":"Work","codex":true}""",
        ) as Incoming.Offer
        assertTrue(CurrentWindow(offer.hwnd, offer.title, offer.screen, offer.codex).isCodex)
        val selected = Protocol.parse(
            """{"type":"selected","host":"pc","hwnd":456,"title":"Codex","codex":false}""",
        ) as Incoming.Selected
        assertFalse(CurrentWindow(selected.hwnd, selected.title, selected.screen, selected.codex).isCodex)
        val invalid = Protocol.parse(
            """{"type":"selected","host":"pc","hwnd":456,"title":"Codex","codex":"true"}""",
        ) as Incoming.Selected
        assertFalse(CurrentWindow(invalid.hwnd, invalid.title, invalid.screen, invalid.codex).isCodex)
    }

    @Test
    fun legacyCodexTitleFallbackOnlyMatchesCodexWindows() {
        val old = Protocol.parse(
            """{"type":"selected","host":"pc","hwnd":456,"title":"Codex · 项目"}""",
        ) as Incoming.Selected
        assertTrue(CurrentWindow(old.hwnd, old.title, old.screen, old.codex).isCodex)
        assertTrue(CurrentWindow(7, "Codex").isCodex)
        assertFalse(CurrentWindow(7, "Codex指南").isCodex)
        assertFalse(CurrentWindow(7, "Claude · Codex").isCodex)
        assertFalse(CurrentWindow(0, "Codex", 1, true).isCodex)
        assertFalse(CurrentWindow(7, "Codex · 项目", 2).isCodex)
    }
}
