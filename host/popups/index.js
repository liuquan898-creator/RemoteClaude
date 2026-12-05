'use strict';
/**
 * 电脑上别的程序弹的确认框，提醒到手机，能按的在手机上直接选（被控端 0.9.41 起，说明见 docs/09-approvals.md 第 11 节）。
 *
 * 防火墙的"是否允许访问网络"、"是否运行此文件"、报错的消息框、安装程序的询问……这些框弹出来没人点，电脑上的任务就一直卡着；
 * 手机在看单个会话窗口时根本看不到它（系统的确认框还会让别的窗口都切不到前台，手机上只看到"无法切到前台"）。
 * 这里每秒找一遍这类窗口（popups/win.js），出现几秒还在、电脑前又没人在操作，就给手机发一条提醒（走审批那条路，
 * 手机上有通知），写明是哪个程序、框上写了什么。框上的按钮就是提醒的选项，选了由被控端去按：
 *   - 经典按钮（消息框、任务对话框）：给它的上一层发"被点了"的消息（win.js 的 pressButton）
 *   - 系统确认框里的按钮：用界面自动化按（popups/popup-ui.ps1）
 * 两种都不移动鼠标、不发键盘，也不用把弹窗切到前台。
 *
 * 安全上的规矩（都在被控端主进程里做，手机发来的只有"选了哪个选项"）：
 *   - 只按提醒里列出来的按钮；手机上自己填的字、不认识的选项一律当成"收起提醒"
 *   - 按之前把弹窗重新读一遍：窗口换了、上面的字或按钮和提醒里的不一样，都不按，按现在的内容重新提醒
 *   - 带输入框、密码框的只提醒，不代填、不代按
 *   - 以管理员身份运行的程序弹的框只提醒（系统也不让被控端按）
 *   - 被控端自己弹的框不管（"让手机操作管理员窗口？"这种要电脑前的人自己确认的，不能从手机上按掉）
 *   - 勾选项、"显示更多"这类不是答案的东西不碰
 *
 * 不提醒的：带列表、树、标签页的（文件对话框、属性页，那是干活的窗口不是在问问题）、带进度条的、按钮太多的、
 * 不挡着自己主窗口的（查找框、工具面板），以及电脑前有人正在操作时（见 main.js 给的 hold）。
 */
const crypto = require('crypto');

const TICK_MS = 1000;
/** 弹窗出现这么久还在才提醒（一闪而过的、电脑前的人随手点掉的不打扰手机） */
const GRACE_MS = 3000;
/** 弹窗上的内容这么久没再变，才去读（刚弹出来还在摆控件、翻页的时候不读） */
const SETTLE_MS = 1500;
/** 内容一直在变、等不到它停下来的弹窗（带倒计时的），出现这么久以后不等了，照样读、照样提醒 */
const UNSETTLED_MAX_MS = 8000;
/** 内容一直在变的窗口，最多这么久重新读一次 */
const RECHECK_MS = 10000;
const SNOOZE_MS = 5 * 60 * 1000;
/** 按下去以后等这么久，弹窗还在就重新读一遍：内容没变算没按成，变了按新内容提醒（安装程序翻到下一页） */
const PRESS_CONFIRM_MS = 3000;
/** 该用界面自动化读而没读成时，隔这么久再试，最多试这么多次，然后有什么报什么 */
const READ_RETRY_MS = 3000;
const READ_RETRIES = 2;
/**
 * 连着这么多次没找到才算弹窗没了。找窗口是顺着前后顺序一个个问的，问到一半顺序变了（别的窗口切到前台）会漏掉一个，
 * 漏一次就收回提醒、下次又重发，手机上会多响一遍
 */
const MISSING_TICKS = 2;
const MAX_TRACKED = 30;
/** 按钮比这还多的不是确认框 */
const MAX_BUTTONS = 6;
const MAX_LINES = 14;
const MAX_LINE = 300;
const MAX_BODY = 1200;
const MAX_LABEL = 60;
/** 系统弹窗挡着、手机又在点别的窗口时，收起过的提醒最多这么久再发一次 */
const POKE_EVERY_MS = 60000;

