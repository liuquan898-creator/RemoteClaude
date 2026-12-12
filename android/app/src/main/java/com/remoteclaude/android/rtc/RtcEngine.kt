package com.remoteclaude.android.rtc

import android.content.Context
import android.util.Log
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.PeerConnectionFactory

/**
 * WebRTC 的全局对象：原生库初始化、OpenGL 上下文、连接工厂。整个进程只建一份。
 *
 * App 只接收画面，不发送；但工厂仍需要一个编码器工厂参数，给默认的即可。
 * 解码器优先用手机的硬件解码，不支持的编码格式自动退回软件解码。
 *
 * [lowLatency]：设置里的"低延迟显示"（docs/05 的 2.71）。开着时加实验参数 [LOW_LATENCY_TRIALS]，
 * 收到的帧解出来就显示，不在抖动缓冲里攒着等。实验参数只在原生库初始化时读一次，所以改了开关要重启 App 才生效。
 */
class RtcEngine(context: Context, val lowLatency: Boolean) {
    val eglBase: EglBase = EglBase.create()
    val factory: PeerConnectionFactory

    init {
        val options = PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
        if (lowLatency) options.setFieldTrials(LOW_LATENCY_TRIALS)
        PeerConnectionFactory.initialize(options.createInitializationOptions())
        Log.i(TAG, "WebRTC 已初始化，低延迟显示${if (lowLatency) "开" else "关"}")
        factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(eglBase.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(eglBase.eglBaseContext))
            .createPeerConnectionFactory()
    }

    companion object {
        private const val TAG = "RtcEngine"

        /**
         * 接收端强制播放延迟为 0（WebRTC 的 video_receive_stream2 读 WebRTC-ForcePlayoutDelay 的 min_ms、max_ms）。
         * 1.3.10 的原生库里有这个参数名（libjingle_peerconnection_so.so 里能搜到）。
         * 两项都为 0 时 WebRTC 走"零播放延迟"的渲染：帧到了就解码显示，不按抖动缓冲的目标延迟排队
         */
        const val LOW_LATENCY_TRIALS = "WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/"
    }
}
