import { BUTTON_LEFT, BUTTON_RIGHT } from '../protocol/Protocol';
import type { RemotePoint } from './RemotePoint';

/** 发一个鼠标键的按下（down 为真）或松开，button 是协议里的键号 */
export type MouseButtonSink = (p: RemotePoint, button: number, down: boolean) => void;

/**
 * 接在手机上的鼠标按着哪些键（协议里的键号 0、1、2 各占一位），对照安卓端 video/RemoteStageView.kt 的 mouseHeld。
 * 只管记账，按下、松开经 send 发出去；鼠标事件怎么收、坐标怎么换算见 RemoteStage。纯逻辑，方便单元测试。
 *
 * 键要一直和电脑上对得上：鼠标操作被系统打断（Cancel）、画面区被移走时还按着的键都松开（发出去）；
 * 画面连接没了（断线、切后台）只清这边的记录，被控端在输入通道关闭时自己松开所有键。
 * 没收到某个键的松开就又收到它的按下，先补发松开再照常按下，不会从此一直吞掉这个键
 */
export class MouseHeld {
  private readonly send: MouseButtonSink;
  private held: number = 0;
  /** 最后一次知道的指针位置（远程坐标，贴边），松开没来得及松的键时用 */
  private last: RemotePoint | null = null;

  constructor(send: MouseButtonSink) {
    this.send = send;
  }

  /** 按着的键，按位 */
  get mask(): number {
    return this.held;
  }

  /** 有键按着：这时指针拖到画面外也接着发（贴边） */
  get pressed(): boolean {
    return this.held !== 0;
  }

  /** 指针移到了 p（悬停、拖动） */
  moved(p: RemotePoint): void {
    this.last = p;
  }

  /**
   * 按下 button。at(clampEdge) 把按下的位置换成远程坐标：第一个键落在画面外（黑边上）换不出来（null），不算；
   * 已经按着别的键时贴边算。这个键已经记成按着（漏掉了它的松开）时先补发一次松开，再照常按下。返回按下了没有
   */
  press(button: number, at: (clampEdge: boolean) => RemotePoint | null): boolean {
    const bit = 1 << button;
    const wasHeld = (this.held & bit) !== 0;
    this.held &= ~bit;
    const p = at(this.held !== 0);
    if (wasHeld) {
      const up = this.last ?? p;
      if (up !== null) {
        this.send(up, button, false);
      }
    }
    if (p === null) {
      return false;
    }
    this.held |= bit;
    this.last = p;
    this.send(p, button, true);
    return true;
  }

  /** 松开 button。p 是松开的位置（贴边），换不出来时用最后知道的位置；没记成按着的键不管 */
  release(button: number, p: RemotePoint | null): void {
    const bit = 1 << button;
    if ((this.held & bit) === 0) {
      return;
    }
    this.held &= ~bit;
    const at = p ?? this.last;
    if (at === null) {
      return;
    }
    this.last = at;
    this.send(at, button, false);
  }

  /** 还按着的键都松开（鼠标操作被系统打断、画面区被移走），免得电脑上的键一直按着 */
  releaseAll(): void {
    const p = this.last;
    for (let button = BUTTON_LEFT; button <= BUTTON_RIGHT; button++) {
      const bit = 1 << button;
      if ((this.held & bit) === 0) {
        continue;
      }
      this.held &= ~bit;
      if (p !== null) {
        this.send(p, button, false);
      }
    }
  }

  /** 画面连接没了：只清这边的记录、不发松开（被控端在输入通道关闭时自己松开），之后的按下照常发 */
  clear(): void {
    this.held = 0;
    this.last = null;
  }
}
