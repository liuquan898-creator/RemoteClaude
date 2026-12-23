import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { picker } from '@kit.CoreFileKit';
import { controller, modifierDown } from '../RemoteController';
import { AppState, Link, RtcPhase, ScreenItem, StreamStats, UploadProgress, WindowItem } from '../model/AppState';
import { FileUploads } from '../logic/FileUploads';
import { FontZoom } from '../logic/FontZoom';
import { KeyCodes } from '../logic/HardwareKeys';
import { KeyRepeat } from '../logic/KeyRepeat';
import { KEY_CONTEXT_MENU, KEY_META, MOD_ALT, MOD_CTRL, MOD_SHIFT, MOD_WIN } from '../protocol/Protocol';
import { RcColors } from '../common/Theme';
import { AppContext } from '../common/AppContext';
import { Log, errText } from '../common/Log';
import { ApprovalBanner, LockBanner, StatusDot, connectionNotice, screenDetail, statusColor } from './Widgets';
import { HostDialogs, HostDialogsView, HostMenuItems } from './HostPanel';
import { RcDialog } from './Dialog';
import { RemoteStage, StageCommands, focusStage } from './RemoteStage';
import { SettingsView } from './SettingsView';

/** 按键栏上的一个键 */
interface KeySpec {
  label: string;
  key: string;
  mods: number;
}

/**
 * 看整个桌面时（协议 2.11）一直显示的按键栏：电脑上没有 Claude 的按钮可点，Esc、Win、切窗口这些只能靠它。
 * Win、Alt+Tab、Win+D 要被控端 0.9.35 起才认（对照安卓端 RemoteScreen.kt 的 DESKTOP_KEYS）
 */
const DESKTOP_KEYS: KeySpec[] = [
  { label: 'Esc', key: 'Escape', mods: 0 },
  { label: 'Win', key: KEY_META, mods: 0 },
  { label: '回车', key: 'Enter', mods: 0 },
  { label: '退格', key: 'Backspace', mods: 0 },
  { label: 'Tab', key: 'Tab', mods: 0 },
  { label: '切窗口', key: 'Tab', mods: MOD_ALT },
  { label: '显示桌面', key: 'd', mods: MOD_WIN },
  { label: '↑', key: 'ArrowUp', mods: 0 },
  { label: '↓', key: 'ArrowDown', mods: 0 },
  { label: '←', key: 'ArrowLeft', mods: 0 },
  { label: '→', key: 'ArrowRight', mods: 0 },
  { label: 'Del', key: 'Delete', mods: 0 },
  { label: '全选', key: 'a', mods: MOD_CTRL },
  { label: '复制', key: 'c', mods: MOD_CTRL },
  { label: '粘贴', key: 'v', mods: MOD_CTRL },
  { label: '撤销', key: 'z', mods: MOD_CTRL },
  { label: '右键菜单', key: KEY_CONTEXT_MENU, mods: 0 }
];

/** 会话窗口按键栏上一个键的样子。on：Shift 点亮了 */
@Extend(Button)
function sessionKey(on: boolean) {
  .fontSize(14)
  .fontColor(on ? RcColors.AccentText : RcColors.Text)
  .backgroundColor(on ? RcColors.Accent : RcColors.Card)
  .border({ width: 1, color: on ? RcColors.Accent : RcColors.Line })
  .borderRadius(8)
  .height(32)
  .layoutWeight(1)
}

function stageHint(s: AppState): string {
  if (s.link !== Link.Online || !s.hostOnline()) {
    return connectionNotice(s);
  }
  if (s.current === null) {
    return '请选择要查看的会话';
  }
  if (s.guardPrompt !== null && !s.hasVideo) {
    return '等你确认关掉防录屏…';
  }
  if (s.rtc === RtcPhase.Failed) {
    return '画面连接失败，正在重试…';
  }
  if (s.pcLocked && !s.hasVideo) {
    return '电脑锁屏了，解锁后显示画面';
  }
  if (s.rtc !== RtcPhase.Connected || !s.hasVideo) {
    return '正在连接画面…';
  }
  return '';
}

