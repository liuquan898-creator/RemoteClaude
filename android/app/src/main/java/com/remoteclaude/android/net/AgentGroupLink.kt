package com.remoteclaude.android.net

/**
 * 群组管理（AgentGroup）的一次性票据（协议文档 1.8）：服务器返回的控制台地址和票据。
 * 票据 60 秒内有效、只能用一次，只在内存里经手一下，不写日志、不存盘。
 */
class AgentGroupTicket(val ticket: String, val url: String) {
    /** 不把票据带进日志和异常信息 */
    override fun toString(): String = "AgentGroupTicket(url=$url)"
}

/** 会话列表页"更多"菜单里的"群组管理"：拼出要在浏览器里打开的地址，把出错原因换成一句提示 */
object AgentGroupLink {
    /** 和 Hub 的校验一样：20 到 200 个字符，只有字母、数字、`_`、`-` */
    private val TICKET = Regex("^[A-Za-z0-9_-]{20,200}$")

    /**
     * 要在浏览器里打开的地址：`<url>/#sso=<票据>`。票据放在 `#` 后面，浏览器不会把它发给服务器。
     * 地址只认 https（[allowCleartext] 时也认 http，调试版连本机测试用），不能带 `?`、`#`、用户名；
     * 地址或票据不对时返回 null
     */
    fun browserUrl(url: String, ticket: String, allowCleartext: Boolean): String? {
        if (!TICKET.matches(ticket)) return null
        val base = url.trim().trimEnd('/')
        val scheme = base.substringBefore("://", "").lowercase()
        if (scheme != "https" && !(allowCleartext && scheme == "http")) return null
        val rest = base.substringAfter("://")
        val authority = rest.substringBefore('/')
        if (authority.isEmpty() || '@' in authority) return null
        if (base.any { it == '?' || it == '#' || it.isWhitespace() }) return null
        return "$base/#sso=$ticket"
    }

    /** 换票据失败时给用户看的一句话；[code]、[message] 来自 [ApiResult.Err] */
    fun errorText(code: String, message: String): String = when (code) {
        "network" -> "没能打开群组管理：连不上服务器，请检查网络"
        "unauthorized" -> "登录已过期，请退出登录后重新登录"
        // 服务器没开通时这个接口不存在（旧版服务器也一样）
        "not-found", "http-404" -> "服务器没有开通群组管理"
        else -> "没能打开群组管理：$message"
    }

    const val BAD_REPLY_TEXT = "没能打开群组管理：服务器返回的地址不对"
    const val NO_BROWSER_TEXT = "手机上没有能打开网页的应用（浏览器）"
}
