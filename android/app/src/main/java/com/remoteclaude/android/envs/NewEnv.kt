package com.remoteclaude.android.envs

import com.remoteclaude.android.protocol.bool
import com.remoteclaude.android.protocol.long
import com.remoteclaude.android.protocol.string
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * 新建环境（docs/07 第 9 节、协议文档 2.9 的 list-dirs、mkdir、new-env，被控端 0.9.36 起）：
 * 在手机上浏览电脑上的文件夹、可以建一个新文件夹，选好后电脑在 Claude 里新建一个本地环境，并在它下面开一个新会话。
 * 这里是不依赖 Android 的部分：解析电脑的回执、路径和名字的规矩、各种提示语，有单元测试。
 */

/** 最上一层里的一个位置。[kind]：recent 已有环境所在的上一级目录、home 用户目录/桌面/文档、drive 磁盘 */
data class DirPlace(val label: String, val path: String, val kind: String)

/**
 * 电脑上一个目录的内容。[path] 为空串是最上一层（只有 [places]）；[parent] 为 null 表示已经在最上一层，
 * 为空串表示上一级是最上一层（[path] 是盘符根目录）。[trusted]：Claude 信任过这个目录（或它的上级目录），
 * 新建环境时不用再问。[envs]：已经用这个目录作工作目录的环境
 */
data class DirListing(
    val path: String,
    val parent: String?,
    val dirs: List<String>,
    val more: Boolean,
    val trusted: Boolean,
    val envs: List<String>,
    val places: List<DirPlace>,
) {
    val isTop: Boolean get() = path.isEmpty()
}

/** 新建环境的结果：会话窗口（接着去看它）、环境名、环境建好没有、是不是还要用户在画面里点"信任工作区" */
data class NewEnvResult(val hwnd: Long, val title: String, val env: String, val envOk: Boolean, val trustPending: Boolean)

object NewEnv {
    /** 电脑上的被控端从这个版本起认新建环境 */
    const val MIN_HOST_VERSION = "0.9.36"

    /** 环境名最长多少字（和被控端一样） */
    const val MAX_ENV_NAME = 60

    /** 文件夹名最长多少字（和被控端一样） */
    const val MAX_FOLDER_NAME = 100

    /** Claude 自己的信任提示（照抄 Claude 桌面端"信任此工作区？"框里的话） */
    const val TRUST_TITLE = "信任此工作区？"
    const val TRUST_TEXT = "Claude Code 可能会读取、写入或执行此文件夹中的文件。请仅在您信任此工作区时继续。"

    /** 解析 list-dirs 的回执；格式不对返回 null */
    fun parseListing(o: JsonObject): DirListing? {
        val path = o.string("path") ?: return null
        val parent = o.string("parent")
        val places = ((o["places"] as? JsonArray) ?: emptyList()).mapNotNull { el ->
            val p = el as? JsonObject ?: return@mapNotNull null
            val pp = p.string("path")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            DirPlace(p.string("label") ?: pp, pp, p.string("kind").orEmpty())
        }
        return DirListing(
            path = path,
            parent = if (path.isEmpty()) null else parent ?: "",
            dirs = strings(o["dirs"]),
            more = o.bool("more") == true,
            trusted = o.bool("trusted") == true,
            envs = strings(o["envs"]),
            places = places,
        )
    }

    /** 解析 new-env 的回执；没有窗口句柄返回 null */
    fun parseResult(o: JsonObject): NewEnvResult? {
        val hwnd = o.long("hwnd") ?: return null
        return NewEnvResult(
            hwnd = hwnd,
            title = o.string("title").orEmpty(),
            env = o.string("env").orEmpty(),
            envOk = o.bool("envOk") != false,
            trustPending = o.bool("trustPending") == true,
        )
    }

