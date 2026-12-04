import { VideoRenderController, ScalingMode } from '@ohos/webrtc';
import { vibrator } from '@kit.SensorServiceKit';
import { controller } from '../RemoteController';
import { AppState } from '../model/AppState';
import { Viewport } from '../logic/Viewport';
import { RemotePoint } from '../logic/RemotePoint';
import { StageGesture, StagePoint } from '../logic/StageGesture';
import { RcColors } from '../common/Theme';
import { Log } from '../common/Log';

/** 轻点判定的手指容差（vp），相当于安卓的 ViewConfiguration.scaledTouchSlop */
const TOUCH_SLOP_VP = 8;
const DOUBLE_TAP_SLOP_VP = 100;

/** "适应"按钮和画面页之间传的命令 */
@ObservedV2
export class StageCommands {
  @Trace resetSeq: number = 0;
}

/**
 * 远程画面区：显示画面，并把触摸手势翻译成远程操作（对照安卓端 video/RemoteStageView.kt，docs/04"手势映射"）。
 * 手势规则在 StageGesture 里（纯逻辑，有单元测试），这里只把触摸事件换成屏幕像素喂给它，再执行它给出的操作：
 *
 *   单指轻点      -> 左键单击
 *   单指长按      -> 右键单击，带震动
 *   单指拖动      -> 没放大时滚动远程内容；放大后挪本地画面，不发事件。松手后都有惯性
 *   双指拖动      -> 滚动远程内容，松手后有惯性
 *   双指张开/捏合 -> 缩放本地画面（同时跟着两指中点挪），不发事件
 *
 * 看整个桌面时（协议 2.11）长按改成：震动一下后不松手接着拖 = 按住左键拖（拖窗口、框选文字），不拖直接松手才是右键。
 *
 * 清晰度：XComponent 的大小设成视频的原始像素尺寸，渲染缓冲区就等于视频分辨率；显示时再用 scale 缩放、
 * position 平移，放大后小字也不糊（对照安卓端自写的 VideoTextureView）。
 */
@ComponentV2
export struct RemoteStage {
  @Require @Param s: AppState;
  @Require @Param commands: StageCommands;
  private render: VideoRenderController = new VideoRenderController();
  private vp: Viewport = new Viewport();
  /** 视口变了就加一，界面据此重新布局 */
  @Local layoutSeq: number = 0;

  private touchGesture: StageGesture = new StageGesture(this.vp, {
    onTap: (p: RemotePoint) => controller.tap(p),
    onLongPress: (p: RemotePoint) => controller.longPress(p),
    onLongPressFeedback: () => {
      if (this.s.settings.haptics) {
        vibrator.startVibration({ type: 'time', duration: 30 }, { usage: 'touch' }).catch(() => {
        });
      }
    },
    onScroll: (p: RemotePoint, dx: number, dy: number) => controller.scroll(p, dx, dy),
    onViewportChanged: () => {
      this.layoutSeq++;
    },
    // 长按后拖动（只在看整个桌面时有）：按住左键拖。手势被打断（Cancel）、画面区销毁时也会走到松开
    onDragStart: (p: RemotePoint) => controller.dragStart(p),
    onDragMove: (p: RemotePoint) => controller.dragMove(p),
    onDragEnd: (p: RemotePoint) => controller.dragEnd(p)
  });

  aboutToAppear(): void {
    this.render.setScalingMode(ScalingMode.Fill);
    this.render.onFrameSizeChanged = (w: number, h: number) => {
      Log.i(`画面分辨率 ${w}x${h}`);
      if (this.vp.setVideoSize(w, h)) {
        this.layoutSeq++;
      }
      controller.onVideoSize(w, h);
    };
    controller.attachRenderer(this.render);
  }

  aboutToDisappear(): void {
    this.touchGesture.dispose();
    controller.detachRenderer(this.render);
  }

  @Monitor('commands.resetSeq')
  onReset(): void {
    this.vp.reset();
    this.layoutSeq++;
  }

  private px(vpValue: number): number {
    return this.getUIContext().vp2px(vpValue);
  }

  private toVp(pxValue: number): number {
    return this.getUIContext().px2vp(pxValue);
  }

  // ------------------------------------------------------------------ 触摸

  private handleTouch(e: TouchEvent): void {
    const touches = e.touches;
    switch (e.type) {
      case TouchType.Down:
        if (touches.length <= 1) {
          // 看整个桌面时长按后能拖（拖窗口、框选），看 Claude 窗口时长按照旧是右键。按下时定，手势中途不变
          this.touchGesture.dragEnabled = this.s.viewingScreen();
          this.touchGesture.down(this.px(e.changedTouches[0].x), this.px(e.changedTouches[0].y));
        } else {
          this.touchGesture.pointerDown(this.points(touches));
        }
        break;
      case TouchType.Move:
        this.touchGesture.move(this.points(touches));
        break;
      case TouchType.Up:
        this.touchGesture.up(this.remainingAfterUp(e));
        break;
      case TouchType.Cancel:
        this.touchGesture.cancel();
        break;
      default:
        break;
    }
  }

  /** 屏幕上所有手指的位置，换成屏幕像素 */
  private points(touches: TouchObject[]): StagePoint[] {
    const out: StagePoint[] = [];
    for (const t of touches) {
      out.push({ x: this.px(t.x), y: this.px(t.y) });
    }
    return out;
  }

  /** 抬起这根手指后还按着几根（touches 里去掉这次抬起的） */
  private remainingAfterUp(e: TouchEvent): number {
    const id = e.changedTouches[0].id;
    return e.touches.filter((t: TouchObject) => t.id !== id).length;
  }

  // ------------------------------------------------------------------ 布局

  /** 视频的原始尺寸（vp）；还不知道时先占满画面区 */
  private videoWVp(): number {
    this.layoutSeq;
    return this.vp.hasContent ? this.toVp(this.vp.videoW) : 0;
  }

  private videoHVp(): number {
    this.layoutSeq;
    return this.vp.hasContent ? this.toVp(this.vp.videoH) : 0;
  }

  private scaleValue(): number {
    this.layoutSeq;
    return this.vp.hasContent ? this.vp.scale : 1;
  }

  private panXVp(): number {
    this.layoutSeq;
    return this.toVp(this.vp.panX);
  }

  private panYVp(): number {
    this.layoutSeq;
    return this.toVp(this.vp.panY);
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      XComponent({ type: XComponentType.SURFACE, controller: this.render })
        .width(this.videoWVp() > 0 ? this.videoWVp() : '100%')
        .height(this.videoHVp() > 0 ? this.videoHVp() : '100%')
        .position({ x: this.panXVp(), y: this.panYVp() })
        .scale({ x: this.scaleValue(), y: this.scaleValue(), centerX: 0, centerY: 0 })
        .hitTestBehavior(HitTestMode.None)
      // 盖在画面上收触摸
      Column()
        .width('100%')
        .height('100%')
        .onTouch((e: TouchEvent) => this.handleTouch(e))
    }
    .width('100%')
    .height('100%')
    .clip(true)
    .backgroundColor(RcColors.Stage)
    .onAreaChange((_: Area, area: Area) => {
      this.vp.setStageSize(this.px(area.width as number), this.px(area.height as number));
      this.touchGesture.touchSlop = this.px(TOUCH_SLOP_VP);
      this.touchGesture.doubleTapSlop = this.px(DOUBLE_TAP_SLOP_VP);
      this.layoutSeq++;
    })
  }
}
