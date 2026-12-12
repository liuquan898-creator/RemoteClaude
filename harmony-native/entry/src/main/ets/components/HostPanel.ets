import { controller } from '../RemoteController';
import { AppState, Link, PcTarget, RtcPhase, UnlockPrompt } from '../model/AppState';
import { HostCommands, HostCommandsMenu, HostMenuItemsPlan, PowerOp } from '../logic/HostCommands';
import { RcColors } from '../common/Theme';
import { RcDialog } from './Dialog';

/**
 * 一台电脑的操作菜单（对照安卓端 ui/HostMenu.kt）：开机、重排窗口、所有会话提到最前、暂停或恢复自动平铺、锁定或解锁电脑、
 * 开关隐私屏、忘掉记下的解锁密码、新建环境、重启、关机、要先升级被控端，以及锁定确认、关机或重启确认、输入密码的对话框。
 * 会话列表页（电脑栏上每台电脑的"⋮"）和画面页（右上角菜单里的"电脑「名字」"）共用。
 * 输密码的对话框开没开记在 AppState.unlockPrompt 里：记下的密码不对了时控制器也要弹它
 */

/** 关机或重启确认是为哪台电脑、哪个操作开的 */
export interface PowerConfirm {
  target: PcTarget;
  op: PowerOp;
}

@ObservedV2
export class HostDialogs {
  /** 锁定确认是为哪台电脑开的；为 null 表示没开 */
  @Trace lockConfirm: PcTarget | null = null;
  /** 关机或重启确认；为 null 表示没开 */
  @Trace powerConfirm: PowerConfirm | null = null;
  /** "被控端版本太旧、要先升级"的说明开着（会话列表页的菜单里点了"重排窗口、锁定电脑…"） */
  @Trace hostUpgrade: boolean = false;
}

export function hostMenu(s: AppState): HostCommandsMenu {
  return HostCommands.menu(
    s.link === Link.Online && s.hostOnline(),
    s.hostCommands,
    s.rtc === RtcPhase.Connected,
    s.tileAvailable,
    s.pcLocked,
    s.unlockAvailable,
    s.unlockCanRemember
  );
}

/** 当前这台电脑的操作菜单里有哪几项；listPage：会话列表页（有开机、新建环境、要先升级被控端） */
export function hostItems(s: AppState, listPage: boolean): HostMenuItemsPlan {
  return HostCommands.items(
    hostMenu(s),
    s.link === Link.Online,
    s.hostOnline(),
    listPage,
    s.offlineBanner(),
    s.hostCommands,
    s.unlockSaved,
    s.hostTooOld,
    s.powerPending.length > 0 && s.powerPending === s.hostId
  );
}

/** 为当前这台电脑打开关机或重启确认（@Builder 里不能声明变量，放在这里） */
function openPowerConfirm(s: AppState, dialogs: HostDialogs, op: PowerOp): void {
  const c: PowerConfirm = { target: s.pcTarget(), op: op };
  dialogs.powerConfirm = c;
}

/**
 * 当前这台电脑的操作菜单里的各项，放进页面的 Menu() 里。
 * s、dialogs 是对象，按引用传，里面的字段变了会跟着刷新；listPage 是页面定死的，按值传没关系。
 * 会变的状态都在这里面读（hostItems(s, ...)），不要算好了当参数传进来：@Builder 的参数按值传，不会跟着刷新
 */
