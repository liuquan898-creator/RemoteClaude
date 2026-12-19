package com.remoteclaude.android.approvals

import com.remoteclaude.android.protocol.Approval
import com.remoteclaude.android.protocol.Incoming
import com.remoteclaude.android.protocol.Protocol
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CodexCardTest {
    private fun parse(flags: String = """"provider":"codex","codexCard":true"""): Approval {
        val msg = Protocol.parse(
            """{"type":"approvals","host":"pc","list":[{"id":"card","kind":"ask",$flags,
              "questions":[{"question":"请选择","header":"问题","options":[
                {"label":"先测试","description":"不提交"},{"label":"提交"},{"label":"暂缓"}]}]}]}""",
        ) as Incoming.Approvals
        return msg.list.single()
    }

    @Test
    fun onlyExplicitCodexCardsRestrictAnswers() {
        val card = parse()
        assertTrue(card.codexCard)
        assertTrue(card.isCodexCard)
        assertFalse(card.copy(kind = "permission").isCodexCard)
        for (flags in listOf(
            """"provider":"claude","codexCard":true""",
            """"provider":"codex","codexCard":"true"""",
            """"provider":"codex","codexCard":false""",
            """"provider":"codex"""",
            """"codexCard":true""",
        )) {
            val other = parse(flags)
            assertFalse(other.isCodexCard)
            assertEquals(mapOf("请选择" to "补充说明"), other.questionAnswers(emptyMap(), mapOf("请选择" to " 补充说明 ")))
        }
    }

    @Test
    fun noDefaultSelectionAndNoFreeTextForCodexCards() {
        val card = parse()
        val custom = mapOf("请选择" to "自由输入")
        assertNull(card.questionAnswers(emptyMap(), custom))
        assertNull(card.questionAnswers(mapOf("请选择" to setOf("未知")), emptyMap()))
        assertNull(card.questionAnswers(mapOf("请选择" to setOf("先测试", "提交")), emptyMap()))
        val selected = mapOf("请选择" to setOf("暂缓"))
        assertNull(card.copy(complete = false).questionAnswers(selected, emptyMap()))
        val answers = card.questionAnswers(selected, custom)
        assertEquals(mapOf("请选择" to "暂缓"), answers)
        val submitted = Json.parseToJsonElement(Protocol.approvalAnswer("pc", card.id, "r1", "allow", "", answers)).jsonObject
        assertEquals("暂缓", submitted.getValue("answers").jsonObject.getValue("请选择").jsonPrimitive.content)
        val dismissed = Json.parseToJsonElement(Protocol.approvalAnswer("pc", card.id, "r2", "deny", "", null)).jsonObject
        assertEquals("deny", dismissed.getValue("choice").jsonPrimitive.content)
        assertFalse("answers" in dismissed)
    }

    @Test
    fun freeTextRequiresExplicitBooleanAndCompleteSingleChoiceCard() {
        val flags = """"provider":"codex","codexCard":true"""
        val card = parse("""$flags,"codexFreeText":true""")
        val q = card.questions.single()
        assertTrue(card.canWriteCodexAnswer)
        for (other in listOf(
            parse(flags),
            parse("""$flags,"codexFreeText":false"""),
            parse("""$flags,"codexFreeText":"true""""),
            card.copy(complete = false),
            card.copy(questions = emptyList()),
            card.copy(questions = listOf(q, q.copy(question = "另一题"))),
            card.copy(questions = listOf(q.copy(multiSelect = true))),
            card.copy(questions = listOf(q.copy(options = q.options.take(1)))),
        )) {
            assertFalse(other.canWriteCodexAnswer)
            assertNull(other.questionAnswers(emptyMap(), mapOf(q.question to "自由回答")))
        }
        assertFalse(card.copy(provider = "claude").canWriteCodexAnswer)
        assertFalse(card.copy(kind = "permission").canWriteCodexAnswer)
        assertFalse(card.copy(codexCard = false).canWriteCodexAnswer)
    }

    @Test
    fun customChineseMultilineAnswersUseOriginalQuestionAndKeepOptionsCompatible() {
        val card = parse(""""provider":"codex","codexCard":true,"codexFreeText":true""")
        val q = card.questions.single().question
        fun answer(text: String) = card.questionAnswers(emptyMap(), mapOf(q to text))
        assertNull(answer(""))
        assertNull(answer("  \n\t  "))
        val message = "先检查第一项。\n第二项稍后再说。"
        val result = answer("  $message \n")
        assertEquals(mapOf(q to message), result)
        val wire = Json.parseToJsonElement(Protocol.approvalAnswer("pc", card.id, "r1", "allow", "", result)).jsonObject
        assertEquals(message, wire.getValue("answers").jsonObject.getValue(q).jsonPrimitive.content)
        val option = card.questionAnswers(mapOf(q to setOf("先测试")), emptyMap())
        assertEquals(mapOf(q to "先测试"), option)
        assertEquals(option, answer("  先测试  "))
        assertEquals(option, card.questionAnswers(mapOf(q to setOf("先测试")), mapOf(q to "旧草稿")))
        assertNull(card.questionAnswers(mapOf(q to setOf("无效项")), mapOf(q to "草稿")))
    }

    @Test
    fun selectingOptionsHidesDraftWithoutLosingItOrSendingIt() {
        val card = parse(""""provider":"codex","codexCard":true,"codexFreeText":true""")
        val q = card.questions.single().question
        fun answers(reply: CodexReply) =
            card.questionAnswers(mapOf(q to setOfNotNull(reply.selected)), mapOf(q to reply.activeText))
        val initial = CodexReply()
        assertNull(answers(initial))
        val text = "  先检查\n再回复。  "
        val typed = initial.edit(text)
        val option = typed.pick("先测试").pick("暂缓")
        assertEquals("", option.activeText)
        assertEquals(mapOf(q to "暂缓"), answers(option))
        val restored = option.edit()
        assertEquals(text, restored.activeText)
        assertNull(restored.selected)
        assertEquals(mapOf(q to text.trim()), answers(restored))
        val longDraft = restored.edit("字".repeat(MAX_CODEX_TEXT + 1)).pick("先测试")
        assertEquals(mapOf(q to "先测试"), answers(longDraft))
        assertNull(answers(longDraft.edit()))
        assertNull(answers(option.edit("")))
    }

    @Test
    fun freeTextLengthCountsTrimmedUtf16UnitsAndRejectsInsteadOfTruncating() {
        val card = parse(""""provider":"codex","codexCard":true,"codexFreeText":true""")
        val q = card.questions.single().question
        val limit = "中".repeat(1998) + "🌱"
        assertEquals(2000, limit.length)
        assertEquals(mapOf(q to limit), card.questionAnswers(emptyMap(), mapOf(q to " $limit ")))
        assertNull(card.questionAnswers(emptyMap(), mapOf(q to limit + "尾")))
    }

    @Test
    fun requireAllQuestionsAndKeepOriginalOptionOrder() {
        val single = parse()
        val question = single.questions.single()
        val multi = question.copy(question = "多选", multiSelect = true)
        val card = single.copy(questions = listOf(question, multi))
        val picked = mapOf("请选择" to setOf("先测试"), "多选" to setOf("暂缓", "先测试"))
        assertNull(card.questionAnswers(picked - "多选", emptyMap()))
        assertNull(card.copy(questions = listOf(question, question)).questionAnswers(picked, emptyMap()))
        assertEquals(
            mapOf("请选择" to "先测试", "多选" to listOf("先测试", "暂缓")),
            card.questionAnswers(picked, mapOf("多选" to "其他")),
        )
        assertEquals(
            listOf("先测试", "暂缓", "其他"),
            card.copy(codexCard = false).questionAnswers(picked, mapOf("多选" to "其他"))?.get("多选"),
        )
    }
}
