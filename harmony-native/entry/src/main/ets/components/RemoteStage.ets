import { VideoRenderController, ScalingMode } from '@ohos/webrtc';
import { vibrator } from '@kit.SensorServiceKit';
import { controller } from '../RemoteController';
import { AppState } from '../model/AppState';
import { FramePadding } from '../logic/FramePadding';
import { Viewport } from '../logic/Viewport';
import { RemotePoint } from '../logic/RemotePoint';
import { StageGesture, StagePoint } from '../logic/StageGesture';
import { MouseInput } from '../logic/MouseInput';
import { BUTTON_LEFT } from '../protocol/Protocol';
import { RcColors } from '../common/Theme';
import { Log, errText } from '../common/Log';

/** 轻点判定的手指容差（vp），相当于安卓的 ViewConfiguration.scaledTouchSlop */
const TOUCH_SLOP_VP = 8;
const DOUBLE_TAP_SLOP_VP = 100;
/** 画面区的组件 id：它有焦点（输入框没有）时，实体键盘的按键直接发给电脑 */
const STAGE_ID = 'stage';
/**
 * MouseAction.CANCEL（API 18 起）：弹窗打断、切应用、系统手势、组件销毁时，没做完的鼠标操作被取消。
 * App 兼容到 API 15，引用这个枚举值会告警，按数值比较
 */
const MOUSE_ACTION_CANCEL = 13;

/** 把焦点给画面区：输入框交出焦点，之后实体键盘打的字直接发给电脑（docs/04"实体键盘和鼠标"） */
export function focusStage(ui: UIContext): void {
  try {
    ui.getFocusController().requestFocus(STAGE_ID);
  } catch (e) {
    Log.w(`画面区没拿到焦点：${errText(e as Object)}`);
  }
}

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
 * 接了鼠标（蓝牙、USB）时，鼠标的事件不走上面的手势，照电脑上用鼠标的样子发（见 MouseInput）：
 * 左、中、右键按下松开、按着拖动，悬停移指针，滚轮滚内容，Ctrl+滚轮缩放本地画面。
 * 画面区有焦点（输入框没有）时，实体键盘的按键直接发给电脑（RemoteController.onHardwareKey）。
 *
 * 清晰度：XComponent 的大小设成视频的原始像素尺寸，渲染缓冲区就等于视频分辨率；显示时再用 scale 缩放、
 * position 平移，放大后小字也不糊（对照安卓端自写的 VideoTextureView）。
 * VP9 的画面例外：库会把右边的边距也画出来，所以 XComponent 比视频宽一截，外面套一层框裁掉，框比视频窄 2 列（见 FramePadding）。
 */
@ComponentV2
export struct RemoteStage {
  @Require @Param s: AppState;
  @Require @Param commands: StageCommands;
  /** 画面上盖着浮层（RemoteView.overlayOpen）：实体键盘的按键不发给电脑 */
  @Param keysBlocked: boolean = false;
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
    this.releaseMouse();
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
    // 鼠标左键也会变成触摸事件，鼠标在 onMouse 里处理，这里不管（否则左键会点两次）。
    // 只有被打断（Cancel）要管：还按着的鼠标键都松开，免得电脑上的键一直按着（同安卓端 ACTION_CANCEL）；
    // 抬起（Up）时再松一次左键，兜住 onMouse 漏掉的松开（同安卓端 ACTION_UP，左键已经松了就不再发）
    if (e.source === SourceType.Mouse) {
      if (e.type === TouchType.Cancel) {
        Log.i('鼠标的触摸事件被打断（Cancel），松开所有鼠标键');
        this.releaseMouse();
      } else if (e.type === TouchType.Up) {
        const t = e.changedTouches[0];
        this.releaseMouseButton(this.px(t.x), this.px(t.y), BUTTON_LEFT);
      }
      return;
    }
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

  // ------------------------------------------------------------------ 鼠标