@Builder
export function HostMenuItems(s: AppState, dialogs: HostDialogs, listPage: boolean) {
  // 一项不可点的说明：没连上服务器、电脑不在线又没法远程开机、电脑在线但一项能做的都没有（不弹个空菜单）
  if (hostItems(s, listPage).notice.length > 0) {
    MenuItem({ content: hostItems(s, listPage).notice }).enabled(false)
  }
  // 开机（协议 2.12）：条件、文字同开机提示条，只在会话列表页
  if (hostItems(s, listPage).wake) {
    MenuItem({ content: hostItems(s, listPage).wakeText })
      .enabled(hostItems(s, listPage).wakeEnabled)
      .onClick(() => controller.startWake())
    // 这台电脑不能远程开机时，下面一行灰字说原因（同提示条第二行）
    if (hostItems(s, listPage).wakeNote.length > 0) {
      MenuItem({ content: hostItems(s, listPage).wakeNote }).enabled(false)
    }
  }
  if (hostItems(s, listPage).tile) {
    MenuItem({ content: '重排窗口' }).onClick(() => controller.tile('arrange'))
    MenuItem({ content: '所有会话提到最前' }).onClick(() => controller.tile('raise'))
    MenuItem({ content: s.tilePaused ? '恢复自动平铺' : '暂停自动平铺' })
      .onClick(() => controller.tile(s.tilePaused ? 'resume' : 'pause'))
  }
  if (hostItems(s, listPage).lock) {
    if (s.pcLocked) {
      MenuItem({ content: s.unlocking ? '正在解锁电脑…' : '解锁电脑' })
        .enabled(hostMenu(s).lockEnabled && !s.unlocking)
        .onClick(() => {
          controller.requestUnlock();
        })
    } else {
      MenuItem({ content: '锁定电脑' })
        .enabled(hostMenu(s).lockEnabled)
        .onClick(() => {
          dialogs.lockConfirm = s.pcTarget();
        })
    }
  }
  // 隐私屏（docs/11 第 4.4 节）：显示条件见 HostCommands.menu（unlockCanRemember 就是拿 host-state 带布尔的 privacy
  // 认出的 0.9.32 起）。锁着时也显示，开着的话被控端在下次从手机解锁时盖上
  if (hostItems(s, listPage).privacy) {
    MenuItem({ content: s.pcPrivacy ? '关闭隐私屏' : '打开隐私屏' })
      .enabled(hostMenu(s).lockEnabled)
      .onClick(() => {
        controller.setPrivacy(!s.pcPrivacy);
      })
  }
  // 电脑记着解锁密码时才显示（协议 2.9"记住解锁密码"），这个命令只走信令通道
  if (hostItems(s, listPage).forget) {
    MenuItem({ content: '忘掉记下的解锁密码' })
      .enabled(hostMenu(s).lockEnabled)
      .onClick(() => {
        controller.forgetUnlockPassword();
      })
  }
  // 选电脑上的一个文件夹作为 Claude 的新本地环境，并在它下面新建会话（docs/07 第 9 节，被控端 0.9.36 起），只在会话列表页
  if (hostItems(s, listPage).newEnv) {
    MenuItem({ content: '新建环境' })
      .onClick(() => controller.openNewEnv())
  }
  // 重启（restart，被控端 0.9.50 起）、关机（shutdown，0.9.49 起）：只走信令通道，电脑在线、推过 host-state 才显示，
  // 锁着时也能用；等回执时两项都点不了
  if (hostItems(s, listPage).restart) {
    MenuItem({ content: HostCommands.RESTART_ITEM })
      .enabled(hostItems(s, listPage).powerEnabled)
      .onClick(() => openPowerConfirm(s, dialogs, PowerOp.Restart))
  }
  if (hostItems(s, listPage).shutdown) {
    MenuItem({ content: HostCommands.SHUTDOWN_ITEM })
      .enabled(hostItems(s, listPage).powerEnabled)
      .onClick(() => openPowerConfirm(s, dialogs, PowerOp.Shutdown))
  }
  // 被控端是 0.9.6 以前的版本：点了说明要先升级（说明框在会话列表页里）
  if (hostItems(s, listPage).upgrade) {
    MenuItem({ content: '重排窗口、锁定电脑…', labelInfo: '要先升级被控端' })
      .onClick(() => {
        dialogs.hostUpgrade = true;
      })
  }
}

/**
 * 输密码解锁的对话框。只在 AppState.unlockPrompt 不为 null 时建出来：关掉（取消、发出、退出登录、换电脑、退到后台）
 * 就连同输了一半的密码一起销毁，下次打开是空的
 */
@ComponentV2
struct UnlockPromptDialog {
  @Require @Param prompt: UnlockPrompt | null;
  /** 密码只在这个对话框的内存里，发出去就丢掉 */
  @Local password: string = '';
  /** "记住密码"（协议 2.9"记住解锁密码"），一开始照上次的选择，没选过时是勾着；被控端不认时不显示 */
  @Local remember: boolean = controller.state.settings.rememberUnlock;

  /** 框还开着、却换成了另一次弹出（别的电脑、记下的密码不对了）：清掉输了一半的密码 */
  @Monitor('prompt')
  onPromptChanged(): void {
    this.password = '';
    this.remember = controller.state.settings.rememberUnlock;
  }

  private close(): void {
    this.password = '';
    controller.dismissUnlockPrompt();
  }

  /** 发给对话框打开时的那台电脑；当前电脑换了，控制器不发、会提示 */
  private submit(): void {
    const t = this.prompt;
    const p = this.password;
    // 被控端不认"记住密码"（框里没显示那个勾）就不带 save
    const save: boolean | null = t !== null && t.canRemember ? this.remember : null;
    this.close();
    if (t !== null && p.length > 0) {
      controller.unlockPc(t.hostId, p, save);
    }
  }

  private title(): string {
    const t = this.prompt;
    return `解锁${t !== null ? t.label : '这台电脑'}`;
  }

  /** 弹框的原因，比如记下的密码不对了；平常没有 */
  private note(): string {
    const t = this.prompt;
    return t !== null ? t.note : '';
  }

  private canRemember(): boolean {
    const t = this.prompt;
    return t !== null && t.canRemember;
  }

