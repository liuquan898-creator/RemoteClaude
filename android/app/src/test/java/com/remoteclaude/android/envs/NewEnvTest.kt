package com.remoteclaude.android.envs

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NewEnvTest {
    private fun obj(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    @Test
    fun parsesTopLevelPlaces() {
        val l = NewEnv.parseListing(
            obj(
                """{"type":"host-cmd-result","ok":true,"path":"","parent":null,"dirs":[],"places":[
                {"label":"F:\\SVNProjects","path":"F:\\SVNProjects","kind":"recent"},
                {"label":"用户目录","path":"C:\\Users\\me","kind":"home"},
                {"label":"C:","path":"C:\\","kind":"drive"},
                {"label":"缺路径"},
                {"path":"D:\\","kind":"drive"}]}""",
            ),
        )!!
        assertTrue(l.isTop)
        assertNull(l.parent)
        assertEquals(
            listOf(
                DirPlace("F:\\SVNProjects", "F:\\SVNProjects", "recent"),
                DirPlace("用户目录", "C:\\Users\\me", "home"),
                DirPlace("C:", "C:\\", "drive"),
                DirPlace("D:\\", "D:\\", "drive"),
            ),
            l.places,
        )
    }

    @Test
    fun parsesFolderListing() {
        val l = NewEnv.parseListing(
            obj("""{"ok":true,"path":"F:\\SVNProjects","parent":"F:\\","dirs":["GolfDuel","RemoteClaude",3],"more":true,"trusted":true,"envs":["RC"]}"""),
        )!!
        assertFalse(l.isTop)
        assertEquals("F:\\", l.parent)
        assertEquals(listOf("GolfDuel", "RemoteClaude"), l.dirs)
        assertTrue(l.more)
        assertTrue(l.trusted)
        assertEquals(listOf("RC"), l.envs)
        // 盘符根目录：上一级是最上一层（空串）
        assertEquals("", NewEnv.parseListing(obj("""{"path":"F:\\","parent":""}"""))!!.parent)
        // 没写 parent 也当成上一级是最上一层，免得退不回去
        assertEquals("", NewEnv.parseListing(obj("""{"path":"F:\\x"}"""))!!.parent)
        assertNull(NewEnv.parseListing(obj("""{"ok":true}""")))
    }

    @Test
    fun parsesNewEnvResult() {
        assertEquals(
            NewEnvResult(hwnd = 42, title = "新会话", env = "新项目", envOk = true, trustPending = false),
            NewEnv.parseResult(obj("""{"ok":true,"hwnd":42,"title":"新会话","env":"新项目","envOk":true,"trustPending":false}""")),
        )
        val pending = NewEnv.parseResult(obj("""{"hwnd":7,"env":"x","envOk":false,"trustPending":true}"""))!!
        assertEquals("环境「x」已建好，请在画面里点“信任工作区”", NewEnv.doneText(pending))
        assertEquals(
            "没能自动建好环境，请在画面里接着弄（环境菜单 > 新建环境）",
            NewEnv.doneText(pending.copy(trustPending = false)),
        )
        assertNull(NewEnv.doneText(pending.copy(envOk = true, trustPending = false)))
        assertNull(NewEnv.parseResult(obj("""{"ok":true,"title":"没有句柄"}""")))
    }

    @Test
    fun pathHelpers() {
        assertEquals("F:\\SVNProjects", NewEnv.join("F:\\", "SVNProjects"))
        assertEquals("F:\\SVNProjects\\RC", NewEnv.join("F:\\SVNProjects", "RC"))
        assertEquals("RC", NewEnv.leafName("F:\\SVNProjects\\RC"))
        assertEquals("F", NewEnv.leafName("F:\\"))
        assertFalse(NewEnv.canUse(""))
        assertFalse(NewEnv.canUse("F:\\"))
        assertTrue(NewEnv.canUse("F:\\a"))
    }

    @Test
    fun folderNamesFollowWindowsRules() {
        assertNull(NewEnv.folderNameError("新项目"))
        assertNull(NewEnv.folderNameError("  GolfDuel-2 "))
        assertNotNull(NewEnv.folderNameError(""))
        assertNotNull(NewEnv.folderNameError("   "))
        for (bad in listOf("a/b", "a\\b", "a:b", "a*", "a?", "a\"", "a<b", "a|b", "x.", " x. ", ".", "..", "CON", "nul.txt", "lpt1", "x".repeat(101))) {
            assertNotNull(bad, NewEnv.folderNameError(bad))
        }
    }

    @Test
    fun envNamesMustBeNewAndShort() {
        assertNull(NewEnv.envNameError("新项目", listOf("RemoteClaude")))
        assertEquals("已经有叫「remoteclaude」的环境了，换个名字", NewEnv.envNameError(" remoteclaude ", listOf("RemoteClaude")))
        assertNotNull(NewEnv.envNameError(""))
        assertNotNull(NewEnv.envNameError("x".repeat(61)))
        assertNotNull(NewEnv.envNameError("a\tb"))
    }

    @Test
    fun errorTexts() {
        assertTrue(NewEnv.listErrorText("bad-op").contains(NewEnv.MIN_HOST_VERSION))
        assertEquals("电脑没有回应", NewEnv.listErrorText(null))
        assertEquals("已经有同名的文件夹了", NewEnv.mkdirErrorText("exists"))
        assertEquals("Claude 里已经有同名的环境了，换个名字", NewEnv.createErrorText("name-taken"))
        assertEquals("没能新建环境（weird）", NewEnv.createErrorText("weird"))
    }
}