  /** 指针在画面区里的位置（屏幕像素），滚轮用；还没收到过鼠标事件时是 null */
  private mouseAt: StagePoint | null = null;
  /** 滚轮日志：这次平移（1）、捏合（2）手势里带值的更新记过没有，按位；手势开始时清掉 */
  private wheelLogged: number = 0;

  // 悬停、鼠标键（MouseEvent 的坐标是 vp，换成屏幕像素）。按着哪些键记在 controller.mouse（画面连接没了时由它清掉）
  private handleMouse(e: MouseEvent): void {
    const x = this.px(e.x);
    const y = this.px(e.y);
    this.mouseAt = { x: x, y: y };
    if (e.action === MouseAction.Move) {
      // 按着键拖到画面外也接着发（贴边），不按键时只在画面里才移电脑上的指针
      const p = this.vp.toRemote(x, y, controller.mouse.pressed);
      if (p !== null) {
        controller.mouse.moved(p);
        controller.mouseMove(p);
      }
      return;
    }
    // 被打断（弹窗、切应用、系统手势、组件销毁）：还按着的键都松开（同安卓端 ACTION_CANCEL）
    if ((e.action as number) === MOUSE_ACTION_CANCEL) {
      Log.i('鼠标操作被系统取消（MouseAction.CANCEL），松开所有鼠标键');
      this.releaseMouse();
      return;
    }
    const b = MouseInput.button(e.button);
    if (b === null) {
      return;
    }
    if (e.action === MouseAction.Press) {
      this.pressMouse(x, y, b);
    } else if (e.action === MouseAction.Release) {
      this.releaseMouseButton(x, y, b);
    }
  }

  /** 按下一个鼠标键。第一个键落在画面外（黑边上）就不算；已经按着别的键时贴边算 */
  private pressMouse(x: number, y: number, button: number): void {
    const pressed = controller.mouse.press(button,
      (clampEdge: boolean): RemotePoint | null => this.vp.toRemote(x, y, clampEdge));
    if (pressed) {
      // 用鼠标点了画面：输入框交出焦点，之后实体键盘打的字直接发给电脑（同网页端）
      focusStage(this.getUIContext());
    }
  }

  private releaseMouseButton(x: number, y: number, button: number): void {
    controller.mouse.release(button, this.vp.toRemote(x, y, true));
  }

  /** 还按着的键都松开（鼠标操作被打断、画面区被移走、离开画面页），免得电脑上的键一直按着 */
  private releaseMouse(): void {
    controller.mouse.releaseAll();
  }

  /**
   * 鼠标滚轮，只认鼠标来的：滚轮转一下，平移手势的"更新"报一次（手势开始那下也报），Ctrl+滚轮由捏合手势报（zoom 为真）。
   * 普通滚轮滚电脑上的内容；Ctrl+滚轮以指针为中心缩放手机上的画面，不发给电脑（同网页端）。
   * 按着 Ctrl 时平移手势也会报，不管，免得算两次；按着鼠标左键拖动也会触发平移手势，那时没有滚轮的值，也不管
   */
  private handleWheel(e: GestureEvent, zoom: boolean): void {
    this.logWheel(e, zoom, 'update');
    if (e.source !== SourceType.Mouse || (e.getModifierKeyState?.(['Ctrl']) === true) !== zoom) {
      return;
    }
    const v = e.axisVertical ?? 0;
    const h = e.axisHorizontal ?? 0;
    const at = this.mouseAt;
    if ((v === 0 && h === 0) || at === null) {
      return;
    }
    if (zoom) {
      if (v !== 0) {
        this.vp.zoomAt(at.x, at.y, this.vp.zoom * MouseInput.zoomFactor(v));
        this.layoutSeq++;
      }
      return;
    }
    const p = this.vp.toRemote(at.x, at.y);
    if (p !== null) {
      controller.scroll(p, MouseInput.wheelX(h), MouseInput.wheelY(v));
    }
  }

