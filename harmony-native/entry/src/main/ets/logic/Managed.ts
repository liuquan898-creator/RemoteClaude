import type { AutoAnswer, SessionEntry } from '../protocol/Protocol';

/** 确认框里写什么；on 是确认以后要开还是要关 */
export interface ManagedPrompt {
  title: string;
  text: string;
  ok: string;
  on: boolean;
}

/**
 * 托管模式（docs/09 第 12 节）在手机上的文字：开关的确认框、回执的提示、审批卡片上到点怎么处理。
 * 和网页（web/sessions.js 的 managedPrompt、web/approvals.js 的 autoText）一样。
 */
export class Managed {
  /** 等电脑回执多久 */
  static readonly TIMEOUT_MS = 10000;

  /** 会话现在没托管就问要不要开，托管着就问要不要关。跟着父会话托管的，关的时候连父会话一起关 */
  static prompt(e: SessionEntry): ManagedPrompt {
    const name = `「${e.title.length > 0 ? e.title : '未命名会话'}」`;
    if (e.managed.length === 0) {
      return {
        title: `让${name}进入托管？`,
        text: '它和它的子会话里，等你回答的提问过 10 分钟没人答，就自动选推荐的第一项；没标推荐的，让 Claude 自己判断。' +
          '启动子会话的请求过 10 分钟没人处理，就自动允许。跑命令、控制电脑、批准计划仍然等你。一直开着，直到你关掉。',
        ok: '开始托管',
        on: true,
      };
    }
    const parent = e.managedBy.length > 0 ? `「${e.managedBy}」` : '它的父会话';
    return {
      title: `关掉${name}的托管？`,
      text: e.managed === 'parent' ?
        `它是跟着${parent}托管的，会把${parent}和它的其它子会话一起关掉。关掉以后，提问会一直等你回答。` :
        '它的子会话也一起关掉。关掉以后，提问会一直等你回答。',
      ok: '关掉托管',
      on: false,
    };
  }

  /** 回执的提示；code 是 null 表示没等到回执 */
  static resultText(on: boolean, ok: boolean, code: string | null): string {
    if (ok) return on ? '已开始托管' : '已关掉托管';
    switch (code) {
      case null:
        return '电脑没有回应，刷新一下看看改成了没有';
      case 'bad-op':
        return '电脑上的被控端版本太旧，升级以后才能用托管';
      case 'not-found':
        return '电脑上找不到这个会话了，刷新一下';
      default:
        return `没能改托管（${code}）`;
    }
  }

  /** 审批卡片上的一行：到几点没人处理会怎样；不会自动处理的返回空串 */
  static autoText(auto: AutoAnswer | null): string {
    if (auto === null) return '';
    const t = new Date(auto.at);
    const two = (n: number): string => n.toString().padStart(2, '0');
    return `托管中：到 ${two(t.getHours())}:${two(t.getMinutes())} 没人处理就${auto.text}`;
  }
}
