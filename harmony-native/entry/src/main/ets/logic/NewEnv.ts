/**
 * 新建环境（docs/07 第 9 节、协议文档 2.9 的 list-dirs、mkdir、new-env，被控端 0.9.36 起）：
 * 在手机上浏览电脑上的文件夹、可以建一个新文件夹，选好后电脑在 Claude 里新建一个本地环境，并在它下面开一个新会话。
 * 这里是不依赖鸿蒙接口的部分：解析电脑的回执、路径和名字的规矩、各种提示语，有单元测试。对照安卓端 envs/NewEnv.kt。
 * Protocol.ts 解析 host-cmd-result 时用这里的 parseListing、parseResult，所以这个文件不导入 Protocol.ts（免得循环引用）。
 */

type Json = Record<string, unknown>;

/** 最上一层里的一个位置。kind：recent 已有环境所在的上一级目录、home 用户目录/桌面/文档、drive 磁盘 */
export interface DirPlace {
  label: string;
  path: string;
  kind: string;
}

/**
 * 电脑上一个目录的内容。path 为空串是最上一层（只有 places，见 NewEnv.isTop）；parent 为 null 表示已经在最上一层，
 * 为空串表示上一级是最上一层（path 是盘符根目录）。trusted：Claude 信任过这个目录（或它的上级目录），
 * 新建环境时不用再问。envs：已经用这个目录作工作目录的环境
 */
export interface DirListing {
  path: string;
  parent: string | null;
  dirs: string[];
  more: boolean;
  trusted: boolean;
  envs: string[];
  places: DirPlace[];
}

/** 新建环境的结果：会话窗口（接着去看它）、环境名、环境建好没有、是不是还要用户在画面里点"信任工作区" */
export interface NewEnvResult {
  hwnd: number;
  title: string;
  env: string;
  envOk: boolean;
  trustPending: boolean;
}

function str(o: Json, key: string): string | null {
  const v = o[key];
  return typeof v === 'string' ? v : null;
}

function bool(o: Json, key: string): boolean | null {
  const v = o[key];
  return typeof v === 'boolean' ? v : null;
}

function num(o: Json, key: string): number | null {
  const v = o[key];
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === 'string') : [];
}

const BAD_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CONTROL_CHARS = /[\u0000-\u001f]/;

export class NewEnv {
  /** 电脑上的被控端从这个版本起认新建环境 */
  static readonly MIN_HOST_VERSION = '0.9.36';

  /** 环境名最长多少字（和被控端一样） */
  static readonly MAX_ENV_NAME = 60;

  /** 文件夹名最长多少字（和被控端一样） */
  static readonly MAX_FOLDER_NAME = 100;

  /** Claude 自己的信任提示（照抄 Claude 桌面端"信任此工作区？"框里的话） */
  static readonly TRUST_TITLE = '信任此工作区？';
  static readonly TRUST_TEXT = 'Claude Code 可能会读取、写入或执行此文件夹中的文件。请仅在您信任此工作区时继续。';

  /** 被控端太旧、不认这几条命令时的提示 */
  static readonly UNSUPPORTED_TEXT = `新建环境要电脑上的被控端 ${NewEnv.MIN_HOST_VERSION} 或更新的版本，请先升级被控端`;

  /** 是不是最上一层（常用位置和磁盘） */
  static isTop(l: DirListing): boolean {
    return l.path.length === 0;
  }

  /** 解析 list-dirs 的回执；格式不对返回 null */
  static parseListing(o: Json): DirListing | null {
    const path = str(o, 'path');
    if (path === null) return null;
    const parent = str(o, 'parent');
    const places: DirPlace[] = [];
    for (const el of Array.isArray(o['places']) ? o['places'] : []) {
      if (el === null || typeof el !== 'object' || Array.isArray(el)) continue;
      const p = el as Json;
      const pp = str(p, 'path');
      if (pp === null || pp.length === 0) continue;
      places.push({ label: str(p, 'label') ?? pp, path: pp, kind: str(p, 'kind') ?? '' });
    }
    return {
      path,
      parent: path.length === 0 ? null : parent ?? '',
      dirs: strings(o['dirs']),
      more: bool(o, 'more') === true,
      trusted: bool(o, 'trusted') === true,
      envs: strings(o['envs']),
      places,
    };
  }

  /** 解析 new-env 的回执；没有窗口句柄返回 null */
  static parseResult(o: Json): NewEnvResult | null {
    const hwnd = num(o, 'hwnd');
    if (hwnd === null) return null;
    return {
      hwnd,
      title: str(o, 'title') ?? '',
      env: str(o, 'env') ?? '',
      envOk: bool(o, 'envOk') !== false,
      trustPending: bool(o, 'trustPending') === true,
    };
  }

