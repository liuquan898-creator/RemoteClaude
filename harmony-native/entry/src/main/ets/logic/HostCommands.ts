import type { OfflineBanner } from './Wake';

/**
 * 锁定那一项现在是什么。对照安卓端 HostCommands.LockItem 枚举：
 * 做成只有两个静态实例的类，ArkTS 里照样写 LockItem.Lock、LockItem.Unlock，用 === 比较
 */
export class LockItem {
  static readonly Lock = new LockItem('Lock');
  static readonly Unlock = new LockItem('Unlock');

  /** 和 Kotlin 枚举的 name 一样 */
  readonly name: string;

  private constructor(name: string) {
    this.name = name;
  }
}

/**
 * 关机或重启（协议 2.9 的 shutdown、restart）。同 LockItem 做成只有两个静态实例的类，用 === 比较。
 * 两个命令的流程、提示一样，只是字眼和要求的被控端版本不同
 */
export class PowerOp {
  static readonly Shutdown = new PowerOp('shutdown', 's', '关机', '0.9.49');
  static readonly Restart = new PowerOp('restart', 'r', '重启', '0.9.50');

  /** host-cmd 的 op */
  readonly op: string;
  /** req 编号的前缀 */
  readonly prefix: string;
  /** 菜单项、确认框按钮和提示里的字眼 */
  readonly item: string;
  /** 被控端从这个版本起认这个命令 */
  readonly minVersion: string;

  private constructor(op: string, prefix: string, item: string, minVersion: string) {
    this.op = op;
    this.prefix = prefix;
    this.item = item;
    this.minVersion = minVersion;
  }
}

/**
 * 一台电脑的操作菜单里显示哪几项（HostCommands.items）。字段都在（ArkTS 不认辨识联合的收窄）
 */
export interface HostMenuItemsPlan {
  /** 一项不可点的说明（没连上服务器、电脑不在线、电脑还没准备好）；空串时不显示 */
  notice: string;
  /** 显示"开机"（电脑不在线，条件同开机提示条） */
  wake: boolean;
  /** "开机"或"开机中…" */
  wakeText: string;
  wakeEnabled: boolean;
  /** "开机"点不了的原因（这台电脑不能远程开机），显示在它下面；空串时没有 */
  wakeNote: string;
  /** 重排窗口、所有会话提到最前、暂停或恢复自动平铺 */
  tile: boolean;
  /** 锁定或解锁电脑（是哪一项、能不能点见 HostCommandsMenu 的 lock、lockEnabled） */
  lock: boolean;
  /** 打开或关闭隐私屏（能不能点跟 lockEnabled） */
  privacy: boolean;
  /** 忘掉记下的解锁密码（能不能点跟 lockEnabled） */
  forget: boolean;
  /** 新建环境（只在会话列表页） */
  newEnv: boolean;
  restart: boolean;
  shutdown: boolean;
  /** 重启、关机能不能点：等回执时都点不了 */
  powerEnabled: boolean;
  /** "重排窗口、锁定电脑… / 要先升级被控端"（只在会话列表页） */
  upgrade: boolean;
}

/**
 * 电脑操作菜单里那几项的显示状态（对照安卓端 HostCommands.Menu）。
 * 不叫 Menu：ArkUI 有同名的内置组件，在 .ets 里导入会挡住它
 */
export interface HostCommandsMenu {
  /** 显示平铺的三项（重排、提到最前、暂停或恢复） */
  tile: boolean;
  /** 电脑没锁时是"锁定电脑"，锁着时是"解锁电脑" */
  lock: LockItem;
  /** 锁定或解锁那一项能不能点 */
  lockEnabled: boolean;
  /** 显示"打开隐私屏/关闭隐私屏"（能不能点跟 lockEnabled） */
  privacy: boolean;
  /** 显示"关机"（协议 2.9 的 shutdown，只走信令通道）：电脑在线、收到过它的 host-state。锁着时也显示、能点 */
  shutdown: boolean;
}

/**
 * 电脑操作菜单里的几项：重排窗口、所有会话提到最前、暂停或恢复自动平铺、锁定或解锁电脑。
 * 连着画面时走数据通道（协议文档 4.6、4.7）；停在会话列表、没连画面时走信令通道（协议文档 2.9），
 * 要电脑上的被控端 0.9.6 或更新的版本。这里只管哪几项显示、能不能点、提示什么。
 * 对照安卓端 windows/HostCommands.kt。
 */