  build() {
    RcDialog({
      title: this.title(),
      message: this.canRemember() ? '输入这台电脑的 Windows 登录密码或 PIN。' :
        '输入这台电脑的 Windows 登录密码或 PIN。只用这一次，手机和电脑都不保存。',
      confirmText: '解锁',
      confirmEnabled: this.password.length > 0,
      onConfirm: () => this.submit(),
      onCancel: () => this.close()
    }) {
      if (this.note().length > 0) {
        Text(this.note()).fontSize(13).fontColor(RcColors.Warn)
      }
      TextInput({ text: this.password, placeholder: '密码或 PIN' })
        .type(InputType.Password)
        .defaultFocus(true)
        .enterKeyType(EnterKeyType.Done)
        .onChange((v: string) => {
          this.password = v;
        })
        .onSubmit(() => this.submit())
      if (this.canRemember()) {
        Row({ space: 8 }) {
          Toggle({ type: ToggleType.Checkbox, isOn: this.remember })
            .selectedColor(RcColors.Accent)
            .onChange((v: boolean) => {
              this.remember = v;
            })
          Text('记住密码')
            .fontSize(14)
            .fontColor(RcColors.Text)
            .onClick(() => {
              this.remember = !this.remember;
            })
        }
        Text(this.remember ? '密码加密后存在服务器上，只有这台电脑解得开；下次从手机解锁不用再输' :
          '只用这一次，手机和电脑都不保存；原来记下的也一起删掉')
          .fontSize(12)
          .fontColor(RcColors.Muted)
      }
    }
  }
}

/** 锁定确认、关机或重启确认和输入密码的对话框，放在页面最外层的 Stack 里 */
@ComponentV2
export struct HostDialogsView {
  @Require @Param s: AppState;
  @Require @Param dialogs: HostDialogs;

  /** 锁定、关机、重启确认是为原来那台电脑开的：换了电脑就关掉（提交时还会再核对一次） */
  @Monitor('s.hostId')
  onHostChanged(): void {
    this.dialogs.lockConfirm = null;
    this.dialogs.powerConfirm = null;
  }

  private confirmPower(): void {
    const c = this.dialogs.powerConfirm;
    this.dialogs.powerConfirm = null;
    if (c === null) {
      return;
    }
    if (c.op === PowerOp.Restart) {
      controller.restartPc(c.target.hostId);
    } else {
      controller.shutdownPc(c.target.hostId);
    }
  }

  private powerOp(): PowerOp {
    const c = this.dialogs.powerConfirm;
    return c !== null ? c.op : PowerOp.Shutdown;
  }

  private powerTitle(): string {
    const c = this.dialogs.powerConfirm;
    return HostCommands.powerTitle(this.powerOp(), c !== null ? c.target.label : '这台电脑');
  }

  /** 关机的第二段按这台电脑现在能不能远程开机说（hosts 里的 wake，协议 2.12）；重启的第二段说重启后怎么上线 */
  private powerMessage(): string {
    const c = this.dialogs.powerConfirm;
    return HostCommands.powerMessage(this.powerOp(), c !== null && this.s.hostCanWake(c.target.hostId));
  }

  private confirmLock(): void {
    const t = this.dialogs.lockConfirm;
    this.dialogs.lockConfirm = null;
    if (t !== null) {
      controller.lockPc(t.hostId);
    }
  }

  private lockTitle(): string {
    const t = this.dialogs.lockConfirm;
    return `锁定${t !== null ? t.label : '这台电脑'}？`;
  }

  build() {
    Stack() {
      if (this.dialogs.lockConfirm !== null) {
        RcDialog({
          title: this.lockTitle(),
          message: this.s.unlockAvailable ? '效果和在电脑上按 Win+L 一样。之后可以在这里输入 Windows 密码或 PIN 解锁。' :
            this.s.unlockUntrusted ?
              '效果和在电脑上按 Win+L 一样。这台电脑上的解锁服务要重新安装（版本太旧或没通过核实），锁定后只能回到电脑前解锁。' :
              '效果和在电脑上按 Win+L 一样。这台电脑没装解锁服务，锁定后只能回到电脑前解锁。',
          confirmText: '锁定',
          onConfirm: () => this.confirmLock(),
          onCancel: () => {
            this.dialogs.lockConfirm = null;
          }
        })
      }
      if (this.dialogs.powerConfirm !== null) {
        RcDialog({
          title: this.powerTitle(),
          message: this.powerMessage(),
          confirmText: this.powerOp().item,
          cancelText: '取消',
          onConfirm: () => this.confirmPower(),
          onCancel: () => {
            this.dialogs.powerConfirm = null;
          }
        })
      }
      if (this.s.unlockPrompt !== null) {
        UnlockPromptDialog({ prompt: this.s.unlockPrompt })
      }
    }
    .width('100%')
    .height('100%')
    .hitTestBehavior(this.dialogs.lockConfirm !== null || this.dialogs.powerConfirm !== null ||
      this.s.unlockPrompt !== null ? HitTestMode.Default : HitTestMode.Transparent)
  }
}
