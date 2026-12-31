package com.remoteclaude.android.protocol

import com.remoteclaude.android.CurrentWindow
import com.remoteclaude.android.toItem
import com.remoteclaude.android.windows.WindowClose
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CodexWindowTest {
    @Test
    fun verifiedPopoutFollowsOnlyItsSourceAndPreservesTheReconnectBinding() {
        val id = "codex:01949b23-8fff-7f6b-96af-360f22e9cd44"
        val selected = Protocol.parse(
            """{"type":"selected","host":"pc","hwnd":7,"previousHwnd":5,"codex":true,"codexSession":"$id"}""",
        ) as Incoming.Selected
        assertTrue(selected.followsCodex(5, 5, null))
        assertTrue(selected.followsCodex(5, 5, id))
        assertFalse(selected.followsCodex(5, 6, null))
        assertFalse(selected.followsCodex(6, 5, null))
        assertFalse(selected.followsCodex(5, 5, "codex:other"))
        assertFalse(selected.copy(previousHwnd = null).followsCodex(5, 5, id))
        assertFalse(selected.copy(codex = false).followsCodex(5, 5, null))
        assertFalse(selected.copy(screen = 1).followsCodex(5, 5, null))
        assertFalse(selected.copy(hwnd = 5).followsCodex(5, 5, null))
        val invalid = Protocol.parse(
            """{"type":"selected","host":"pc","hwnd":7,"previousHwnd":5,"codex":true,"codexSession":"codex:new"}""",
        ) as Incoming.Selected
        assertFalse(invalid.followsCodex(5, 5, null))
        val reconnect = Protocol.select("pc", selected.hwnd, codexSession = selected.codexSession)
        val fields = Json.parseToJsonElement(reconnect).jsonObject
        assertEquals("7", fields.getValue("hwnd").jsonPrimitive.content)
        assertEquals(id, fields.getValue("codexSession").jsonPrimitive.content)
    }

    @Test
    fun codexSessionOnlyTravelsWithTheVerifiedWindow() {
        val id = "codex:01949b23-8fff-7f6b-96af-360f22e9cd44"
        fun opened(extra: String) = Protocol.parse(
            """{"type":"session-opened","host":"pc","req":"r","hwnd":5$extra}""",
        ) as Incoming.SessionOpened
        val session = opened(""","codexSession":"$id"""").codexSession
        assertEquals(id, session)
        fun select(binding: String?, screen: Int = 0, manual: Boolean = false) =
            Json.parseToJsonElement(Protocol.select("pc", 5, unlock = manual, screen = screen, codexSession = binding)).jsonObject
        assertEquals(id, select(session).getValue("codexSession").jsonPrimitive.content)
        assertFalse("codexSession" in select(session, screen = 1))
        assertFalse("codexSession" in select(session, manual = true))
        assertFalse("codexSession" in select(opened("").codexSession))
        assertFalse("codexSession" in select(opened(""","codexSession":true""").codexSession))
        assertEquals("codex-changed", Protocol.parseInputError("""{"t":"err","code":"codex-changed"}"""))
    }

    @Test
    fun codexPopoutKeepsFullTitleForClose() {
        val windows = Protocol.parse(
            """{"type":"windows","host":"pc","list":[
                {"hwnd":7,"title":"Codex · 项目","codex":true,"closable":true},
                {"hwnd":8,"title":"Codex","codex":true,"closable":false}
            ]}""",
        ) as Incoming.Windows
        val items = windows.list.map { it.toItem(null) }
        assertTrue(items.all { it.isCodex })
        val popout = items.single { WindowClose.showButton(it.isCodex, it.closable) }
        val sent = Json.parseToJsonElement(Protocol.closeWindow("pc", popout.hwnd, popout.title, "c1")).jsonObject
        assertEquals("7", sent.getValue("hwnd").jsonPrimitive.content)
        assertEquals("Codex · 项目", sent.getValue("title").jsonPrimitive.content)
    }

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
