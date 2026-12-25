'use strict';
/**
 * "建议的任务"卡片（说明见 docs/09-approvals.md 第 4.1 节）。
 *
 * Claude 自己提议新开一个会话时（start_session，initiation 是 own_initiative），"允许"这次调用只是让 Claude 在会话里
 * 放一张"建议的任务"卡片，要在电脑上再点卡片的"开始会话"才真的启动。卡片是桌面端自己画的，手机上收不到，
 * 2026-12-22 有一次手机上 07:01 点了允许，14:46 到电脑上点了卡片才启动。
 *
 * 这里在卡片出来以后（桌面端日志里的 "side session proposed"，dialogwatch.js 读到了告诉这里）：
 *   - 这次调用是手机上允许的：替用户按卡片上的"开始会话"；
 *   - 其它的（电脑上允许的、跳过审批的）：过几秒还没人点，就提醒手机，选了哪个按钮替用户按哪个。
 * 有没有启动、卡片还在不在，看桌面端的会话记录（catalog.js 的 readProposal），不看按钮按没按下去。
 * 界面上只能靠标题认是哪张卡片，所以同一个会话里有同名的卡片还挂着时一律不按，请用户到电脑上点：不能按到没同意过的那张。
 */

/** 卡片出现这么久还没人点就提醒手机 */
const GRACE_MS = 5000;
/** 手机上允许以后，这么久以内出来的卡片才算是它的（实测同一秒就出来） */
const ALLOW_MS = 10000;
/** 会话记录里这么久还没有这张卡片，就不盯了（记录比日志晚写一会儿） */
const MISSING_MS = 10000;
/** 按了以后这么久记录里还没变化就再按一次（第一次可能只是把焦点移到按钮上，同 dialogwatch.js） */
const RETRY_MS = 4000;
const PRESS_TRIES = 2;
/** 最后一次按下去以后，等这么久还没有启动就算没按成（要建工作树的，启动得等一会儿） */
const CONFIRM_MS = 60000;
/** 去按按钮（可能要先把会话窗口开出来）最多等这么久 */
const PRESS_TIMEOUT_MS = 90000;
const MAX_TLDR = 800;

/** 选项和卡片上的按钮同名 */
const START_LABEL = '开始会话';
const HERE_LABEL = '在此处操作';
const DISMISS_LABEL = '忽略';
const LATER_LABEL = '先放着';
const CHOICES = { [START_LABEL]: 'start', [HERE_LABEL]: 'here', [DISMISS_LABEL]: 'dismiss' };

const START_TOOL = 'mcp__ccd_session__start_session';
const paramOf = (req, key) => (Array.isArray(req.params) ? req.params : []).find((p) => p && p.key === key)?.value || '';

/** 这条审批允许以后只会出一张卡片（Claude 自己提议的），要接着替用户按"开始会话" */
function startsOnAllow(req) {
  return req.tool === START_TOOL && paramOf(req, 'initiation') === 'own_initiative';
}

const TWINS = '会话里有几张同名的卡片，分不清是哪一张';

/** 没按成的原因，说给手机上的人听 */
function pressFailure(r) {
  const code = r && r.code;
  if (code === 'locked') return '电脑锁着屏，没法把这个会话的窗口开出来';
  if (code === 'busy') return '被控端正在打开别的会话';
  if (code === 'ui-missing' && r.step === 'card') return '没在这个会话的窗口里找到这张卡片';
  if (code === 'ui-missing' && r.step === 'card-twins') return TWINS;
  if (code === 'ui-missing') return '卡片上没有这个按钮，或者按不了';
  if (code === 'not-found' || code === 'no-title' || code === 'no-main' || code === 'no-window' || code === 'stuck') return '没能把这个会话的窗口开出来';
  return '界面自动化没有正常返回';
}

/**
 * @param {object} deps
 * @param {(msg: string) => void} deps.log
 * @param {(session: string, id: string) => { state: string, title: string, tldr: string, cli: string, sessionTitle: string, same: number } | null} deps.read
 *        会话记录里的这张卡片：state 是 open（还挂着）、missing（没有）、started、dismissed、expired，same 是还挂着的同名卡片有几张（含它自己）；会话记录读不到是 null
 * @param {(req: { session: string, choice: 'start' | 'here' | 'dismiss', title: string }) => Promise<{ ok: boolean, code?: string, step?: string }>} deps.press
 * @param {(key: string, n: object) => void} deps.notify
 * @param {(key: string) => void} deps.clearNotice
 * @param {() => number} [deps.now]
 */
