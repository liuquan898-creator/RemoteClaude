import { controller } from '../RemoteController';
import { AppState, CatalogPhase, DesktopPhase, Link, ListTab, ScreenItem, WindowItem } from '../model/AppState';
import { HostInfo, SessionEntry, SessionGroup } from '../protocol/Protocol';
import { HostCommands } from '../logic/HostCommands';
import { Managed } from '../logic/Managed';
import { WindowClose } from '../logic/WindowClose';
import { TimeText } from '../logic/TimeText';
import { RcColors } from '../common/Theme';
import { ApprovalBanner, LockBanner, StatusBanner, StatusDot, WakeBanner, WindowThumb, screenDetail } from './Widgets';
import { HostDialogs, HostDialogsView, HostMenuItems } from './HostPanel';
import { RcDialog } from './Dialog';
import { SettingsView } from './SettingsView';
import { NewEnvView } from './NewEnvView';

/** 每组先显示这么多个会话，其余的点"显示全部"再展开 */
const SHOW_FIRST = 5;

/** 电脑没连上时两个页签共用的提示；连上了返回空串 */
function hostNotice(s: AppState): string {
  if (s.link !== Link.Online) {
    return '正在连接服务器…';
  }
  if (s.hosts.length === 0) {
    return '这个账号还没有电脑登录\n请在电脑上运行被控端，用同一个账号登录';
  }
  if (s.currentHost() === undefined) {
    return '请在上面选一台电脑';
  }
  if (!s.hostOnline()) {
    // 顶栏下面有"电脑不在线"的开机提示条时（协议 2.12），这里不再重复说不在线
    return s.offlineBanner().show ? '电脑开机、被控端上线后，这里会显示它的内容' :
      '这台电脑不在线\n请确认电脑已开机、被控端在运行';
  }
  return '';
}

function emptyText(s: AppState): string {
  const n = hostNotice(s);
  if (n.length > 0) {
    return n;
  }
  if (!s.windowsLoaded) return '正在获取窗口列表…';
  const app = s.openCodex === true ? 'Codex' : 'Claude Code';
  return `没有打开的 ${app} 窗口\n可以到「全部会话」里打开一个`;
}

/** "电脑桌面"页签没有屏可列时的提示；有屏时返回空串 */
function desktopEmptyText(s: AppState): string {
  const n = hostNotice(s);
  if (n.length > 0) {
    return n;
  }
  switch (s.desktopPhase) {
    case DesktopPhase.None:
      return '正在获取显示器列表…';
    case DesktopPhase.Unsupported:
      return '电脑上的被控端版本太旧\n升级到 0.9.35 以后才能看整个桌面';
    case DesktopPhase.Off:
      return '电脑上关了查看整个桌面\n（被控端配置文件里的 desktop 写成了 false）';
    default:
      return s.screens.length === 0 ? '电脑上没找到显示器' : '';
  }
}

function catalogEmptyText(s: AppState): string {
  const n = hostNotice(s);
  if (n.length > 0) {
    return n;
  }
  switch (s.catalogPhase) {
    case CatalogPhase.None:
      return '正在获取会话列表…';
    case CatalogPhase.NoReply:
      return '电脑没有回应\n被控端可能是旧版本，更新到 0.6.0 以后才能浏览会话';
    case CatalogPhase.Unavailable:
      return '电脑上没找到 Claude 桌面端的会话记录';
    default:
      return s.catalog.length === 0 ? 'Claude 桌面端里还没有会话' : '';
  }
}

/** 会话列表页：电脑切换栏、"已打开"窗口网格、"全部会话"（对照安卓端 ui/SessionsScreen.kt） */
@ComponentV2
export struct SessionsView {
  private s: AppState = controller.state;
  private dialogs: HostDialogs = new HostDialogs();
  @Local showSettings: boolean = false;
  /** 电脑栏上开着哪台电脑的操作菜单（点了它的"⋮"）；空串表示没开 */
  @Local hostMenuFor: string = '';
  @Local confirmNew: SessionGroup | null = null;
  /** 长按了哪个会话：问要不要开、关它的托管 */
  @Local confirmManaged: SessionEntry | null = null;
  @Local catalogApp: string = '';
  @Local catalogHost: string = '';
  /** "显示全部"展开了的组 */
  @Local expanded: string[] = [];
  @Local now: number = Date.now();
  /**
   * 网格的宽度（vp），按它算一行放几张卡片：窗口每张至少 150vp，和安卓的 GridCells.Adaptive(150.dp) 一样；
   * 显示器每张至少 300vp（手机上一行一块屏，宽屏的缩略图横着放得下）
   */
  @Local gridWidth: number = 360;
  /** 挂到控制器上给返回键用（Index.onBackPress），撤的时候认这一个 */
  private backHandler: () => boolean = () => this.closeTopOverlay();

