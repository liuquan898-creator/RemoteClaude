import type { Approval, ApprovalOption } from '../protocol/Protocol';

export function isCodexCard(item: Approval): boolean {
  return item.kind === 'ask' && item.provider === 'codex' && item.codexCard === true;
}

/** 旧版被控端依靠工具名区分仅提醒和可直接回答的提问。 */
export function isCodexNotice(item: Approval): boolean {
  return item.kind === 'ask' && item.provider === 'codex' && !item.codexCard &&
    (item.codexNotice ?? (item.tool === '会话提醒'));
}

export const CODEX_ANSWER_LIMIT = 2000;

/** 旧版被控端只支持点击原选项。 */
export function allowsCodexFreeText(item: Approval): boolean {
  if (!isCodexCard(item) || item.codexFreeText !== true || !item.complete || item.questions.length !== 1) return false;
  const q = item.questions[0];
  const labels = q.options.map((o: ApprovalOption) => o.label);
  return !q.multiSelect && !!q.question.trim() && q.question !== '__proto__' && labels.length >= 2 &&
    labels.every((s: string) => s.trim().length > 0) && new Set<string>(labels).size === labels.length;
}

/** 不预选，原选项与自填文字只能取其一。 */
export function codexCardAnswers(item: Approval, picked: string[][], custom: string[] = []): Record<string, string | string[]> | null {
  if (!isCodexCard(item) || !item.complete || item.questions.length === 0) return null;
  const answers: Record<string, string | string[]> = {};
  for (let i = 0; i < item.questions.length; i++) {
    const q = item.questions[i];
    const selected = picked[i] ?? [];
    const labels = q.options.map((o: ApprovalOption) => o.label);
    if (!q.question.trim() || q.question === '__proto__' || Object.keys(answers).includes(q.question)) return null;
    if (labels.some((s: string) => !s.trim()) || new Set<string>(labels).size !== labels.length) return null;
    const text = (custom[i] ?? '').trim();
    if (text.length > 0) {
      if (!allowsCodexFreeText(item) || selected.length > 0 || text.length > CODEX_ANSWER_LIMIT) return null;
      answers[q.question] = text;
      continue;
    }
    if (!selected.length || (!q.multiSelect && selected.length !== 1)) return null;
    const chosen = labels.filter((s: string) => selected.includes(s));
    if (chosen.length !== selected.length) return null;
    answers[q.question] = q.multiSelect ? chosen : chosen[0];
  }
  return answers;
}