    private fun strings(el: Any?): List<String> =
        ((el as? JsonArray) ?: emptyList()).mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }

    /** 目录下一个子文件夹的完整路径（电脑上的 Windows 路径） */
    fun join(dir: String, name: String): String = if (dir.endsWith("\\")) dir + name else "$dir\\$name"

    /** 路径的最后一段（新建环境时默认的环境名）；盘符根目录返回盘符 */
    fun leafName(path: String): String {
        val parts = path.split('\\', '/').filter { it.isNotEmpty() }
        return parts.lastOrNull()?.removeSuffix(":") ?: path
    }

    /** 能不能拿这个目录建环境：最上一层、盘符根目录不行 */
    fun canUse(path: String): Boolean = path.length > 3

    private val BAD_CHARS = Regex("[<>:\"/\\\\|?*\\u0000-\\u001f]")
    private val RESERVED = Regex("^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\\..*)?$", RegexOption.IGNORE_CASE)

    /** 新文件夹的名字有什么问题（Windows 的规矩，和被控端一样），没问题返回 null */
    fun folderNameError(name: String): String? {
        val n = name.trim()
        return when {
            n.isEmpty() -> "请输入文件夹名"
            n.length > MAX_FOLDER_NAME -> "名字太长了（最多 $MAX_FOLDER_NAME 个字）"
            n == "." || n == ".." -> "不能用这个名字"
            BAD_CHARS.containsMatchIn(n) -> "不能含有 \\ / : * ? \" < > |"
            n.endsWith(".") || n.endsWith(" ") -> "不能以点或空格结尾"
            RESERVED.matches(n) -> "这是 Windows 保留的名字，换一个"
            else -> null
        }
    }

    /** 环境名有什么问题，没问题返回 null；[taken] 是 Claude 里已有的环境名 */
    fun envNameError(name: String, taken: Collection<String> = emptyList()): String? {
        val n = name.trim()
        return when {
            n.isEmpty() -> "请输入环境名"
            n.length > MAX_ENV_NAME -> "名字太长了（最多 $MAX_ENV_NAME 个字）"
            n.any { it.code < 0x20 } -> "不能含有控制字符"
            taken.any { it.equals(n, ignoreCase = true) } -> "已经有叫「$n」的环境了，换个名字"
            else -> null
        }
    }

    /** 被控端太旧、不认这几条命令时的提示 */
    const val UNSUPPORTED_TEXT = "新建环境要电脑上的被控端 $MIN_HOST_VERSION 或更新的版本，请先升级被控端"

    /** 列目录失败的提示；[code] 为 null 表示电脑没回话 */
    fun listErrorText(code: String?): String = when (code) {
        null -> "电脑没有回应"
        "bad-op" -> UNSUPPORTED_TEXT
        "not-found" -> "这个文件夹不在了"
        "denied" -> "没有权限打开这个文件夹"
        "closed" -> "连接断开了"
        else -> "没能打开这个文件夹（$code）"
    }

    /** 新建文件夹失败的提示；[code] 为 null 表示电脑没回话 */
    fun mkdirErrorText(code: String?): String = when (code) {
        null -> "电脑没有回应，不知道建好没有，刷新看看"
        "bad-op" -> UNSUPPORTED_TEXT
        "exists" -> "已经有同名的文件夹了"
        "bad-name" -> "这个名字不能用"
        "not-found" -> "上一级文件夹不在了"
        "denied" -> "没有权限在这里新建文件夹"
        "closed" -> "连接断开了，不知道建好没有"
        else -> "没能新建文件夹（$code）"
    }

    /** 新建环境失败的提示 */
    fun createErrorText(code: String): String = when (code) {
        "bad-op" -> UNSUPPORTED_TEXT
        "name-taken" -> "Claude 里已经有同名的环境了，换个名字"
        "bad-folder" -> "不能用这个文件夹建环境（盘符根目录不行）"
        "not-found" -> "这个文件夹不在了"
        "bad-name" -> "这个环境名不能用"
        "no-claude" -> "电脑上没找到 Claude 桌面端"
        "busy" -> "电脑正在打开另一个会话，稍等再试"
        "locked" -> "电脑锁屏了，解锁后再试"
        "no-main" -> "Claude 主窗口没有出来，请确认 Claude 在运行"
        "ui-missing" -> "没在 Claude 界面里找到要点的菜单（可能 Claude 升级了），请在电脑上操作"
        "no-window" -> "电脑上没等到新窗口出来，请在电脑上看看"
        "timeout" -> "电脑上的操作超时了"
        else -> "没能新建环境（$code）"
    }

    /** 新建成功、进入画面时的提示；都顺利时返回 null */
    fun doneText(r: NewEnvResult): String? = when {
        r.trustPending -> "环境「${r.env}」已建好，请在画面里点“信任工作区”"
        !r.envOk -> "没能自动建好环境，请在画面里接着弄（环境菜单 > 新建环境）"
        else -> null
    }
}
