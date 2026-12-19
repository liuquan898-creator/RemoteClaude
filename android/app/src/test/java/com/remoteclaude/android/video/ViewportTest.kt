package com.remoteclaude.android.video

import com.remoteclaude.android.input.RemotePoint
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ViewportTest {
    private val eps = 1e-4

    private fun <T> nn(value: T?): T {
        assertNotNull(value)
        return value!!
    }

    /** 854×1380 的竖长窗口，显示在 1080×1600 的手机画面区里 */
    private fun phone() = Viewport().apply {
        setStageSize(1080f, 1600f)
        setVideoSize(854, 1380)
    }

    @Test
    fun resetBeforeRemoteFontChangeRestoresFitAndClearsLocalPan() {
        val vp = phone()
        vp.zoomAt(500f, 750f, 2.4f)
        vp.panBy(-80f, 140f)
        vp.reset()
        assertEquals(1f, vp.zoom, 1e-5f)
        assertEquals(phone().panX, vp.panX, 1e-5f)
        assertEquals(phone().panY, vp.panY, 1e-5f)
        assertFalse(vp.canPan)
    }

    @Test
    fun fitsAndCentersHorizontally() {
        val vp = phone()
        // 高度受限：1600 / 1380
        assertEquals(1600f / 1380f, vp.fit, 1e-5f)
        assertEquals(1600f, vp.displayH, 0.01f)
        assertEquals((1080f - vp.displayW) / 2f, vp.panX, 0.01f)
        assertEquals(0f, vp.panY, 0.01f)
    }

    @Test
    fun centerMapsToMiddle() {
        val vp = phone()
        val p = nn(vp.toRemote(540f, 800f))
        assertEquals(0.5, p.x, eps)
        assertEquals(0.5, p.y, eps)
    }

    @Test
    fun blackBarsReturnNullUnlessClamped() {
        val vp = phone()
        assertNull(vp.toRemote(5f, 800f))
        val clamped = nn(vp.toRemote(5f, 800f, clampEdge = true))
        assertEquals(0.0, clamped.x, eps)
    }

    @Test
    fun scrollPointUsesStageCenterOnBlackBars() {
        val vp = phone()
        assertEquals(vp.toRemote(600f, 300f), vp.scrollPoint(600f, 300f))
        val p = nn(vp.scrollPoint(5f, 1500f))
        assertEquals(0.5, p.x, eps)
        assertEquals(0.5, p.y, eps)

        // 稍微放大一点（上下能挪、左右还有黑边），挪到最上面：用看得见的那块的中间
        vp.zoomAt(540f, 0f, 1.05f)
        assertTrue(vp.canPan)
        assertNull(vp.toRemote(5f, 800f))
        val q = nn(vp.scrollPoint(5f, 800f))
        assertEquals(0.5, q.x, eps)
        assertEquals(800.0 / vp.displayH, q.y, eps)
        assertTrue(q.y < 0.49)

        assertNull(Viewport().scrollPoint(5f, 5f))
    }

    @Test
    fun landscapeTabletSideBarsScrollWindowCenter() {
        // 横屏平板：竖长的 Claude 窗口两边是很宽的黑边
        val vp = Viewport().apply {
            setStageSize(2000f, 1000f)
            setVideoSize(640, 1030)
        }
        assertNull(vp.toRemote(200f, 900f))
        val p = nn(vp.scrollPoint(200f, 900f))
        assertEquals(0.5, p.x, eps)
        assertEquals(0.5, p.y, eps)
    }

    @Test
    fun zoomKeepsPointUnderFinger() {
        val vp = phone()
        val before = nn(vp.toRemote(600f, 900f))
        vp.zoomAt(600f, 900f, 3f)
        val after = nn(vp.toRemote(600f, 900f))
        assertEquals(before.x, after.x, eps)
        assertEquals(before.y, after.y, eps)
        assertTrue(vp.isZoomed)
    }

    @Test
    fun zoomIsClampedToRange() {
        val vp = phone()
        vp.zoomAt(500f, 500f, 100f)
        assertEquals(Viewport.MAX_ZOOM, vp.zoom, 1e-5f)
        vp.zoomAt(500f, 500f, 0.1f)
        assertEquals(1f, vp.zoom, 1e-5f)
    }

    @Test
    fun panNeverShowsBlackBarsWhenZoomed() {
        val vp = phone()
        vp.zoomAt(540f, 800f, 4f)
        vp.panBy(100000f, 100000f)
        assertEquals(0f, vp.panX, 0.01f)
        assertEquals(0f, vp.panY, 0.01f)
        vp.panBy(-1e7f, -1e7f)
        assertEquals(1080f - vp.displayW, vp.panX, 0.01f)
        assertEquals(1600f - vp.displayH, vp.panY, 0.01f)
    }

    @Test
    fun videoSizeChangeResetsZoom() {
        val vp = phone()
        vp.zoomAt(540f, 800f, 2f)
        assertTrue(vp.setVideoSize(1280, 2088))
        assertFalse(vp.isZoomed)
        assertFalse(vp.setVideoSize(1280, 2088))
    }

    @Test
    fun remotePerScreenPxIsInverseOfScale() {
        val vp = phone()
        assertEquals(1f / vp.scale, vp.remotePerScreenPx, 1e-6f)
        vp.zoomAt(540f, 800f, 2f)
        assertEquals(1f / vp.scale, vp.remotePerScreenPx, 1e-6f)
    }

    @Test
    fun canPanOnlyWhenLargerThanStage() {
        // 竖长窗口：不放大时正好占满高度，挪不动；稍微放大一点就比画面区高，能上下挪
        val vp = phone()
        assertFalse(vp.canPan)
        vp.zoomAt(540f, 800f, 1.05f)
        assertTrue(vp.isZoomed)
        assertTrue(vp.canPan)
        vp.reset()
        assertFalse(vp.canPan)

        // 横屏的桌面放在竖着的手机上：不放大时正好占满宽度，放大一点就能挪
        val desk = Viewport().apply {
            setStageSize(1080f, 1600f)
            setVideoSize(2560, 1440)
        }
        assertFalse(desk.canPan)
        desk.zoomAt(540f, 800f, 1.5f)
        assertTrue(desk.canPan)
        assertFalse(Viewport().canPan)
    }

    @Test
    fun emptyViewportMapsNothing() {
        assertNull(Viewport().toRemote(10f, 10f))
        assertNull(Viewport().panPoint(RemotePoint(0.5, 0.5), 10f, 10f))
    }

    @Test
    fun panPointMovesOneToOneWithFinger() {
        val vp = phone()
        val down = RemotePoint(0.5, 0.4)
        // 手指往下拖 160 屏幕像素：电脑上那根手指往下挪同样多的画面距离
        val p = nn(vp.panPoint(down, 0f, 160f))
        assertEquals(0.5, p.x, eps)
        assertEquals(0.4 + 160.0 / vp.displayH, p.y, eps)
        // 换成远程像素正好是 160 × remotePerScreenPx
        assertEquals(160.0 * vp.remotePerScreenPx, (p.y - down.y) * 1380, 0.01)

        // 放大两倍后，同样的手指位移在电脑上只挪一半
        vp.zoomAt(540f, 800f, 2f)
        val q = nn(vp.panPoint(down, 0f, 160f))
        assertEquals((p.y - down.y) / 2, q.y - down.y, eps)
    }

    @Test
    fun panPointIsNotClampedToVideo() {
        // 拖到画面外照样往外算，被控端贴着屏幕边
        val vp = phone()
        val p = nn(vp.panPoint(RemotePoint(0.5, 0.9), -2000f, 600f))
        assertTrue(p.x < 0.0)
        assertTrue(p.y > 1.0)
    }
}
