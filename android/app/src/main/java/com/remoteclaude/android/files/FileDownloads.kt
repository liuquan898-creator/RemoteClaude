package com.remoteclaude.android.files

import com.remoteclaude.android.envs.DirPlace
import com.remoteclaude.android.protocol.DownloadEvent
import com.remoteclaude.android.protocol.bool
import com.remoteclaude.android.protocol.long
import com.remoteclaude.android.protocol.string
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.OutputStream
import java.security.MessageDigest

/**
 * 下载电脑上的文件（协议文档 4.10，被控端 0.9.43 起；和网页端 downloads.js 一样）：
 * 浏览电脑上的文件夹和文件（host-cmd 的 list-dirs 带 files），点一个文件，电脑经 file 通道把它发过来，
 * 收齐、核对后存进手机的"下载/RemoteClaude"。连着画面时用画面连接的 file 通道；没连着（停在会话列表）时
 * 为下载另建一条不带画面的文件连接（被控端 0.9.54 起，协议文档 4.10"不连画面下载"）。
 * 这里是不依赖安卓的部分：解析目录、收文件和核对、文件名、提示语，有单元测试。存进手机的部分在 [PhoneDownload]
 */

/** 电脑上一个目录里的一个文件。[mtime] 是修改时间（毫秒） */
data class RemoteFile(val name: String, val size: Long, val mtime: Long)

/**
 * 下载时浏览的目录内容。[path] 为空串是最上一层（只有 [places]）；[parent] 为 null 表示已经在最上一层，
 * 为空串表示上一级是最上一层（[path] 是盘符根目录）。
 * [getMax] 是电脑随列表给的下载上限（回执里的 get，被控端 0.9.54 起）：有它也说明电脑认文件连接，
 * 不连画面也能下；旧版被控端没有，为 null
 */
data class FileListing(
    val path: String,
    val parent: String?,
    val dirs: List<String>,
    val more: Boolean,
    val files: List<RemoteFile>,
    val moreFiles: Boolean,
    val places: List<DirPlace>,
    val getMax: Long? = null,
) {
    val isTop: Boolean get() = path.isEmpty()
}

object FileDownloads {
    /** 电脑上的被控端从这个版本起能下载文件 */
    const val MIN_HOST_VERSION = "0.9.43"

    /** 电脑上的被控端从这个版本起能不连画面下载（文件连接，协议文档 4.10） */
    const val LINK_MIN_HOST_VERSION = "0.9.54"

    /** 发出 file-link 后等回执多久 */
    const val LINK_REPLY_TIMEOUT_MS = 10_000L

    /** 从发出 file-link 起，这么久文件连接还没建好（input 通道没打开、没收到 file-caps）就放弃 */
    const val LINK_OPEN_TIMEOUT_MS = 20_000L

    /** 这么久一点数据都没收到，算卡住了 */
    const val STALL_MS = 30_000L

    /** 存在手机"下载"里的这个文件夹下 */
    const val FOLDER = "RemoteClaude"

    const val UNSUPPORTED_TEXT = "下载电脑上的文件要电脑上的被控端 $MIN_HOST_VERSION 或更新的版本，请先升级被控端"
    const val DISABLED_TEXT = "电脑上没有开放下载文件（被控端配置里的 download；Mac 版还没有这个功能）"
    const val CLOSED_TEXT = "画面连接断开了，文件没有下完"

    /** 文件连接（不连画面下载）断了 */
    const val LINK_CLOSED_TEXT = "连接断开了，文件没有下完"

    /** 没连着画面、电脑上的被控端又不认文件连接：在会话列表页的菜单里下不了 */
    const val LINK_UNSUPPORTED_TEXT =
        "不打开会话窗口直接下载，要电脑上的被控端 $LINK_MIN_HOST_VERSION 或更新的版本，请先升级被控端。" +
            "升级之前可以先打开一个会话窗口，在右上角菜单的“电脑「名字」”里下载"

    const val LINK_FAILED_TEXT = "没能和电脑建立传文件的连接，请再试一次"

    /** 在画面页、画面还没连上，电脑又不认文件连接：等画面连上就能经画面连接下，不用升级 */
    const val LINK_WAIT_VIDEO_TEXT = "还没有连上画面，等画面出来以后再试"

    /**
     * 没连着画面、电脑不认文件连接（[linkUnsupported]）时给用户看的话：在会话列表页（[remotePage] 为 false）要升级被控端；
     * 在画面页只是画面还没连上
     */
    fun linkUnsupportedText(remotePage: Boolean): String = if (remotePage) LINK_WAIT_VIDEO_TEXT else LINK_UNSUPPORTED_TEXT