export class HostCommands {
  /** 电脑上的被控端从这个版本起认不连画面的命令 */
  static readonly MIN_HOST_VERSION = '0.9.6';

  static readonly OK = 'ok';

  /** 被控端是旧版本时的说明 */
  static readonly UNSUPPORTED_TEXT =
    `不打开会话窗口就重排窗口、锁定和解锁电脑，要电脑上的被控端 ${HostCommands.MIN_HOST_VERSION} 或更新的版本。` +
    '可以让它现在升级，升级时被控端会重启，几十秒后自动重连。升级之前，这几项在打开某个会话窗口后、右上角菜单的“电脑「名字」”一项里。';

  /** 被控端是旧版本、又没连画面时点了命令的短提示 */
  static readonly UNSUPPORTED_TOAST = `电脑上的被控端版本太旧，升级到 ${HostCommands.MIN_HOST_VERSION} 以后才能在这里操作`;

  /**
   * @param online 连着服务器，而且当前这台电脑在线
   * @param commands 电脑的被控端认不连画面的命令（收到过它的 host-state）
   * @param rtcConnected 画面连接是通的（数据通道能用）
   * @param tileAvailable 电脑上的窗口平铺在运行
   * @param unlockAvailable 电脑上装了解锁服务
   * @param canRemember 被控端 0.9.32 起（认"记住解锁密码"，也认隐私屏的开关）
   */
  static menu(
    online: boolean,
    commands: boolean,
    rtcConnected: boolean,
    tileAvailable: boolean,
    pcLocked: boolean,
    unlockAvailable: boolean,
    canRemember: boolean,
  ): HostCommandsMenu {
    const ready = online && (commands || rtcConnected);
    return {
      tile: ready && tileAvailable,
      lock: pcLocked ? LockItem.Unlock : LockItem.Lock,
      lockEnabled: ready && (!pcLocked || unlockAvailable),
      // 隐私屏（docs/11 第 4.4 节）走信令通道的 host-cmd、要靠解锁服务：被控端 0.9.32 起才认（0.9.6 到 0.9.31 回 bad-op），
      // 服务装了且核实过才显示。锁着时也显示：被控端记下开关，开着的话下次从手机解锁时盖上（0.9.33 起）
      privacy: commands && canRemember && unlockAvailable,
      // 关机只走信令通道，要被控端推过 host-state；更旧的被控端（0.9.49 以前）回 bad-op，那时再提示升级
      shutdown: online && commands,
    };
  }

  /**
   * 会话列表页要不要提示升级被控端。
   * @param tooOld 这次连上以后电脑回过窗口列表，却没推过 host-state：是旧版本。
   *   host-state 在控制端一连上时就推，总比窗口列表先到，所以回了列表还没有状态就不会再有了
   */
  static needsUpgrade(online: boolean, tooOld: boolean): boolean {
    return online && tooOld;
  }

  /** 解锁回执对应的提示；code 为 null 表示没等到回执，OK 表示解开了；其余返回 null（用画面页的通用提示） */
  static unlockText(code: string | null): string | null {
    if (code === null) return '电脑没有回应，电脑上的被控端可能需要更新';
    switch (code) {
      case HostCommands.OK:
        return '电脑已解锁';
      case 'closed':
        return '连接断开了，不知道电脑解锁了没有';
      // 被控端重启后换了密钥，手机手里的还是旧的；新的随后会推过来
      case 'bad-key':
      case 'replayed':
        return '电脑上的被控端刚重启过，请再试一次';
      // 隐私屏开着、解锁前要先盖却没盖上，被控端没有解锁（docs/11 第 4.4 节）
      case 'privacy-failed':
        return '隐私屏没盖上，没有解锁。电脑上的解锁服务可能要重新安装；也可以先在菜单里“关闭隐私屏”再解锁';
      // 用记下的密码解锁（协议 2.9"记住解锁密码"）：不对了被控端已经删掉；或者电脑上其实没有
      case 'saved-wrong':
        return '记下的密码不对了（可能改过密码），已经删掉，请重新输入';
      case 'no-saved':
        return '电脑上没有记下的密码了，请输入密码';
      default:
        return null;
    }
  }

  /** 用记下的密码解锁的结果要不要弹输入框让用户手动输（只试一次，别的错误照常提示） */
  static needsPassword(code: string | null): boolean {
    return code === 'saved-wrong' || code === 'no-saved';
  }

