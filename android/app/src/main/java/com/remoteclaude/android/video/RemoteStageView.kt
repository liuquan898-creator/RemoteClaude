package com.remoteclaude.android.video

import android.annotation.SuppressLint
import android.content.Context
import android.os.SystemClock
import android.view.Choreographer
import android.view.HapticFeedbackConstants
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.ViewConfiguration
import android.widget.FrameLayout
import com.remoteclaude.android.input.MouseInput
import com.remoteclaude.android.input.RemotePoint
import com.remoteclaude.android.input.TouchPan
import com.remoteclaude.android.protocol.InputEvents
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.hypot

/**
 * 远程画面区：显示画面，并把触摸手势翻译成远程操作（安卓设计文档"手势映射"一节）。
 *
 *   单指轻点      -> 左键单击
 *   单指长按      -> 右键单击，带震动
 *   单指拖动      -> 没放大时滚动远程内容；放大后挪本地画面，不发事件。松手后都有惯性
 *   双指拖动      -> 滚动远程内容，松手后有惯性
 *   双指张开/捏合 -> 缩放本地画面（同时跟着两指中点挪），不发事件
 *
 * 电脑支持触摸滚动、看的是会话窗口时（[touchPan]，协议文档 4.11），滚动远程内容改发触摸拖动：电脑上一根注入的手指
 * 跟着手指（双指时跟着中点）在窗口上拖，内容一比一跟手；松手后不自己做惯性，只告诉电脑甩没甩，惯性由 Claude 自己算。
 * 这时甩出去以后电脑上还在滚的那一会儿，轻点改发触摸轻点，只让它停下。
 *
 * 双指是拖动还是缩放，看起手时两指距离的变化和中点的移动哪个先超过触摸容差，定了就不再变。
 * 滚动（单指、双指）在画面外的黑边上起手也算，落点改用画面区正中间（[Viewport.scrollPoint]）；轻点、长按落在黑边上不发。
 *
 * [dragEnabled] 打开时（看整个桌面，协议文档 2.11）长按改成：震动一下后不松手接着拖 = 按住左键拖（拖窗口、框选文字），
 * 不拖直接松手才是右键单击。
 *
 * 接了鼠标（蓝牙、USB）时，鼠标的事件不走上面的手势，照电脑上用鼠标的样子发（见 [MouseInput]）：
 * 左、中、右键按下松开、按着拖动，悬停移指针，滚轮滚内容，Ctrl+滚轮缩放本地画面。
 */
@SuppressLint("ViewConstructor")
class RemoteStageView(context: Context) : FrameLayout(context) {
    interface Listener {
        fun onTap(point: RemotePoint)
        fun onLongPress(point: RemotePoint)
        /** dx、dy 是远程像素数，dy 为正表示向上滚（内容向下移动） */
        fun onScroll(point: RemotePoint, dx: Double, dy: Double)
        fun onVideoSize(width: Int, height: Int)
        /** 长按后开始拖：在 [point] 按下左键 */
        fun onDragStart(point: RemotePoint) {}
        /** 拖动中，[point] 贴着画面边缘，不会落到画面外 */
        fun onDragMove(point: RemotePoint) {}
        /** 松手（或手势被打断）：在 [point] 松开左键 */
        fun onDragEnd(point: RemotePoint) {}
        /** 鼠标指针移到 [point]：悬停，或按着键拖到这里 */
        fun onMouseMove(point: RemotePoint) {}
        /** 鼠标键按下（[down] 为 true）、松开，[button] 是协议里的键号（0 左 1 中 2 右） */
        fun onMouseButton(point: RemotePoint, button: Int, down: Boolean) {}
        /** 鼠标滚轮，单位是 Windows 的滚轮增量（一格 120），dy 为正表示向上滚 */
        fun onMouseWheel(point: RemotePoint, dx: Double, dy: Double) {}
        /**
         * 触摸滚动开始（[touchPan] 打开时，协议文档 4.11）：[down] 是按下的位置，[point] 是现在的位置，[time] 是
         * MotionEvent.getEventTime。返回是否发出去了，没发出去这次拖动就不再发后面的
         */
        fun onPanStart(down: RemotePoint, point: RemotePoint, time: Long): Boolean = false
        fun onPanMove(point: RemotePoint, time: Long) {}
        /** 松手：[fling] 为真让电脑上接着惯性滚；手势被打断时为假 */
        fun onPanEnd(point: RemotePoint, time: Long, fling: Boolean) {}
        /** 电脑上可能还在惯性滚时的轻点：发触摸轻点，只让它停下 */
        fun onTouchTap(point: RemotePoint) {}
    }

