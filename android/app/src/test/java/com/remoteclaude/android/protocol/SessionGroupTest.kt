package com.remoteclaude.android.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionGroupTest {
    @Test
    fun groupByKeyAndKeepOriginalSessionTargets() {
        val codex = SessionGroup("codex:project:abc", "Codex · Demo", "", "codex:project:abc", emptyList())
        val claude = SessionGroup("dir:demo", "Codex · Demo", "", null, emptyList())
        assertTrue(codex.isCodex)
        assertFalse(claude.isCodex)
        assertEquals("Demo", codex.projectName)
        assertEquals("Codex · Demo", claude.projectName)
        assertEquals("codex:project:abc", codex.env)
        assertEquals("新聊天", codex.copy(key = "codex:new", name = "Codex · 新聊天").projectName)
        assertEquals("Demo", codex.copy(name = "Demo").projectName)
    }
}
