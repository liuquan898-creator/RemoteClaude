package com.remoteclaude.android.windows

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SelectionWaitTest {
    @Test
    fun lateListsCannotOverrideOpeningOrTheFirstSelection() {
        val wait = SelectionWait()
        assertTrue(wait.blocksAuto(95_000, opening = true))
        wait.sent(96_000, autoWindow = false)
        assertTrue(wait.blocksAuto(96_001, opening = false))
        assertTrue(wait.blocksAuto(116_000, opening = false))
        assertFalse(wait.autoWindowPending(116_000))
        assertFalse(wait.blocksAuto(126_000, opening = false))
    }

    @Test
    fun manualSelectionSupersedesAnAutomaticOneWithoutInheritingItsErrorHandling() {
        val wait = SelectionWait()
        wait.sent(1_000, autoWindow = true)
        assertTrue(wait.autoWindowPending(1_500))
        wait.sent(2_000, autoWindow = false)
        assertFalse(wait.autoWindowPending(2_100))
        assertTrue(wait.blocksAuto(2_100, opening = false))
    }

    @Test
    fun failedOrDisconnectedRequestsCanImmediatelyRestoreTheLastWindow() {
        for (automatic in listOf(true, false)) {
            val wait = SelectionWait()
            wait.sent(1_000, automatic)
            wait.clear()
            assertFalse(wait.blocksAuto(1_100, opening = false))
            assertFalse(wait.autoWindowPending(1_100))
            wait.sent(1_200, autoWindow = true)
            assertTrue(wait.autoWindowPending(1_201))
            assertFalse(wait.blocksAuto(16_200, opening = false))
        }
    }
}
