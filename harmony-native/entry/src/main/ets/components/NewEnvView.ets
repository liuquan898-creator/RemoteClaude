import { controller } from '../RemoteController';
import { AppState } from '../model/AppState';
import { DirListing, DirPlace, NewEnv } from '../logic/NewEnv';
import { SessionGroup } from '../protocol/Protocol';
import { RcColors } from '../common/Theme';
import { RcDialog } from './Dialog';

/** 最上一层的一段：常用位置、用户文件夹、磁盘 */
interface PlaceSection {
  title: string;
  places: DirPlace[];
}

/**
 * 会话列表页右上角菜单里的"新建环境"（docs/07 第 9 节，对照安卓端 ui/NewEnvScreen.kt）：浏览电脑上的文件夹（可以新建一个），
 * 选好后填环境名；文件夹没被 Claude 信任过时，这里先问"信任此工作区？"，确认了电脑替用户在 Claude 里点"信任工作区"。
 * 电脑在 Claude 里建好环境、开出新会话窗口后进它的画面，第一句话在画面里输入。
 * 盖满整个会话列表页（写法同 SettingsView），只在 AppState.newEnv 是当前这台电脑的时候建出来
 */
@ComponentV2
export struct NewEnvView {
  private s: AppState = controller.state;

  // 两个框开没开、填了什么记在 NewEnvBrowse 里（框开着时按返回键要先关框，见 Index.onBackPress），下面几个方法读写它

  /** "新建文件夹"框开着时是正在填的名字，为 null 时没开 */
  private folderDraft(): string | null {
    return this.s.newEnv?.folderDraft ?? null;
  }

  private setFolderDraft(v: string | null): void {
    const nb = this.s.newEnv;
    if (nb !== null) {
      nb.folderDraft = v;
    }
  }

  /** 确认新建环境的框为哪个目录开的，为 null 时没开 */
  private confirm(): DirListing | null {
    return this.s.newEnv?.confirm ?? null;
  }

  private setConfirm(v: DirListing | null): void {
    const nb = this.s.newEnv;
    if (nb !== null) {
      nb.confirm = v;
    }
  }

  private envName(): string {
    return this.s.newEnv?.envName ?? '';
  }

  private setEnvName(v: string): void {
    const nb = this.s.newEnv;
    if (nb !== null) {
      nb.envName = v;
    }
  }

  private listing(): DirListing | null {
    const nb = this.s.newEnv;
    return nb !== null ? nb.listing : null;
  }

  /** 正在打开某个目录（还没回话） */
  private loading(): boolean {
    const nb = this.s.newEnv;
    return nb !== null && nb.loadingPath !== null;
  }

  private error(): string {
    const nb = this.s.newEnv;
    return nb !== null && nb.error !== null ? nb.error : '';
  }

  private makingDir(): boolean {
    const nb = this.s.newEnv;
    return nb !== null && nb.makingDir;
  }

  /** 正在看的目录；最上一层或还没打开时是空串 */
  private path(): string {
    return this.listing()?.path ?? '';
  }

  private isTop(): boolean {
    const l = this.listing();
    return l !== null && NewEnv.isTop(l);
  }

  private retry(): void {
    const nb = this.s.newEnv;
    if (nb !== null) {
      controller.browseDir(nb.lastPath);
    }
  }

  private sections(): PlaceSection[] {
    const places = this.listing()?.places ?? [];
    const all: PlaceSection[] = [
      { title: '常用位置', places: places.filter((p: DirPlace) => p.kind === 'recent') },
      { title: '用户文件夹', places: places.filter((p: DirPlace) => p.kind === 'home') },
      { title: '磁盘', places: places.filter((p: DirPlace) => p.kind === 'drive') }
    ];
    return all.filter((sec: PlaceSection) => sec.places.length > 0);
  }

  private dirs(): string[] {
    return this.listing()?.dirs ?? [];
  }

  private envs(): string[] {
    return this.listing()?.envs ?? [];
  }

  private more(): boolean {
    const l = this.listing();
    return l !== null && l.more;
  }

  /** "全部会话"里已有的环境名，新建的不能和它们重名 */
  private takenNames(): string[] {
    return this.s.catalog.filter((g: SessionGroup) => g.env !== null).map((g: SessionGroup) => g.name);
  }

  /** 新文件夹的名字有问题时的说明；还没输入时不显示 */
  private folderError(): string {
    const name = this.folderDraft() ?? '';
    return name.length > 0 ? (NewEnv.folderNameError(name) ?? '') : '';
  }

  private envError(): string {
    return NewEnv.envNameError(this.envName(), this.takenNames()) ?? '';
  }

  private confirmPath(): string {
    return this.confirm()?.path ?? '';
  }

  private confirmTrusted(): boolean {
    const c = this.confirm();
    return c !== null && c.trusted;
  }

  private submitFolder(): void {
    const name = this.folderDraft() ?? '';
    if (NewEnv.folderNameError(name) !== null) {
      return;
    }
    this.setFolderDraft(null);
    controller.makeDir(name.trim());
  }

