package com.remoteclaude.android.video

import android.annotation.SuppressLint
import android.content.Context
import android.os.SystemClock
import android.view.Choreographer
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.ViewConfiguration
import android.widget.FrameLayout
import com.remoteclaude.android.input.RemotePoint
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
 * 双指是拖动还是缩放，看起手时两指距离的变化和中点的移动哪个先超过触摸容差，定了就不再变。
 *
 * [dragEnabled] 打开时（看整个桌面，协议文档 2.11）长按改成：震动一下后不松手接着拖 = 按住左键拖（拖窗口、框选文字），
 * 不拖直接松手才是右键单击。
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
    }

    val video = VideoTextureView(context)
    val viewport = Viewport()
    var listener: Listener? = null
    var hapticsEnabled = true
    /** 长按后拖动 = 按住左键拖（看整个桌面时打开） */
    var dragEnabled = false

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
        stopFling()
    }

    // 所有触摸都由这里处理，不交给子控件
    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean = true

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                stopFling()
                parent?.requestDisallowInterceptTouchEvent(true)
                mode = Mode.Tap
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
                        // 滚动落点是两指放下时的中点；落在黑边上就贴到画面边上
                        downPoint = viewport.toRemote(twoDownX, twoDownY, clampEdge = true)
                        lastX = twoDownX
                        lastY = twoDownY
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
                    emitScroll(mx - lastX, my - lastY)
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
                        }
                    }
                    // 第一下连起手那段位移一起算（lastX、lastY 还停在按下的位置），手指和内容不脱节
                    if (mode == Mode.Scroll || mode == Mode.Pan) {
                        if (mode == Mode.Scroll) {
                            emitScroll(e.x - lastX, e.y - lastY)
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
                            if (abs(v) > minFlingVelocity) startFling(v)
                        }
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
                        if (abs(v) > minFlingVelocity) startFling(v)
                    }
                    Mode.Pan -> velocity?.let { vt ->
                        vt.computeCurrentVelocity(1000, MAX_FLING_VELOCITY)
                        if (hypot(vt.xVelocity, vt.yVelocity) > minFlingVelocity) startPanFling(vt.xVelocity, vt.yVelocity)
                    }
                    else -> Unit
                }
                endGesture()
            }

            MotionEvent.ACTION_CANCEL -> {
                removeCallbacks(longPress)
                // 拖到一半被打断（比如弹出了系统界面）：也要松开，不然电脑上左键一直按着
                if (mode == Mode.Drag) endDrag()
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