function uploadLabel(u: UploadProgress): string {
  const percent = FileUploads.percent(u.sent, u.total);
  const file = u.fileName;
  if (file === null) {
    if (u.pasting) {
      return '图片已传到电脑，正在粘贴…';
    }
    if (u.preparing) {
      return '正在处理图片…';
    }
    return `正在发送图片 ${percent}%（${FileUploads.sizeText(u.sent)} / ${FileUploads.sizeText(u.total)}）`;
  }
  if (u.pasting) {
    return `「${file}」已传到电脑，正在保存、粘贴路径…`;
  }
  if (u.preparing) {
    return '正在读取文件…';
  }
  return `正在发送「${file}」${percent}%（${FileUploads.sizeText(u.sent)} / ${FileUploads.sizeText(u.total)}）`;
}

function statsLines(st: StreamStats): string {
  return `${st.width}×${st.height} · ${Math.round(st.fps)} fps · ${st.kbps} kbps\n` +
    `延迟 ${st.rttMs >= 0 ? `${st.rttMs} ms` : '—'} · ${st.route || '—'}\n` +
    `编码 ${st.codec || '—'}（${st.decoder || '—'}）· 丢帧 ${st.dropped}`;
}

/** 远程画面页：顶栏、画面、进度条、字体大小条、输入栏（对照安卓端 ui/RemoteScreen.kt） */
@ComponentV2
export struct RemoteView {
  private s: AppState = controller.state;
  private dialogs: HostDialogs = new HostDialogs();
  private stageCommands: StageCommands = new StageCommands();
  @Local toolsVisible: boolean = true;
  @Local showSwitcher: boolean = false;
  @Local showSettings: boolean = false;
  @Local showFontBar: boolean = false;
  @Local text: string = '';
  @Local attachOpen: boolean = false;
  /** 会话窗口按键栏上的 Shift 点亮了：下一个 Tab、退格带上 Shift，发完就灭 */
  @Local shiftOn: boolean = false;
  private backspaceRepeat: KeyRepeat = new KeyRepeat();
  /** 打开"+"菜单时手机剪贴板里有没有图片，有才显示"剪贴板里的图片" */
  @Local clipHasImage: boolean = false;
  /** 挂到控制器上给返回键用（Index.onBackPress），撤的时候认这一个 */
  private backHandler: () => boolean = () => this.closeTopOverlay();

  aboutToAppear(): void {
    this.applyKeepScreenOn(this.s.settings.keepScreenOn);
    controller.closeTopOverlay = this.backHandler;
  }

  aboutToDisappear(): void {
    this.applyKeepScreenOn(false);
    // 只撤自己挂的：换页面时新页面可能已经先挂上了
    if (controller.closeTopOverlay === this.backHandler) {
      controller.closeTopOverlay = null;
    }
  }

  @Monitor('s.settings')
  onSettings(): void {
    this.applyKeepScreenOn(this.s.settings.keepScreenOn);
  }

  /** 换了会话：点亮的 Shift、按住的退格是给原来那个窗口的，不能带过去 */
  @Monitor('s.current')
  onCurrent(): void {
    this.resetSessionKeys();
  }

  /** 文件存到电脑了、路径没能粘贴时，控制器把路径放进这个输入框 */
  @Monitor('s.inputFillSeq')
  onInputFill(): void {
    const path = this.s.inputFill;
    this.text = this.text.length === 0 || this.text.endsWith(' ') ? this.text + path : `${this.text} ${path}`;
  }

  private applyKeepScreenOn(on: boolean): void {
    AppContext.mainWindow?.setWindowKeepScreenOn(on).catch(() => {
    });
  }

  leave(): void {
    controller.backFromRemote();
  }

  /**
   * 画面上盖着浮层：切换面板、设置、"+"菜单、"文件还没发完"、锁定确认、关机或重启确认、解锁密码框、防录屏确认、审批面板。
   * 这些只是叠在页面上的组件，焦点还在画面区，开着时实体键盘的按键不能发给电脑
   * （按 Esc 想关浮层却打断了电脑上的 Claude、解锁密码打到了电脑上）
   */
  private overlayOpen(): boolean {
    const s = this.s;
    return this.showSwitcher || this.showSettings || this.attachOpen || this.dialogs.lockConfirm !== null ||
      this.dialogs.powerConfirm !== null || s.leaveConfirm || s.unlockPrompt !== null || s.guardPrompt !== null ||
      s.showApprovals;
  }