    /**
     * 浏览时没连着画面（[viaVideo] 为 false）、电脑给的列表里又没有下载上限：被控端不认文件连接，
     * 在这里下不了，浏览界面直接说明，不用等用户点了文件才知道
     */
    fun linkUnsupported(listing: FileListing, viaVideo: Boolean): Boolean = !viaVideo && listing.getMax == null

    /**
     * 浏览界面里拿什么当下载上限（超过的文件灰着）：连着画面时是 file-caps 给的 [videoMax]，
     * 没连着时是列表里带的 [listingMax]。都不知道时为 0，不标
     */
    fun browseMax(viaVideo: Boolean, videoMax: Long?, listingMax: Long?): Long =
        (if (viaVideo) videoMax ?: listingMax else listingMax ?: videoMax)?.coerceAtLeast(0L) ?: 0L

    /** 建文件连接（host-cmd 的 file-link）没成的提示；[code] 为 null 表示电脑没回话 */
    fun linkErrorText(code: String?): String = when (code) {
        null -> "电脑没有回应，没能建立传文件的连接"
        "bad-op" -> LINK_UNSUPPORTED_TEXT
        "download-off", "mac-unsupported" -> DISABLED_TEXT
        "closed" -> LINK_CLOSED_TEXT
        else -> LINK_FAILED_TEXT
    }

    /** 旧版被控端不认 files，回的是只有文件夹的列表 */
    fun hostTooOld(o: JsonObject): Boolean = o.string("path") != null && o["files"] !is JsonArray

    /** 解析 list-dirs（带 files）的回执；格式不对、旧版被控端（没有 files）返回 null */
    fun parseListing(o: JsonObject): FileListing? {
        val path = o.string("path") ?: return null
        val files = (o["files"] as? JsonArray) ?: return null
        val places = ((o["places"] as? JsonArray) ?: emptyList()).mapNotNull { el ->
            val p = el as? JsonObject ?: return@mapNotNull null
            val pp = p.string("path")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            DirPlace(p.string("label")?.takeIf { it.isNotEmpty() } ?: pp, pp, p.string("kind").orEmpty())
        }
        return FileListing(
            path = path,
            parent = if (path.isEmpty()) null else o.string("parent") ?: "",
            dirs = ((o["dirs"] as? JsonArray) ?: emptyList()).mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content },
            more = o.bool("more") == true,
            files = files.mapNotNull { el ->
                val f = el as? JsonObject ?: return@mapNotNull null
                val name = f.string("name")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
                RemoteFile(name, (f.long("size") ?: 0L).coerceAtLeast(0L), f.long("mtime") ?: 0L)
            },
            moreFiles = o.bool("moreFiles") == true,
            places = places,
            getMax = o.long("get")?.takeIf { it >= 0 },
        )
    }

    /** 按名字排（电脑给的就是按名字排好的）或者按修改时间从新到旧排 */
    fun sorted(files: List<RemoteFile>, byTime: Boolean): List<RemoteFile> =
        if (byTime) files.sortedByDescending { it.mtime } else files

    /** 存到手机上的文件名：只取最后一段，去掉控制字符和安卓不让用的字符；空了用 file */
    fun safeName(raw: String?): String {
        val s = raw.orEmpty().substringAfterLast('/').substringAfterLast('\\')
            .replace(Regex("[\\u0000-\\u001f\\u007f]"), "")
            .replace(Regex("[:*?\"<>|]"), "_")
            .trim()
        return if (s.isEmpty() || s == "." || s == "..") "file" else s
    }

    /** 同名文件已经有了时加编号：报告.pdf -> 报告 (1).pdf */
    fun uniqueName(name: String, exists: (String) -> Boolean): String {
        if (!exists(name)) return name
        val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
        val base = name.substring(0, dot)
        val ext = name.substring(dot)
        var i = 1
        while (true) {
            val n = "$base ($i)$ext"
            if (!exists(n)) return n
            i++
        }
    }

    /** 文件的扩展名（小写，不带点），没有时为空串 */
    fun extension(name: String): String {
        val dot = name.lastIndexOf('.')
        return if (dot <= 0 || dot == name.length - 1) "" else name.substring(dot + 1).lowercase()
    }

    fun icon(name: String): String = when (extension(name)) {
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "heic", "ico" -> "🖼️"
        "mp4", "mov", "avi", "mkv", "webm", "mp3", "wav", "flac", "m4a", "ogg" -> "🎞️"
        "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz" -> "🗜️"
        "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "rtf" -> "📄"
        else -> "📃"
    }

    /** 下载失败的提示；[max] 是能下载的上限（文件太大时说一下） */
    fun errorText(code: String, max: Long? = null): String = when (code) {
        "not-found" -> "电脑上找不到这个文件了"
        "denied" -> "没有权限读这个文件"
        "in-use" -> "这个文件正被电脑上别的程序占着，读不了"
        "not-file" -> "这不是一个文件"
        "file-too-large" -> "文件太大了" + (max?.takeIf { it > 0 }?.let { "，最大 ${FileUploads.limitText(it)}" } ?: "")
        "file-changed" -> "文件在下载过程中变了，没有下完"
        "file-failed" -> "电脑上读文件出错了"
        "file-timeout" -> "传输卡住了，文件没有下完"
        "file-bad" -> "收到的数据不对，文件没有保存"
        "save-failed" -> "存到手机上失败了，看看手机空间够不够"
        "download-off", "mac-unsupported" -> DISABLED_TEXT
        "bad-request" -> "电脑不认这个路径"
        "bad-op" -> UNSUPPORTED_TEXT
        "closed" -> CLOSED_TEXT
        else -> "没能下载（$code）"
    }

    /** 列目录失败的提示；[code] 为 null 表示电脑没回话 */
    fun listErrorText(code: String?): String = when (code) {
        null -> "电脑没有回应"
        "bad-op" -> UNSUPPORTED_TEXT
        "not-found" -> "这个文件夹不在了"
        "denied" -> "没有权限打开这个文件夹"
        "closed" -> "连接断开了"
        "download-off", "mac-unsupported" -> DISABLED_TEXT
        else -> "没能打开这个文件夹（$code）"
    }
}