  aboutToAppear(): void {
    controller.closeTopOverlay = this.backHandler;
    controller.refreshWindows();
    if (this.s.listTab === ListTab.All) {
      controller.refreshCatalog();
    }
  }

  aboutToDisappear(): void {
    // 只撤自己挂的：换页面时新页面可能已经先挂上了
    if (controller.closeTopOverlay === this.backHandler) {
      controller.closeTopOverlay = null;
    }
  }

  /**
   * 返回键先关最上面那层叠在页面上的浮层，有就关掉并返回 true。顺序同 build 里从上往下叠的：设置、"正在打开"的转圈框、
   * 被控端太旧（关窗口）、托管确认、新建会话确认、被控端太旧（菜单）、解锁密码框、锁定确认、关机或重启确认。
   * 新建环境界面、防录屏确认、审批面板 Index 先处理；右上角菜单、电脑的操作菜单是系统菜单，返回键由系统关
   */
  private closeTopOverlay(): boolean {
    const s = this.s;
    if (this.showSettings) {
      this.showSettings = false;
    } else if (s.opening !== null) {
      // 转圈框只能点"不等了"，返回键不关它（同安卓端），也不让 App 退到后台
      return true;
    } else if (s.closeUnsupported) {
      controller.dismissCloseUnsupported();
    } else if (this.confirmManaged !== null) {
      this.confirmManaged = null;
    } else if (this.confirmNew !== null) {
      this.confirmNew = null;
    } else if (this.dialogs.hostUpgrade) {
      this.dialogs.hostUpgrade = false;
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

  private refresh(): void {
    this.now = Date.now();
    if (this.s.listTab === ListTab.All) {
      controller.refreshCatalog();
    } else {
      controller.refreshWindows();
    }
  }

  /** 右上角菜单：只放和电脑无关的。针对某一台电脑的操作在电脑栏上那台电脑的"⋮"里（hostMenu） */
  @Builder
  menu() {
    Menu() {
      MenuItem({ content: '设置' }).onClick(() => {
        this.showSettings = true;
      })
    }
  }

  /** 当前这台电脑的操作菜单（点电脑栏上的"⋮"时已经先切到那台）。和画面页共用 HostMenuItems */
  @Builder
  hostMenu() {
    Menu() {
      HostMenuItems(this.s, this.dialogs, true)
    }
  }

  /** 点了某台电脑的"⋮"：不是当前电脑就先切过去（和点名字一样），再在它旁边弹出操作菜单 */
  private openHostMenu(id: string): void {
    if (id !== this.s.hostId) {
      controller.selectHost(id);
    }
    this.hostMenuFor = id;
  }

  @Builder
  topBar() {
    Row() {
      Text(this.s.currentHost()?.name ?? '选择会话')
        .fontSize(20)
        .fontWeight(FontWeight.Medium)
        .fontColor(RcColors.Text)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
      Button() {
        SymbolGlyph($r('sys.symbol.arrow_clockwise')).fontSize(22).fontColor([RcColors.Text])
      }
      .backgroundColor(Color.Transparent)
      .width(44)
      .height(44)
      .onClick(() => this.refresh())

      Button() {
        SymbolGlyph($r('sys.symbol.dot_grid_1x2')).fontSize(22).fontColor([RcColors.Text])
      }
      .backgroundColor(Color.Transparent)
      .width(44)
      .height(44)
      .bindMenu(this.menu())
    }
    .width('100%')
    .height(56)
    .padding({ left: 16, right: 4 })
  }

  /**
   * 电脑栏：每台电脑一个标签，左边是状态点和名字（点了切到这台），右边是"⋮"（这台电脑的操作菜单）。
   * 菜单开没开记在 hostMenuFor 里（受控的 bindMenu），只给当前电脑开：切走了就不显示
   */
  @Builder
  hostBar() {
    Scroll() {
      Row({ space: 8 }) {
        ForEach(this.s.hosts, (h: HostInfo) => {
          Row() {
            Row({ space: 6 }) {
              StatusDot({ color: h.online ? RcColors.Ok : RcColors.Muted })
              Text(h.online ? h.name : `${h.name}（离线）`)
                .fontSize(14)
                .fontColor(h.online ? RcColors.Text : RcColors.Muted)
                .maxLines(1)
            }
            .height(36)
            .padding({ left: 12, right: 2 })
            .onClick(() => controller.selectHost(h.id))

            Text('⋮')
              .fontSize(18)
              .fontColor(h.online ? RcColors.Text : RcColors.Muted)
              .textAlign(TextAlign.Center)
              .width(36)
              .height(36)
              .accessibilityText(`「${h.name}」的操作`)
              .onClick(() => this.openHostMenu(h.id))
              .bindMenu(this.hostMenuFor === h.id && this.s.hostId === h.id, this.hostMenu(), {
                onDisappear: () => {
                  if (this.hostMenuFor === h.id) {
                    this.hostMenuFor = '';
                  }
                }
              })
          }
          .borderRadius(18)
          .backgroundColor(h.id === this.s.hostId ? RcColors.Card : RcColors.Bg)
          .border({ width: 1, color: h.id === this.s.hostId ? RcColors.Accent : RcColors.Line })
        }, (h: HostInfo) => `${h.id}:${h.online}:${h.name}`)
      }
      .padding({ left: 12, right: 12, top: 4, bottom: 4 })
    }
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
    .width('100%')
  }

  @Builder
  tabs() {
    Row() {
      this.tab(ListTab.Open)
      this.tab(ListTab.All)
      this.tab(ListTab.Desktop)
    }
    .width('100%')
    .border({ width: { bottom: 1 }, color: RcColors.Line })
  }

  private tabLabel(key: string): string {
    if (key === ListTab.All) {
      return '全部会话';
    }
    if (key === ListTab.Desktop) {
      return '电脑桌面';
    }
    return this.s.windows.length === 0 ? '已打开' : `已打开 ${this.s.windows.length}`;
  }

  /** 页签：标题在这里按状态算（@Builder 的字符串参数是按值传的，状态变了不会跟着刷新） */
  @Builder
  tab(key: string) {
    Column() {
      Text(this.tabLabel(key))
        .fontSize(15)
        .fontColor(this.s.listTab === key ? RcColors.Accent : RcColors.Muted)
        .padding({ top: 12, bottom: 10 })
      Divider()
        .strokeWidth(2)
        .color(this.s.listTab === key ? RcColors.Accent : Color.Transparent)
        .width(48)
    }
    .layoutWeight(1)
    .onClick(() => controller.setListTab(key))
  }

  /**
   * "已打开"页签的空状态。提示在里面读状态、不用参数（同 desktopEmpty）：@Builder 的参数按值传，
   * 提示从"正在连接服务器"变成"还没有电脑登录""电脑不在线""没有打开的窗口"时，传进去的文字不会跟着刷新
   */
  @Builder
  openEmpty() {
    // 空状态也要能下拉，所以放在可滚动的列表里
    List() {
      ListItem() {
        Text(emptyText(this.s))
          .fontSize(14)
          .fontColor(RcColors.Muted)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding({ top: 120, left: 32, right: 32 })
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  windowCard(w: WindowItem) {
    Column() {
      Stack({ alignContent: Alignment.TopEnd }) {
        WindowThumb(w)
        // 关闭按钮压在缩略图右上角，不挡标题。主窗口不能关。
        if (WindowClose.showButton(w.codex, w.closable)) {
          Stack() {
            Stack() {
              if (this.s.closingWindows.includes(w.hwnd)) {
                LoadingProgress().width(16).height(16).color(Color.White)
              } else {
                SymbolGlyph($r('sys.symbol.xmark')).fontSize(16).fontColor([Color.White])
              }
            }
            .width(28)
            .height(28)
            .borderRadius(14)
            .backgroundColor('#CC1E1E1E')
            .border({ width: 1, color: '#66FFFFFF' })
          }
          .width(44)
          .height(44)
          .onClick(() => controller.closeWindow(w))
        }
      }
      .width('100%')

      Text(w.codex ? w.title.replace(/^Codex · /, '') : w.title)
        .fontSize(14)
        .fontColor(RcColors.Text)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .margin({ top: 6 })
        .width('100%')
    }
    .padding(8)
    .borderRadius(10)
    .backgroundColor(RcColors.Card)
    .border({ width: 1, color: RcColors.Line })
    .opacity(this.s.closingWindows.includes(w.hwnd) ? 0.6 : 1)
    .enabled(!this.s.closingWindows.includes(w.hwnd))
    .onClick(() => controller.select(w.hwnd, w.title, true))
  }

  private openWindows(codex: boolean): WindowItem[] {
    return this.s.windows.filter((w: WindowItem) => w.codex === codex);
  }

  @Builder
  openTab() {
    Refresh({ refreshing: this.s.refreshing }) {
      if (this.openWindows(this.usesCodex()).length === 0) {
        this.openEmpty()
      } else {
        Grid() {
          ForEach(this.openWindows(this.usesCodex()), (w: WindowItem) => {
            GridItem() {
              this.windowCard(w)
            }
          }, (w: WindowItem) => `${w.codex}:${w.hwnd}:${w.title}:${w.thumb?.length ?? 0}:${w.closable}:${w.thumbLoading}:${w.minimized}`)
        }
        .columnsTemplate(this.gridColumns(150))
        .columnsGap(10)
        .rowsGap(10)
        .padding(12)
        .width('100%')
        .height('100%')
        .onAreaChange((_: Area, area: Area) => {
          this.gridWidth = area.width as number;
        })
      }
    }
    .onRefreshing(() => controller.refreshWindows())
    .layoutWeight(1)
  }

  /** "电脑桌面"里的一块屏：缩略图按屏的宽高比放，被防录屏盖着的显示提示（点进去会先问要不要关） */
  @Builder
  screenCard(sc: ScreenItem) {
    Column() {
      Stack() {
        if (sc.thumb !== null) {
          Image(sc.thumb).objectFit(ImageFit.Contain).width('100%').height('100%')
        } else if (sc.guarded) {
          Column({ space: 6 }) {
            SymbolGlyph($r('sys.symbol.lock')).fontSize(28).fontColor([RcColors.Muted])
            Text('防录屏开着，点进去先确认关掉').fontSize(12).fontColor(RcColors.Muted)
          }
        } else if (!sc.thumbLoading) {
          // 缩略图电脑还在截的时候先空着，不闪一下"无预览"
          Text('无预览').fontSize(12).fontColor(RcColors.Muted)
        }
      }
      .width('100%')
      .aspectRatio(sc.width > 0 && sc.height > 0 ? sc.width / sc.height : 16 / 9)
      .backgroundColor(Color.Black)
      .borderRadius(6)
      .clip(true)

      Row() {
        Text(sc.title).fontSize(15).fontWeight(FontWeight.Medium).fontColor(RcColors.Text)
        if (sc.primary) {
          Text('主屏').fontSize(11).fontColor(RcColors.Accent).margin({ left: 6 })
        }
        Text(screenDetail(sc))
          .fontSize(12)
          .fontColor(RcColors.Muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ left: 8 })
          .flexShrink(1)
      }
      .width('100%')
      .margin({ top: 6 })
    }
    .padding(8)
    .borderRadius(10)
    .backgroundColor(RcColors.Card)
    .border({ width: 1, color: RcColors.Line })
    .onClick(() => controller.selectScreen(sc))
  }

  /**
   * "电脑桌面"页签的空状态，同 openEmpty。提示在里面读状态、不用参数：@Builder 的参数按值传，
   * 显示器列表的状态从"正在获取"变成"被控端太旧""电脑上关了"时，传进去的文字不会跟着刷新（docs/10 第 8 节第 3 条）
   */
  @Builder
  desktopEmpty() {
    List() {
      ListItem() {
        Text(desktopEmptyText(this.s))
          .fontSize(14)
          .fontColor(RcColors.Muted)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding({ top: 120, left: 32, right: 32 })
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  desktopTab() {
    Refresh({ refreshing: this.s.refreshing }) {
      if (desktopEmptyText(this.s).length > 0) {
        this.desktopEmpty()
      } else {
        Grid() {
          ForEach(this.s.screens, (sc: ScreenItem) => {
            GridItem() {
              this.screenCard(sc)
            }
          }, (sc: ScreenItem) => `${sc.screen}:${sc.title}:${sc.name}:${sc.primary}:${sc.width}x${sc.height}:` +
          `${sc.guarded}:${sc.thumb?.length ?? 0}:${sc.thumbLoading}`)
        }
        .columnsTemplate(this.gridColumns(300))
        .columnsGap(10)
        .rowsGap(10)
        .padding(12)
        .width('100%')
        .height('100%')
        .onAreaChange((_: Area, area: Area) => {
          this.gridWidth = area.width as number;
        })
      }
    }
    .onRefreshing(() => controller.refreshWindows())
    .layoutWeight(1)
  }

  @Builder
  groupHeader(g: SessionGroup) {
    Row() {
      SymbolGlyph($r(this.s.collapsedGroups.includes(g.key) ? 'sys.symbol.chevron_right' : 'sys.symbol.chevron_down'))
        .fontSize(18)
        .fontColor([RcColors.Muted])
        .margin({ right: 6 })
      Column() {
        Row({ space: 8 }) {
          Text(g.key.startsWith('codex:') ? g.name.replace(/^Codex · /, '') : g.name)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(RcColors.Accent)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .flexShrink(1)
          // 折叠着也能看出里面有几个会话
          if (g.sessions.length > 0) {
            Text(`${g.sessions.length}`).fontSize(13).fontColor(RcColors.Muted)
          }
        }

        if (g.folder.length > 0 && g.folder !== g.name) {
          Text(g.folder)
            .fontSize(12)
            .fontColor(RcColors.Muted)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      // 只有保存过的环境能新建；按目录分出来的组没有对应的环境
      if (g.env !== null) {
        Button('＋ 新建', { buttonStyle: ButtonStyleMode.TEXTUAL })
          .fontColor(RcColors.Accent)
          .onClick(() => {
            this.confirmNew = g;
          })
      }
    }
    .width('100%')
    .constraintSize({ minHeight: 48 })
    .padding({ left: 8, right: 4, top: 6 })
    .onClick(() => controller.toggleGroup(g.key))
  }

  /** codex：Codex 的会话，不能托管 */
  @Builder
  sessionRow(e: SessionEntry, codex: boolean) {
    Row() {
      Column() {
        Text(e.title.length > 0 ? e.title : '（未命名会话）')
          .fontSize(14)
          .fontColor(RcColors.Text)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        if (TimeText.ago(e.at, this.now).length > 0) {
          Text(TimeText.ago(e.at, this.now)).fontSize(12).fontColor(RcColors.Muted)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      if (e.managed.length > 0) {
        Text('托管')
          .fontSize(11)
          .fontColor(RcColors.Accent)
          .padding({ left: 8, right: 8, top: 2, bottom: 2 })
          .borderRadius(10)
          .border({ width: 1, color: RcColors.Accent })
          .margin({ left: 8 })
      }
      if (e.open) {
        Text('已打开')
          .fontSize(11)
          .fontColor(RcColors.Ok)
          .padding({ left: 8, right: 8, top: 2, bottom: 2 })
          .borderRadius(10)
          .border({ width: 1, color: RcColors.Ok })
          .margin({ left: 8 })
      }
    }
    .width('100%')
    .padding({ left: 12, right: 12, top: 10, bottom: 10 })
    .backgroundColor(RcColors.Card)
    .borderRadius(8)
    .onClick(() => controller.openSession(e))
    .gesture(LongPressGesture().onAction(() => {
      if (!codex) {
        this.confirmManaged = e;
      }
    }))
  }

  /** 一行放几张卡片：每张至少 minWidth（vp） */
  private gridColumns(minWidth: number): string {
    const n = Math.max(1, Math.floor((this.gridWidth - 24 + 10) / (minWidth + 10)));
    return new Array<string>(n).fill('1fr').join(' ');
  }

  private shown(g: SessionGroup): SessionEntry[] {
    return this.expanded.includes(g.key) ? g.sessions : g.sessions.slice(0, SHOW_FIRST);
  }

  /** "全部会话"页签的空状态，同 openEmpty：在里面读状态，"正在获取会话列表"变成"电脑没有回应"等时跟着刷新 */
  @Builder
  catalogEmpty() {
    List() {
      ListItem() {
        Text(catalogEmptyText(this.s))
          .fontSize(14)
          .fontColor(RcColors.Muted)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding({ top: 120, left: 32, right: 32 })
      }
    }
    .width('100%')
    .height('100%')
  }

  private appGroups(codex: boolean): SessionGroup[] {
    return this.s.catalog.filter((g: SessionGroup) => g.key.startsWith('codex:') === codex);
  }

  private usesCodex(): boolean {
    if (this.s.listTab === ListTab.Open) return this.s.openCodex === true;
    if (this.appGroups(true).length === 0) return false;
    if (this.appGroups(false).length === 0) return true;
    if (this.catalogHost === this.s.hostId && this.catalogApp.length > 0) return this.catalogApp === 'codex';
    return this.s.catalog[0].key.startsWith('codex:');
  }

  private countSessions(codex: boolean): number {
    if (this.s.listTab === ListTab.Open) return this.openWindows(codex).length;
    let count: number = 0;
    this.appGroups(codex).forEach((g: SessionGroup) => { count += g.sessions.length; });
    return count;
  }

  @Builder
  appButton(codex: boolean) {
    Text((codex ? 'Codex  ' : 'Claude Code  ') + this.countSessions(codex).toString())
      .fontColor(this.usesCodex() === codex ? RcColors.Accent : RcColors.Muted)
      .backgroundColor(this.usesCodex() === codex ? RcColors.Bg : RcColors.Card)
      .fontSize(14).textAlign(TextAlign.Center).height(42).borderRadius(8).layoutWeight(1)
      .enabled(this.s.listTab === ListTab.Open || this.appGroups(codex).length > 0)
      .onClick(() => {
        if (this.s.listTab === ListTab.Open) {
          this.s.openCodex = codex;
        } else {
          this.catalogHost = this.s.hostId ?? '';
          this.catalogApp = codex ? 'codex' : 'claude';
        }
      })
  }

  @Builder
  appTabs() {
    Row() {
      this.appButton(false)
      this.appButton(true)
    }
    .padding(3).margin({ top: 8, bottom: 8, left: 12, right: 12 })
    .borderRadius(10).backgroundColor(RcColors.Card)
  }

  @Builder
  catalogTab() {
    Refresh({ refreshing: this.s.catalogRefreshing }) {
      if (catalogEmptyText(this.s).length > 0) {
        this.catalogEmpty()
      } else {
        List() {
          ForEach(this.appGroups(this.usesCodex()), (g: SessionGroup) => {
            ListItemGroup({ header: this.groupHeader(g), space: 6 }) {
              if (!this.s.collapsedGroups.includes(g.key)) {
                ForEach(this.shown(g), (e: SessionEntry) => {
                  ListItem() {
                    this.sessionRow(e, g.key.startsWith('codex:'))
                  }
                  .padding({ left: 12, right: 12 })
                }, (e: SessionEntry) => `${e.id}:${e.title}:${e.open}:${e.at}:${e.managed}:${e.managedBy}`)
                if (g.sessions.length === 0) {
                  ListItem() {
                    Text('还没有会话').fontSize(13).fontColor(RcColors.Muted).padding({ left: 16, bottom: 8 })
                  }
                } else if (g.sessions.length > SHOW_FIRST) {
                  ListItem() {
                    Text(this.expanded.includes(g.key) ? '收起' : `显示全部 ${g.sessions.length} 个`)
                      .fontSize(13)
                      .fontColor(RcColors.Accent)
                      .width('100%')
                      .padding({ left: 16, right: 16, top: 10, bottom: 10 })
                      .onClick(() => {
                        this.expanded = this.expanded.includes(g.key) ?
                        this.expanded.filter((k: string) => k !== g.key) : this.expanded.concat([g.key]);
                      })
                  }
                }
              }
            }
          }, (g: SessionGroup) => `${g.key}:${g.sessions.length}:${this.s.collapsedGroups.includes(g.key)}:` +
          `${this.expanded.includes(g.key)}:${g.sessions.map((e: SessionEntry) => e.id + e.open + e.managed + e.managedBy).join(',')}`)
        }
        .width('100%')
        .height('100%')
        .padding({ bottom: 16 })
      }
    }
    .onRefreshing(() => {
      this.now = Date.now();
      controller.refreshCatalog();
    })
    .layoutWeight(1)
  }

  build() {
    Stack() {
      Column() {
        this.topBar()
        // 账号下有电脑就显示电脑栏（只有一台也显示：它的操作菜单在栏上那台电脑的"⋮"里）
        if (this.s.hosts.length > 0) {
          this.hostBar()
        }
        // 电脑不在线、账号用着开机器时换成带"开机"按钮的提示条（它已经说了不在线、正在开机）
        if (this.s.offlineBanner().show) {
          WakeBanner({ s: this.s, onWake: () => controller.startWake() })
        } else {
          StatusBanner({ s: this.s })
        }
        if (this.s.pcLocked) {
          LockBanner({
            s: this.s, onUnlock: () => {
              controller.requestUnlock();
            }
          })
        }
        ApprovalBanner({ s: this.s, onOpen: () => controller.openApprovals() })
        this.tabs()
        if (this.s.listTab === ListTab.Open) {
          this.appTabs()
          this.openTab()
        } else if (this.s.listTab === ListTab.Desktop) {
          this.desktopTab()
        } else {
          if (catalogEmptyText(this.s).length === 0 && this.appGroups(true).length > 0) {
            this.appTabs()
          }
          this.catalogTab()
        }
      }
      .width('100%')
      .height('100%')

      HostDialogsView({ s: this.s, dialogs: this.dialogs })

      if (this.dialogs.hostUpgrade) {
        RcDialog({
          title: '电脑上的被控端版本太旧',
          message: HostCommands.UNSUPPORTED_TEXT,
          confirmText: '升级被控端',
          cancelText: '以后再说',
          onConfirm: () => {
            this.dialogs.hostUpgrade = false;
            controller.hostUpdate('install');
          },
          onCancel: () => {
            this.dialogs.hostUpgrade = false;
          }
        })
      }
      if (this.confirmNew !== null) {
        RcDialog({
          title: `在「${this.confirmNew.name}」新建会话？`,
          message: this.confirmNew.key.startsWith('codex:') ?
            'Codex 可能会在当前窗口切换到新聊天。发送前请确认聊天和项目。' :
            '电脑上会开一个新的会话窗口并选好这个环境，你在画面里输入第一句话就开始了。',
          confirmText: '新建',
          onConfirm: () => {
            const g = this.confirmNew;
            this.confirmNew = null;
            if (g !== null) {
              controller.newSession(g);
            }
          },
          onCancel: () => {
            this.confirmNew = null;
          }
        })
      }
      if (this.confirmManaged !== null) {
        RcDialog({
          title: Managed.prompt(this.confirmManaged).title,
          message: Managed.prompt(this.confirmManaged).text,
          confirmText: Managed.prompt(this.confirmManaged).ok,
          onConfirm: () => {
            const e = this.confirmManaged;
            this.confirmManaged = null;
            if (e !== null) {
              controller.setManaged(e, Managed.prompt(e).on);
            }
          },
          onCancel: () => {
            this.confirmManaged = null;
          }
        })
      }
      if (this.s.closeUnsupported) {
        RcDialog({
          title: '电脑上的被控端版本太旧',
          message: WindowClose.UNSUPPORTED_TEXT,
          confirmText: '升级被控端',
          cancelText: '以后再说',
          onConfirm: () => {
            controller.dismissCloseUnsupported();
            controller.hostUpdate('install');
          },
          onCancel: () => controller.dismissCloseUnsupported()
        })
      }
      // 放在"正在打开"的转圈框前面：新建环境时转圈框要盖在选文件夹界面上面。浏览的是打开时选的那台电脑（换了电脑控制器会关掉它）
      if (this.s.newEnv?.host === this.s.hostId) {
        NewEnvView()
      }
      if (this.s.opening !== null) {
        RcDialog({
          confirmText: '不等了',
          cancelText: '',
          onConfirm: () => controller.cancelOpening(),
          onCancel: () => {
          }
        }) {
          Row({ space: 16 }) {
            LoadingProgress().width(28).height(28).color(RcColors.Accent)
            Text(this.s.opening?.label ?? '').fontSize(15).fontColor(RcColors.Text).layoutWeight(1)
          }
        }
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
