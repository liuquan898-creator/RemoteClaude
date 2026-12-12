import { controller } from '../RemoteController';
import { AppState } from '../model/AppState';
import { HostUpdateState, WakerInfo } from '../protocol/Protocol';
import { AppSettings } from '../data/SettingsStore';
import { Wake } from '../logic/Wake';
import { RcColors } from '../common/Theme';
import BuildProfile from 'BuildProfile';
import { RcDialog } from './Dialog';
import { StatusDot } from './Widgets';

/** 电脑被控端升级状态的说明（协议 2.6） */
function hostUpdateNote(h: HostUpdateState | null): string {
  if (h === null) {
    return '正在询问电脑…（被控端 0.7.0 以前的版本不会回答）';
  }
  switch (h.status) {
    case 'dev':
      return '从源码运行的开发版，不自动升级';
    case 'idle':
      return '还没检查更新';
    case 'checking':
      return '正在检查更新…';
    case 'latest':
      return '已是最新';
    case 'downloading':
      return `正在下载新版本 ${h.newVersion}（${h.percent}%）`;
    case 'ready':
      return `新版本 ${h.newVersion} 已下载，没人看画面时自动升级`;
    case 'installing':
      return `正在升级到 ${h.newVersion}，稍后自动重连`;
    case 'error':
      return '检查更新失败';
    default:
      return h.status;
  }
}

function hostUpdateAction(h: HostUpdateState | null): string {
  if (h === null) {
    return '';
  }
  if (h.status === 'ready') {
    return '立即升级';
  }
  return h.status === 'idle' || h.status === 'latest' || h.status === 'error' ? '检查更新' : '';
}

/** 一行开关。做成组件：@Builder 的参数按值传，开关状态变了不会跟着刷新 */
@ComponentV2
struct SwitchRow {
  @Param title: string = '';
  @Param checked: boolean = false;
  @Param enabledRow: boolean = true;
  @Param note: string = '';
  @Event onChange: (v: boolean) => void = () => {
  };