  /**
   * 开、关隐私屏（docs/11 第 4.4 节）的回执对应的提示；code 为 null 表示没等到回执。
   * pcLocked：发命令时电脑锁着，打开只是记下，下次从手机解锁时才盖上（被控端 0.9.33 起）
   */
  static privacyText(on: boolean, code: string | null, pcLocked: boolean): string {
    if (code === HostCommands.OK) {
      if (!on) {
        return '已关闭隐私屏';
      }
      return pcLocked ? '已打开隐私屏：从手机解锁后，电脑的显示器会盖上黑幕' : '已打开隐私屏：电脑的显示器盖上了黑幕';
    }
    if (code === null) {
      return '电脑没有回应';
    }
    if (code === 'bad-op') {
      return '电脑上的被控端太旧，不支持隐私屏，请升级';
    }
    return on ? '隐私屏没打开，电脑上的解锁服务可能要重新安装' : '隐私屏没关掉';
  }

  /** 忘掉记下的解锁密码（forget-password）的回执对应的提示 */
  static forgetText(code: string | null): string {
    if (code === HostCommands.OK) {
      return '电脑已经忘掉记下的解锁密码';
    }
    if (code === null) {
      return '电脑没有回应';
    }
    if (code === 'bad-op') {
      return '电脑上的被控端太旧，请升级';
    }
    return `没能忘掉记下的密码（${code}）`;
  }

  // ---------------------------------------------------------------- 关机、重启（协议 2.9 的 shutdown，被控端 0.9.49 起；
  // restart，被控端 0.9.50 起）。两个命令除了字眼一样走：只走信令通道、必须带 req、等回执 10 秒。
  // 文字三个控制端（网页、安卓、鸿蒙）一字不差

  /** 关机、重启等回执多久 */
  static readonly SHUTDOWN_TIMEOUT_MS = 10000;

  /** 关机的菜单项和确认框按钮 */
  static readonly SHUTDOWN_ITEM = '关机';

  /** 重启的菜单项和确认框按钮 */
  static readonly RESTART_ITEM = '重启';

  /** 关机确认框正文第一段 */
  static readonly SHUTDOWN_WARNING = '电脑会在几秒后关机：没保存的内容会丢失，正在运行的 Claude 任务会中断。';

  /** 重启确认框正文第二段：重启后怎么回来 */
  static readonly RESTART_NOTE =
    '重启后要等 Windows 自动登录、被控端自己启动，电脑才会重新上线；没设自动登录的话，要回到电脑前登录。';

  /**
   * 确认框标题；label 是提示里的叫法（AppState.pcLabel：「名字」，没有名字时是"这台电脑"）
   */
  static powerTitle(op: PowerOp, label: string): string {
    return `让${label}${op.item}？`;
  }

  /** 确认框正文第一段 */
  static powerWarning(op: PowerOp): string {
    return `电脑会在几秒后${op.item}：没保存的内容会丢失，正在运行的 Claude 任务会中断。`;
  }

  /**
   * 确认框正文：第一段警告，空一行，第二段说之后怎么回来。
   * wake 是这台电脑现在能不能远程开机（协议 2.12），只有关机用得着
   */
  static powerMessage(op: PowerOp, wake: boolean): string {
    if (op === PowerOp.Restart) {
      return HostCommands.powerWarning(op) + '\n\n' + HostCommands.RESTART_NOTE;
    }
    return HostCommands.powerWarning(op) + '\n\n' + (wake ? '关机后可以在这里点“开机”把它再打开。' :
      '这台电脑现在不能远程开机（没有在线的开机器，或者服务器还不知道它的网卡地址），关机后只能回到电脑前开机。');
  }

  /**
   * 关机、重启回执的提示。code：HostCommands.OK 是电脑接受了；null 是 10 秒没等到回执；'closed' 是等的时候和服务器断开了
   */
  static powerText(op: PowerOp, label: string, code: string | null): string {
    if (code === HostCommands.OK) {
      return `${label}正在${op.item}`;
    }
    if (code === null) {
      return `电脑没有回应，不知道${op.item}了没有`;
    }
    switch (code) {
      case 'closed':
        return `连接断开了，不知道${op.item}了没有`;
      case 'bad-op':
        return `电脑上的被控端版本太旧，升级到 ${op.minVersion} 以后才能${op.item}`;
      case 'mac-unsupported':
        return `Mac 版被控端还不支持远程${op.item}`;
      default:
        return `没能${op.item}（${code}）`;
    }
  }

  static shutdownTitle(label: string): string {
    return HostCommands.powerTitle(PowerOp.Shutdown, label);
  }

