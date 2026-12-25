package com.remoteclaude.android.managed

import com.remoteclaude.android.protocol.AutoAnswer
import com.remoteclaude.android.protocol.SessionEntry
import java.util.Calendar
import java.util.TimeZone

/**
 * 托管模式（docs/09 第 12 节）在手机上的文字：开关的确认框、回执的提示、审批卡片上到点怎么处理。
 * 和网页（web/sessions.js 的 managedPrompt、web/approvals.js 的 autoText）、鸿蒙（logic/Managed.ts）一样。不依赖 Android
 */
object Managed {
    /** 等电脑回执多久 */
    const val TIMEOUT_MS = 10_000L

    /** 确认框里写什么；[on] 是确认以后要开还是要关 */
    data class Prompt(val title: String, val text: String, val ok: String, val on: Boolean)

    /** 会话现在没托管就问要不要开，托管着就问要不要关。关的是它和它的子会话，不影响父会话 */
    fun prompt(e: SessionEntry): Prompt {
        val name = "「${e.title.ifEmpty { "未命名会话" }}」"
        if (e.managed.isEmpty()) {
            return Prompt(
                title = "让${name}进入托管？",
                text = "它和它的子会话里，等你回答的提问过 10 分钟没人答，就自动选推荐的第一项；没标推荐的，让 Claude 自己判断。" +
                    "启动子会话的请求过 10 分钟没人处理，就自动允许。跑命令、控制电脑、批准计划仍然等你。一直开着，直到你关掉。",
                ok = "开始托管",
                on = true,
            )
        }
        val parent = if (e.managedBy.isNotEmpty()) "「${e.managedBy}」" else "它的父会话"
        return Prompt(
            title = "关掉${name}的托管？",
            text = if (e.managed == "parent") {
                "只关它和它自己的子会话，${parent}照样托管。关掉以后，它的提问会一直等你回答。"
            } else {
                "它的子会话也一起关掉。关掉以后，提问会一直等你回答。"
            },
            ok = "关掉托管",
            on = false,
        )
    }

    /** 回执的提示；[code] 是 null 表示没等到回执 */
    fun resultText(on: Boolean, ok: Boolean, code: String?): String = when {
        ok -> if (on) "已开始托管" else "已关掉托管"
        code == null -> "电脑没有回应，刷新一下看看改成了没有"
        code == "bad-op" -> "电脑上的被控端版本太旧，升级以后才能用托管"
        code == "not-found" -> "电脑上找不到这个会话了，刷新一下"
        else -> "没能改托管（$code）"
    }

    /** 审批卡片上的一行：到几点没人处理会怎样；不会自动处理的返回空串 */
    fun autoText(auto: AutoAnswer?, tz: TimeZone = TimeZone.getDefault()): String {
        if (auto == null) return ""
        val t = Calendar.getInstance(tz).apply { timeInMillis = auto.at }
        val two = { n: Int -> n.toString().padStart(2, '0') }
        return "托管中：到 ${two(t.get(Calendar.HOUR_OF_DAY))}:${two(t.get(Calendar.MINUTE))} 没人处理就${auto.text}"
    }
}
