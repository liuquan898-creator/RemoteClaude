package com.remoteclaude.android.approvals

import com.remoteclaude.android.protocol.Incoming
import com.remoteclaude.android.protocol.Protocol
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** 限时的 Codex 钩子立即通知，普通审批按手机收到的时刻算，满 60 秒还在列表里才发。 */
class ApprovalAlertDelayTest {
    private val none = emptySet<String>()

    @Test
    fun codexHooksPostImmediatelyWithoutChangingOrdinaryDeadlines() {
        val msg = Protocol.parse(
            """{"type":"approvals","host":"pc","list":[
                {"id":"claude","kind":"permission","tool":"Bash"},
                {"id":"card","kind":"ask","provider":"codex","tool":"request_user_input","codexCard":true},
                {"id":"notice","kind":"ask","provider":"codex","tool":"提醒","codexNotice":true},
                {"id":"old","kind":"ask","provider":"codex","tool":"会话提醒"},
                {"id":"allow","kind":"permission","provider":"codex","tool":"Bash"},
                {"id":"ask","kind":"ask","provider":"codex","tool":"request_user_input_async"}
            ]}""",
        ) as Incoming.Approvals
        val ids = msg.list.map { it.id }
        val immediate = msg.list.filter { it.isTimedCodexHook }.mapTo(HashSet()) { it.id }
        val d = ApprovalAlertDelay()
        d.track(listOf("claude"), now = 0L)
        val first = d.decide(ids, none, none, now = 15_000L, immediate = immediate)
        assertEquals(ApprovalAlertDelay.Decision(listOf("allow", "ask"), 45_000L), first)
        val shown = first.post.toSet()
        val next = d.decide(ids, shown, shown, now = 60_000L, immediate = immediate)
        assertEquals(ApprovalAlertDelay.Decision(listOf("claude"), 15_000L), next)
        val last = d.decide(ids, shown + "claude", shown, now = 75_000L, immediate = immediate)
        assertEquals(ApprovalAlertDelay.Decision(listOf("card", "notice", "old"), null), last)
    }

    @Test
    fun timedHooksSeenInForegroundDoNotPostWhenAppGoesToBackground() {
        val d = ApprovalAlertDelay()
        val ids = listOf("hook")
        d.track(ids, now = 0L)
        val decision = d.decide(ids, skip = ids.toSet(), alerted = none, now = 10L, immediate = ids.toSet())
        assertEquals(ApprovalAlertDelay.Decision(emptyList(), null), decision)
    }

    @Test
    fun newApprovalWaitsSixtySecondsThenPosts() {
        val d = ApprovalAlertDelay()
        assertEquals(ApprovalAlertDelay.Decision(emptyList(), 60_000L), d.decide(listOf("a"), none, none, now = 1_000L))
        // 列表又推了一次（别的审批变了），还是从第一次收到算
        assertEquals(ApprovalAlertDelay.Decision(emptyList(), 30_000L), d.decide(listOf("a"), none, none, now = 31_000L))
        assertEquals(ApprovalAlertDelay.Decision(emptyList(), 1L), d.decide(listOf("a"), none, none, now = 60_999L))
        // 正好满 60 秒就发
        assertEquals(ApprovalAlertDelay.Decision(listOf("a"), null), d.decide(listOf("a"), none, none, now = 61_000L))
    }

    @Test
    fun recheckWhenTheNextOneIsDue() {
        val d = ApprovalAlertDelay()
        d.decide(listOf("a"), none, none, now = 0L)
        val r = d.decide(listOf("a", "b"), none, none, now = 20_000L)
        assertEquals(emptyList<String>(), r.post)
        assertEquals(40_000L, r.recheckInMs)
        // a 到点了，b 还要等 20 秒
        assertEquals(ApprovalAlertDelay.Decision(listOf("a"), 20_000L), d.decide(listOf("a", "b"), none, none, now = 60_000L))
        // a 发过了（调用方放进 skip），b 也到点
        assertEquals(ApprovalAlertDelay.Decision(listOf("b"), null), d.decide(listOf("a", "b"), setOf("a"), none, now = 80_000L))
    }

    @Test
    fun skippedOnesAreNotPostedAndDoNotScheduleARecheck() {
        val d = ApprovalAlertDelay()
        // 在界面上看过的、已经发了通知的不用再发，也不用为它们等
        assertEquals(ApprovalAlertDelay.Decision(emptyList(), null), d.decide(listOf("a"), setOf("a"), none, now = 0L))
        assertEquals(ApprovalAlertDelay.Decision(emptyList(), null), d.decide(listOf("a"), setOf("a"), none, now = 90_000L))
    }

    @Test
    fun alreadyAlertedOnesComeBackWithoutWaiting() {
        val d = ApprovalAlertDelay()
        // 断线重连、电脑重新上线后又推来的、以前发过通知的：马上重发（调用方让它不响）
        assertEquals(ApprovalAlertDelay.Decision(listOf("a"), 60_000L), d.decide(listOf("a", "b"), none, setOf("a"), now = 5_000L))
    }

    @Test
    fun approvalsThatLeaveTheListAreForgotten() {
        val d = ApprovalAlertDelay()
        d.decide(listOf("a"), none, none, now = 0L)
        // 在电脑上处理掉了：不在列表里，不发
        assertEquals(ApprovalAlertDelay.Decision(emptyList(), null), d.decide(emptyList(), none, none, now = 30_000L))
        // 同一个 id 又出现（比如电脑重新推），重新计时
        assertEquals(ApprovalAlertDelay.Decision(emptyList(), 60_000L), d.decide(listOf("a"), none, none, now = 70_000L))
    }

    @Test
    fun trackOnlyRecordsTheTime() {
        val d = ApprovalAlertDelay()
        // 在前台时只记时刻（界面上看得到，不发）；之后切到后台，从收到的那一刻算
        d.track(listOf("a"), now = 0L)
        assertEquals(ApprovalAlertDelay.Decision(listOf("a"), null), d.decide(listOf("a"), none, none, now = 60_000L))
        d.track(emptyList(), now = 61_000L)
        assertNull(d.decide(emptyList(), none, none, now = 62_000L).recheckInMs)
    }

    @Test
    fun customDelayAndOrderFollowTheList() {
        val d = ApprovalAlertDelay(delayMs = 10L)
        d.decide(listOf("b", "a"), none, none, now = 0L)
        assertEquals(listOf("b", "a"), d.decide(listOf("b", "a"), none, none, now = 10L).post)
        assertEquals(60_000L, ApprovalAlertDelay.DELAY_MS)
    }
}