    val video = VideoTextureView(context)
    val viewport = Viewport()
    var listener: Listener? = null
    var hapticsEnabled = true
    /** 长按后拖动 = 按住左键拖（看整个桌面时打开） */
    var dragEnabled = false
    /**
     * 电脑支持触摸滚动、看的是会话窗口时打开（协议文档 4.11）：单指、双指拖动滚动改发触摸拖动，内容一比一跟手，
     * 松手后不自己做惯性，交给电脑上的 Claude
     */
    var touchPan = false
    /** 在画面上按下鼠标键时调用：画面页用它让输入框交出焦点，之后实体键盘打的字直接发给电脑（同网页端） */
    var onMousePress: (() -> Unit)? = null

    private val config = ViewConfiguration.get(context)
    private val touchSlop = config.scaledTouchSlop
    private val doubleTapSlop = config.scaledDoubleTapSlop
    private val minFlingVelocity = config.scaledMinimumFlingVelocity.toFloat()

    /**
     * [Pan]：单指挪本地画面；[Armed]：长按到时间了、等着看拖不拖；[Drag]：按着左键在拖；
     * [Two]：两指刚放下，还没看出是拖动还是缩放；[TwoScroll]：双指拖动滚动远程内容；[Pinch]：双指缩放
     */
    private enum class Mode { Idle, Tap, Scroll, Pan, Two, TwoScroll, Pinch, Done, Armed, Drag }

    private var mode = Mode.Idle
    private var downX = 0f
    private var downY = 0f
    private var lastX = 0f
    private var lastY = 0f
    private var downPoint: RemotePoint? = null
    private var dragPoint: RemotePoint? = null
    private var verticalAxis = true
    private var velocity: VelocityTracker? = null

    private var pinchStartDistance = 1f
    private var pinchStartZoom = 1f
    private var pinchMidX = 0f
    private var pinchMidY = 0f
    /** 两指放下时的中点 */
    private var twoDownX = 0f
    private var twoDownY = 0f

    /** 这次拖动在发触摸滚动（起手时定下，中途 [touchPan] 变了也不改） */
    private var panning = false
    /** 触摸滚动按下的位置（远程）和对应的屏幕位置，后面的位置都按屏幕上的位移从这里算 */
    private var panDown: RemotePoint? = null
    private var panOriginX = 0f
    private var panOriginY = 0f
    /** 最后发出去的位置 */
    private var panLast: RemotePoint? = null
    /** 甩出去以后电脑上可能还在惯性滚到这个时刻（uptimeMillis），这之前按下的轻点发触摸轻点 */
    private var flingUntil = 0L
    private var downAt = 0L

    private var lastTapAt = 0L
    private var lastTapX = 0f
    private var lastTapY = 0f
    private var lastTapPoint: RemotePoint? = null

    private val longPress = Runnable {
        if (mode != Mode.Tap) return@Runnable
        val p = downPoint ?: return@Runnable
        if (hapticsEnabled) performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        if (dragEnabled) {
            // 先不点右键：拖了就是按住左键拖，没拖松手才是右键
            mode = Mode.Armed
            return@Runnable
        }
        mode = Mode.Done
        listener?.onLongPress(p)
    }

    init {
        setBackgroundColor(STAGE_COLOR)
        addView(video, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        video.onVideoSize = { w, h ->
            if (viewport.setVideoSize(w, h)) applyViewport()
            listener?.onVideoSize(w, h)
        }
    }

    fun resetZoom() {
        stopFling()
        viewport.reset()
        applyViewport()
    }

    private fun applyViewport() = video.applyViewport(viewport)

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        viewport.setStageSize(w.toFloat(), h.toFloat())
        applyViewport()
    }