  /**
   * 返回键先关最上面那层叠在页面上的浮层，有就关掉并返回 true（不退出画面页）。顺序同 build 里从上往下叠的：
   * 设置、"文件还没发完"、切换面板、解锁密码框、锁定确认、关机或重启确认。防录屏确认、审批面板 Index 先处理；
   * "+"菜单、右上角菜单是系统菜单，返回键由系统关
   */
  private closeTopOverlay(): boolean {
    const s = this.s;
    if (this.showSettings) {
      this.showSettings = false;
    } else if (s.leaveConfirm) {
      // 等于点"接着发"：留在画面页
      s.leaveConfirm = false;
    } else if (this.showSwitcher) {
      this.showSwitcher = false;
    } else if (s.unlockPrompt !== null) {
      controller.dismissUnlockPrompt();
    } else if (this.dialogs.lockConfirm !== null) {
      this.dialogs.lockConfirm = null;
    } else if (this.dialogs.powerConfirm !== null) {
      this.dialogs.powerConfirm = null;
    } else {
      return false;
    }
    return true;
  }

  private async pickImage(): Promise<void> {
    controller.beginPick();
    let uri = '';
    try {
      const opts = new photoAccessHelper.PhotoSelectOptions();
      opts.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
      opts.maxSelectNumber = 1;
      const r = await new photoAccessHelper.PhotoViewPicker().select(opts);
      uri = r.photoUris.length > 0 ? r.photoUris[0] : '';
    } catch (e) {
      Log.w(`选图失败：${errText(e as Object)}`);
    }
    controller.endPickImage(uri);
  }

  private async pickFile(): Promise<void> {
    if (!controller.canSendFile()) {
      return;
    }
    controller.beginPick();
    let uri = '';
    try {
      const opts = new picker.DocumentSelectOptions();
      opts.maxSelectNumber = 1;
      const r = await new picker.DocumentViewPicker(AppContext.context).select(opts);
      uri = r.length > 0 ? r[0] : '';
    } catch (e) {
      Log.w(`选文件失败：${errText(e as Object)}`);
    }
    controller.endPickFile(uri);
  }

  private send(): void {
    if (controller.sendText(this.text, true)) {
      this.text = '';
    }
  }

  /** "填入"：只把文字填进电脑上当前的窗口、不按回车。只在看整个桌面时有（同安卓 SHOW_FILL_BUTTON 的说明） */
  private fill(): void {
    if (this.text.length > 0 && controller.sendText(this.text, false)) {
      this.text = '';
    }
  }

  /** 输入框里的实体键盘：Ctrl+回车发送（同网页端），Esc 让输入框交出焦点，之后打的字直接发给电脑 */
  private composerKey(e: KeyEvent): boolean {
    if (e.type !== KeyType.Down) {
      return false;
    }
    if ((e.keyCode === KeyCodes.ENTER || e.keyCode === KeyCodes.NUMPAD_ENTER) && modifierDown(e, 'Ctrl')) {
      this.send();
      return true;
    }
    if (e.keyCode === KeyCodes.ESCAPE) {
      focusStage(this.getUIContext());
      return true;
    }
    return false;
  }

  @Builder
  moreMenu() {
    Menu() {
      MenuItem({ content: this.s.settings.showStats ? '隐藏统计信息' : '显示统计信息' })
        .onClick(() => controller.updateSettings((st) => {
          st.showStats = !st.showStats;
        }))
      // 只在画面页有：要对着正在看的窗口按快捷键，调完也要看着画面才知道合不合适。
      // 看整个桌面时不显示：快捷键会发给电脑上当前的窗口，不一定是 Claude
      if (!this.s.viewingScreen()) {
        MenuItem({ content: '字体大小' }).onClick(() => {
          this.showFontBar = true;
        })
      }
      // 针对这台电脑的操作放进二级菜单（和会话列表页电脑栏上的"⋮"是同一套），右上角这一层只放和电脑无关的
      MenuItem({ content: this.hostItemLabel(), builder: (): void => this.hostSubMenu() })
      MenuItem({ content: '设置' }).onClick(() => {
        this.showSettings = true;
      })
    }
  }

