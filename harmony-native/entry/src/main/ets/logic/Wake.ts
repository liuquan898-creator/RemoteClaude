import type { WakerInfo } from '../protocol/Protocol';

/**
 * 电脑不在线时顶栏下面那条提示（照网页端 web/app.js 的 offlineBanner）。字段都在（ArkTS 不认辨识联合的收窄，docs/10 第 8 节）
 */
export interface OfflineBanner {
  /** 显示不显示这条提示 */
  show: boolean;
  /** 第一行：电脑「名字」不在线 / 正在开机 */
  title: string;
  /** 第二行说明 */
  note: string;
  /** 右边有没有按钮 */
  button: boolean;
  /** 按钮上的字：开机 / 开机中… */
  buttonText: string;
  /** 按钮能不能点（正在开时不能） */
  buttonEnabled: boolean;
}

/**
 * 开机器（远程开机，协议 2.12，docs/14）里不依赖界面的部分：提示条显示什么、各种回执的提示、配对步骤。
 * 条件和文字照网页端 web/app.js 的 offlineBanner、renderHostUi、WAKE_ERROR_TEXT、onWakerCode，三个控制端要一样
 */
export class Wake {
  /** 发出开机信号以后最多等多久电脑上线（协议 2.12：网页、安卓、鸿蒙都是 3 分钟） */
  static readonly WAIT_MS = 3 * 60 * 1000;

  /** 开机器回了"发出去了" */
  static readonly SENT_TOAST = '开机信号已经发出，等电脑开机…';

  /** 和服务器断开时点了"开机""添加" */
  static readonly OFFLINE_TOAST = '和服务器的连接断开了，稍后再试';

  /** 设置里"开机器"一栏的说明（照网页 web/index.html） */
  static readonly SETTINGS_NOTE = '家里一直开着的小设备（ESP32）。电脑关机后，在“电脑不在线”的提示上点“开机”，由它把电脑叫醒';

  /** 移除开机器的确认框正文 */
  static readonly REMOVE_TEXT = '移除后它就收不到开机指令了，它自己会回到配网模式；想再用，在这里重新添加、填新的配对码就行。';

  /**
   * 电脑不在线时的提示条。显示条件同网页：连着服务器、选了电脑、它不在线，而且它能开机或者账号下有开机器。
   * @param connected 和服务器连着（鉴权过了）
   * @param hostName 当前电脑的名字；没选电脑时传 null
   * @param online 当前电脑在线
   * @param wake 当前电脑能远程开机（hosts 里的 wake）
   * @param wakers 账号下的开机器
   * @param busy 正在开的就是这台
   * @param sent 开机器回了"发出去了"（busy 时才有意义）
   * @param failed 上次给这台发了开机信号，3 分钟没等到它上线
   */
  static banner(
    connected: boolean,
    hostName: string | null,
    online: boolean,
    wake: boolean,
    wakers: WakerInfo[],
    busy: boolean,
    sent: boolean,
    failed: boolean,
  ): OfflineBanner {
    if (!connected || hostName === null || online || !(wake || wakers.length > 0)) {
      return { show: false, title: '', note: '', button: false, buttonText: '', buttonEnabled: false };
    }
    const anyOnline = wakers.some((w: WakerInfo) => w.online);
    let note: string;
    if (busy) {
      note = sent ? '开机信号已发出，等电脑开机、被控端上线（一般一两分钟）' : '正在让开机器发开机信号…';
    } else if (failed) {
      note = '上次发了开机信号，3 分钟没等到它上线。看看 BIOS 里的网络唤醒、Windows 的快速启动和网线，见说明文档';
    } else if (wake) {
      note = '可以让家里的开机器把它打开';
    } else if (anyOnline) {
      note = '服务器还不知道它的网卡地址：电脑开着时运行一次新版被控端就行';
    } else {
      note = '开机器不在线，开不了机';
    }
    return {
      show: true,
      title: busy ? `电脑「${hostName}」正在开机` : `电脑「${hostName}」不在线`,
      note,
      button: wake || busy,
      buttonText: busy ? '开机中…' : '开机',
      buttonEnabled: !busy,
    };
  }

  /** wake-result 不 ok 时的提示 */
  static resultText(code: string): string {
    switch (code) {
      case 'online':
        return '电脑已经在线了';
      case 'no-host':
        return '账号下没有这台电脑';
      case 'no-mac':
        return '服务器还不知道这台电脑的网卡地址：电脑开着时运行一次新版被控端，就会报上来';
      case 'no-waker':
        return '开机器不在线：看看它通着电、连着家里的 Wi-Fi 没有';
      case 'rate-limited':
        return '开机太频繁了，稍后再试';
      case 'send-failed':
        return '开机器没能发出开机信号';
      case 'timeout':
        return '开机器没有回应，稍后再试';
      case 'unsupported':
        return '服务器版本太旧，还不支持开机器';
      default:
        return `开机失败（${code.length > 0 ? code : '未知错误'}）`;
    }
  }

  /** 正在开的电脑上线了 */
  static onlineText(hostName: string): string {
    return `电脑「${hostName}」已经开机上线`;
  }

  /** 等了 3 分钟还没上线；电脑已经不在列表里时 hostName 是空串 */
  static gaveUpText(hostName: string): string {
    return `等了 3 分钟，电脑「${hostName}」还没上线`;
  }

  /** 没拿到配对码的提示 */
  static codeErrorText(error: string): string {
    if (error === 'too-many') {
      return '配对码要得太频繁了，过一会儿再试';
    }
    if (error === 'unsupported') {
      return '服务器版本太旧，还不支持开机器';
    }
    return '没能拿到配对码';
  }

  /** 配对码弹框的标题 */
  static codeTitle(code: string): string {
    return `配对码 ${code}`;
  }

  /**
   * 配对码弹框的正文：有效期和配对步骤（docs/14 第 3.3 节）。
   * @param expiresIn 有效秒数，没带时按 10 分钟
   * @param server 现在登录的服务器，写法和登录页上填的一样
   */
  static pairingText(expiresIn: number, server: string): string {
    const mins = Math.round((expiresIn > 0 ? expiresIn : 600) / 60);
    return `${mins} 分钟内有效，用一次就作废。\n` +
      '1. 给开机器通上电。还没配过的开机器会开一个名字以“RC-Waker”开头的 Wi-Fi 热点。\n' +
      '2. 手机连上这个热点，会自动弹出设置页（没弹出就在浏览器里打开 192.168.4.1）。\n' +
      `3. 选家里的 Wi-Fi、填密码，服务器填 ${server}，再填这个配对码，保存。\n` +
      '开机器连上以后，这里的列表会显示它“在线”。';
  }

  /** 移除开机器的确认框标题 */
  static removeTitle(name: string): string {
    return `移除开机器「${name}」？`;
  }
}
