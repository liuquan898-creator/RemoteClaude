package com.remoteclaude.android.files

import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream

/**
 * 从电脑下载的文件存在手机上的哪里（协议文档 4.10，[FileDownloads]）。
 *
 * 安卓 10 起经 MediaStore 存进公共的"下载/RemoteClaude"：不用存储权限，文件管理器、别的 App 都看得到；
 * 写的时候标着"待定"（IS_PENDING），没下完、出错时删掉，别的 App 看不到写了一半的文件。同名时系统自己加编号。
 * 安卓 8、9 要存储权限才能写公共目录，这里存在本 App 自己的目录（Android/data/…/files/Download/RemoteClaude），
 * 卸载 App 时会一起删掉；经 FileProvider 交给别的 App 打开。
 */
class PhoneDownload private constructor(
    /** 打开它用的地址 */
    val uri: Uri,
    val mime: String,
    override val out: OutputStream,
    private val resolver: ContentResolver?,
    private val file: File?,
    private val fallbackName: String,
) : DownloadTarget {

    override fun commit() {
        val r = resolver ?: return
        val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
        if (r.update(uri, values, null, null) < 1) throw IOException("没能把下载的文件标成完成")
    }

    override fun discard() {
        if (resolver != null) resolver.delete(uri, null, null) else file?.delete()
    }

    /** 实际存下的文件名（同名时系统加了编号） */
    fun savedName(): String {
        file?.let { return it.name }
        val r = resolver ?: return fallbackName
        return runCatching {
            r.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull()?.takeIf { it.isNotEmpty() } ?: fallbackName
    }

    /** 给用户看的存放位置 */
    val whereText: String
        get() = if (resolver != null) "手机的“下载/${FileDownloads.FOLDER}”" else "本 App 的下载文件夹"

    /** 用别的 App 打开它 */
    fun openIntent(): Intent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, mime)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)

    companion object {
        private const val BUFFER = 64 * 1024

        fun mimeOf(name: String): String =
            FileDownloads.extension(name).takeIf { it.isNotEmpty() }
                ?.let { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) }
                ?: "application/octet-stream"

        /** 新建一个空文件准备写 [name]（[FileDownloads.safeName] 整理过的）。建不了时抛 IOException */
        fun create(context: Context, name: String): PhoneDownload {
            val mime = mimeOf(name)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val resolver = context.contentResolver
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, mime)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + FileDownloads.FOLDER)
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: throw IOException("没能在“下载”里新建文件")
                val stream = try {
                    resolver.openOutputStream(uri, "w")
                } catch (e: Exception) {
                    null
                }
                if (stream == null) {
                    runCatching { resolver.delete(uri, null, null) }
                    throw IOException("没能写“下载”里的文件")
                }
                return PhoneDownload(uri, mime, BufferedOutputStream(stream, BUFFER), resolver, null, name)
            }
            val base = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                ?: File(context.filesDir, Environment.DIRECTORY_DOWNLOADS)
            val dir = File(base, FileDownloads.FOLDER)
            if (!dir.isDirectory && !dir.mkdirs()) throw IOException("没能新建下载文件夹")
            val f = File(dir, FileDownloads.uniqueName(name) { File(dir, it).exists() })
            val stream = FileOutputStream(f)
            val uri = FileProvider.getUriForFile(context, context.packageName + ".updates", f)
            return PhoneDownload(uri, mime, BufferedOutputStream(stream, BUFFER), null, f, name)
        }
    }
}