const OK_LABEL = '知道了';
const SNOOZE_LABEL = '过 5 分钟再提醒';
/** 能按的提醒里"先不按"的选项；弹窗自己有同名按钮时换下一个 */
const LATER_LABELS = ['先不处理', '收起这条提醒', '收起提醒（不按任何按钮）'];

// ---------------------------------------------------------------- 读经典控件

const BUTTON_GROUPBOX = 7;
/** 按钮类里的勾选框、单选框（BS_CHECKBOX、BS_AUTOCHECKBOX、BS_RADIOBUTTON、BS_3STATE、BS_AUTO3STATE、BS_AUTORADIOBUTTON） */
const BUTTON_TOGGLES = new Set([2, 3, 4, 5, 6, 9]);
/** 显示文字的静态控件（SS_LEFT、SS_CENTER、SS_RIGHT、SS_SIMPLE、SS_LEFTNOWORDWRAP）；图标、位图、边框那些不算 */
const STATIC_TEXTS = new Set([0, 1, 2, 0x0b, 0x0c]);
const SS_NOPREFIX = 0x80;
const ES_PASSWORD = 0x20;
const ES_READONLY = 0x800;
/** 有这些控件的是干活的窗口（文件对话框、属性页、设置），不是在问问题 */
const COMPLEX_CLASSES = new Set([
  'listbox', 'syslistview32', 'systreeview32', 'systabcontrol32', 'toolbarwindow32', 'rebarwindow32', 'comboboxex32',
  'shelldll_defview', 'duiviewwclassname', 'msctls_trackbar32', 'msctls_updown32', 'sysdatetimepick32', 'sysmonthcal32',
  'sysipaddress32', 'sysheader32', 'internet explorer_server', 'msctls_hotkey32', 'syspager',
]);

const str = (v) => (typeof v === 'string' ? v : '');

/** 控件上的字去掉快捷键的 & 记号（"是(&Y)" → "是(Y)"，"&&" → "&"），空白并成一个空格 */
function plainLabel(s) {
  return str(s).replace(/&(.)/g, '$1').replace(/\s+/g, ' ').trim();
}

/** 内容要用界面自动化读的控件：任务对话框的 DirectUI、系统确认框的 XAML */
function needsUiClass(cls) {
  return cls === 'directuihwnd' || cls.startsWith('windows.ui.') || cls.startsWith('microsoft.ui.');
}

function byPosition(a, b) {
  const ay = a.c.y + a.c.h / 2;
  const by = b.c.y + b.c.h / 2;
  if (Math.abs(ay - by) > Math.max(6, Math.min(a.c.h, b.c.h) / 2)) return ay - by;
  return a.c.x - b.c.x;
}

/**
 * 弹窗上显示着的经典控件：按位置排好的文字和按钮，勾选项，有几个输入框、有没有密码框、进度条、"干活的控件"，
 * 以及有没有要用界面自动化才读得出来的部分
 */
