import { BUTTON_LEFT, BUTTON_MIDDLE, BUTTON_RIGHT } from '../protocol/Protocol';

/**
 * ArkUI 的 MouseButton 枚举值（SDK component/enums.d.ts，按声明顺序 Left、Right、Middle、Back、Forward、None）。
 * 纯逻辑和单元测试里用不了 ArkUI 的全局枚举，写成常量
 */
export class MouseButtons {
  static readonly LEFT = 0;
  static readonly RIGHT = 1;
  static readonly MIDDLE = 2;
  static readonly BACK = 3;
  static readonly FORWARD = 4;
  static readonly NONE = 5;
}

/**
 * 接在手机上的鼠标（蓝牙、USB）怎么换算成远程操作，和网页控制端在电脑浏览器里用鼠标一样（web/app.js 的"鼠标"一节），
 * 对照安卓端 input/MouseInput.kt：左、中、右键原样按下松开，按着键移动就是拖动；不按键移动（悬停）也移电脑上的指针；
 * 滚轮滚电脑上的内容，按着 Ctrl 滚是缩放手机上的画面。只是纯换算，方便单元测试；事件怎么收见 RemoteStage。
 */
export class MouseInput {
  /** 滚轮转一格对应 Windows 的一格（120） */
  static readonly WHEEL_PER_NOTCH = 120;

  /**
   * 鸿蒙上滚轮转一格的轴值（GestureEvent.axisVertical、axisHorizontal）：单位是度，滚一行 15 度，
   * 再乘上系统设置里鼠标滚轮一次滚几行（默认 3 行），默认就是 45。竖轴向下滚为正，和 Windows 相反
   */
  static readonly AXIS_PER_NOTCH = 45;

  /** 按着 Ctrl 滚一格，本地画面放大或缩小这么多倍的对数（e 的 1/3 次方，约 1.4 倍，同网页端、安卓端） */
  static readonly ZOOM_PER_NOTCH = 1 / 3;

  /** 鸿蒙的鼠标键（MouseEvent.button）-> 协议里的键号；侧键（后退、前进）等不转发，返回 null */
  static button(b: number): number | null {
    switch (b) {
      case MouseButtons.LEFT:
        return BUTTON_LEFT;
      case MouseButtons.MIDDLE:
        return BUTTON_MIDDLE;
      case MouseButtons.RIGHT:
        return BUTTON_RIGHT;
      default:
        return null;
    }
  }

  /**
   * 竖轴的值 -> 滚轮增量，dy 为正表示向上滚（Windows 的 WHEEL）。鸿蒙向下滚为正，要反过来。
   * 触控板会给出零碎的值，照样换算，小数部分由 InputSender 留到下一次
   */
  static wheelY(axisVertical: number): number {
    return -axisVertical / MouseInput.AXIS_PER_NOTCH * MouseInput.WHEEL_PER_NOTCH;
  }

  /** 横轴的值 -> 横向滚轮增量。向右为正，和 Windows 的 HWHEEL 一致，不用反 */
  static wheelX(axisHorizontal: number): number {
    return axisHorizontal / MouseInput.AXIS_PER_NOTCH * MouseInput.WHEEL_PER_NOTCH;
  }

  /** Ctrl+滚轮：竖轴的值 -> 本地画面缩放的倍数，向上滚放大 */
  static zoomFactor(axisVertical: number): number {
    return Math.exp(-axisVertical / MouseInput.AXIS_PER_NOTCH * MouseInput.ZOOM_PER_NOTCH);
  }
}
