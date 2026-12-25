'use strict';
/**
 * 托管模式（说明见 docs/09-approvals.md 第 12 节）：手机上把一个会话设成托管，它和它派生的各级子会话里
 * 等着用户的提问、启动子会话的请求，过 AUTO_MS 没人处理就由被控端替用户处理。
 *   - 提问：标了"（推荐）"的选第一个推荐项；没标的不替用户选，告诉 Claude 用户没回应、让它自己判断；
 *   - 启动子会话（start_session）：允许；
 *   - 其它（跑命令、控制电脑、计划审批）：不管，一直等用户。
 * 这里只有判断和开关的存取。到点作答在 approvals/index.js，走的是和手机作答一样的路，电脑上、手机上先答了的算数。
 */
const fs = require('fs');
const path = require('path');

/** 多久没人处理就自动处理 */
const AUTO_MS = 10 * 60 * 1000;
/** 桌面端还没给这个会话建记录（或者不是桌面端开的）时，隔这么久再查一次：查一次要看几百个文件 */
const LOOKUP_RETRY_MS = 10 * 1000;
const ASK_TOOL = 'AskUserQuestion';
const START_TOOL = 'mcp__ccd_session__start_session';
/** 选项上的推荐标记：（推荐）、(Recommended) 等。要带括号，"不推荐""按推荐只改客户端"这种不算 */
const RECOMMENDED = /[（(\[【]\s*(?:推荐|recommended)\s*[)）\]】]/i;
const LOCAL_ID = /^local_[A-Za-z0-9-]+$/;

/** 跟在选中的选项后面，一起当答案交给 Claude，不然它分不出是不是用户亲自选的 */
const PICKED_NOTE =
  '（RemoteClaude 托管模式自动选的：用户 10 分钟没有回答，按用户事先打开的托管设置选了推荐项，用户本人没有看过这个问题）';
const JUDGE_ANSWER =
  '（RemoteClaude 托管模式自动答复，用户本人没有回答）用户 10 分钟没有回应，这个问题也没有标推荐项。' +
  '能自己判断的，按你的判断接着做；只有用户知道的、要用户亲手做的，先跳过，在结尾写明。';

/** 第一个标了推荐的选项，没有返回空串 */
function recommendedOf(question) {
  const hit = question.options.find((o) => RECOMMENDED.test(o.label));
  return hit ? hit.label : '';
}

/**
 * 这条审批到点以后怎么答：{ answer, text }，不归托管管的返回 null。
 * item 是 approvals/index.js 的 toItem 整理过的；text 是给手机看的一句话（到点会怎么处理）。
 */
function decide(item) {
  if (item.agent) return null; // 子代理的审批 5 分钟就收回了，轮不到
  if (item.kind === 'permission') {
    return item.tool === START_TOOL ? { answer: { choice: 'allow' }, text: '自动允许' } : null;
  }
  if (item.tool !== ASK_TOOL || !item.questions.length) return null;
  const picks = item.questions.map((q) => ({ q, label: recommendedOf(q) }));
  const asValue = (q, text) => (q.multiSelect ? [text] : text);
  const answers = Object.fromEntries(picks.map(({ q, label }) => [q.question, asValue(q, label ? label + PICKED_NOTE : JUDGE_ANSWER)]));
  const picked = picks.filter((p) => p.label);
  let text = '自动选推荐项，没标推荐的让 Claude 自己判断';
  if (!picked.length) text = '让 Claude 自己判断';
  else if (picks.length === 1) text = `自动选「${picked[0].label}」`;
  else if (picked.length === picks.length) text = '每个问题都自动选推荐项';
  return { answer: { choice: 'allow', answers }, text };
}

/** 读记下的开关：会话编号 -> 打开的时间。没有、读不出来都当没有托管的会话 */
function readFile(file, log) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log(`读托管的会话失败，当作没有: ${err.message}`);
    return new Map();
  }
  try {
    const entries = Object.entries(JSON.parse(text).sessions);
    return new Map(entries.filter(([id, at]) => LOCAL_ID.test(id) && Number.isFinite(at) && at > 0));
  } catch {
    log(`托管的会话记录内容不对，当作没有: ${file}`);
    return new Map();
  }
}

function writeFile(file, sessions) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify({ sessions: Object.fromEntries(sessions) }) + '\n');
  fs.renameSync(file + '.tmp', file);
}

/**
 * 托管的开关。lineage 都是"这个会话、它的父会话、再往上……"的桌面端会话编号（catalog.js 的 lineageOf）。
 * @param {object} opts
 * @param {string} opts.file 开关记在哪
 * @param {(msg: string) => void} opts.log
 * @param {(cliSessionId: string) => string[]} opts.lineageForCli Claude Code 的会话编号 -> lineage，桌面端没有这个会话时是空的
 * @param {(localId: string) => string[]} opts.lineageOf 桌面端的会话编号 -> lineage，同上
 * @param {() => number} [opts.now]
 */
function createManaged({ file, log, lineageForCli, lineageOf, now = Date.now }) {
  let sessions = readFile(file, log);
  /** Claude Code 的会话编号 -> { lineage, at }。父子关系建了会话就定了，查到一次就不用再查 */
  const known = new Map();

  function cachedLineage(cli) {
    const hit = known.get(cli);
    if (hit && (hit.lineage.length || now() - hit.at < LOOKUP_RETRY_MS)) return hit.lineage;
    const lineage = lineageForCli(cli);
    known.set(cli, { lineage, at: now() });
    return lineage;
  }

  /** 从什么时候开始托管的（自己、哪一级父会话开的都算，取最早的），没托管返回 0 */
  function since(lineage) {
    const at = lineage.filter((id) => sessions.has(id)).map((id) => sessions.get(id));
    return at.length ? Math.min(...at) : 0;
  }

  /** 托管是谁开的：最上面那一级开过的（父会话，或者自己）；没托管返回空串 */
  const ownerOf = (lineage) => lineage.findLast((id) => sessions.has(id)) || '';

  return {
    sinceForCli(cli) {
      return sessions.size && cli ? since(cachedLineage(cli)) : 0;
    },
    ownerOf,
    /**
     * 打开：记下这个会话。关掉：把开托管的那个会话（ownerOf）和它下面单独开过的都关掉，
     * 不然它自己、或者它的子会话还是托管的，和确认框里写的不一样。
     * @returns {boolean} 记没记下来（写文件失败时开关不变）
     */
    set(lineage, on) {
      let next = new Map(sessions);
      if (!on) {
        const owner = ownerOf(lineage);
        next = new Map([...sessions].filter(([id]) => id !== owner && !lineageOf(id).includes(owner)));
      } else if (!since(lineage)) next.set(lineage[0], now());
      try {
        writeFile(file, next);
      } catch (err) {
        log(`记托管的会话失败: ${err.message}`);
        return false;
      }
      sessions = next;
      return true;
    },
  };
}

module.exports = { createManaged, decide, AUTO_MS, START_TOOL, PICKED_NOTE, JUDGE_ANSWER };