  /** 关机确认框正文（wake 是这台电脑现在能不能远程开机，协议 2.12） */
  static shutdownMessage(wake: boolean): string {
    return HostCommands.powerMessage(PowerOp.Shutdown, wake);
  }

  static shutdownText(label: string, code: string | null): string {
    return HostCommands.powerText(PowerOp.Shutdown, label, code);
  }

  static restartTitle(label: string): string {
    return HostCommands.powerTitle(PowerOp.Restart, label);
  }

  static restartMessage(): string {
    return HostCommands.powerMessage(PowerOp.Restart, false);
  }

  static restartText(label: string, code: string | null): string {
    return HostCommands.powerText(PowerOp.Restart, label, code);
  }

  // ---------------------------------------------------------------- 每台电脑自己的操作菜单
  // （会话列表页电脑栏上每台电脑的"⋮"、画面页右上角菜单里的"电脑「名字」"，两页共用 HostPanel.HostMenuItems）

  /** 没连上服务器时菜单里那一项不可点的说明 */
  static readonly NOTICE_NO_SERVER = '没连上服务器';

  /** 电脑不在线、又没法远程开机时菜单里那一项不可点的说明 */
  static readonly NOTICE_OFFLINE = '电脑不在线';

  /** 电脑在线、却一项能做的都没有（比如还没收到它的 host-state）时那一项不可点的说明 */
  static readonly NOTICE_NOT_READY = '电脑还没准备好，过几秒再试';

  /**
   * 一台电脑的操作菜单里有哪些项（自上而下：开机；重排窗口、提到最前、暂停或恢复自动平铺；锁定或解锁；隐私屏；
   * 忘掉记下的解锁密码；新建环境；重启；关机；"要先升级被控端"）。每一项什么时候显示、能不能点，和原来右上角菜单里一样。
   * @param m HostCommands.menu 的结果
   * @param linked 连着服务器
   * @param hostOnline 当前这台电脑在线
   * @param listPage 是会话列表页（只有这一页有"开机""新建环境""要先升级被控端"）
   * @param banner 电脑不在线时的开机提示条（AppState.offlineBanner），"开机"一项的显示条件、文字照它
   * @param commands 收到过这台电脑的 host-state
   * @param unlockSaved 电脑记着解锁密码
   * @param tooOld 被控端是 0.9.6 以前的版本（回过窗口列表却没推过 host-state）
   * @param powerBusy 正在等这台电脑关机或重启的回执
   */
  static items(
    m: HostCommandsMenu,
    linked: boolean,
    hostOnline: boolean,
    listPage: boolean,
    banner: OfflineBanner,
    commands: boolean,
    unlockSaved: boolean,
    tooOld: boolean,
    powerBusy: boolean,
  ): HostMenuItemsPlan {
    const p: HostMenuItemsPlan = {
      notice: '',
      wake: false,
      wakeText: '',
      wakeEnabled: false,
      wakeNote: '',
      tile: false,
      lock: false,
      privacy: false,
      forget: false,
      newEnv: false,
      restart: false,
      shutdown: false,
      powerEnabled: false,
      upgrade: false,
    };
    if (!linked || !hostOnline) {
      // 不在线：只有"开机"（条件同开机提示条，只在会话列表页），或者一项不可点的说明
      if (listPage && banner.show) {
        p.wake = true;
        p.wakeText = banner.buttonText;
        p.wakeEnabled = banner.button && banner.buttonEnabled;
        // 不能远程开机（wake 不是 true）时说原因，同提示条第二行
        p.wakeNote = banner.button ? '' : banner.note;
      } else {
        p.notice = linked ? HostCommands.NOTICE_OFFLINE : HostCommands.NOTICE_NO_SERVER;
      }
      return p;
    }
    p.tile = m.tile;
    p.lock = true;
    p.privacy = m.privacy;
    p.forget = commands && unlockSaved;
    p.newEnv = listPage && commands;
    p.restart = m.shutdown;
    p.shutdown = m.shutdown;
    p.powerEnabled = !powerBusy;
    p.upgrade = listPage && HostCommands.needsUpgrade(true, tooOld);
    // 隐私屏、忘掉密码能不能点都跟锁定那一项；关机、重启在等回执时虽然点不了，也算有事可做
    const doable = p.tile || m.lockEnabled || p.newEnv || p.shutdown || p.upgrade;
    if (!doable) {
      p.lock = false;
      p.privacy = false;
      p.forget = false;
      p.notice = HostCommands.NOTICE_NOT_READY;
    }
    return p;
  }
}
