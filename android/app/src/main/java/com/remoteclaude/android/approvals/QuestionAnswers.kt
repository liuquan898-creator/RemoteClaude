package com.remoteclaude.android.approvals

import com.remoteclaude.android.protocol.Approval

/** 与被控端按 UTF-16 计算长度的规则一致，去掉首尾空白后再检查。 */
internal const val MAX_CODEX_TEXT = 2000

/** 自填和原题选项只能启用一个。临时选中选项时保留草稿，重新进入输入框时恢复。 */
internal data class CodexReply(val draft: String = "", val selected: String? = null) : java.io.Serializable {
    val activeText: String get() = if (selected == null) draft else ""
    fun pick(label: String?) = copy(selected = label)
    fun edit(text: String = draft) = CodexReply(draft = text)
}

/** 只有每题均作答才可提交。未明确声明可自填的 Codex 卡片只接受原题选项。 */
internal fun Approval.questionAnswers(
    picked: Map<String, Set<String>>,
    custom: Map<String, String>,
): Map<String, Any>? {
    if (isCodexNotice) return null
    if (isCodexCard && (!complete || questions.isEmpty())) return null
    val out = LinkedHashMap<String, Any>()
    for (q in questions) {
        val sel = picked[q.question].orEmpty()
        val labels = q.options.map { it.label }
        if (isCodexCard) {
            if (q.question.isBlank() || q.question in out || labels.any { it.isBlank() } || labels.distinct().size != labels.size) return null
            if (canWriteCodexAnswer && sel.isEmpty()) {
                val answer = custom[q.question].orEmpty().trim()
                if (answer.isEmpty() || answer.length > MAX_CODEX_TEXT) return null
                out[q.question] = answer
                continue
            }
            if (sel.isEmpty() || !labels.containsAll(sel) || (!q.multiSelect && sel.size != 1)) return null
        }
        val text = if (isCodexCard) "" else custom[q.question].orEmpty().trim()
        when {
            q.multiSelect && (sel.isNotEmpty() || text.isNotEmpty()) ->
                out[q.question] = labels.filter { it in sel } + listOfNotNull(text.takeIf { it.isNotEmpty() })
            !q.multiSelect && text.isNotEmpty() -> out[q.question] = text
            !q.multiSelect && sel.isNotEmpty() -> out[q.question] = sel.first()
            else -> return null
        }
    }
    return out
}