  /**
   * 真机调滚轮用的日志：滚一格的轴值是不是 MouseInput.AXIS_PER_NOTCH、手势开始那下带不带值（带的话第一格被吞了），
   * 只能在真机上看。只记鼠标来的原始轴值（数值，不记别的）；每个手势只记开始（start，只记录、不计入滚动）
   * 和第一条带值的更新（update），免得触控板滚动、按着键拖动时刷屏。看日志：hdc shell hilog -T RemoteClaude
   */
  private logWheel(e: GestureEvent, zoom: boolean, phase: string): void {
    if (e.source !== SourceType.Mouse) {
      return;
    }
    const v = e.axisVertical ?? 0;
    const h = e.axisHorizontal ?? 0;
    const bit: number = zoom ? 2 : 1;
    if (phase === 'start') {
      this.wheelLogged &= ~bit;
    } else if ((v === 0 && h === 0) || (this.wheelLogged & bit) !== 0) {
      return;
    } else {
      this.wheelLogged |= bit;
    }
    Log.i(`鼠标滚轮（${zoom ? '捏合' : '平移'}手势 ${phase}）：axisVertical=${v} axisHorizontal=${h}`);
  }

  // ------------------------------------------------------------------ 布局

  /** 露出来的画面宽（vp）：就是视频的宽，VP9 时右边少 2 列；还不知道时先占满画面区 */
  private visibleWVp(): number {
    this.layoutSeq;
    return this.vp.hasContent ? this.toVp(FramePadding.visibleWidth(this.s.videoCodec, this.vp.videoW)) : 0;
  }

  /** 视频的高（vp）；还不知道时先占满画面区 */
  private videoHVp(): number {
    this.layoutSeq;
    return this.vp.hasContent ? this.toVp(this.vp.videoH) : 0;
  }

  /** 库实际画出来的宽（vp）：VP9 时比视频宽，多的是右边的边距 */
  private drawnWVp(): number {
    this.layoutSeq;
    return this.vp.hasContent ? this.toVp(FramePadding.drawnWidth(this.s.videoCodec, this.vp.videoW)) : 0;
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
      Stack({ alignContent: Alignment.TopStart }) {
        XComponent({ type: XComponentType.SURFACE, controller: this.render })
          .width(this.drawnWVp() > 0 ? this.drawnWVp() : '100%')
          .height('100%')
          .hitTestBehavior(HitTestMode.None)
      }
      .width(this.visibleWVp() > 0 ? this.visibleWVp() : '100%')
      .height(this.videoHVp() > 0 ? this.videoHVp() : '100%')
      .clip(true)
      .position({ x: this.panXVp(), y: this.panYVp() })
      .scale({ x: this.scaleValue(), y: this.scaleValue(), centerX: 0, centerY: 0 })
      .hitTestBehavior(HitTestMode.None)
      // 盖在画面上收触摸、鼠标和实体键盘
      Column()
        .width('100%')
        .height('100%')
        .id(STAGE_ID)
        .focusable(true)
        .onTouch((e: TouchEvent) => this.handleTouch(e))
        .onMouse((e: MouseEvent) => this.handleMouse(e))
        .gesture(GestureGroup(GestureMode.Parallel,
          PanGesture()
            .onActionStart((e: GestureEvent) => this.logWheel(e, false, 'start'))
            .onActionUpdate((e: GestureEvent) => this.handleWheel(e, false)),
          PinchGesture()
            .onActionStart((e: GestureEvent) => this.logWheel(e, true, 'start'))
            .onActionUpdate((e: GestureEvent) => this.handleWheel(e, true))
        ))
        // 实体键盘：返回 true 表示已经发给电脑，不再交给系统。盖着浮层时不发，交给系统
        .onKeyEvent((e: KeyEvent): boolean => !this.keysBlocked && controller.onHardwareKey(e))
        // 画面页是后加进页面的，defaultFocus 不管用，出来时主动要焦点
        .onAppear(() => focusStage(this.getUIContext()))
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