function scanClassic(cand) {
  const out = { texts: [], buttons: [], toggles: [], inputs: 0, password: false, progress: false, complex: false, needsUi: false };
  const items = [];
  for (const c of Array.isArray(cand.children) ? cand.children : []) {
    if (!c || !c.visible) continue;
    const cls = str(c.cls).toLowerCase();
    const style = c.style >>> 0;
    if (cls === 'button') {
      const type = style & 0x0f;
      if (type === BUTTON_GROUPBOX) continue;
      const label = plainLabel(c.text);
      if (!label) continue;
      if (BUTTON_TOGGLES.has(type)) out.toggles.push(label);
      else items.push({ kind: 'button', c, label });
    } else if (cls === 'static') {
      if (!STATIC_TEXTS.has(style & 0x1f)) continue;
      const text = style & SS_NOPREFIX ? str(c.text) : str(c.text).replace(/&(.)/g, '$1');
      if (text.trim()) items.push({ kind: 'text', c, text });
    } else if (cls === 'syslink') {
      const text = str(c.text).replace(/<[^>]*>/g, '');
      if (text.trim()) items.push({ kind: 'text', c, text });
    } else if (cls === 'edit' || cls.startsWith('richedit')) {
      if (cls === 'edit' && style & ES_PASSWORD) {
        out.password = true;
        out.inputs += 1;
      } else if (!(style & ES_READONLY)) out.inputs += 1;
    } else if (cls === 'combobox') out.inputs += 1;
    else if (cls === 'msctls_progress32') out.progress = true;
    else if (COMPLEX_CLASSES.has(cls)) out.complex = true;
    else if (needsUiClass(cls)) out.needsUi = true;
  }
  items.sort(byPosition);
  for (const it of items) {
    if (it.kind === 'text') out.texts.push(it.text);
    else out.buttons.push({ via: 'win32', name: it.label, raw: str(it.c.text), id: it.c.id | 0, hwnd: it.c.hwnd, index: -1, enabled: !!it.c.enabled });
  }
  return out;
}

// ---------------------------------------------------------------- 界面自动化读到的

/** popup-ui.ps1 的结果是另一个进程给的，逐项核对类型 */
function normUi(raw) {
  if (!raw || typeof raw !== 'object' || raw.ok !== true) return { ok: false, code: raw && typeof raw.code === 'string' ? raw.code : 'failed' };
  const list = (v) => (Array.isArray(v) ? v : []);
  return {
    ok: true,
    texts: list(raw.texts).filter((s) => typeof s === 'string'),
    buttons: list(raw.buttons)
      .filter((b) => b && typeof b === 'object' && typeof b.name === 'string')
      .map((b) => ({ name: b.name, id: str(b.id), enabled: b.enabled === true, invoke: b.invoke === true })),
    toggles: list(raw.toggles).filter((s) => typeof s === 'string'),
    inputs: Number.isInteger(raw.inputs) && raw.inputs > 0 ? raw.inputs : 0,
    password: raw.password === true,
    progress: raw.progress === true,
    complex: raw.complex === true,
    sig: str(raw.sig),
  };
}