  build() {
    Row() {
      Column() {
        Text(this.title).fontSize(15).fontColor(this.enabledRow ? RcColors.Text : RcColors.Muted)
        if (this.note.length > 0) {
          Text(this.note).fontSize(12).fontColor(RcColors.Muted)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      .padding({ right: 12 })

      Toggle({ type: ToggleType.Switch, isOn: this.checked })
        .enabled(this.enabledRow)
        .selectedColor(RcColors.Accent)
        .onChange((v: boolean) => this.onChange(v))
    }
    .width('100%')
    .padding({ top: 6, bottom: 6 })
  }
}

/** 版本一行：标题、说明、右边一个按钮（可没有） */
@ComponentV2
struct VersionRow {
  @Param title: string = '';
  @Param note: string = '';
  @Param action: string = '';
  @Event onAction: () => void = () => {
  };

  build() {
    Row() {
      Column() {
        Text(this.title).fontSize(15).fontColor(RcColors.Text)
        if (this.note.length > 0) {
          Text(this.note).fontSize(12).fontColor(RcColors.Muted)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      .padding({ right: 12 })

      if (this.action.length > 0) {
        Button(this.action, { buttonStyle: ButtonStyleMode.TEXTUAL })
          .fontColor(RcColors.Accent)
          .onClick(() => this.onAction())
      }
    }
    .width('100%')
    .padding({ top: 4, bottom: 4 })
  }
}

/** 设置（对照安卓端 ui/SettingsSheet.kt）。从底部弹出 */
@ComponentV2
export struct SettingsView {
  private s: AppState = controller.state;
  @Event onClose: () => void = () => {
  };
  /** 更换服务器的对话框：开着时是正在填的地址，为 null 时没开 */
  @Local serverDraft: string | null = null;
  @Local serverError: string = '';
  /** 移除开机器的确认框为哪台开的，为 null 时没开 */
  @Local removeWaker: WakerInfo | null = null;

  private changeServer(): void {
    const err = controller.changeServer(this.serverDraft ?? '');
    if (err.length > 0) {
      this.serverError = err;
      return;
    }
    this.serverDraft = null;
    this.onClose();
  }

  aboutToAppear(): void {
    // 打开设置时问一次电脑被控端的版本和升级状态，之后状态有变化电脑会推过来
    if (this.s.hostOnline()) {
      controller.hostUpdate('status');
    }
  }

  aboutToDisappear(): void {
    // 配对码的弹框开在设置上面：设置关了就不弹了（还在等的也不弹）
    controller.dismissWakerCode();
  }

  private removeTitle(): string {
    const w = this.removeWaker;
    return Wake.removeTitle(w !== null ? w.name : '');
  }

  private confirmRemove(): void {
    const w = this.removeWaker;
    this.removeWaker = null;
    if (w !== null) {
      controller.removeWaker(w.id);
    }
  }

  private codeTitle(): string {
    const c = this.s.wakerCode;
    return Wake.codeTitle(c !== null ? c.code : '');
  }

  /** 配对步骤里的"服务器填 ……"：现在登录的服务器，写法和登录页上填的一样（docs/14 第 3.3 节） */
  private codeText(): string {
    const c = this.s.wakerCode;
    return Wake.pairingText(c !== null ? c.expiresIn : 0, this.s.serverInput);
  }

  private hostTitle(): string {
    const h = this.s.hostUpdate;
    return '电脑被控端' + (h !== null && h.version.length > 0 ? ` ${h.version}` : '');
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('#99000000')
        .onClick(() => this.onClose())
      Scroll() {
        Column() {
          Text('设置').fontSize(18).fontWeight(FontWeight.Medium).fontColor(RcColors.Text).margin({ bottom: 8 })
          SwitchRow({
            title: '看画面时保持屏幕常亮', checked: this.s.settings.keepScreenOn,
            onChange: (v: boolean) => controller.updateSettings((st: AppSettings) => {
              st.keepScreenOn = v;
            })
          })
          SwitchRow({
            title: '长按时震动', checked: this.s.settings.haptics,
            onChange: (v: boolean) => controller.updateSettings((st: AppSettings) => {
              st.haptics = v;
            })
          })
          SwitchRow({
            title: '显示统计信息', checked: this.s.settings.showStats, note: '分辨率、帧率、码率、延迟，以及直连还是经中继',
            onChange: (v: boolean) => controller.updateSettings((st: AppSettings) => {
              st.showStats = v;
            })
          })
          SwitchRow({
            title: '同步电脑剪贴板', checked: this.s.settings.syncClipboard,
            note: '看画面时，电脑上新复制的文字自动放进手机剪贴板',
            onChange: (v: boolean) => controller.updateSettings((st: AppSettings) => {
              st.syncClipboard = v;
            })
          })
          SwitchRow({
            title: '打开时验证身份', checked: this.s.settings.appLock && this.s.canLock, enabledRow: this.s.canLock,
            note: this.s.canLock ? '人脸、指纹或锁屏密码；离开超过 30 秒再回来时也要验证' : '这台手机没有设置锁屏密码，无法启用',
            onChange: (v: boolean) => controller.updateSettings((st: AppSettings) => {
              st.appLock = v;
            })
          })
          Text('审批提醒：App 不在前台时，电脑上的 Claude 要审批或提问会收到华为推送通知（要在 AppGallery Connect 开通推送服务），点通知回到 App 作答。')
            .fontSize(12)
            .fontColor(RcColors.Muted)
            .margin({ top: 6 })

          Divider().color(RcColors.Line).margin({ top: 12, bottom: 12 })
          Text(`账号：${this.s.email || '未登录'}`).fontSize(13).fontColor(RcColors.Muted)
          Row() {
            Text(`服务器：${this.s.serverInput || '未设置'}`).fontSize(13).fontColor(RcColors.Muted).layoutWeight(1)
            Button('更换服务器', { buttonStyle: ButtonStyleMode.TEXTUAL })
              .fontColor(RcColors.Accent)
              .onClick(() => {
                this.serverDraft = this.s.serverInput;
                this.serverError = '';
              })
          }
          .width('100%')
          Divider().color(RcColors.Line).margin({ top: 12, bottom: 12 })
          VersionRow({
            title: `App ${BuildProfile.VERSION_NAME}${BuildProfile.DEBUG ? '（调试版）' : ''}`,
            note: '鸿蒙版不能在 App 里下载安装新版本，新版用电脑上的安装脚本装（见 docs/10-harmony-client.md）'
          })
          if (this.s.hostOnline()) {
            VersionRow({
              title: this.hostTitle(),
              note: hostUpdateNote(this.s.hostUpdate),
              action: hostUpdateAction(this.s.hostUpdate),
              onAction: () => controller.hostUpdate(this.s.hostUpdate?.status === 'ready' ? 'install' : 'check')
            })
          }
          // 开机器（协议 2.12，docs/14）：家里一直开着的小设备，电脑关机后由它把电脑叫醒
          VersionRow({
            title: '开机器',
            note: Wake.SETTINGS_NOTE,
            action: '添加',
            onAction: () => controller.requestWakerCode()
          })
          ForEach(this.s.wakers, (w: WakerInfo) => {
            Row({ space: 8 }) {
              StatusDot({ color: w.online ? RcColors.Ok : RcColors.Muted })
              Text(w.name)
                .fontSize(14)
                .fontColor(RcColors.Text)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)
              Text(w.online ? '在线' : '离线').fontSize(12).fontColor(RcColors.Muted)
              Button('移除', { buttonStyle: ButtonStyleMode.TEXTUAL })
                .fontColor(RcColors.Accent)
                .onClick(() => {
                  this.removeWaker = w;
                })
            }
            .width('100%')
            .padding({ left: 4 })
          }, (w: WakerInfo) => `${w.id}:${w.online}:${w.name}`)
          Button('退出登录', { buttonStyle: ButtonStyleMode.TEXTUAL })
            .fontColor(RcColors.Bad)
            .margin({ top: 8 })
            .onClick(() => {
              this.onClose();
              controller.logout();
            })
        }
        .alignItems(HorizontalAlign.Start)
        .padding({ left: 20, right: 20, top: 16, bottom: 24 })
      }
      .width('100%')
      .constraintSize({ maxHeight: '85%' })
      .backgroundColor(RcColors.Bg)
      .borderRadius({ topLeft: 16, topRight: 16 })

      if (this.serverDraft !== null) {
        RcDialog({
          title: '更换服务器',
          message: '换服务器会退出现在的账号，之后用新服务器上的账号重新登录。',
          confirmText: '更换并重新登录',
          onConfirm: () => this.changeServer(),
          onCancel: () => {
            this.serverDraft = null;
          }
        }) {
          TextInput({ text: this.serverDraft ?? '', placeholder: 'rc.example.com' })
            .type(InputType.URL)
            .onChange((v: string) => {
              this.serverDraft = v;
              this.serverError = '';
            })
            .onSubmit(() => this.changeServer())
          if (this.serverError.length > 0) {
            Text(this.serverError).fontSize(13).fontColor(RcColors.Bad)
          }
        }
      }
      if (this.removeWaker !== null) {
        RcDialog({
          title: this.removeTitle(),
          message: Wake.REMOVE_TEXT,
          confirmText: '移除',
          onConfirm: () => this.confirmRemove(),
          onCancel: () => {
            this.removeWaker = null;
          }
        })
      }
      if (this.s.wakerCode !== null) {
        RcDialog({
          title: this.codeTitle(),
          message: this.codeText(),
          confirmText: '复制配对码',
          cancelText: '关闭',
          onConfirm: () => controller.copyWakerCode(),
          onCancel: () => controller.dismissWakerCode()
        })
      }
    }
    .width('100%')
    .height('100%')
  }
}
