package com.remoteclaude.android.managed

import com.remoteclaude.android.protocol.AutoAnswer
import com.remoteclaude.android.protocol.SessionEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.TimeZone

/** 托管模式的文字（docs/09 第 12 节），和鸿蒙的 harmony-native/test/Managed.test.ts 对应 */
class ManagedTest {
    private fun entry(title: String = "甲", managed: String = "", managedBy: String = "") =
        SessionEntry("local_1", title, 0L, false, managed, managedBy)

    @Test
    fun promptToStartSaysWhatIsAutomatic() {
        val p = Managed.prompt(entry())
        assertTrue(p.on)
        assertEquals("让「甲」进入托管？", p.title)
        assertEquals("开始托管", p.ok)
        assertTrue(p.text, Regex("10 分钟.*推荐的第一项.*自己判断.*启动子会话的请求过 10 分钟.*跑命令、控制电脑、批准计划仍然等你").containsMatchIn(p.text))
        assertEquals("让「未命名会话」进入托管？", Managed.prompt(entry(title = "")).title)
    }

    @Test
    fun promptToStopSaysWhoIsAffected() {
        val self = Managed.prompt(entry(managed = "self"))
        assertFalse(self.on)
        assertEquals("关掉「甲」的托管？", self.title)
        assertEquals("关掉托管", self.ok)
        assertTrue(self.text, "子会话也一起关掉" in self.text)
        val child = Managed.prompt(entry(managed = "parent", managedBy = "乙"))
        assertFalse(child.on)
        assertTrue(child.text, "只关它和它自己的子会话，「乙」照样托管" in child.text)
        val unknown = Managed.prompt(entry(managed = "parent"))
        assertTrue(unknown.text, "只关它和它自己的子会话，它的父会话照样托管" in unknown.text)
    }

    @Test
    fun resultTexts() {
        assertEquals("已开始托管", Managed.resultText(true, ok = true, code = ""))
        assertEquals("已关掉托管", Managed.resultText(false, ok = true, code = ""))
        assertTrue("版本太旧" in Managed.resultText(true, ok = false, code = "bad-op"))
        assertTrue("找不到这个会话" in Managed.resultText(true, ok = false, code = "not-found"))
        assertTrue("没有回应" in Managed.resultText(true, ok = false, code = null))
        assertEquals("没能改托管（failed）", Managed.resultText(true, ok = false, code = "failed"))
    }

    @Test
    fun cardLineShowsLocalTimeInTwoDigits() {
        val tz = TimeZone.getTimeZone("Asia/Shanghai")
        // 2026-12-24 09:05（北京时间）
        assertEquals("托管中：到 09:05 没人处理就自动选「甲（推荐）」", Managed.autoText(AutoAnswer(1_798_074_300_000L, "自动选「甲（推荐）」"), tz))
        assertEquals("", Managed.autoText(null, tz))
    }
}