/** 下载的文件存到哪：写进 [out]，收齐、核对过后 [commit]，没成时 [discard] 删掉写了一半的 */
interface DownloadTarget {
    val out: OutputStream
    fun commit()
    fun discard()
}

/** 一次下载的结果：[Saved] 收齐、核对过（还没 [DownloadReceiver.finish]），[Failed] 的 [code] 见 [FileDownloads.errorText] */
sealed interface DownloadResult {
    data object Saved : DownloadResult
    data class Failed(val code: String) : DownloadResult
}

/**
 * 一次下载的收文件逻辑：按到达的顺序喂电脑发来的消息，边收边写、边算 SHA-256，收齐后核对大小和 SHA-256。
 * 存到哪由 [create] 决定（参数是整理过的文件名和大小）。不是线程安全的，在同一个协程里按顺序调用
 */
class DownloadReceiver<T : DownloadTarget>(private val create: (name: String, size: Long) -> T) {
    /** 电脑给的文件名（整理过），get-begin 到了才有 */
    var name: String = ""
        private set
    /** 文件大小，get-begin 到之前是 -1 */
    var size: Long = -1L
        private set
    var got: Long = 0L
        private set
    var target: T? = null
        private set
    val started: Boolean get() = target != null
    private val digest = MessageDigest.getInstance("SHA-256")
    private var finished = false

    /**
     * 处理一条消息：还没完返回 null。写文件出错时抛 IOException（调用方算 save-failed）。
     * get-begin 之前到的二进制数据是上一个（取消了的）下载还在路上的，丢掉
     */
    fun accept(e: DownloadEvent): DownloadResult? = when (e) {
        is DownloadEvent.Begin -> begin(e)
        is DownloadEvent.Bytes -> bytes(e.data)
        is DownloadEvent.End -> end(e.sha256)
        is DownloadEvent.Failed -> DownloadResult.Failed(e.code)
    }

    private fun begin(e: DownloadEvent.Begin): DownloadResult? {
        if (target != null) return null
        if (e.size < 0) return DownloadResult.Failed("file-bad")
        name = FileDownloads.safeName(e.name)
        size = e.size
        target = create(name, size)
        return null
    }

    private fun bytes(data: ByteArray): DownloadResult? {
        val t = target ?: return null
        got += data.size
        if (got > size) return DownloadResult.Failed("file-bad")
        digest.update(data)
        t.out.write(data)
        return null
    }

    private fun end(sha: String?): DownloadResult {
        if (target == null || got != size) return DownloadResult.Failed("file-bad")
        if (sha != null && FileUploads.hex(digest.digest()) != sha.lowercase()) return DownloadResult.Failed("file-bad")
        return DownloadResult.Saved
    }

    /**
     * 收尾，只做一次：[ok] 时关好文件、存好（出错抛 IOException），否则删掉写了一半的（不抛）。
     * 还没开始写时什么都不做
     */
    fun finish(ok: Boolean) {
        val t = target ?: return
        if (finished) return
        finished = true
        if (ok) {
            try {
                t.out.close()
                t.commit()
            } catch (e: Exception) {
                runCatching { t.discard() }
                throw e
            }
        } else {
            runCatching { t.out.close() }
            runCatching { t.discard() }
        }
    }
}