  private openConfirm(): void {
    const l = this.listing();
    if (l === null) {
      return;
    }
    this.setEnvName(NewEnv.leafName(l.path));
    this.setConfirm(l);
  }

  private submitEnv(): void {
    const dir = this.confirm();
    if (dir === null || this.envError().length > 0) {
      return;
    }
    this.setConfirm(null);
    // 没信任过的才问，确认了让电脑替用户点"信任工作区"；信任过的 Claude 不会问
    controller.createEnv(dir.path, this.envName().trim(), !dir.trusted);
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
      .onClick(() => controller.newEnvUp())

      Column() {
        Text('新建环境').fontSize(18).fontWeight(FontWeight.Medium).fontColor(RcColors.Text)
        Text(this.path().length > 0 ? this.path() : '选一个电脑上的文件夹')
          .fontSize(12)
          .fontColor(RcColors.Muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .ellipsisMode(EllipsisMode.START)
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      .padding({ left: 4, right: 4 })

      Button() {
        SymbolGlyph($r('sys.symbol.xmark')).fontSize(20).fontColor([RcColors.Text])
      }
      .backgroundColor(Color.Transparent)
      .width(44)
      .height(44)
      .onClick(() => controller.closeNewEnv())
    }
    .width('100%')
    .height(56)
    .padding({ left: 4, right: 4 })
  }

  @Builder
  sectionHeader(title: string) {
    Text(title)
      .fontSize(13)
      .fontWeight(FontWeight.Medium)
      .fontColor(RcColors.Muted)
      .width('100%')
      .padding({ left: 16, right: 16, top: 16, bottom: 4 })
  }

  @Builder
  hint(text: string) {
    Text(text).fontSize(13).fontColor(RcColors.Muted).padding(16)
  }

  /** 一行文件夹或位置；sub 是第二行的完整路径，没有时为空串。点了打开 path */
  @Builder
  folderRow(icon: string, name: string, sub: string, path: string) {
    Row() {
      Text(icon).fontSize(18)
      Column() {
        Text(name)
          .fontSize(15)
          .fontColor(RcColors.Text)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        if (sub.length > 0) {
          Text(sub)
            .fontSize(12)
            .fontColor(RcColors.Muted)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .ellipsisMode(EllipsisMode.START)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      .margin({ left: 12, right: 8 })

      SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(18).fontColor([RcColors.Muted])
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 12, bottom: 12 })
    .onClick(() => controller.browseDir(path))
  }

  /** 最上一层：常用位置（已有环境所在的上一级目录）、用户目录和桌面、磁盘 */
  @Builder
  placesList() {
    List() {
      ForEach(this.sections(), (sec: PlaceSection) => {
        ListItemGroup({ header: this.sectionHeader(sec.title) }) {
          ForEach(sec.places, (p: DirPlace) => {
            ListItem() {
              this.folderRow(p.kind === 'drive' ? '💽' : '📁', p.label,
                p.path !== p.label && p.kind !== 'drive' ? p.path : '', p.path)
            }
          }, (p: DirPlace) => `p:${p.path}:${p.label}`)
        }
      }, (sec: PlaceSection) => `${sec.title}:${sec.places.map((p: DirPlace) => `${p.path}>${p.label}`).join('|')}`)
      if (this.sections().length === 0) {
        ListItem() {
          this.hint('电脑上没有能列出来的位置')
        }
      }
    }
    .width('100%')
    .height('100%')
  }

  /** 一个目录下的子文件夹。行的键带上目录：换了目录、子文件夹同名时也要重建，点了才打开新的路径 */
  @Builder
  folderList() {
    List() {
      if (this.envs().length > 0) {
        ListItem() {
          Text(`这个文件夹已经是环境「${this.envs().join('」「')}」了，也可以在“全部会话”里直接在它下面新建会话`)
            .fontSize(12)
            .fontColor(RcColors.Muted)
            .width('100%')
            .backgroundColor(RcColors.Card)
            .padding({ left: 16, right: 16, top: 8, bottom: 8 })
        }
      }
      ForEach(this.dirs(), (name: string) => {
        ListItem() {
          this.folderRow('📁', name, '', NewEnv.join(this.path(), name))
        }
      }, (name: string) => `d:${this.path()}:${name}`)
      if (this.more()) {
        ListItem() {
          this.hint('子文件夹太多，只显示了前面一部分')
        }
      }
      if (this.dirs().length === 0) {
        ListItem() {
          this.hint('这里没有子文件夹')
        }
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  body() {
    Stack() {
      if (this.listing() === null && this.loading()) {
        LoadingProgress().width(36).height(36).color(RcColors.Accent)
      } else if (this.listing() === null) {
        Column({ space: 12 }) {
          Text(this.error().length > 0 ? this.error() : '没能打开')
            .fontSize(14)
            .fontColor(RcColors.Muted)
            .textAlign(TextAlign.Center)
          Button('重试')
            .backgroundColor(RcColors.Card)
            .fontColor(RcColors.Text)
            .border({ width: 1, color: RcColors.Line })
            .onClick(() => this.retry())
        }
        .padding(24)
      } else if (this.isTop()) {
        this.placesList()
      } else {
        this.folderList()
      }
    }
    .width('100%')
    .layoutWeight(1)
  }

  /** 底部："新建文件夹"、"用这个文件夹"（最上一层没有） */
  @Builder
  actions() {
    Divider().color(RcColors.Line)
    if (!NewEnv.canUse(this.path())) {
      Text('磁盘的根目录不能作环境，进到某个文件夹里再选')
        .fontSize(12)
        .fontColor(RcColors.Muted)
        .width('100%')
        .padding({ left: 16, right: 16, top: 8 })
    }
    Row({ space: 12 }) {
      Button(this.makingDir() ? '正在新建…' : '新建文件夹')
        .backgroundColor(RcColors.Card)
        .fontColor(RcColors.Text)
        .border({ width: 1, color: RcColors.Line })
        .enabled(!this.makingDir() && !this.loading())
        .layoutWeight(1)
        .onClick(() => {
          this.setFolderDraft('');
        })
      Button('用这个文件夹')
        .backgroundColor(RcColors.Accent)
        .fontColor(RcColors.AccentText)
        .enabled(NewEnv.canUse(this.path()) && !this.loading())
        .layoutWeight(1)
        .onClick(() => this.openConfirm())
    }
    .width('100%')
    .padding(12)
  }

  build() {
    Stack() {
      Column() {
        this.topBar()
        if (this.loading() && this.listing() !== null) {
          Progress({ value: 0, total: 100, type: ProgressType.Linear })
            .width('100%')
            .color(RcColors.Accent)
            .style({ enableScanEffect: true })
        } else {
          Divider().color(RcColors.Line)
        }
        if (this.listing() !== null && this.error().length > 0) {
          Text(this.error())
            .fontSize(13)
            .fontColor(RcColors.Warn)
            .width('100%')
            .padding({ left: 16, right: 16, top: 8, bottom: 8 })
        }
        this.body()
        if (this.listing() !== null && !this.isTop()) {
          this.actions()
        }
      }
      .width('100%')
      .height('100%')
      .backgroundColor(RcColors.Bg)

      if (this.folderDraft() !== null) {
        RcDialog({
          title: '新建文件夹',
          message: `建在 ${this.path()} 下`,
          confirmText: '新建',
          confirmEnabled: NewEnv.folderNameError(this.folderDraft() ?? '') === null,
          onConfirm: () => this.submitFolder(),
          onCancel: () => {
            this.setFolderDraft(null);
          }
        }) {
          TextInput({ text: this.folderDraft() ?? '', placeholder: '文件夹名' })
            .enterKeyType(EnterKeyType.Done)
            .onChange((v: string) => {
              this.setFolderDraft(v);
            })
            .onSubmit(() => this.submitFolder())
          if (this.folderError().length > 0) {
            Text(this.folderError()).fontSize(13).fontColor(RcColors.Bad)
          }
        }
      }
      if (this.confirm() !== null) {
        RcDialog({
          title: '新建环境',
          confirmText: this.confirmTrusted() ? '新建' : '信任并新建',
          confirmEnabled: this.envError().length === 0,
          onConfirm: () => this.submitEnv(),
          onCancel: () => {
            this.setConfirm(null);
          }
        }) {
          Column() {
            Text('文件夹').fontSize(12).fontColor(RcColors.Muted)
            Text(this.confirmPath()).fontSize(14).fontColor(RcColors.Text)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          Column({ space: 4 }) {
            Text('环境名').fontSize(12).fontColor(RcColors.Muted)
            TextInput({ text: this.envName(), placeholder: '环境名' })
              .enterKeyType(EnterKeyType.Done)
              .onChange((v: string) => {
                this.setEnvName(v);
              })
              .onSubmit(() => this.submitEnv())
            if (this.envError().length > 0) {
              Text(this.envError()).fontSize(13).fontColor(RcColors.Bad)
            }
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          if (!this.confirmTrusted()) {
            Column({ space: 4 }) {
              Text(NewEnv.TRUST_TITLE).fontSize(15).fontWeight(FontWeight.Medium).fontColor(RcColors.Warn)
              Text(NewEnv.TRUST_TEXT).fontSize(13).fontColor(RcColors.Text)
              Text('确认后电脑会替你在 Claude 里点“信任工作区”。').fontSize(12).fontColor(RcColors.Muted)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
          }
          Text('电脑上会在 Claude 里建好这个环境，开一个新会话窗口，你在画面里输入第一句话就开始了。')
            .fontSize(12)
            .fontColor(RcColors.Muted)
        }
      }
    }
    .width('100%')
    .height('100%')
  }
}
