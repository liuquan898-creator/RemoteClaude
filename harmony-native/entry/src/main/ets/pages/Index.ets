import { controller } from '../RemoteController';
import { AppState, Screens } from '../model/AppState';
import { RcColors } from '../common/Theme';
import { AppLock } from '../common/AppLock';
import { AuthView } from '../components/AuthView';
import { SessionsView } from '../components/SessionsView';
import { RemoteView } from '../components/RemoteView';
import { ApprovalsView } from '../components/ApprovalsView';
import { RcDialog } from '../components/Dialog';

/** 根页面：按状态切账号页、会话列表、画面页；App 锁、审批面板、关防录屏的确认框盖在上面（对照安卓端 ui/AppRoot.kt） */
@Entry
@ComponentV2
struct Index {
  private s: AppState = controller.state;

  aboutToAppear(): void {
    const ui = this.getUIContext();
    controller.toastSink = (text: string) => {
      try {
        ui.getPromptAction().showToast({ message: text, duration: 2500 });
      } catch (e) {
        // 页面还没准备好
      }
    };
  }

  @Monitor('s.locked')
  onLockedChanged(): void {
    if (this.s.locked) {
      this.unlock();
    }
  }

  /** 验证框正在显示：回到前台时 @Monitor 和 onPageShow 都会叫解锁，只弹一个 */
  private authInFlight: boolean = false;

  private unlock(): void {
    if (this.authInFlight) {
      return;
    }
    this.authInFlight = true;
    controller.authenticating = true;
    AppLock.authenticate((ok: boolean) => {
      this.authInFlight = false;
      controller.authenticating = false;
      if (ok) {
        controller.onUnlocked();
      }
    });
  }

  onPageShow(): void {
    if (this.s.locked) {
      this.unlock();
    }
  }

  onBackPress(): boolean {
    // App 锁着（只显示锁屏）：返回键交给系统，不去动锁屏后面看不见的界面
    if (this.s.locked) {
      return false;
    }
    if (!this.s.locked && this.s.guardPrompt !== null) {
      controller.cancelGuardPrompt();
      return true;
    }
    if (this.s.showApprovals) {
      controller.closeApprovals();
      return true;
    }
    // "新建环境"界面开着：先回上一级，到了最上一层再关掉。正在新建（转圈框盖在上面）时不动，同安卓端。
    // 它在会话列表页上，画面页（比如冷启动自动回到了上次的窗口）里的返回键不归它管
    const nb = this.s.newEnv;
    if (nb !== null && this.s.screen === Screens.Sessions) {
      if (nb.folderDraft !== null || nb.confirm !== null) {
        // "新建文件夹"、"新建环境"的框开着：返回键只关框（同安卓端里面的对话框先接住返回键）
        nb.folderDraft = null;
        nb.confirm = null;
      } else if (this.s.opening === null) {
        controller.newEnvUp();
      }
      return true;
    }
    // 页面上叠着设置、切换面板、确认框、解锁密码框等浮层：先关最上面那层，不直接退出画面页、也不让 App 退到后台
    const closeOverlay = controller.closeTopOverlay;
    if (closeOverlay !== null && closeOverlay()) {
      return true;
    }
    if (this.s.screen === Screens.Remote) {
      controller.backFromRemote();
      return true;
    }
    return false;
  }

  @Builder
  lockScreen() {
    Column({ space: 16 }) {
      SymbolGlyph($r('sys.symbol.lock')).fontSize(48).fontColor([RcColors.Muted])
      Text('RemoteClaude 已锁定').fontSize(18).fontWeight(FontWeight.Medium).fontColor(RcColors.Text)
      Button('解锁')
        .backgroundColor(RcColors.Accent)
        .fontColor(RcColors.AccentText)
        .margin({ top: 8 })
        .onClick(() => this.unlock())
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
  }

  build() {
    Stack() {
      if (this.s.locked) {
        this.lockScreen()
      } else if (this.s.screen === Screens.Auth) {
        AuthView()
      } else if (this.s.screen === Screens.Sessions) {
        SessionsView()
      } else if (this.s.screen === Screens.Remote) {
        RemoteView()
      }
      // 审批面板在 App 锁着时不显示，解锁后再弹
      if (!this.s.locked && this.s.showApprovals) {
        ApprovalsView()
      }
      // 要看的屏被防录屏盖着：用户要求关之前先确认（协议 2.11"防录屏"）。App 锁着时不显示
      if (!this.s.locked && this.s.guardPrompt !== null) {
        RcDialog({
          title: '关掉电脑上的防录屏？',
          message: `「${this.s.guardPrompt?.title ?? ''}」被防录屏（ScreenCheat）盖着，截出来是全黑的。要看它得先关掉防录屏，` +
            '这期间电脑上的录屏软件也能录到真实画面。离开桌面画面几秒后会自动重新打开。',
          confirmText: '关掉并查看',
          onConfirm: () => controller.confirmGuardOff(),
          onCancel: () => controller.cancelGuardPrompt()
        })
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(RcColors.Bg)
  }
}
