package com.remoteclaude.android.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

/** 群组管理（协议文档 1.8）：拼浏览器地址、出错提示 */
class AgentGroupLinkTest {
    private val ticket = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde" // 43 个字符，同服务器发的

    @Test
    fun buildsBrowserUrlWithTicketAfterHash() {
        assertEquals("https://ag.example.com/#sso=$ticket", AgentGroupLink.browserUrl("https://ag.example.com", ticket, false))
        assertEquals("https://ag.example.com/#sso=$ticket", AgentGroupLink.browserUrl(" https://ag.example.com// ", ticket, false))
        assertEquals("https://ag.example.com:8443/console/#sso=$ticket", AgentGroupLink.browserUrl("https://ag.example.com:8443/console/", ticket, false))
        assertEquals("HTTPS://ag.example.com/#sso=$ticket", AgentGroupLink.browserUrl("HTTPS://ag.example.com", ticket, false))
    }

    @Test
    fun cleartextOnlyWhenAllowed() {
        assertNull(AgentGroupLink.browserUrl("http://192.168.1.5:5173", ticket, false))
        assertEquals("http://192.168.1.5:5173/#sso=$ticket", AgentGroupLink.browserUrl("http://192.168.1.5:5173", ticket, true))
    }

    @Test
    fun rejectsBadUrls() {
        for (url in listOf(
            "", "ag.example.com", "https://", "https:///path", "ftp://ag.example.com", "javascript:alert(1)",
            "https://ag.example.com/?a=1", "https://ag.example.com/#x", "https://user@ag.example.com", "https://ag.example .com",
        )) {
            assertNull(url, AgentGroupLink.browserUrl(url, ticket, true))
        }
    }

    @Test
    fun rejectsBadTickets() {
        for (t in listOf("", "short", "x".repeat(19), "x".repeat(201), "$ticket#", "$ticket&a=1", "票据".repeat(20), "a b".repeat(10))) {
            assertNull(t, AgentGroupLink.browserUrl("https://ag.example.com", t, false))
        }
        assertEquals("https://ag.example.com/#sso=${"x".repeat(20)}", AgentGroupLink.browserUrl("https://ag.example.com", "x".repeat(20), false))
    }

    @Test
    fun errorTexts() {
        assertEquals("服务器没有开通群组管理", AgentGroupLink.errorText("not-found", "接口不存在"))
        assertEquals("服务器没有开通群组管理", AgentGroupLink.errorText("http-404", "请求失败（HTTP 404）"))
        assertEquals("登录已过期，请退出登录后重新登录", AgentGroupLink.errorText("unauthorized", "登录已过期，请重新登录"))
        assertEquals("没能打开群组管理：连不上服务器，请检查网络", AgentGroupLink.errorText("network", "连不上服务器，请检查地址和网络"))
        assertEquals("没能打开群组管理：操作太频繁，请 30 秒后再试", AgentGroupLink.errorText("too-many", "操作太频繁，请 30 秒后再试"))
    }

    @Test
    fun ticketIsNotInToString() {
        val t = AgentGroupTicket(ticket, "https://ag.example.com")
        assertFalse(t.toString().contains(ticket))
    }
}
