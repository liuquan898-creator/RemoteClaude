package com.remoteclaude.android.input

/**
 * 画面页的输入框空着时按删除键：删的是电脑上光标前的字（发一次退格，docs/04"输入框空着时的删除键"）。
 * 输入框里有字时照常删手机上的字，不发给电脑。
 *
 * 这里只管一件事：**把手机上的草稿删空的那一串删除，多出来的不能接着删电脑上的字**。
 * 按住删除键清草稿时，输入法是每隔几十毫秒发一次删除，草稿删完了手还没松开；不拦的话电脑上 Claude 输入框里
 * 已经写好的字会跟着被删掉，而手机上没有撤销。所以草稿刚被删空以后，紧跟着来的删除都不发，
 * 直到停了 [quietMs] 以上（松手了）；这之后再按、再按住，才是删电脑上的字，连续删也不用再停。
 *
 * 纯逻辑，时间由调用方给（毫秒，只要是单调的时钟），方便单元测试。只在主线程用
 */
class ComposerBackspace(private val quietMs: Long = QUIET_MS) {
    /** 草稿刚被删空，那一串删除还没停 */
    private var draining = false

    /** 这一串里最近一次删除的时间 */
    private var lastAt = 0L

    /**
     * 用户改了输入框里的字（打字、删除、粘贴、剪切）。[wasEmpty]、[empty] 是改之前、改之后输入框是不是空的。
     * 程序自己清空的（点了"发送""填入"）不要调：那不是删除键删出来的，接着按删除就该删电脑上的字
     */
    fun onTextChanged(wasEmpty: Boolean, empty: Boolean, now: Long) {
        if (!empty) {
            draining = false
        } else if (!wasEmpty) {
            draining = true
            lastAt = now
        }
    }

    /**
     * 输入框空着时来了一次删除（按键事件，或者输入法的删除请求）。返回要不要给电脑发一次退格；
     * 返回 false 是把草稿删空的那一串里多出来的，吞掉
     */
    fun onDeleteWhenEmpty(now: Long): Boolean {
        if (draining) {
            if (now - lastAt <= quietMs) {
                lastAt = now
                return false
            }
            draining = false
        }
        return true
    }

    companion object {
        /**
         * 草稿删空以后，删除停了这么久才算松了手。要比输入法"按住多久开始连删"长（常见 300～500 毫秒），
         * 不然只有一个字的草稿按住删，第一下删掉草稿、连删一开始就删到电脑上去了
         */
        const val QUIET_MS = 600L
    }
}
