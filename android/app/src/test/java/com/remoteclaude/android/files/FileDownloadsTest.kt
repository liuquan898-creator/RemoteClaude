package com.remoteclaude.android.files

import com.remoteclaude.android.envs.DirPlace
import com.remoteclaude.android.protocol.DownloadEvent
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream
import java.security.MessageDigest

class FileDownloadsTest {
    private fun obj(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject

    @Test
    fun parsesListingWithFiles() {
        val l = FileDownloads.parseListing(
            obj(
                """{"ok":true,"path":"C:\\Users\\me","parent":"C:\\Users","dirs":["Desktop","Documents"],"more":false,
                   "files":[{"name":"b 报告.pdf","size":2048,"mtime":1700000000000},{"name":"","size":1},{"name":"x.txt"},"坏的"],
                   "moreFiles":true,"trusted":false,"envs":[]}""",
            ),
        )!!
        assertEquals("C:\\Users\\me", l.path)
        assertEquals("C:\\Users", l.parent)
        assertEquals(listOf("Desktop", "Documents"), l.dirs)
        assertEquals(listOf(RemoteFile("b 报告.pdf", 2048, 1700000000000), RemoteFile("x.txt", 0, 0)), l.files)
        assertTrue(l.moreFiles)
        assertFalse(l.isTop)
    }

    @Test
    fun parsesTopLevelPlaces() {
        val l = FileDownloads.parseListing(
            obj(
                """{"ok":true,"path":"","dirs":[],"files":[],"places":[
                   {"label":"RemoteClaude","path":"D:\\RemoteClaude","kind":"env"},
                   {"label":"下载","path":"C:\\Users\\me\\Downloads","kind":"home"},
                   {"label":"C:","path":"C:\\","kind":"drive"},
                   {"label":"没有路径","kind":"home"}]}""",
            ),
        )!!
        assertTrue(l.isTop)
        assertNull(l.parent)
        assertEquals(
            listOf(
                DirPlace("RemoteClaude", "D:\\RemoteClaude", "env"),
                DirPlace("下载", "C:\\Users\\me\\Downloads", "home"),
                DirPlace("C:", "C:\\", "drive"),
            ),
            l.places,
        )
    }

    @Test
    fun oldHostListsWithoutFiles() {
        // 0.9.43 以前的被控端不认 files，回的列表里没有 files：提示升级
        val old = obj("""{"ok":true,"path":"C:\\Users","parent":"","dirs":["me"]}""")
        assertTrue(FileDownloads.hostTooOld(old))
        assertNull(FileDownloads.parseListing(old))
        assertFalse(FileDownloads.hostTooOld(obj("""{"ok":true,"path":"C:\\Users","dirs":[],"files":[]}""")))
        // 盘符根目录的上一级是最上一层
        assertEquals("", FileDownloads.parseListing(obj("""{"path":"D:\\","dirs":[],"files":[]}"""))!!.parent)
    }

    @Test
    fun sortsByTimeNewestFirst() {
        val files = listOf(RemoteFile("a", 1, 100), RemoteFile("b", 1, 300), RemoteFile("c", 1, 200))
        assertEquals(files, FileDownloads.sorted(files, byTime = false))
        assertEquals(listOf("b", "c", "a"), FileDownloads.sorted(files, byTime = true).map { it.name })
    }

    @Test
    fun safeNameKeepsOnlyTheLastPartAndLegalCharacters() {
        assertEquals("报告.pdf", FileDownloads.safeName("报告.pdf"))
        assertEquals("x.txt", FileDownloads.safeName("C:\\a\\b/x.txt"))
        assertEquals("ab.txt", FileDownloads.safeName("a\u0000b.txt\u0007"))
        assertEquals("a_b_.txt", FileDownloads.safeName("a:b?.txt"))
        assertEquals("file", FileDownloads.safeName("  "))
        assertEquals("file", FileDownloads.safeName(null))
        assertEquals("file", FileDownloads.safeName(".."))
    }

    @Test
    fun uniqueNameAddsANumberBeforeTheExtension() {
        val taken = setOf("报告.pdf", "报告 (1).pdf", "README", ".env")
        assertEquals("新.pdf", FileDownloads.uniqueName("新.pdf") { it in taken })
        assertEquals("报告 (2).pdf", FileDownloads.uniqueName("报告.pdf") { it in taken })
        assertEquals("README (1)", FileDownloads.uniqueName("README") { it in taken })
        assertEquals(".env (1)", FileDownloads.uniqueName(".env") { it in taken })
    }

    @Test
    fun extensionAndIcon() {
        assertEquals("pdf", FileDownloads.extension("报告.PDF"))
        assertEquals("", FileDownloads.extension("README"))
        assertEquals("", FileDownloads.extension(".env"))
        assertEquals("", FileDownloads.extension("a."))
        assertEquals("🖼️", FileDownloads.icon("a.JPG"))
        assertEquals("📃", FileDownloads.icon("a.bin"))
    }

    @Test
    fun errorTexts() {
        assertEquals("文件太大了，最大 200 MB", FileDownloads.errorText("file-too-large", 200L * 1024 * 1024))
        assertEquals("文件太大了", FileDownloads.errorText("file-too-large"))
        assertEquals(FileDownloads.UNSUPPORTED_TEXT, FileDownloads.errorText("bad-op"))
        assertEquals(FileDownloads.DISABLED_TEXT, FileDownloads.errorText("mac-unsupported"))
        assertEquals("没能下载（weird）", FileDownloads.errorText("weird"))
        assertEquals("电脑没有回应", FileDownloads.listErrorText(null))
        assertEquals(FileDownloads.DISABLED_TEXT, FileDownloads.listErrorText("download-off"))
    }

    // ---------------------------------------------------------------- 收文件

    private class MemTarget(val name: String, failWrite: Boolean = false) : DownloadTarget {
        val bytes = ByteArrayOutputStream()
        var committed = false
        var discarded = false
        var closed = false
        override val out: OutputStream = object : OutputStream() {
            override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
            override fun write(b: ByteArray, off: Int, len: Int) {
                if (failWrite) throw IOException("磁盘满了")
                bytes.write(b, off, len)
            }
            override fun close() {
                closed = true
            }
        }
        override fun commit() {
            committed = true
        }
        override fun discard() {
            discarded = true
        }
    }

    private fun sha(bytes: ByteArray) = FileUploads.hex(MessageDigest.getInstance("SHA-256").digest(bytes))

    private fun receiver(failWrite: Boolean = false): Pair<DownloadReceiver<MemTarget>, MutableList<MemTarget>> {
        val made = mutableListOf<MemTarget>()
        return DownloadReceiver { name, _ -> MemTarget(name, failWrite).also { made += it } } to made
    }

    @Test
    fun receivesAndVerifiesAFile() {
        val data = ByteArray(40_000) { (it * 7).toByte() }
        val (r, made) = receiver()
        // get-begin 之前到的数据是上一个（取消了的）下载的，丢掉
        assertNull(r.accept(DownloadEvent.Bytes(byteArrayOf(1, 2, 3))))
        assertFalse(r.started)
        assertNull(r.accept(DownloadEvent.Begin("C:\\x\\数据.bin", data.size.toLong(), 0)))
        assertEquals("数据.bin", r.name)
        assertEquals("数据.bin", made.single().name)
        assertNull(r.accept(DownloadEvent.Bytes(data.copyOfRange(0, 16384))))
        assertNull(r.accept(DownloadEvent.Bytes(data.copyOfRange(16384, data.size))))
        assertEquals(data.size.toLong(), r.got)
        assertEquals(DownloadResult.Saved, r.accept(DownloadEvent.End(sha(data).uppercase())))
        r.finish(ok = true)
        val t = made.single()
        assertArrayEquals(data, t.bytes.toByteArray())
        assertTrue(t.closed && t.committed && !t.discarded)
        // 只收尾一次
        r.finish(ok = false)
        assertFalse(t.discarded)
    }

    @Test
    fun emptyFileAndMissingSha() {
        val (r, made) = receiver()
        r.accept(DownloadEvent.Begin("空.txt", 0, 0))
        assertEquals(DownloadResult.Saved, r.accept(DownloadEvent.End(null)))
        r.finish(ok = true)
        assertTrue(made.single().committed)
    }

    @Test
    fun rejectsWrongSizeOrSha() {
        val data = byteArrayOf(1, 2, 3, 4)
        val (r1, made1) = receiver()
        r1.accept(DownloadEvent.Begin("a", 3, 0))
        assertEquals(DownloadResult.Failed("file-bad"), r1.accept(DownloadEvent.Bytes(data)))
        r1.finish(ok = false)
        assertTrue(made1.single().discarded)

        val (r2, _) = receiver()
        r2.accept(DownloadEvent.Begin("a", 5, 0))
        r2.accept(DownloadEvent.Bytes(data))
        assertEquals(DownloadResult.Failed("file-bad"), r2.accept(DownloadEvent.End(sha(data))))

        val (r3, _) = receiver()
        r3.accept(DownloadEvent.Begin("a", 4, 0))
        r3.accept(DownloadEvent.Bytes(data))
        assertEquals(DownloadResult.Failed("file-bad"), r3.accept(DownloadEvent.End(sha(byteArrayOf(9)))))

        val (r4, made4) = receiver()
        assertEquals(DownloadResult.Failed("file-bad"), r4.accept(DownloadEvent.Begin("a", -1, 0)))
        assertTrue(made4.isEmpty())
        // 没开始就收到 get-end
        assertEquals(DownloadResult.Failed("file-bad"), r4.accept(DownloadEvent.End(null)))
    }

    @Test
    fun passesComputerErrorsAndWriteFailures() {
        val (r, made) = receiver()
        assertEquals(DownloadResult.Failed("not-found"), r.accept(DownloadEvent.Failed("not-found")))
        r.finish(ok = false) // 没开始写，什么都不做
        assertTrue(made.isEmpty())

        val (w, wm) = receiver(failWrite = true)
        w.accept(DownloadEvent.Begin("a", 4, 0))
        try {
            w.accept(DownloadEvent.Bytes(byteArrayOf(1, 2, 3, 4)))
            throw AssertionError("应该抛出 IOException")
        } catch (e: IOException) {
            // 调用方算 save-failed
        }
        w.finish(ok = false)
        assertTrue(wm.single().discarded)
    }

    @Test
    fun commitFailureDiscardsAndThrows() {
        val made = mutableListOf<MemTarget>()
        val r = DownloadReceiver { name, _ ->
            object : DownloadTarget {
                val inner = MemTarget(name).also { made += it }
                override val out: OutputStream get() = inner.out
                override fun commit() {
                    throw IOException("存不了")
                }
                override fun discard() {
                    inner.discard()
                }
            }
        }
        r.accept(DownloadEvent.Begin("a", 0, 0))
        assertEquals(DownloadResult.Saved, r.accept(DownloadEvent.End(null)))
        try {
            r.finish(ok = true)
            throw AssertionError("应该抛出 IOException")
        } catch (e: IOException) {
            assertTrue(made.single().discarded)
        }
    }

    // ---------------------------------------------------------------- 不连画面下载（文件连接）

    @Test
    fun listingCarriesTheDownloadLimitFromNewHosts() {
        // 被控端 0.9.54 起列表回执带 get（下载上限）：有它也说明电脑认文件连接
        val l = FileDownloads.parseListing(obj("""{"ok":true,"path":"D:\\a","dirs":[],"files":[],"get":209715200}"""))!!
        assertEquals(209715200L, l.getMax)
        // 电脑上关了下载：0
        assertEquals(0L, FileDownloads.parseListing(obj("""{"path":"D:\\a","dirs":[],"files":[],"get":0}"""))!!.getMax)
        // 旧版被控端没有这个字段；不像样的值当没有
        assertNull(FileDownloads.parseListing(obj("""{"path":"D:\\a","dirs":[],"files":[]}"""))!!.getMax)
        assertNull(FileDownloads.parseListing(obj("""{"path":"D:\\a","dirs":[],"files":[],"get":-1}"""))!!.getMax)
        assertNull(FileDownloads.parseListing(obj("""{"path":"D:\\a","dirs":[],"files":[],"get":"many"}"""))!!.getMax)
    }

    @Test
    fun linkUnsupportedOnlyWithoutVideoOnOldHosts() {
        val old = FileDownloads.parseListing(obj("""{"path":"D:\\a","dirs":[],"files":[]}"""))!!
        val new = old.copy(getMax = 100L)
        // 没连着画面、电脑没给下载上限：不认文件连接，在会话列表页下不了
        assertTrue(FileDownloads.linkUnsupported(old, viaVideo = false))
        // 连着画面就走画面连接，旧版被控端照旧能下
        assertFalse(FileDownloads.linkUnsupported(old, viaVideo = true))
        assertFalse(FileDownloads.linkUnsupported(new, viaVideo = false))
        assertFalse(FileDownloads.linkUnsupported(new, viaVideo = true))
        assertTrue(FileDownloads.LINK_UNSUPPORTED_TEXT.contains(FileDownloads.LINK_MIN_HOST_VERSION))
        // 会话列表页说要升级被控端；画面页只是画面还没连上，连上就能经画面连接下
        assertEquals(FileDownloads.LINK_UNSUPPORTED_TEXT, FileDownloads.linkUnsupportedText(remotePage = false))
        assertEquals(FileDownloads.LINK_WAIT_VIDEO_TEXT, FileDownloads.linkUnsupportedText(remotePage = true))
    }

    @Test
    fun browseMaxPrefersTheConnectionInUse() {
        // 连着画面：file-caps 说的算；没有才用列表给的
        assertEquals(50L, FileDownloads.browseMax(viaVideo = true, videoMax = 50L, listingMax = 80L))
        assertEquals(80L, FileDownloads.browseMax(viaVideo = true, videoMax = null, listingMax = 80L))
        // 没连着画面：列表给的算
        assertEquals(80L, FileDownloads.browseMax(viaVideo = false, videoMax = 50L, listingMax = 80L))
        assertEquals(50L, FileDownloads.browseMax(viaVideo = false, videoMax = 50L, listingMax = null))
        // 都没有：0，不按大小拦（点了文件再说明）
        assertEquals(0L, FileDownloads.browseMax(viaVideo = false, videoMax = null, listingMax = null))
    }

    @Test
    fun linkErrorTexts() {
        assertEquals("电脑没有回应，没能建立传文件的连接", FileDownloads.linkErrorText(null))
        // 旧版被控端不认 file-link
        assertEquals(FileDownloads.LINK_UNSUPPORTED_TEXT, FileDownloads.linkErrorText("bad-op"))
        assertEquals(FileDownloads.DISABLED_TEXT, FileDownloads.linkErrorText("download-off"))
        assertEquals(FileDownloads.DISABLED_TEXT, FileDownloads.linkErrorText("mac-unsupported"))
        assertEquals(FileDownloads.LINK_CLOSED_TEXT, FileDownloads.linkErrorText("closed"))
        assertEquals(FileDownloads.LINK_FAILED_TEXT, FileDownloads.linkErrorText("failed"))
        assertEquals(FileDownloads.LINK_FAILED_TEXT, FileDownloads.linkErrorText("weird"))
    }
}
