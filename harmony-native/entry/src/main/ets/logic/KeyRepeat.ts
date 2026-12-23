import { GlobalTimers } from './InputSender';
import type { InputTimers } from './InputSender';

/**
 * 按住一个键连续发：按下马上发一次，按住超过 DELAY_MS 后每 INTERVAL_MS 发一次，松手就停。
 * 会话窗口按键栏的"退格"用。纯逻辑，有单元测试
 */
export class KeyRepeat {
  /** 按住多久开始连着发：比点一下长，免得想删一个字却删了两个 */
  static readonly DELAY_MS = 450;
  static readonly INTERVAL_MS = 80;

  private readonly timers: InputTimers;
  private handle: number | null = null;

  /** @param timers 不传用全局的 setTimeout / clearTimeout */
  constructor(timers: InputTimers | null = null) {
    this.timers = timers ?? new GlobalTimers();
  }

  /** 按下。send 发一次，返回 false（画面断了，发不出去）就不再接着发 */
  start(send: () => boolean): void {
    this.stop();
    this.fire(send, KeyRepeat.DELAY_MS);
  }

  /** 松手、手势被打断、按键从页面上拿掉 */
  stop(): void {
    if (this.handle !== null) {
      this.timers.cancel(this.handle);
      this.handle = null;
    }
  }

  private fire(send: () => boolean, nextMs: number): void {
    if (!send()) {
      return;
    }
    this.handle = this.timers.schedule(() => {
      this.handle = null;
      this.fire(send, KeyRepeat.INTERVAL_MS);
    }, nextMs);
  }
}
