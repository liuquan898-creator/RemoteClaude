package com.remoteclaude.android.ui

import com.remoteclaude.android.protocol.SessionGroup
import java.util.TimeZone

/**
 * "已打开"页签里一行窗口标题下面那行小字。不依赖 Android，可以做 JVM 单元测试。
 *
 * 窗口和"全部会话"里的会话怎么对上：手上只有窗口标题，没有会话编号。被控端认"会话开着的窗口"时，
 * 除了 Claude 自己的窗口记录，也按标题认（host/sessions/index.js 里找已开窗口那段），这里照这个办法：
 * 标题和窗口一模一样、且只有一个会话叫这个名字才算对上；同名的有好几个时只看标着"已打开"的，
 * 还是不止一个就不认，宁可不显示也不显示错。
 */
object OpenWindowText {
    /** 对上的会话：所在环境（分组）的名字和最后活动时间 */
    data class Match(val env: String, val at: Long)

    /** 标题 → 对上的会话。只收能唯一认定的标题；[catalog] 是手上的会话列表，没加载成就传空的 */
    fun index(catalog: List<SessionGroup>): Map<String, Match> {
        val byTitle = HashMap<String, MutableList<Pair<Match, Boolean>>>()
        for (g in catalog) {
            // Codex 主窗口复用同一个句柄，不能用其中某一条历史聊天的标题给 Claude 窗口补环境名。
            if (g.isCodex) continue
            for (s in g.sessions) {
                if (s.title.isBlank()) continue
                byTitle.getOrPut(s.title) { mutableListOf() }.add(Match(g.name, s.at) to s.open)
            }
        }
        val out = HashMap<String, Match>()
        for ((title, list) in byTitle) {
            val pick = list.singleOrNull() ?: list.filter { it.second }.singleOrNull()
            if (pick != null) out[title] = pick.first
        }
        return out
    }

    /**
     * 窗口 [title] 对上的会话。[closable] 为 false 的是 Claude 主窗口，不是哪个会话的窗口，不认
     */
    fun match(title: String, closable: Boolean?, index: Map<String, Match>): Match? =
        if (closable == false || title.isBlank()) null else index[title]

    /**
     * 第二行的文字：对上了会话就是"环境名 · 5 分钟前"，窗口最小化了再加"已最小化"；
     * 什么都没有时返回空串（那一行不显示）
     */
    fun subtitle(minimized: Boolean, match: Match?, now: Long, tz: TimeZone = TimeZone.getDefault()): String {
        val parts = ArrayList<String>(3)
        if (match != null) {
            if (match.env.isNotBlank()) parts.add(match.env)
            val ago = TimeText.ago(match.at, now, tz)
            if (ago.isNotEmpty()) parts.add(ago)
        }
        if (minimized) parts.add("已最小化")
        return parts.joinToString(" · ")
    }
}
