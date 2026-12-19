package com.remoteclaude.android.input

import com.remoteclaude.android.protocol.InputEvents

/**
 * 字号按钮使用按键事件（协议文档 4.3）调整电脑上的应用。Codex 窗口多带一个标记供被控端处理，
 * 旧被控端仍能使用原快捷键。实体键盘不经过此入口。
 *
 * 快捷键是从 Claude 桌面端 6.28899 的程序包里读出来的：Ctrl+= 放大（菜单上写的是 Ctrl+加号，等号是它另外认的一个
 * 不显示的快捷键），Ctrl+- 缩小，Ctrl+0 还原。按一下变一档（约 10%），范围 25%～500%，
 * 电脑上所有 Claude 窗口一起变，不只是正在看的这一个。
 */
enum class FontZoom(val label: String, val key: String) {
    Smaller("缩小", "-"),
    Reset("默认", "0"),
    Larger("放大", "="),
    ;

    /** 三个都是按住 Ctrl */
    val mods: Int get() = InputEvents.MOD_CTRL

    fun event(codex: Boolean): String = InputEvents.key(key, mods, font = codex)
}