function createSideCards({ log, read, press, notify, clearNotice, now = Date.now }) {
  /** 卡片编号 -> 还没了结的卡片 */
  const cards = new Map();
  /** 手机上刚允许的提案：{ cli, title, at } */
  let allows = [];

  /** 这张卡片是不是手机上刚允许的那次提议：同一个会话、同一个标题，而且是允许以后才出来的 */
  function takeAllow(c, info) {
    const hit = allows.find((a) => a.cli === info.cli && a.title.trim() === info.title.trim() && c.at >= a.at);
    if (hit) allows = allows.filter((a) => a !== hit);
    return !!hit;
  }

  function finish(c, why) {
    cards.delete(c.id);
    if (c.key) clearNotice(c.key);
    log(`「${c.parent}」建议的任务「${c.title}」：${why}`);
  }

  function raise(c, info) {
    c.key = 'card:' + c.id;
    const twins = c.same > 1;
    const tldr = info.tldr.length > MAX_TLDR ? info.tldr.slice(0, MAX_TLDR) + '…' : info.tldr;
    notify(c.key, {
      title: c.parent,
      tool: 'Claude 建议新开一个会话',
      header: '建议的任务',
      text: `${c.note}Claude 建议新开一个会话去做「${c.title}」：\n${tldr}${twins ? `\n\n这个会话里有 ${c.same} 张同名的卡片，被控端分不清该按哪一张，要到电脑上点。` : ''}`,
      options: twins ? undefined : [
        { label: START_LABEL, description: '新开一个会话去做' },
        { label: HERE_LABEL, description: `不新开会话，就在「${c.parent}」里做` },
        { label: DISMISS_LABEL, description: '不做，去掉这张卡片' },
        { label: LATER_LABEL, description: '只收起这条提醒，卡片还留在电脑上的会话里' },
      ],
      // 会话是托管的（docs/09 第 12 节）：没人答就替用户启动。替用户按过、没按成的不再自动按，等用户来看；
      // 被控端启动前就有的也不自动按：用户可能已经选过"先放着"，那个只记在内存里
      auto: twins || c.note || c.backlog ? undefined : { sessionId: info.cli, label: START_LABEL },
      onAnswer: (label) => {
        c.key = '';
        if (Object.hasOwn(CHOICES, label)) startPress(c, label);
        else c.dismissed = true;
      },
    });
    log(`提醒手机：「${c.parent}」建议的任务「${c.title}」`);
  }

  function startPress(c, label) {
    c.note = '';
    c.pressing = { label, choice: CHOICES[label], at: now(), pressedAt: 0, tries: 0 };
    if (c.same > 1) pressFailed(c, TWINS);
    else pressOnce(c, c.pressing);
  }

  function pressOnce(c, job) {
    job.tries++;
    job.at = now();
    job.pressedAt = 0;
    Promise.resolve()
      .then(() => press({ session: c.session, choice: job.choice, title: c.title }))
      .then((r) => {
        if (c.pressing !== job) return;
        // 第二次没按成：多半是第一次已经按成了、正在启动（按钮没了、灰了），接着等记录里的结果
        if ((r && r.ok) || job.tries > 1) job.pressedAt = now();
        else pressFailed(c, pressFailure(r));
      })
      .catch((err) => {
        log('按卡片出错: ' + (err && err.stack ? err.stack : err));
        if (c.pressing === job) pressFailed(c, '被控端出错');
      });
  }

  /** 没按成：下一轮就再提醒一次，开头说明原因 */
  function pressFailed(c, why) {
    c.note = `刚才替你按"${c.pressing.label}"没按成：${why}。\n\n`;
    log(`没按成「${c.parent}」建议的任务「${c.title}」的"${c.pressing.label}"：${why}`);
    c.pressing = null;
    c.raiseAt = now();
  }

  function checkPress(c, t) {
    const job = c.pressing;
    if (!job.pressedAt) {
      if (t - job.at > PRESS_TIMEOUT_MS) pressFailed(c, '等了很久也没按成');
    } else if (job.tries < PRESS_TRIES && c.same === 1 && t - job.pressedAt >= RETRY_MS) pressOnce(c, job);
    else if (t - job.pressedAt > CONFIRM_MS) pressFailed(c, '按了按钮，但 Claude 那边没有反应');
  }

  function check(c, t) {
    const info = read(c.session, c.id);
    if (!info || info.state === 'missing') {
      if (t - c.seenAt > MISSING_MS) finish(c, '会话记录里没有它，不盯了');
      return;
    }
    c.seenAt = t;
    c.same = info.same;
    c.title = info.title || c.title;
    c.parent = info.sessionTitle || 'Claude';
    if (info.state === 'started') return finish(c, c.pressing ? `替用户按了"${c.pressing.label}"，启动了` : '启动了');
    if (info.state !== 'open') return finish(c, `了结了（${info.state}）`);
    if (c.pressing) return checkPress(c, t);
    if (c.dismissed || c.key) return;
    if (takeAllow(c, info)) return startPress(c, START_LABEL);
    if (t >= c.raiseAt) raise(c, info);
  }

  return {
    /** 桌面端的日志里出了一张卡片；backlog 是被控端启动时往回读日志读到的 */
    proposed({ id, session, at, backlog = false }) {
      if (!cards.has(id)) cards.set(id, { id, session, at, backlog, raiseAt: at + GRACE_MS, seenAt: now(), same: 1, title: '', parent: 'Claude', key: '', note: '', dismissed: false, pressing: null });
    },
    /** 手机上允许了一次提议（startsOnAllow 为真的那种审批） */
    allowed({ cli, title }) {
      allows = [...allows, { cli, title, at: now() }];
    },
    tick() {
      const t = now();
      allows = allows.filter((a) => t - a.at <= ALLOW_MS);
      for (const c of [...cards.values()]) check(c, t);
    },
    /** 测试、排查用：还没了结的卡片 */
    get open() {
      return [...cards.values()].map((c) => ({ id: c.id, session: c.session, title: c.title, noticed: !!c.key, pressing: !!c.pressing }));
    },
  };
}

module.exports = {
  createSideCards, startsOnAllow, paramOf, GRACE_MS, ALLOW_MS, MISSING_MS, RETRY_MS, CONFIRM_MS,
  START_LABEL, HERE_LABEL, DISMISS_LABEL, LATER_LABEL,
};
