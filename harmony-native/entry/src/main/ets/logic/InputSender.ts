import { downEvent, keyEvent, moveEvent, textEvent, upEvent, wheelEvent } from '../protocol/Protocol';
import type { RemotePoint } from './RemotePoint';

// 调用方习惯从这里一起导入 RemotePoint
export type { RemotePoint } from './RemotePoint';

/** 定时器。平时用全局的 setTimeout / clearTimeout，单元测试里换成手动推进的假时钟 */
export interface InputTimers {
  schedule(fn: () => void, delayMs: number): number;
  cancel(handle: number): void;
}

export class GlobalTimers implements InputTimers {
  schedule(fn: () => void, delayMs: number): number {
    return setTimeout(fn, delayMs);
  }

  cancel(handle: number): void {
    clearTimeout(handle);
  }
}

/**
 * 把操作编码成输入事件发给被控端。只在主线程（UI 线程）使用。对照安卓端 input/InputSender.kt。
 *
 * 滚动量先累积，每 16 毫秒最多发一条（协议文档 3.1 的要求），
 * 小数部分留到下一次，慢速拖动也不会丢掉滚动距离。
 * 长按后拖动（看整个桌面）时指针的移动也合并成每 16 毫秒最多一条；单击的移动随按下、松开一起发。
 */
export class InputSender {
  static readonly FLUSH_INTERVAL_MS = 16;
  /** 被控端对单条滚轮事件的限制，超出的部分分到后面几条里发 */
  static readonly MAX_WHEEL = 2400;

  private readonly sendRaw: (text: string) => boolean;
  private readonly timers: InputTimers;
  private wheelX = 0;
  private wheelY = 0;
  private wheelPoint: RemotePoint | null = null;
  private flushHandle: number | null = null;
  /** 拖动时还没发出去的指针位置：每 16 毫秒最多发一条 */
  private movePoint: RemotePoint | null = null;
  private moveHandle: number | null = null;

  /**
   * @param send 通过数据通道发送一条文本消息，通道没打开时返回 false
   * @param timers 不传用全局的 setTimeout / clearTimeout
   */
  constructor(send: (text: string) => boolean, timers: InputTimers | null = null) {
    this.sendRaw = send;
    this.timers = timers ?? new GlobalTimers();
  }

  /** 单击：移动、按下、松开。被控端按顺序串行处理，不需要加间隔。 */
  click(p: RemotePoint, button: number): boolean {
    if (!this.sendRaw(moveEvent(p.x, p.y))) return false;
    this.sendRaw(downEvent(p.x, p.y, button));
    this.sendRaw(upEvent(p.x, p.y, button));
    return true;
  }

  /** 按住鼠标键（拖动开始）：先把指针移过去再按下 */
  press(p: RemotePoint, button: number): boolean {
    if (!this.sendRaw(moveEvent(p.x, p.y))) return false;
    this.sendRaw(downEvent(p.x, p.y, button));
    return true;
  }

  /** 拖动中移动指针，合并成每 16 毫秒最多一条（协议文档 4.1） */
  moveTo(p: RemotePoint): void {
    this.movePoint = p;
    if (this.moveHandle !== null) return;
    this.moveHandle = this.timers.schedule(() => {
      this.moveHandle = null;
      const mp = this.movePoint;
      this.movePoint = null;
      if (mp !== null) this.sendRaw(moveEvent(mp.x, mp.y));
    }, InputSender.FLUSH_INTERVAL_MS);
  }

  /** 松开鼠标键（拖动结束）：还没发的移动不用再发，直接移到松手的位置松开 */
  release(p: RemotePoint, button: number): void {
    this.dropMove();
    this.sendRaw(moveEvent(p.x, p.y));
    this.sendRaw(upEvent(p.x, p.y, button));
  }

  /** 累积滚动量，单位是 Windows 滚轮增量（一格 120）；dy 为正表示向上滚 */
  wheel(p: RemotePoint, dx: number, dy: number): void {
    this.wheelPoint = p;
    this.wheelX += dx;
    this.wheelY += dy;
    this.schedule();
  }

  key(key: string, mods: number, codexFont: boolean = false): boolean {
    return this.sendRaw(keyEvent(key, mods, codexFont));
  }

  text(s: string): boolean {
    return this.sendRaw(textEvent(s));
  }

  /** 切换窗口或断开时丢掉还没发出去的滚动量和拖动的移动 */
  reset(): void {
    if (this.flushHandle !== null) {
      this.timers.cancel(this.flushHandle);
      this.flushHandle = null;
    }
    this.dropMove();
    this.wheelX = 0;
    this.wheelY = 0;
    this.wheelPoint = null;
  }

  private dropMove(): void {
    if (this.moveHandle !== null) {
      this.timers.cancel(this.moveHandle);
      this.moveHandle = null;
    }
    this.movePoint = null;
  }

  private schedule(): void {
    if (this.flushHandle !== null) return;
    this.flushHandle = this.timers.schedule(() => {
      this.flushHandle = null;
      this.flushWheel();
    }, InputSender.FLUSH_INTERVAL_MS);
  }

  private flushWheel(): void {
    const p = this.wheelPoint;
    if (p === null) return;
    // 向零取整，余下的小数部分留到下一次
    const max = InputSender.MAX_WHEEL;
    const dx = Math.min(Math.max(Math.trunc(this.wheelX), -max), max);
    const dy = Math.min(Math.max(Math.trunc(this.wheelY), -max), max);
    if (dx === 0 && dy === 0) return;
    this.sendRaw(wheelEvent(p.x, p.y, dx, dy));
    this.wheelX -= dx;
    this.wheelY -= dy;
    if (Math.abs(this.wheelX) >= 1 || Math.abs(this.wheelY) >= 1) this.schedule();
  }
}
