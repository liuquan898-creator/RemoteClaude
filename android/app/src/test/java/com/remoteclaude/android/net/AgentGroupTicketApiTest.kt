package com.remoteclaude.android.net

import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import kotlin.concurrent.thread

/** 换群组管理的票据（协议文档 1.8）：用一个本机 HTTP 服务器看 App 发出去的请求、处理各种回应 */
class AgentGroupTicketApiTest {
    private val api = AuthApi()
    private val servers = mutableListOf<OneShotServer>()

    @After
    fun cleanup() = servers.forEach { it.close() }

    private fun server(status: Int, body: String) = OneShotServer(status, body).also { servers += it }

    @Test
    fun sendsTokenAndAudienceAndParsesTicket() = runBlocking {
        val s = server(200, """{"ticket":"T0123456789abcdefghijKLMNOPQRSTUVWXYZ_-xyz","url":"https://ag.example.com","expiresIn":60}""")
        val r = api.agentGroupTicket(s.base, "login-token-123")
        assertTrue(r.toString(), r is ApiResult.Ok)
        val t = (r as ApiResult.Ok).value
        assertEquals("T0123456789abcdefghijKLMNOPQRSTUVWXYZ_-xyz", t.ticket)
        assertEquals("https://ag.example.com", t.url)

        val req = s.requests.single()
        assertEquals("POST /api/auth/ticket HTTP/1.1", req.line)
        assertEquals("Bearer login-token-123", req.headers["authorization"])
        assertEquals("""{"audience":"agentgroup"}""", req.body)
    }

    @Test
    fun missingFieldsBecomeEmptyAndAreRejectedLater() = runBlocking {
        val s = server(200, """{"ok":true}""")
        val t = (api.agentGroupTicket(s.base, "tok") as ApiResult.Ok).value
        assertEquals("", t.ticket)
        assertEquals(null, AgentGroupLink.browserUrl(t.url, t.ticket, true))
    }

    @Test
    fun errors() = runBlocking {
        val notOpened = api.agentGroupTicket(server(404, """{"error":"not-found","message":"接口不存在"}""").base, "tok")
        assertEquals("not-found", (notOpened as ApiResult.Err).code)

        val expired = api.agentGroupTicket(server(401, """{"error":"unauthorized","message":"登录已过期，请重新登录"}""").base, "tok")
        assertEquals("unauthorized", (expired as ApiResult.Err).code)

        val limited = api.agentGroupTicket(server(429, """{"error":"too-many","message":"操作太频繁，请 12 秒后再试","retryAfter":12}""").base, "tok")
        limited as ApiResult.Err
        assertEquals("too-many", limited.code)
        assertEquals(12, limited.retryAfter)

        // 回应不是 JSON（比如反向代理的错误页）
        val proxy = api.agentGroupTicket(server(502, "<html>Bad Gateway</html>").base, "tok")
        assertEquals("http-502", (proxy as ApiResult.Err).code)

        // 连不上：端口上没有服务
        val port = ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { it.localPort }
        val offline = api.agentGroupTicket("http://127.0.0.1:$port", "tok")
        assertEquals("network", (offline as ApiResult.Err).code)
    }
}

/** 收到一个请求就按给定的状态和内容回，记下请求行、请求头和请求体 */
private class OneShotServer(private val status: Int, private val body: String) : AutoCloseable {
    data class Request(val line: String, val headers: Map<String, String>, val body: String)

    private val socket = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
    val requests: MutableList<Request> = Collections.synchronizedList(mutableListOf())
    val base get() = "http://127.0.0.1:${socket.localPort}"

    init {
        thread(isDaemon = true) {
            while (!socket.isClosed) {
                val s = try {
                    socket.accept()
                } catch (e: IOException) {
                    break
                }
                try {
                    handle(s)
                } catch (_: IOException) {
                }
            }
        }
    }

    private fun readLine(input: InputStream): String? {
        val buf = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b < 0) return if (buf.size() == 0) null else buf.toString(Charsets.UTF_8.name())
            if (b == '\n'.code) return buf.toString(Charsets.UTF_8.name()).trimEnd('\r')
            buf.write(b)
        }
    }

    private fun handle(s: Socket) = s.use {
        val input = s.getInputStream()
        val line = readLine(input) ?: return
        val headers = HashMap<String, String>()
        while (true) {
            val h = readLine(input) ?: return
            if (h.isEmpty()) break
            headers[h.substringBefore(':').trim().lowercase()] = h.substringAfter(':').trim()
        }
        val length = headers["content-length"]?.toIntOrNull() ?: 0
        val bytes = ByteArray(length)
        var got = 0
        while (got < length) {
            val n = input.read(bytes, got, length - got)
            if (n < 0) break
            got += n
        }
        requests += Request(line, headers, String(bytes, 0, got, Charsets.UTF_8))
        val payload = body.toByteArray(Charsets.UTF_8)
        val out = s.getOutputStream()
        out.write("HTTP/1.1 $status X\r\nContent-Type: application/json\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray())
        out.write(payload)
        out.flush()
    }

    override fun close() = socket.close()
}
