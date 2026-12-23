/** libvpx 的 VP9 解码器在画面四周留的边距（VP9_DEC_BORDER_IN_PIXELS），像素 */
const VP9_BORDER = 32;

/**
 * 有边距时画面右边再多裁几列，像素。色度的分辨率只有亮度的一半，画最右一列时有四分之一混进了边距的 0，
 * 这一列就偏绿；画面缩放时又会带到旁边一列。看窗口时裁掉的是最边上的边框，看整块屏时是最右 2 列；点击位置仍按完整的画面换算
 */
const BLEED_COLUMNS = 2;

function roundUp(v: number, step: number): number {
  return Math.ceil(v / step) * step;
}

/**
 * 绕开 @ohos/webrtc 1.0.5 的一个毛病：画软解出来的画面时，它按缓冲区的行宽、而不是画面的宽去取图，
 * 把右边的边距也画了出来。边距里全是 0，换算成 RGB 是绿色，所以画面右侧有一条绿的，画面本身被压窄，
 * 点的位置也跟着偏（1280 宽的画面实际画了 1344 宽，2026-12-22 用户截图）。
 *
 * 画面区把渲染的宽设成这里算出来的宽，画面就回到原来的大小，多出来的边距再裁掉（components/RemoteStage.ets）。
 *
 * 库的主干 2026-12-10 修好了（a95e0d4，video_frame_drawer.cpp），还没发新版。换成带这个修复的版本时，
 * 这个文件和用到它的地方要一起删，否则画面右边会被裁掉一条。
 */
export class FramePadding {
  /**
   * 画面宽 width 像素时，库实际画出来多少像素宽（含右边的边距）。
   * 只有 VP9 要算：行宽的算法照 libvpx 的 vp9_realloc_frame_buffer。H.264 走硬件解码，VP8 解完另拷贝一份，都没有边距。
   * AV1 没验证过（被控端默认发 VP9，配置里写了 "codec": "AV1" 才会用到），先按没有边距算
   *
   * @param codec 小写的编码名（VideoCodecs.negotiated）
   */
  static drawnWidth(codec: string, width: number): number {
    if (codec !== 'vp9' || width <= 0) {
      return width;
    }
    return roundUp(roundUp(width, 8) + 2 * VP9_BORDER, 32);
  }

  /** 画面宽 width 像素时，左起多少像素宽是干净的、可以露出来，右边其余的裁掉 */
  static visibleWidth(codec: string, width: number): number {
    return FramePadding.drawnWidth(codec, width) > width ? width - BLEED_COLUMNS : width;
  }
}