/** 一段文字整理成几行：去掉控制字符，每行去头尾空白，空行不要 */
function cleanLines(text) {
  return str(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .split(/\r?\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((s) => (s.length > MAX_LINE ? s.slice(0, MAX_LINE) + '…' : s));
}

/**
 * 两路读到的合成一份：{ texts（每项是一行）, buttons, toggles, inputs, password, progress, complex, unread, uiSig, sig }
 * unread：该用界面自动化读的部分没读成。sig：整份内容的指纹，按之前重新读一遍要和它一样
 */
function merge(cand, classic, ui) {
  const info = {
    texts: [],
    buttons: [],
    toggles: [...classic.toggles],
    inputs: classic.inputs,
    password: classic.password,
    progress: classic.progress,
    complex: classic.complex,
    unread: false,
    uiSig: '',
    sig: '',
  };
  const texts = [];
  if (ui && ui.ok) {
    texts.push(...ui.texts);
    ui.buttons.forEach((b, i) => {
      const name = b.name.replace(/\s+/g, ' ').trim();
      if (name) info.buttons.push({ via: 'ui', name, raw: b.name, id: b.id, hwnd: 0, index: i, enabled: b.enabled && b.invoke });
    });
    info.toggles.push(...ui.toggles.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean));
    info.inputs += ui.inputs;
    info.password = info.password || ui.password;
    info.progress = info.progress || ui.progress;
    info.complex = info.complex || ui.complex;
    info.uiSig = ui.sig;
  } else if (ui) info.unread = true;
  texts.push(...classic.texts);
  info.buttons.push(...classic.buttons);
  const seen = new Set([str(cand.title).trim()]);
  for (const t of texts) {
    for (const line of cleanLines(t)) {
      if (seen.has(line)) continue;
      seen.add(line);
      info.texts.push(line);
    }
  }
  info.sig = crypto
    .createHash('sha256')
    .update(JSON.stringify([str(cand.title), info.texts, info.buttons.map((b) => [b.via, b.name, b.id, b.hwnd, b.index, b.enabled]), info.toggles, info.inputs, info.password, info.uiSig]))
    .digest('hex');
  return info;
}

// ---------------------------------------------------------------- 判断

/** 这个窗口要不要看：自己又弹了框正等着的不看；不挡着主窗口的标准对话框不看（查找框、工具面板，不是在等回答） */
function prefilter(cand) {
  if (!cand || !cand.enabled) return false;
  if (cand.cls === '#32770' && cand.owner && cand.ownerEnabled) return false;
  return true;
}

const isSystem = (cand) => cand.cls !== '#32770';

/**
 * 提醒不提醒、能不能在手机上按：
 *   { mode: 'skip', why }            不提醒
 *   { mode: 'notice', why }          只提醒（why: 'elevated' | 'input' | 'no-button'）
 *   { mode: 'ask', buttons }         提醒，buttons 是能在手机上选的按钮
 */
function judge(cand, info) {
  // 有密码框的一定是在等人：哪怕带着别的控件（老式的凭据框里用户名是个下拉列表）也提醒，只提醒
  if (info.password) return { mode: 'notice', why: cand.elevated ? 'elevated' : 'input' };
  if (info.complex) return { mode: 'skip', why: '带列表、标签页这类控件，不是在问问题' };
  if (info.progress) return { mode: 'skip', why: '是进度窗口' };
  if (info.buttons.length > MAX_BUTTONS) return { mode: 'skip', why: '按钮太多，不像确认框' };
  if (!isSystem(cand) && !info.buttons.length && !info.inputs) return { mode: 'skip', why: '上面没有按钮' };
  if (cand.elevated) return { mode: 'notice', why: 'elevated' };
  if (info.inputs || info.password) return { mode: 'notice', why: 'input' };
  const count = new Map();
  for (const b of info.buttons) count.set(b.name, (count.get(b.name) || 0) + 1);
  // 同名的按钮分不清是哪个，不给选
  const buttons = info.buttons.filter((b) => b.enabled && b.name.length <= MAX_LABEL && count.get(b.name) === 1);
  if (!buttons.length) return { mode: 'notice', why: 'no-button' };
  return { mode: 'ask', buttons };
}

/** 按钮这一组变没变（名字、编号）：变了就是换了一个问题 */
const buttonsKey = (info) => JSON.stringify(info.buttons.map((b) => [b.via, b.name, b.id]));

const identOf = (cand) => `${cand.cls}|${cand.pid}|${cand.title}`;

/** 弹窗上经典控件的样子，变了就要重新读（界面自动化那部分的变化这里看不出来，按之前会重新读） */
function fingerprint(cand) {
  const parts = [str(cand.title), cand.elevated ? 1 : 0];
  for (const c of Array.isArray(cand.children) ? cand.children : []) {
    if (c && c.visible) parts.push(`${c.cls}|${c.text}|${c.enabled ? 1 : 0}`);
  }
  return parts.join('\n');
}

const nameOf = (cand) => `「${cand.title || '没有标题'}」（${cand.exe || '读不到是哪个程序'}）`;

/** 提醒的正文和选项 */
function cardOf(e, t) {
  const c = e.cand;
  const info = e.info;
  const waited = Math.max(1, Math.round((t - e.firstAt) / 1000));
  const lines = [];
  let size = 0;
  for (const line of info.texts) {
    if (lines.length >= MAX_LINES || size + line.length > MAX_BODY) {
      lines.push('……');
      break;
    }
    lines.push(line);
    size += line.length;
  }
  const parts = [];
  if (e.note) parts.push(e.note);
  parts.push(`电脑上 ${c.exe || '有个程序'} 弹了一个窗口「${c.title || '没有标题'}」，已经等了 ${waited} 秒${lines.length ? '：' : '。'}`);
  if (lines.length) parts.push(lines.join('\n'));
  else if (info.unread || c.elevated) parts.push('（上面写的字没读出来）');
  const tail = [];
  if (isSystem(c)) tail.push('这种系统弹窗出现时整个屏幕变暗，电脑上别的窗口都操作不了，要先处理它。');
  const names = info.buttons.map((b) => `"${b.name}"`).join('、');
  let options;
  if (e.mode === 'ask') {
    tail.push('选一个，被控端替你按电脑上的按钮。');
    if (info.toggles.length) tail.push(`弹窗上的勾选项（${info.toggles.slice(0, 3).join('、')}）保持原样不动。`);
    const taken = new Set(e.choices.map((b) => b.name));
    e.later = LATER_LABELS.find((s) => !taken.has(s)) || LATER_LABELS[LATER_LABELS.length - 1];
    options = [
      ...e.choices.map((b) => ({ label: b.name, description: `替你按电脑上的"${b.name}"` })),
      { label: e.later, description: '收起这条提醒，不按任何按钮。电脑上的弹窗还在' },
    ];
  } else {
    const where = '要在 App 里看电脑桌面去处理。';
    if (e.why === 'elevated') tail.push(`它是以管理员身份运行的程序弹的，被控端替你按不了，${where}`);
    else if (e.why === 'input') tail.push(`这个弹窗要输入内容${info.password ? '（有密码框）' : ''}，被控端不代填，${where}`);
    else tail.push(`被控端没认出能按的按钮，${where}`);
    if (names) tail.push(`上面的按钮：${names}。`);
    options = [
      { label: OK_LABEL, description: '收起这条提醒。电脑上的弹窗还在，要到电脑桌面里去处理' },
      { label: SNOOZE_LABEL, description: '到时候弹窗还在，就再提醒一次' },
    ];
  }
  parts.push(tail.join(''));
  return {
    title: c.title || c.exe || '弹窗',
    tool: '电脑上有弹窗在等你',
    header: e.mode === 'ask' ? '弹窗' : '要到电脑桌面里处理',
    text: parts.join('\n\n'),
    options,
  };
}

// ---------------------------------------------------------------- 主体

/**
 * @param {object} deps
 * @param {object} deps.native popupWindows()、pressButton(dialog, button, { text, id })（popups/win.js）
 * @param {(cand: object) => Promise<object>} deps.readUi 用界面自动化读（popups/ui.js），结果是 popup-ui.ps1 的 JSON
 * @param {(cand: object, button: { index: number, id: string, name: string, sig: string }) => Promise<object>} deps.pressUi
 * @param {(key: string, n: object) => void} deps.notify
 * @param {(key: string) => void} deps.clearNotice
 * @param {(msg: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {() => boolean} [deps.hold] 电脑前有人正在操作（或者手机正在电脑桌面上操作）：先不提醒，等没人动了再说
 */
function createPopupWatch({ native, readUi, pressUi, notify, clearNotice, log = () => {}, now = Date.now, hold = () => false }) {
  /** hwnd -> 盯着的弹窗 */
  const entries = new Map();
  let enabled = true;
  /** 正在跑的"读"（界面自动化要起一个进程，一次只跑一个；"按"不受这个限制） */
  let reading = 0;
  let lastPoke = 0;
  let enumFailed = false;

  function forget(e, why) {
    entries.delete(e.hwnd);
    if (e.phase === 'pressed') log(`按了"${e.pressedLabel}"以后，${nameOf(e.cand)}的弹窗关了`);
    if (e.key) {
      clearNotice(e.key);
      e.key = '';
      log(`收回${nameOf(e.cand)}的提醒：${why}`);
    }
  }

  async function describe(cand) {
    const classic = scanClassic(cand);
    let ui = null;
    if (!cand.elevated && (isSystem(cand) || classic.needsUi)) {
      try {
        ui = normUi(await readUi(cand));
      } catch (err) {
        ui = { ok: false, code: 'failed' };
        log('界面自动化读弹窗出错: ' + err.message);
      }
    }
    return merge(cand, classic, ui);
  }

  function raise(e) {
    const t = now();
    e.key = 'popup:' + e.hwnd;
    const card = cardOf(e, t);
    notify(e.key, { ...card, onAnswer: (label) => answered(e, label) });
    e.phase = 'card';
    e.raisedAt = t;
    e.urgent = false;
    const what = e.info.texts.slice(0, 2).join(' / ').slice(0, 120);
    const how = e.mode === 'ask' ? `按钮：${e.choices.map((b) => b.name).join('、')}` : `只提醒（${e.why}）`;
    log(`提醒手机：${nameOf(e.cand)}${what ? ' ' + what : ''}；${how}`);
    e.note = '';
  }

  /** 读到的内容定下来：不是确认框就收起（或者不提醒），是就发提醒 */
  function adopt(e, info, verdict) {
    e.info = info;
    e.mode = verdict.mode;
    e.why = verdict.why || '';
    e.choices = verdict.buttons || [];
    e.snoozeUntil = 0;
    if (verdict.mode === 'skip') {
      if (e.key) {
        clearNotice(e.key);
        e.key = '';
        log(`收回${nameOf(e.cand)}的提醒：${verdict.why}`);
      } else if (!e.skipLogged) {
        e.skipLogged = true;
        log(`${nameOf(e.cand)}不提醒：${verdict.why}`);
      }
      e.phase = 'quiet';
      e.note = '';
      return;
    }
    raise(e);
  }

  /**
   * 读一遍，再看怎么办。kind:
   *   'first'  第一次读（或者收起以后到点再提醒）：是确认框就提醒
   *   'press'  按过以后弹窗还在：内容没变算没按成，变了按新内容提醒
   *   'change' 提醒过（或者判过不提醒）以后经典控件变了：换了一组按钮、从"不是确认框"变成是，才重新提醒；只是字变了不动
   */
  async function examine(e, kind) {
    if (reading > 0) return;
    reading += 1;
    e.task = true;
    const startedAt = now();
    let info = null;
    try {
      info = await describe(e.cand);
    } catch (err) {
      log('读弹窗出错: ' + err.message);
    } finally {
      reading -= 1;
      e.task = false;
    }
    if (entries.get(e.hwnd) !== e || !enabled) return;
    const t = now();
    e.checkedAt = t;
    // 读的这一会儿又变了的，下次再读
    if (e.fpAt <= startedAt) e.dirty = false;
    if (!info) {
      e.nextAt = t + READ_RETRY_MS;
      return;
    }
    if (info.unread && e.tries < READ_RETRIES) {
      e.tries += 1;
      e.nextAt = t + READ_RETRY_MS;
      return;
    }
    const verdict = judge(e.cand, info);
    if (kind === 'press') {
      if (e.info && info.sig === e.info.sig) e.note = `刚才选了"${e.pressedLabel}"，电脑上的弹窗没有反应，可能没按成。`;
      else e.firstAt = t; // 换了内容（安装程序翻到下一页）：算一个新的问题
      adopt(e, info, verdict);
    } else if (kind === 'change') {
      const was = e.mode;
      const changedButtons = !e.info || buttonsKey(info) !== buttonsKey(e.info);
      if (verdict.mode === 'skip') {
        if (was !== 'skip') adopt(e, info, verdict);
      } else if (was === 'skip' || changedButtons) {
        e.firstAt = t;
        adopt(e, info, verdict);
      }
    } else adopt(e, info, verdict);
  }

  function answered(e, label) {
    e.key = ''; // 手机一答，审批那边就把这条提醒收起了
    if (entries.get(e.hwnd) !== e || !enabled) return;
    const b = e.mode === 'ask' ? e.choices.find((x) => x.name === label) : null;
    if (b && label !== e.later) {
      press(e, b);
      return;
    }
    e.phase = 'quiet';
    e.note = '';
    if (label === SNOOZE_LABEL) {
      e.snoozeUntil = now() + SNOOZE_MS;
      log(`${nameOf(e.cand)}的提醒：过 5 分钟再说`);
    } else log(`手机上收起了${nameOf(e.cand)}的提醒，没有按任何按钮`);
  }

  /** 手机上选了一个按钮：重新找到这个弹窗、重新读一遍，和提醒里的一样才按 */
  async function press(e, b) {
    log(`手机上选了"${b.name}"：去按${nameOf(e.cand)}的弹窗`);
    e.phase = 'pressing';
    e.task = true;
    let outcome = 'failed';
    let fresh = null;
    try {
      // 漏找一次不算（见 MISSING_TICKS），再找一遍
      const cand = native.popupWindows().find((c) => c.hwnd === e.hwnd) || native.popupWindows().find((c) => c.hwnd === e.hwnd);
      if (!cand || identOf(cand) !== e.ident || !prefilter(cand)) outcome = 'gone';
      else {
        e.cand = cand;
        fresh = await describe(cand);
        const cur = fresh.sig === e.info.sig ? fresh.buttons.find((x) => x.via === b.via && x.name === b.name && x.id === b.id && x.hwnd === b.hwnd && x.index === b.index && x.enabled) : null;
        if (!cur) outcome = 'changed';
        else if (cur.via === 'win32') outcome = native.pressButton(cand.hwnd, cur.hwnd, { text: cur.raw, id: cur.id });
        else {
          const r = await pressUi(cand, { index: cur.index, id: cur.id, name: cur.raw, sig: fresh.uiSig });
          outcome = r && r.ok === true ? 'ok' : (r && typeof r.code === 'string' && r.code) || 'failed';
        }
      }
    } catch (err) {
      outcome = 'failed';
      log('按弹窗出错: ' + err.message);
    } finally {
      e.task = false;
    }
    if (entries.get(e.hwnd) !== e || !enabled) {
      // 这一会儿弹窗已经没了（按下去就关了，或者电脑上有人点了）
      log(`按"${b.name}"：${outcome === 'ok' ? '按了，弹窗关了' : `弹窗已经没了（${outcome}）`}`);
      return;
    }
    const t = now();
    if (outcome === 'ok') {
      e.phase = 'pressed';
      e.pressedAt = t;
      e.pressedLabel = b.name;
      log(`按了${nameOf(e.cand)}的"${b.name}"`);
      return;
    }
    if (outcome === 'gone') {
      forget(e, '弹窗已经没了');
      return;
    }
    const why = { changed: '弹窗上的内容已经变了', disabled: '那个按钮现在点不了', timeout: '电脑上没有响应' }[outcome] || `没按成（${outcome}）`;
    e.note = `刚才选了"${b.name}"，但${why}，没有按。下面是现在的内容。`;
    log(`没有按${nameOf(e.cand)}的"${b.name}"：${why}`);
    if (fresh) adopt(e, fresh, judge(e.cand, fresh));
    else {
      e.phase = 'wait';
      e.urgent = true;
    }
  }

  function step(e, t) {
    if (e.task) return;
    const settled = t - e.fpAt >= SETTLE_MS;
    if (e.phase === 'wait') {
      if (!e.urgent && t - e.firstAt < GRACE_MS) return;
      if ((!settled && t - e.firstAt < UNSETTLED_MAX_MS) || t < e.nextAt) return;
      if (!e.urgent && hold()) return;
      examine(e, 'first');
    } else if (e.phase === 'pressed') {
      if (t - e.pressedAt >= PRESS_CONFIRM_MS) examine(e, 'press');
    } else if (e.phase === 'card' || e.phase === 'quiet') {
      if (e.phase === 'quiet' && e.snoozeUntil && t >= e.snoozeUntil) {
        if (!hold()) examine(e, 'first');
        return;
      }
      if (e.dirty && settled && t - e.checkedAt >= RECHECK_MS) examine(e, 'change');
    }
  }

  return {
    /** 每秒调一次 */
    tick() {
      if (!enabled) return;
      let cands;
      try {
        cands = native.popupWindows().filter(prefilter);
        enumFailed = false;
      } catch (err) {
        if (!enumFailed) log('找电脑上的弹窗出错: ' + err.message);
        enumFailed = true;
        return;
      }
      const t = now();
      const seen = new Map(cands.map((c) => [c.hwnd, c]));
      for (const e of [...entries.values()]) {
        const c = seen.get(e.hwnd);
        if (c && identOf(c) === e.ident) {
          e.missed = 0;
          continue;
        }
        e.missed += 1;
        // 同一个句柄换成了别的窗口：马上算没了；找不到：连着几次都找不到才算
        if (c || e.missed >= MISSING_TICKS) forget(e, '弹窗没了（在电脑上处理了，或者程序自己关了）');
      }
      for (const c of cands) {
        let e = entries.get(c.hwnd);
        if (!e) {
          if (entries.has(c.hwnd)) continue; // 句柄换了主人、旧的那条还没清掉（不会走到这里，保险）
        if (entries.size >= MAX_TRACKED) continue;
          e = {
            hwnd: c.hwnd, ident: identOf(c), cand: c, firstAt: t, fp: fingerprint(c), fpAt: t, dirty: false,
            phase: 'wait', key: '', info: null, mode: '', why: '', choices: [], later: '', note: '',
            tries: 0, nextAt: 0, checkedAt: 0, raisedAt: 0, urgent: false, snoozeUntil: 0, task: false,
            pressedAt: 0, pressedLabel: '', skipLogged: false, missed: 0,
          };
          entries.set(c.hwnd, e);
          continue;
        }
        e.cand = c;
        const fp = fingerprint(c);
        if (fp !== e.fp) {
          e.fp = fp;
          e.fpAt = t;
          e.dirty = true;
        }
        step(e, t);
      }
    },
    /**
     * 手机在点某个窗口、电脑上却切不到前台：多半是系统弹窗挡着。还没提醒的马上提醒（不等那几秒、不管电脑前有没有人），
     * 收起过的隔一阵再提醒一次
     */
    poke() {
      if (!enabled) return;
      const t = now();
      if (t - lastPoke < 2000) return;
      lastPoke = t;
      for (const e of entries.values()) {
        if (!isSystem(e.cand)) continue;
        if (e.phase === 'wait') e.urgent = true;
        else if (e.phase === 'quiet' && e.mode && e.mode !== 'skip' && t - e.raisedAt >= POKE_EVERY_MS) {
          e.phase = 'wait';
          e.urgent = true;
          e.snoozeUntil = 0;
        }
      }
    },
    /** 开关：关了就收回所有提醒，不再找 */
    setEnabled(on) {
      if (enabled === !!on) return;
      enabled = !!on;
      if (enabled) return;
      for (const e of [...entries.values()]) {
        if (e.key) clearNotice(e.key);
        e.key = '';
      }
      entries.clear();
    },
    isEnabled: () => enabled,
    /** 排查用：现在盯着的弹窗 */
    state: () => [...entries.values()].map((e) => ({ hwnd: e.hwnd, title: e.cand.title, exe: e.cand.exe, phase: e.phase, mode: e.mode })),
  };
}

module.exports = {
  createPopupWatch,
  scanClassic,
  normUi,
  merge,
  prefilter,
  judge,
  plainLabel,
  fingerprint,
  TICK_MS,
  GRACE_MS,
  SETTLE_MS,
  RECHECK_MS,
  SNOOZE_MS,
  PRESS_CONFIRM_MS,
  READ_RETRY_MS,
  READ_RETRIES,
  POKE_EVERY_MS,
  MISSING_TICKS,
  MAX_BUTTONS,
  OK_LABEL,
  SNOOZE_LABEL,
  LATER_LABELS,
};