  /** 二级菜单那一项的字：电脑「名字」 */
  private hostItemLabel(): string {
    return this.s.currentHost() !== undefined ? `电脑${this.s.pcLabel()}` : '电脑';
  }

  /** 当前这台电脑的操作菜单：画面页没有"开机""新建环境""要先升级被控端" */
  @Builder
  hostSubMenu() {
    Menu() {
      HostMenuItems(this.s, this.dialogs, false)
    }
  }

  @Builder
  attachMenu() {
    Menu() {
      MenuItem({ content: '图片' }).onClick(() => {
        this.pickImage();
      })
      // 手机上复制了一张图片（比如在浏览器、相册里点了"复制图片"）：直接发过去，同网页端在页面上粘贴图片
      if (this.clipHasImage) {
        MenuItem(this.clipImageItem)
      }
      MenuItem({
        content: '文件',
        labelInfo: this.s.fileMax > 0 ? `最大 ${FileUploads.limitText(this.s.fileMax)}` : ''
      }).onClick(() => {
        this.pickFile();
      })
    }
  }

  /**
   * "+"菜单里的"剪贴板里的图片"：读剪贴板不申请权限，要用户点系统的粘贴按钮（安全控件，字只能是"粘贴"），
   * 点了以后这一次临时能读
   */
  @Builder
  clipImageItem() {
    Row({ space: 12 }) {
      Text('剪贴板里的图片').fontSize(16).layoutWeight(1)
      PasteButton({ icon: PasteIconStyle.LINES, text: PasteDescription.PASTE, buttonType: ButtonType.Capsule })
        .onClick((_: ClickEvent, result: PasteButtonOnClickResult) => {
          this.attachOpen = false;
          if (result === PasteButtonOnClickResult.SUCCESS) {
            controller.pasteClipboardImage();
          } else {
            controller.toast('没拿到读手机剪贴板的授权');
          }
        })
    }
    .padding({ left: 12, right: 12, top: 6, bottom: 6 })
  }

  @Builder
  topBar() {
    Row() {
      Button() {
        SymbolGlyph($r('sys.symbol.chevron_left')).fontSize(24).fontColor([RcColors.Text])
      }
      .backgroundColor(Color.Transparent)
      .width(44)
      .height(44)
      .onClick(() => this.leave())

      Row({ space: 8 }) {
        StatusDot({ color: statusColor(this.s) })
        Text(this.s.current?.title ?? '选择会话')
          .fontSize(16)
          .fontColor(RcColors.Text)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .flexShrink(1)
        SymbolGlyph($r('sys.symbol.chevron_down')).fontSize(16).fontColor([RcColors.Muted])
      }
      .layoutWeight(1)
      .padding({ left: 8, right: 8, top: 6, bottom: 6 })
      .onClick(() => {
        this.showSwitcher = true;
        controller.refreshWindows();
      })

      Button('适应', { buttonStyle: ButtonStyleMode.TEXTUAL })
        .fontSize(15)
        .padding({ left: 6, right: 6 })
        .fontColor(RcColors.Accent)
        .onClick(() => {
          this.stageCommands.resetSeq++;
        })
      Button(this.toolsVisible ? '收起' : '键盘', { buttonStyle: ButtonStyleMode.TEXTUAL })
        .fontSize(15)
        .padding({ left: 6, right: 6 })
        .fontColor(RcColors.Accent)
        .onClick(() => {
          this.toolsVisible = !this.toolsVisible;
          // 收起了输入框：焦点给画面区，实体键盘打的字直接发给电脑
          if (!this.toolsVisible) {
            focusStage(this.getUIContext());
          }
        })
      Button() {
        SymbolGlyph($r('sys.symbol.dot_grid_1x2')).fontSize(22).fontColor([RcColors.Text])
      }
      .backgroundColor(Color.Transparent)
      .width(44)
      .height(44)
      .bindMenu(this.moreMenu())
    }
    .width('100%')
    .height(52)
    .padding({ left: 4, right: 4 })
  }