    override fun onDetachedFromWindow() {
        super.onDetachedFromWindow()
        removeCallbacks(longPress)
        if (mode == Mode.Drag) {
            endDrag()
            mode = Mode.Idle
        }
        endPan(null, SystemClock.uptimeMillis(), fling = false)
        releaseMouse(null)
        stopFling()
    }

    // 所有触摸都由这里处理，不交给子控件
    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean = true

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        if (isMouse(e)) return handleMouse(e) || super.onTouchEvent(e)
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                stopFling()
                // 上一次拖动没收尾（不该发生）：先松手
                endPan(null, e.eventTime, fling = false)
                parent?.requestDisallowInterceptTouchEvent(true)
                mode = Mode.Tap
                downAt = e.eventTime
                downX = e.x
                downY = e.y
                lastX = e.x
                lastY = e.y
                downPoint = viewport.toRemote(e.x, e.y)
                velocity?.recycle()
                velocity = VelocityTracker.obtain().also { it.addMovement(e) }
                postDelayed(longPress, LONG_PRESS_MS)
            }

            MotionEvent.ACTION_POINTER_DOWN -> {
                removeCallbacks(longPress)
                // 正在拖时多放一根手指不打断拖动
                if (mode == Mode.Drag) return true
                velocity?.addMovement(e)
                // 单指触摸滚动中又放下一根手指：这次拖动到此为止（不甩），之后照双指的规矩重新认。
                // 双指拖动中放下第三根不打断
                if (mode == Mode.Scroll) endPan(null, e.eventTime, fling = false)
                if (e.pointerCount == 2) {
                    mode = Mode.Two
                    pinchStartDistance = distance(e)
                    twoDownX = midX(e)
                    twoDownY = midY(e)
                }
            }

            MotionEvent.ACTION_MOVE -> {
                velocity?.addMovement(e)
                if (mode == Mode.Two && e.pointerCount >= 2) {
                    // 两指距离变化先超过容差是缩放，中点移动先超过是拖动
                    val mx = midX(e)
                    val my = midY(e)
                    val spread = abs(distance(e) - pinchStartDistance)
                    val moved = hypot(mx - twoDownX, my - twoDownY)
                    if (spread > touchSlop && spread >= moved) {
                        // 从这一刻起算，画面不会跳一下
                        mode = Mode.Pinch
                        pinchStartDistance = distance(e)
                        pinchStartZoom = viewport.zoom
                        pinchMidX = mx
                        pinchMidY = my
                    } else if (moved > touchSlop) {
                        mode = Mode.TwoScroll
                        verticalAxis = abs(mx - twoDownX) <= abs(my - twoDownY) * 2
                        // 滚动落点是两指放下时的中点；落在黑边上就改到画面区正中间
                        downPoint = viewport.scrollPoint(twoDownX, twoDownY)
                        lastX = twoDownX
                        lastY = twoDownY
                        // 触摸滚动：电脑上那根手指跟着两指的中点走，这一下的位置随 ps 一起发
                        if (touchPan && startPan(twoDownX, twoDownY, mx, my, e.eventTime)) {
                            lastX = mx
                            lastY = my
                            return true
                        }
                    }
                }
                if (mode == Mode.Pinch && e.pointerCount >= 2) {
                    val mx = midX(e)
                    val my = midY(e)
                    viewport.panBy(mx - pinchMidX, my - pinchMidY)
                    pinchMidX = mx
                    pinchMidY = my
                    viewport.zoomAt(mx, my, pinchStartZoom * distance(e) / pinchStartDistance)
                    applyViewport()
                } else if (mode == Mode.TwoScroll && e.pointerCount >= 2) {
                    // 和单指一样，第一下连起手那段位移一起算
                    val mx = midX(e)
                    val my = midY(e)
                    if (panning) movePan(mx, my, e.eventTime) else emitScroll(mx - lastX, my - lastY)
                    lastX = mx
                    lastY = my
                } else if (mode == Mode.Armed || mode == Mode.Drag) {
                    if (mode == Mode.Armed && hypot(e.x - downX, e.y - downY) > touchSlop) {
                        mode = Mode.Drag
                        downPoint?.let { listener?.onDragStart(it) }
                    }
                    if (mode == Mode.Drag) {
                        viewport.toRemote(e.x, e.y, clampEdge = true)?.let {
                            dragPoint = it
                            listener?.onDragMove(it)
                        }
                    }
                } else {
                    if (mode == Mode.Tap && hypot(e.x - downX, e.y - downY) > touchSlop) {
                        removeCallbacks(longPress)
                        if (viewport.canPan) {
                            // 放大后单指只挪画面，去找要点的地方；滚动电脑内容用双指
                            mode = Mode.Pan
                        } else {
                            mode = Mode.Scroll
                            // 起手时锁定方向：横向位移超过纵向两倍才算横向滚动
                            verticalAxis = abs(e.x - downX) <= abs(e.y - downY) * 2
                            // 在黑边上按下的也能滚（横屏时两边的黑边很宽），落点改到画面区正中间
                            downPoint = viewport.scrollPoint(downX, downY)
                            // 触摸滚动：起手那段位移随 ps 一起发（ps 带着现在的位置），这一下不再发 pm
                            if (touchPan && startPan(downX, downY, e.x, e.y, e.eventTime)) {
                                lastX = e.x
                                lastY = e.y
                                return true
                            }
                        }
                    }
                    // 第一下连起手那段位移一起算（lastX、lastY 还停在按下的位置），手指和内容不脱节
                    if (mode == Mode.Scroll || mode == Mode.Pan) {
                        if (mode == Mode.Scroll) {
                            if (panning) movePan(e.x, e.y, e.eventTime) else emitScroll(e.x - lastX, e.y - lastY)
                        } else {
                            viewport.panBy(e.x - lastX, e.y - lastY)
                            applyViewport()
                        }
                        lastX = e.x
                        lastY = e.y
                    }
                }
            }

            MotionEvent.ACTION_POINTER_UP -> {
                // 双指操作中抬起一指后，剩下那指不再触发任何操作，直到全部抬起
                when (mode) {
                    Mode.TwoScroll -> {
                        // 两指一起走，速度取两指的平均
                        velocity?.let { vt ->
                            vt.computeCurrentVelocity(1000, MAX_FLING_VELOCITY)
                            var vx = 0f
                            var vy = 0f
                            for (i in 0 until 2) {
                                vx += vt.getXVelocity(e.getPointerId(i)) / 2f
                                vy += vt.getYVelocity(e.getPointerId(i)) / 2f
                            }
                            val v = if (verticalAxis) vy else vx
                            if (panning) {
                                endPan(midPan(e), e.eventTime, fling = abs(v) > minFlingVelocity, speed = v)
                            } else if (abs(v) > minFlingVelocity) {
                                startFling(v)
                            }
                        }
                        endPan(null, e.eventTime, fling = false)
                        mode = Mode.Done
                    }
                    Mode.Two, Mode.Pinch -> mode = Mode.Done
                    else -> Unit
                }
            }

            MotionEvent.ACTION_UP -> {
                removeCallbacks(longPress)
                when (mode) {
                    Mode.Tap -> handleTap()
                    Mode.Armed -> downPoint?.let { listener?.onLongPress(it) }
                    Mode.Drag -> endDrag()
                    Mode.Scroll -> velocity?.let { vt ->
                        vt.computeCurrentVelocity(1000, MAX_FLING_VELOCITY)
                        val v = if (verticalAxis) vt.yVelocity else vt.xVelocity
                        if (panning) {
                            // 惯性交给电脑上的 Claude：只告诉它甩没甩
                            endPan(panPointAt(e.x, e.y), e.eventTime, fling = abs(v) > minFlingVelocity, speed = v)
                        } else if (abs(v) > minFlingVelocity) {
                            startFling(v)
                        }
                    }
                    Mode.Pan -> velocity?.let { vt ->
                        vt.computeCurrentVelocity(1000, MAX_FLING_VELOCITY)
                        if (hypot(vt.xVelocity, vt.yVelocity) > minFlingVelocity) startPanFling(vt.xVelocity, vt.yVelocity)
                    }
                    else -> Unit
                }
                endPan(null, e.eventTime, fling = false)
                endGesture()
            }

            MotionEvent.ACTION_CANCEL -> {
                removeCallbacks(longPress)
                // 拖到一半被打断（比如弹出了系统界面）：也要松开，不然电脑上左键一直按着
                if (mode == Mode.Drag) endDrag()
                // 触摸滚动也一样，电脑上的手指原地抬起、不甩
                endPan(null, e.eventTime, fling = false)
                endGesture()
            }
        }
        return true
    }

    private fun endDrag() {
        val p = dragPoint ?: downPoint
        dragPoint = null
        if (p != null) listener?.onDragEnd(p)
    }

    private fun endGesture() {
        mode = Mode.Idle
        velocity?.recycle()
        velocity = null
    }

    private fun handleTap() {
        performClick()
        var p = downPoint ?: return
        if (downAt < flingUntil) {
            // 电脑上可能还在惯性滚：鼠标点击停不下触摸惯性，会点在还在滑的内容上，改发触摸轻点让它停下（协议文档 4.11）
            flingUntil = 0L
            listener?.onTouchTap(p)
            return
        }
        val now = SystemClock.uptimeMillis()
        // 连续两次轻点落在差不多的位置时，用同一个远程坐标，让电脑能认出双击
        val previous = lastTapPoint
        if (previous != null && now - lastTapAt < DOUBLE_TAP_MS && hypot(downX - lastTapX, downY - lastTapY) < doubleTapSlop) {
            p = previous
        }
        lastTapAt = now
        lastTapX = downX
        lastTapY = downY
        lastTapPoint = p
        listener?.onTap(p)
    }

    override fun performClick(): Boolean = super.performClick()

    /** 屏幕上的手指位移换算成远程滚动量；手指向下拖，内容跟着向下（向上滚） */
    private fun emitScroll(dxScreen: Float, dyScreen: Float) {
        val p = downPoint ?: return
        val k = viewport.remotePerScreenPx.toDouble()
        if (verticalAxis) {
            if (dyScreen != 0f) listener?.onScroll(p, 0.0, dyScreen * k)
        } else {
            if (dxScreen != 0f) listener?.onScroll(p, -dxScreen * k, 0.0)
        }
    }

    // ------------------------------------------------------------------ 触摸滚动（协议文档 4.11）

    /**
     * 起手：从屏幕上的 ([ox], [oy]) 按下（滚动落点 [downPoint] 已经按它算好），现在在 ([sx], [sy])。返回是否发出去了
     */
    private fun startPan(ox: Float, oy: Float, sx: Float, sy: Float, time: Long): Boolean {
        val down = downPoint ?: return false
        panDown = down
        panOriginX = ox
        panOriginY = oy
        val p = panPointAt(sx, sy) ?: return false
        panning = listener?.onPanStart(down, p, time) == true
        panLast = if (panning) p else null
        if (!panning) panDown = null
        return panning
    }

    private fun movePan(sx: Float, sy: Float, time: Long) {
        val p = panPointAt(sx, sy) ?: return
        panLast = p
        listener?.onPanMove(p, time)
    }

    /**
     * 松手：在 [p]（null 时用最后发出去的位置）抬起。[fling] 为真时按松手速度 [speed]（屏幕像素/秒）估电脑上还会惯性滚多久，
     * 这段时间里的轻点改发触摸轻点。没在触摸滚动时什么都不做
     */
    private fun endPan(p: RemotePoint?, time: Long, fling: Boolean, speed: Float = 0f) {
        if (!panning) return
        panning = false
        val at = p ?: panLast
        panDown = null
        panLast = null
        if (at == null) return
        listener?.onPanEnd(at, time, fling)
        flingUntil = if (fling) {
            SystemClock.uptimeMillis() + TouchPan.flingWindowMs(abs(speed) * viewport.remotePerScreenPx.toDouble())
        } else {
            0L
        }
    }

    /** 屏幕上的 ([sx], [sy]) 对应电脑上那根手指的位置；锁定了方向时另一个方向不动 */
    private fun panPointAt(sx: Float, sy: Float): RemotePoint? {
        val down = panDown ?: return null
        return if (verticalAxis) {
            viewport.panPoint(down, 0f, sy - panOriginY)
        } else {
            viewport.panPoint(down, sx - panOriginX, 0f)
        }
    }

    private fun midPan(e: MotionEvent): RemotePoint? = panPointAt(midX(e), midY(e))

    // ------------------------------------------------------------------ 鼠标

    /** 按着的鼠标键：协议里的键号 0、1、2 各占一位 */
    private var mouseHeld = 0
    /** 最近一次 ACTION_DOWN 之后收到过 ACTION_BUTTON_PRESS 没有 */
    private var mouseSawPress = false
    /** 最后一次知道的指针位置（贴边），松开没来得及松的键时用 */
    private var mouseLast: RemotePoint? = null

    private fun isMouse(e: MotionEvent): Boolean = e.isFromSource(InputDevice.SOURCE_MOUSE)

    // 悬停、滚轮、鼠标键：不是触摸事件，安卓从这两个口子送进来（经 Compose 转进来时也可能走 onTouchEvent，handleMouse 都认）
    override fun onHoverEvent(e: MotionEvent): Boolean =
        if (isMouse(e)) handleMouse(e) else super.onHoverEvent(e)

    override fun onGenericMotionEvent(e: MotionEvent): Boolean =
        (isMouse(e) && handleMouse(e)) || super.onGenericMotionEvent(e)

    /** 处理一个鼠标事件，返回是否处理了 */
    private fun handleMouse(e: MotionEvent): Boolean {
        when (e.actionMasked) {
            MotionEvent.ACTION_HOVER_ENTER, MotionEvent.ACTION_HOVER_MOVE ->
                viewport.toRemote(e.x, e.y)?.let { moveMouse(it) }

            MotionEvent.ACTION_HOVER_EXIT -> Unit

            MotionEvent.ACTION_SCROLL -> {
                val v = e.getAxisValue(MotionEvent.AXIS_VSCROLL)
                val h = e.getAxisValue(MotionEvent.AXIS_HSCROLL)
                if (e.metaState and KeyEvent.META_CTRL_ON != 0) {
                    // Ctrl+滚轮：以指针为中心缩放手机上的画面，不发给电脑（同网页端）
                    if (v != 0f) {
                        viewport.zoomAt(e.x, e.y, viewport.zoom * exp(v * MouseInput.ZOOM_PER_NOTCH))
                        applyViewport()
                    }
                } else {
                    viewport.toRemote(e.x, e.y)?.let { p ->
                        if (v != 0f || h != 0f) listener?.onMouseWheel(p, MouseInput.wheel(h), MouseInput.wheel(v))
                    }
                }
            }

            MotionEvent.ACTION_BUTTON_PRESS -> {
                mouseSawPress = true
                val b = MouseInput.button(e.actionButton) ?: return false
                pressMouse(e, b)
            }

            MotionEvent.ACTION_BUTTON_RELEASE -> {
                val b = MouseInput.button(e.actionButton) ?: return false
                releaseMouseButton(e, b)
            }

            MotionEvent.ACTION_DOWN -> {
                stopFling()
                parent?.requestDisallowInterceptTouchEvent(true)
                mouseSawPress = false
            }

            // 按着键拖到画面外也接着发（贴边），不按键时只在画面里才移电脑上的指针
            MotionEvent.ACTION_MOVE -> viewport.toRemote(e.x, e.y, clampEdge = mouseHeld != 0)?.let { moveMouse(it) }

            MotionEvent.ACTION_UP -> {
                // 没收到过按键事件（用 adb 注入的点击就是这样）：当成左键单击
                if (!mouseSawPress && mouseHeld == 0) {
                    pressMouse(e, InputEvents.BUTTON_LEFT)
                    releaseMouseButton(e, InputEvents.BUTTON_LEFT)
                }
                releaseMouse(e)
            }

            MotionEvent.ACTION_CANCEL -> releaseMouse(e)

            else -> return false
        }
        return true
    }

    private fun moveMouse(p: RemotePoint) {
        mouseLast = p
        listener?.onMouseMove(p)
    }

    /** 按下一个鼠标键。第一个键落在画面外（黑边上）就不算；已经按着别的键时贴边算 */
    private fun pressMouse(e: MotionEvent, button: Int) {
        val bit = 1 shl button
        if (mouseHeld and bit != 0) return
        val p = viewport.toRemote(e.x, e.y, clampEdge = mouseHeld != 0) ?: return
        mouseHeld = mouseHeld or bit
        mouseLast = p
        onMousePress?.invoke()
        listener?.onMouseButton(p, button, true)
    }

    private fun releaseMouseButton(e: MotionEvent, button: Int) {
        val bit = 1 shl button
        if (mouseHeld and bit == 0) return
        mouseHeld = mouseHeld and bit.inv()
        val p = viewport.toRemote(e.x, e.y, clampEdge = true) ?: mouseLast ?: return
        mouseLast = p
        listener?.onMouseButton(p, button, false)
    }

    /** 还按着的键都松开（鼠标抬起、事件被打断、控件被移走），免得电脑上的键一直按着 */
    private fun releaseMouse(e: MotionEvent?) {
        for (button in InputEvents.BUTTON_LEFT..InputEvents.BUTTON_RIGHT) {
            val bit = 1 shl button
            if (mouseHeld and bit == 0) continue
            mouseHeld = mouseHeld and bit.inv()
            val p = e?.let { viewport.toRemote(it.x, it.y, clampEdge = true) } ?: mouseLast ?: continue
            listener?.onMouseButton(p, button, false)
        }
    }

    // ------------------------------------------------------------------ 惯性滚动

    private var flingVelocity = 0f
    private var flingLastNanos = 0L
    private val flingFrame = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            val dt = (frameTimeNanos - flingLastNanos) / 1e9f
            flingLastNanos = frameTimeNanos
            if (dt > 0f) {
                flingVelocity *= exp(-dt / FLING_TIME_CONSTANT_S)
                if (abs(flingVelocity) < FLING_STOP_VELOCITY) {
                    flingVelocity = 0f
                    return
                }
                val step = flingVelocity * dt
                if (verticalAxis) emitScroll(0f, step) else emitScroll(step, 0f)
            }
            Choreographer.getInstance().postFrameCallback(this)
        }
    }

    private fun startFling(v: Float) {
        flingVelocity = v
        flingLastNanos = System.nanoTime()
        Choreographer.getInstance().postFrameCallback(flingFrame)
    }

    private fun stopFling() {
        flingVelocity = 0f
        Choreographer.getInstance().removeFrameCallback(flingFrame)
        panVX = 0f
        panVY = 0f
        Choreographer.getInstance().removeFrameCallback(panFrame)
    }

    // ------------------------------------------------------------------ 挪画面的惯性

    private var panVX = 0f
    private var panVY = 0f
    private var panLastNanos = 0L
    private val panFrame = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            val dt = (frameTimeNanos - panLastNanos) / 1e9f
            panLastNanos = frameTimeNanos
            if (dt > 0f) {
                val decay = exp(-dt / FLING_TIME_CONSTANT_S)
                panVX *= decay
                panVY *= decay
                if (hypot(panVX, panVY) < FLING_STOP_VELOCITY) return
                val x = viewport.panX
                val y = viewport.panY
                viewport.panBy(panVX * dt, panVY * dt)
                applyViewport()
                // 撞到边上的方向就停
                if (viewport.panX == x) panVX = 0f
                if (viewport.panY == y) panVY = 0f
                if (panVX == 0f && panVY == 0f) return
            }
            Choreographer.getInstance().postFrameCallback(this)
        }
    }

    private fun startPanFling(vx: Float, vy: Float) {
        panVX = vx
        panVY = vy
        panLastNanos = System.nanoTime()
        Choreographer.getInstance().postFrameCallback(panFrame)
    }

    // ------------------------------------------------------------------ 双指几何

    private fun distance(e: MotionEvent): Float =
        hypot(e.getX(0) - e.getX(1), e.getY(0) - e.getY(1)).coerceAtLeast(1f)

    private fun midX(e: MotionEvent): Float = (e.getX(0) + e.getX(1)) / 2f

    private fun midY(e: MotionEvent): Float = (e.getY(0) + e.getY(1)) / 2f

    private companion object {
        const val LONG_PRESS_MS = 550L
        const val DOUBLE_TAP_MS = 400L
        const val MAX_FLING_VELOCITY = 8000f
        const val FLING_TIME_CONSTANT_S = 0.3f
        /** 低于这个速度（屏幕像素/秒）就停下，免得松手后拖出一长串一两个单位的小滚动 */
        const val FLING_STOP_VELOCITY = 200f
        const val STAGE_COLOR = 0xFF0C0C0F.toInt()
    }
}
