package com.remoteclaude.android.ui

import android.os.Handler
import android.os.Looper
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.platform.InterceptPlatformTextInput
import androidx.compose.ui.platform.PlatformTextInputInterceptor
import androidx.compose.ui.platform.PlatformTextInputMethodRequest
import androidx.compose.ui.platform.PlatformTextInputSession

/**
 * 看着 [content] 里的输入框和输入法之间的连接：输入法要删光标前面的字（`deleteSurroundingText`）时先告诉 [onDelete]，
 * 再照常交给输入框。别的调用一概原样转过去，输入框里的字、光标、组字都不受影响。
 *
 * 为什么要它：软键盘的删除键各家做法不一样。有的发按键事件（`KEYCODE_DEL`），输入框上的 `onPreviewKeyEvent` 能收到；
 * 有的调 `deleteSurroundingText(1, 0)`（凭记忆，AOSP 的 LatinIME 在光标前没字时是这么做的），输入框空着时这个调用
 * 什么都删不掉，Compose 不会回调 `onValueChange`，App 就不知道用户按了删除。
 * 两条路都接上，输入框空着时的删除键才能删电脑上的字（docs/04"输入框空着时的删除键"）。
 *
 * [onDelete] 在输入框处理这次删除**之前**调，所以它看到的还是删之前的内容：调用方自己判断当时是不是空的
 */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun WatchImeDelete(onDelete: () -> Unit, content: @Composable () -> Unit) {
    val current by rememberUpdatedState(onDelete)
    val interceptor = remember {
        object : PlatformTextInputInterceptor {
            override suspend fun interceptStartInputMethod(
                request: PlatformTextInputMethodRequest,
                nextHandler: PlatformTextInputSession,
            ): Nothing {
                val watched = object : PlatformTextInputMethodRequest {
                    override fun createInputConnection(outAttributes: EditorInfo): InputConnection =
                        DeleteWatchingConnection(request.createInputConnection(outAttributes)) { current() }
                }
                nextHandler.startInputMethod(watched)
            }
        }
    }
    InterceptPlatformTextInput(interceptor, content)
}

/** 输入法要删光标前面的字时报一声，别的都交给 [target]（Compose 自己的输入连接） */
private class DeleteWatchingConnection(target: InputConnection, private val onDelete: () -> Unit) : InputConnectionWrapper(target, false) {
    override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
        if (beforeLength > 0) report()
        return super.deleteSurroundingText(beforeLength, afterLength)
    }

    override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
        if (beforeLength > 0) report()
        return super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
    }

    /** 输入连接的调用一般就在主线程上；万一不是，转到主线程再报（界面状态只能在主线程读） */
    private fun report() {
        if (Looper.myLooper() == Looper.getMainLooper()) onDelete() else Handler(Looper.getMainLooper()).post(onDelete)
    }
}