  /** 进度条：在里面读 this.s.upload，不用参数（@Builder 的参数不会跟着刷新） */
  @Builder
  uploadBar() {
    Row() {
      Column({ space: 4 }) {
        Text(uploadLabel(this.up())).fontSize(13).fontColor(RcColors.Muted).maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        if (this.up().preparing || this.up().pasting) {
          Progress({ value: 0, total: 100, type: ProgressType.Linear }).width('100%').color(RcColors.Accent)
            .style({ enableScanEffect: true })
        } else {
          Progress({ value: FileUploads.percent(this.up().sent, this.up().total), total: 100, type: ProgressType.Linear })
            .width('100%')
            .color(RcColors.Accent)
        }
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)

      if (this.up().fileName !== null && !this.up().pasting) {
        Button('取消', { buttonStyle: ButtonStyleMode.TEXTUAL })
          .fontColor(RcColors.Accent)
          .onClick(() => controller.cancelUpload())
      }
    }
    .width('100%')
    .padding({ left: 12, right: 4, top: 6, bottom: 6 })
  }

  private up(): UploadProgress {
    return this.s.upload ?? { sent: 0, total: 0, preparing: true, pasting: false, fileName: null };
  }

  @Builder
  fontBar() {
    Row({ space: 6 }) {
      Column() {
        Text('字体大小').fontSize(14).fontColor(RcColors.Text)
        Text(this.s.viewingCodex() ? '调整电脑上的 Codex' : '所有窗口一起变').fontSize(11).fontColor(RcColors.Muted).maxLines(1)
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      ForEach(FontZoom.entries, (z: FontZoom) => {
        Button(z.label)
          .fontSize(14)
          .fontColor(RcColors.Text)
          .backgroundColor(RcColors.Card)
          .border({ width: 1, color: RcColors.Line })
          .borderRadius(8)
          .height(38)
          .onClick(() => {
            if (this.s.viewingCodex()) {
              this.stageCommands.resetSeq++;
            }
            controller.fontZoom(z);
          })
      }, (z: FontZoom) => z.name)
      Button('完成', { buttonStyle: ButtonStyleMode.TEXTUAL })
        .fontColor(RcColors.Accent)
        .onClick(() => {
          this.showFontBar = false;
        })
    }
    .width('100%')
    .padding({ left: 12, right: 4, top: 6, bottom: 6 })
  }

  /** 看整个桌面时的按键栏，横着滑 */
  @Builder
  keyBar() {
    Scroll() {
      Row({ space: 6 }) {
        ForEach(DESKTOP_KEYS, (k: KeySpec) => {
          Button(k.label)
            .fontSize(14)
            .fontColor(RcColors.Text)
            .backgroundColor(RcColors.Card)
            .border({ width: 1, color: RcColors.Line })
            .borderRadius(8)
            .height(38)
            .constraintSize({ minWidth: 46 })
            .onClick(() => controller.sendKey(k.key, k.mods))
        }, (k: KeySpec) => k.label)
      }
      .padding({ left: 8, right: 8, top: 6, bottom: 6 })
    }
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
    .width('100%')
  }

  /** 会话窗口按键栏的键该带的修饰键；Shift 只管一个键，取走就灭 */
  private takeShift(): number {
    const mods = this.shiftOn ? MOD_SHIFT : 0;
    this.shiftOn = false;
    return mods;
  }

  private resetSessionKeys(): void {
    this.shiftOn = false;
    this.backspaceRepeat.stop();
  }

  private backspaceTouch(e: TouchEvent): void {
    if (e.type === TouchType.Down) {
      const mods = this.takeShift();
      this.backspaceRepeat.start((): boolean => controller.sendKey('Backspace', mods));
    } else if (e.type === TouchType.Up || e.type === TouchType.Cancel) {
      this.backspaceRepeat.stop();
    }
  }

  /** 看会话窗口时的按键栏：直接操作电脑上那个窗口的输入框。Shift 点一下管下一个键，Shift+Tab 是切换权限模式 */
  @Builder
  sessionKeyBar() {
    Row({ space: 6 }) {
      Button('Tab')
        .sessionKey(false)
        .onClick(() => {
          controller.sendKey('Tab', this.takeShift());
        })
      Button('Shift')
        .sessionKey(this.shiftOn)
        .onClick(() => {
          this.shiftOn = !this.shiftOn;
        })
      // 按住连续删，所以认按下、松开，不用 onClick
      Button('退格')
        .sessionKey(false)
        .onTouch((e: TouchEvent) => this.backspaceTouch(e))
    }
    .width('100%')
    .padding({ left: 8, right: 8, top: 4, bottom: 6 })
    // 点了"收起"、改看整个桌面、离开画面页
    .onDisAppear(() => this.resetSessionKeys())
  }

  @Builder
  inputBar() {
    Row({ space: 6 }) {
      Button() {
        SymbolGlyph($r('sys.symbol.plus')).fontSize(22).fontColor([RcColors.Text])
      }
      .backgroundColor(RcColors.Card)
      .width(40)
      .height(40)
      .enabled(this.s.upload === null)
      .onClick(() => {
        // 只看剪贴板里有没有图片这种类型，不读内容，不用权限
        this.clipHasImage = controller.phoneClipboardHasImage();
        this.attachOpen = true;
      })
      .bindMenu(this.attachOpen, this.attachMenu(), {
        onDisappear: () => {
          this.attachOpen = false;
        }
      })

      TextArea({
        text: this.text,
        placeholder: this.s.viewingScreen() ? '打字发到电脑上当前的窗口' : '在这里打字，再发到远程窗口'
      })
        .fontSize(15)
        .placeholderFont({ size: 14 })
        .constraintSize({ maxHeight: 110 })
        .layoutWeight(1)
        .onChange((v: string) => {
          this.text = v;
        })
        .onKeyPreIme((e: KeyEvent): boolean => this.composerKey(e))
      // 看整个桌面时电脑上当前的窗口不一定是 Claude，搜索框、地址栏这些往往只想填字、不想按回车；看会话窗口时不要
      if (this.s.viewingScreen()) {
        Button('填入')
          .backgroundColor(RcColors.Card)
          .fontColor(RcColors.Text)
          .border({ width: 1, color: RcColors.Line })
          .height(40)
          .onClick(() => this.fill())
      }
      Button('发送')
        .backgroundColor(RcColors.Accent)
        .fontColor(RcColors.AccentText)
        .height(40)
        .onClick(() => this.send())
    }
    .width('100%')
    .alignItems(VerticalAlign.Bottom)
    // 上面是按键栏（自带上下边距），这里上边不再留空
    .padding({ left: 8, right: 8, bottom: 8 })
  }

  /** 切换面板里的各块屏 */
  @Builder
  screenList() {
    List() {
      ForEach(this.s.screens, (sc: ScreenItem) => {
        ListItem() {
          Row({ space: 12 }) {
            Text(sc.primary ? `${sc.title}（主屏）` : sc.title)
              .fontSize(14)
              .fontColor(this.s.current?.screen === sc.screen ? RcColors.Accent : RcColors.Text)
              .layoutWeight(1)
            Text(screenDetail(sc)).fontSize(12).fontColor(RcColors.Muted).maxLines(1)
          }
          .width('100%')
          .padding({ left: 20, right: 20, top: 12, bottom: 12 })
          .backgroundColor(this.s.current?.screen === sc.screen ? RcColors.Card : Color.Transparent)
          .onClick(() => {
            this.showSwitcher = false;
            controller.selectScreen(sc);
          })
        }
      }, (sc: ScreenItem) => `${sc.screen}:${sc.title}:${sc.name}:${sc.primary}:${sc.width}x${sc.height}:${sc.guarded}`)
    }
    .constraintSize({ maxHeight: 480 })
    .padding({ bottom: 16 })
  }

  @Builder
  switcher() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('#99000000')
        .onClick(() => {
          this.showSwitcher = false;
        })
      Column() {
        Row() {
          Text(this.s.viewingScreen() ? '切换屏幕' : '切换会话')
            .fontSize(18)
            .fontWeight(FontWeight.Medium)
            .fontColor(RcColors.Text)
            .layoutWeight(1)
          Button() {
            SymbolGlyph($r('sys.symbol.arrow_clockwise')).fontSize(22).fontColor([RcColors.Text])
          }
          .backgroundColor(Color.Transparent)
          .onClick(() => controller.refreshWindows())
        }
        .width('100%')
        .padding({ left: 20, right: 8, top: 12 })

        if (this.s.viewingScreen()) {
          // 看整个桌面时列的是各块屏（协议 2.11），点一块直接换过去
          this.screenList()
        } else {
          if (this.s.windows.length === 0) {
            Text(connectionNotice(this.s) || '电脑上没有打开的会话窗口')
              .fontColor(RcColors.Muted)
              .padding(32)
          }
          List() {
            ForEach(this.s.windows, (w: WindowItem) => {
              ListItem() {
                Row({ space: 12 }) {
                  Stack() {
                    if (w.thumb !== null) {
                      Image(w.thumb).objectFit(ImageFit.Contain).width('100%').height('100%')
                    }
                  }
                  .width(56)
                  .height(56)
                  .backgroundColor(Color.Black)
                  .borderRadius(4)

                  Text(w.title)
                    .fontSize(14)
                    .fontColor(RcColors.Text)
                    .maxLines(2)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .layoutWeight(1)
                }
                .width('100%')
                .padding({ left: 20, right: 20, top: 8, bottom: 8 })
                .backgroundColor(this.s.current?.hwnd === w.hwnd ? RcColors.Card : Color.Transparent)
                .onClick(() => {
                  this.showSwitcher = false;
                  controller.select(w.hwnd, w.title, true);
                })
              }
            }, (w: WindowItem) => `${w.hwnd}:${w.title}:${w.thumb?.length ?? 0}`)
          }
          .constraintSize({ maxHeight: 480 })
          .padding({ bottom: 16 })
        }
      }
      .width('100%')
      .backgroundColor(RcColors.Bg)
      .borderRadius({ topLeft: 16, topRight: 16 })
    }
    .width('100%')
    .height('100%')
  }

  build() {
    Stack() {
      Column() {
        this.topBar()
        if (this.s.pcLocked) {
          LockBanner({
            s: this.s, onUnlock: () => {
              controller.requestUnlock();
            }
          })
        }
        ApprovalBanner({ s: this.s, onOpen: () => controller.openApprovals() })
        Stack({ alignContent: Alignment.TopStart }) {
          RemoteStage({ s: this.s, commands: this.stageCommands, keysBlocked: this.overlayOpen() })
          if (stageHint(this.s).length > 0) {
            Text(stageHint(this.s))
              .fontColor(RcColors.Muted)
              .textAlign(TextAlign.Center)
              .padding(24)
              .width('100%')
              .height('100%')
              .hitTestBehavior(HitTestMode.Transparent)
          }
          if (this.s.settings.showStats && this.s.stats !== null) {
            Text(statsLines(this.s.stats))
              .fontSize(11)
              .fontColor(Color.White)
              .fontFamily('monospace')
              .backgroundColor('#B3000000')
              .borderRadius(6)
              .padding({ left: 8, right: 8, top: 6, bottom: 6 })
              .margin(8)
              .hitTestBehavior(HitTestMode.Transparent)
          }
        }
        .layoutWeight(1)
        .width('100%')

        if (this.s.upload !== null) {
          this.uploadBar()
        }
        // 放在画面下面而不是压在画面上：调的时候整个窗口都看得见
        if (this.showFontBar && !this.s.viewingScreen()) {
          this.fontBar()
        }
        if (this.toolsVisible) {
          if (this.s.viewingScreen()) {
            this.keyBar()
          } else {
            this.sessionKeyBar()
          }
          this.inputBar()
        }
      }
      .width('100%')
      .height('100%')

      HostDialogsView({ s: this.s, dialogs: this.dialogs })
      if (this.showSwitcher) {
        this.switcher()
      }
      if (this.s.leaveConfirm) {
        RcDialog({
          title: '文件还没发完',
          message: '离开画面会断开连接，这个文件就不发了。',
          confirmText: '不发了，离开',
          cancelText: '接着发',
          onConfirm: () => {
            this.s.leaveConfirm = false;
            controller.cancelUpload();
            controller.leaveRemote();
          },
          onCancel: () => {
            this.s.leaveConfirm = false;
          }
        })
      }
      if (this.showSettings) {
        SettingsView({
          onClose: () => {
            this.showSettings = false;
          }
        })
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(RcColors.Bg)
  }
}