  /** 目录下一个子文件夹的完整路径（电脑上的 Windows 路径） */
  static join(dir: string, name: string): string {
    return dir.endsWith('\\') ? dir + name : `${dir}\\${name}`;
  }

  /** 路径的最后一段（新建环境时默认的环境名）；盘符根目录返回盘符 */
  static leafName(path: string): string {
    const parts = path.split(/[\\/]/).filter((p: string) => p.length > 0);
    if (parts.length === 0) return path;
    const last = parts[parts.length - 1];
    return last.endsWith(':') ? last.slice(0, -1) : last;
  }

  /** 能不能拿这个目录建环境：最上一层、盘符根目录不行 */
  static canUse(path: string): boolean {
    return path.length > 3;
  }

  /** 新文件夹的名字有什么问题（Windows 的规矩，和被控端一样），没问题返回 null */
  static folderNameError(name: string): string | null {
    const n = name.trim();
    if (n.length === 0) return '请输入文件夹名';
    if (n.length > NewEnv.MAX_FOLDER_NAME) return `名字太长了（最多 ${NewEnv.MAX_FOLDER_NAME} 个字）`;
    if (n === '.' || n === '..') return '不能用这个名字';
    if (BAD_CHARS.test(n)) return '不能含有 \\ / : * ? " < > |';
    if (n.endsWith('.') || n.endsWith(' ')) return '不能以点或空格结尾';
    if (RESERVED.test(n)) return '这是 Windows 保留的名字，换一个';
    return null;
  }

  /** 环境名有什么问题，没问题返回 null；taken 是 Claude 里已有的环境名 */
  static envNameError(name: string, taken: string[] = []): string | null {
    const n = name.trim();
    if (n.length === 0) return '请输入环境名';
    if (n.length > NewEnv.MAX_ENV_NAME) return `名字太长了（最多 ${NewEnv.MAX_ENV_NAME} 个字）`;
    if (CONTROL_CHARS.test(n)) return '不能含有控制字符';
    const lower = n.toLowerCase();
    if (taken.some((t: string) => t.toLowerCase() === lower)) return `已经有叫「${n}」的环境了，换个名字`;
    return null;
  }

  /** 列目录失败的提示；code 为 null 表示电脑没回话 */
  static listErrorText(code: string | null): string {
    switch (code) {
      case null:
        return '电脑没有回应';
      case 'bad-op':
        return NewEnv.UNSUPPORTED_TEXT;
      case 'not-found':
        return '这个文件夹不在了';
      case 'denied':
        return '没有权限打开这个文件夹';
      case 'closed':
        return '连接断开了';
      default:
        return `没能打开这个文件夹（${code}）`;
    }
  }

  /** 新建文件夹失败的提示；code 为 null 表示电脑没回话 */
  static mkdirErrorText(code: string | null): string {
    switch (code) {
      case null:
        return '电脑没有回应，不知道建好没有，刷新看看';
      case 'bad-op':
        return NewEnv.UNSUPPORTED_TEXT;
      case 'exists':
        return '已经有同名的文件夹了';
      case 'bad-name':
        return '这个名字不能用';
      case 'not-found':
        return '上一级文件夹不在了';
      case 'denied':
        return '没有权限在这里新建文件夹';
      case 'closed':
        return '连接断开了，不知道建好没有';
      default:
        return `没能新建文件夹（${code}）`;
    }
  }

  /** 新建环境失败的提示 */
  static createErrorText(code: string): string {
    switch (code) {
      case 'bad-op':
        return NewEnv.UNSUPPORTED_TEXT;
      case 'name-taken':
        return 'Claude 里已经有同名的环境了，换个名字';
      case 'bad-folder':
        return '不能用这个文件夹建环境（盘符根目录不行）';
      case 'not-found':
        return '这个文件夹不在了';
      case 'bad-name':
        return '这个环境名不能用';
      case 'no-claude':
        return '电脑上没找到 Claude 桌面端';
      case 'busy':
        return '电脑正在打开另一个会话，稍等再试';
      case 'locked':
        return '电脑锁屏了，解锁后再试';
      case 'no-main':
        return 'Claude 主窗口没有出来，请确认 Claude 在运行';
      case 'ui-missing':
        return '没在 Claude 界面里找到要点的菜单（可能 Claude 升级了），请在电脑上操作';
      case 'no-window':
        return '电脑上没等到新窗口出来，请在电脑上看看';
      case 'timeout':
        return '电脑上的操作超时了';
      default:
        return `没能新建环境（${code}）`;
    }
  }

  /** 新建成功、进入画面时的提示；都顺利时返回 null */
  static doneText(r: NewEnvResult): string | null {
    if (r.trustPending) return `环境「${r.env}」已建好，请在画面里点“信任工作区”`;
    if (!r.envOk) return '没能自动建好环境，请在画面里接着弄（环境菜单 > 新建环境）';
    return null;
  }
}
