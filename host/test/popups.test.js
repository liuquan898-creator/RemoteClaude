'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const popups = require('../popups');
const { parse } = require('../popups/ui');
const { readSetting, writeSetting } = require('../popups/setting');

const { createPopupWatch, scanClassic, normUi, merge, prefilter, judge, plainLabel, GRACE_MS, SNOOZE_MS, PRESS_CONFIRM_MS, READ_RETRY_MS, POKE_EVERY_MS, RECHECK_MS, OK_LABEL, SNOOZE_LABEL } = popups;

// ---------------------------------------------------------------- 假窗口

const BS_DEFPUSH = 0x50000001;
const BS_PUSH = 0x50000000;
const BS_AUTOCHECK = 0x50000003;
const SS_TEXT = 0x50000080; // SS_LEFT | SS_NOPREFIX
const ES_NORMAL = 0x50000000;
const ES_PASSWORD = 0x50000020;
const ES_READONLY = 0x50000800;

let nextHwnd = 1000;
function ctl(cls, text, style, extra = {}) {
  nextHwnd += 1;
  return { hwnd: nextHwnd, parent: 0, cls, text, id: 0, style, visible: true, enabled: true, x: 0, y: 0, w: 80, h: 24, ...extra };
}

/** 消息框：文字在上面，按钮在下面一排（系统给的顺序是按钮在前，要按位置排回来） */
function messageBox({ title = '保存', text = '要保存更改吗？', buttons = ['是(&Y)', '否(&N)', '取消'], exe = 'app.exe', pid = 500, extra = [], ...rest } = {}) {
  nextHwnd += 1;
  const hwnd = nextHwnd;
  return {
    hwnd,
    cls: '#32770',
    title,
    pid,
    exe,
    elevated: false,
    enabled: true,
    owner: 0,
    ownerEnabled: false,
    children: [
      ...buttons.map((b, i) => ctl('Button', b, i === 0 ? BS_DEFPUSH : BS_PUSH, { id: 6 + i, x: 40 + i * 100, y: 120 })),
      ctl('Static', '', 0x50000003, { id: 20, x: 20, y: 30, w: 32, h: 32 }), // 图标
      ctl('Static', text, SS_TEXT, { id: 65535, x: 70, y: 30, w: 300, h: 40 }),
      ...extra,
    ],
    ...rest,
  };
}

/** 防火墙那种系统确认框：经典控件一个没有，内容全靠界面自动化 */
function systemDialog({ title = 'Windows 安全中心', pid = 900 } = {}) {
  nextHwnd += 1;
  return {
    hwnd: nextHwnd,
    cls: 'Shell_SystemDialog',
    title,
    pid,
    exe: 'pickerhost.exe',
    elevated: false,
    enabled: true,
    owner: 0,
    ownerEnabled: false,
    children: [ctl('Windows.UI.Composition.DesktopWindowContentBridge', 'DesktopWindowXamlSource', 0x50000000), ctl('Windows.UI.Input.InputSite.WindowClass', '', 0x50000000)],
  };
}

const FIREWALL_UI = {
  ok: true,
  texts: ['Windows 安全中心', '是否要允许公共网络和专用网络访问此应用?', 'Windows 防火墙已阻止所有公用网络和专用网络上的 Node.js JavaScript Runtime 的某些功能。', 'Node.js JavaScript Runtime', '发布者 Node.js'],
  buttons: [
    { name: '允许', id: 'Button1', enabled: true, invoke: true },
    { name: '取消', id: 'Button0', enabled: true, invoke: true },
  ],
  links: ['显示更多'],
  toggles: [],
  inputs: 0,
  password: false,
  progress: false,
  complex: false,
  sig: 'ui-sig-1',
};

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

function fake({ windows = [], hold = false } = {}) {
  const env = { t: 100000, windows, hold, cards: new Map(), cleared: [], logs: [], presses: [], uiPresses: [], uiReads: 0, ui: new Map(), uiDelay: null, pressResult: 'ok', closeOnPress: true };
  env.native = {
    popupWindows: () => JSON.parse(JSON.stringify(env.windows)),
    pressButton: (dialog, button, expect) => {
      env.presses.push({ dialog, button, expect });
      if (env.pressResult === 'ok' && env.closeOnPress) env.windows = env.windows.filter((w) => w.hwnd !== dialog);
      return env.pressResult;
    },
  };
  env.watch = createPopupWatch({
    native: env.native,
    readUi: async (cand) => {
      env.uiReads += 1;
      if (env.uiDelay) await env.uiDelay;
      return env.ui.get(cand.hwnd) || { ok: false, code: 'gone' };
    },
    pressUi: async (cand, button) => {
      env.uiPresses.push({ hwnd: cand.hwnd, button });
      if (env.pressResult === 'ok' && env.closeOnPress) env.windows = env.windows.filter((w) => w.hwnd !== cand.hwnd);
      return env.pressResult === 'ok' ? { ok: true, pressed: true } : { ok: false, code: env.pressResult };
    },
    notify: (key, n) => env.cards.set(key, n),
    clearNotice: (key) => {
      env.cleared.push(key);
      env.cards.delete(key);
    },
    log: (m) => env.logs.push(m),
    now: () => env.t,
    hold: () => env.hold,
  });
  /** 过 ms 毫秒：每秒 tick 一次，每次都把异步的读、按跑完 */
  env.pass = async (ms) => {
    for (let left = ms; left > 0; left -= 1000) {
      env.t += Math.min(1000, left);
      env.watch.tick();
      await flush();
    }
  };
  /** 手机上答这条提醒（和 approvals.answer 一样：先把提醒收起，再告诉发提醒的一方） */
  env.answer = async (key, label) => {
    const card = env.cards.get(key);
    assert.ok(card, '没有这条提醒：' + key);
    env.cards.delete(key);
    card.onAnswer(label);
    await flush();
  };
  env.card = () => {
    assert.equal(env.cards.size, 1, `应该正好有一条提醒，现在有 ${env.cards.size} 条`);
    return [...env.cards.entries()][0];
  };
  return env;
}

// ---------------------------------------------------------------- 读经典控件

test('plainLabel：去掉快捷键记号', () => {
  assert.equal(plainLabel('是(&Y)'), '是(Y)');
  assert.equal(plainLabel('&Yes'), 'Yes');
  assert.equal(plainLabel('Save && Exit'), 'Save & Exit');
  assert.equal(plainLabel('  取消 \r\n'), '取消');
  assert.equal(plainLabel(null), '');
});

test('scanClassic：消息框的文字和按钮按位置排，图标、分组框不算', () => {
  const box = messageBox({ extra: [ctl('Button', '选项', 0x50000007)] });
  const s = scanClassic(box);
  assert.deepEqual(s.texts, ['要保存更改吗？']);
  assert.deepEqual(s.buttons.map((b) => b.name), ['是(Y)', '否(N)', '取消']);
  assert.deepEqual(s.buttons.map((b) => b.raw), ['是(&Y)', '否(&N)', '取消']);
  assert.ok(s.buttons.every((b) => b.via === 'win32' && b.enabled && b.hwnd > 0));
  assert.equal(s.inputs, 0);
  assert.equal(s.complex, false);
  assert.equal(s.needsUi, false);
});

test('scanClassic：藏着的控件不算；勾选项另外记；输入框、密码框、只读框分开', () => {
  const box = messageBox({
    extra: [
      ctl('Button', '隐藏的按钮', BS_PUSH, { visible: false }),
      ctl('Button', '不再询问(&D)', BS_AUTOCHECK),
      ctl('Edit', '', ES_READONLY),
    ],
  });
  let s = scanClassic(box);
  assert.deepEqual(s.buttons.map((b) => b.name), ['是(Y)', '否(N)', '取消']);
  assert.deepEqual(s.toggles, ['不再询问(D)']);
  assert.equal(s.inputs, 0, '只读的框不算输入框');
  s = scanClassic(messageBox({ extra: [ctl('Edit', '', ES_NORMAL)] }));
  assert.equal(s.inputs, 1);
  assert.equal(s.password, false);
  s = scanClassic(messageBox({ extra: [ctl('Edit', '', ES_PASSWORD)] }));
  assert.equal(s.inputs, 1);
  assert.equal(s.password, true);
  s = scanClassic(messageBox({ extra: [ctl('ComboBox', '', ES_NORMAL)] }));
  assert.equal(s.inputs, 1);
});

test('scanClassic：列表、标签页是干活的窗口；进度条；任务对话框要用界面自动化读', () => {
  assert.equal(scanClassic(messageBox({ extra: [ctl('SysListView32', '', 0x50000000)] })).complex, true);
  assert.equal(scanClassic(messageBox({ extra: [ctl('SysTabControl32', '', 0x50000000)] })).complex, true);
  assert.equal(scanClassic(messageBox({ extra: [ctl('msctls_progress32', '', 0x50000000)] })).progress, true);
  assert.equal(scanClassic(messageBox({ extra: [ctl('DirectUIHWND', '', 0x50000000)] })).needsUi, true);
  assert.equal(scanClassic(systemDialog()).needsUi, true);
  // 藏着的进度条不算（任务对话框里一直有几个藏着的控件）
  assert.equal(scanClassic(messageBox({ extra: [ctl('msctls_progress32', '', 0x40000000, { visible: false })] })).progress, false);
});

test('scanClassic：链接控件的字去掉标记；带 & 的说明文字按有没有"不当快捷键"的样式处理', () => {
  const s = scanClassic(messageBox({ text: 'A & B', extra: [ctl('SysLink', '发布者: <a href="x">Contoso</a>', 0x50000000, { y: 80, x: 70 }), ctl('Static', '名称(&N):', 0x50000000, { y: 60, x: 70 })] }));
  assert.deepEqual(s.texts, ['A & B', '名称(N):', '发布者: Contoso']);
});

// ---------------------------------------------------------------- 合并、判断

test('normUi：别的进程给的结果逐项核对', () => {
  assert.deepEqual(normUi(null), { ok: false, code: 'failed' });
  assert.deepEqual(normUi({ ok: false, code: 'gone' }), { ok: false, code: 'gone' });
  const u = normUi({ ok: true, texts: ['a', 5, null], buttons: [{ name: '允许', id: 'Button1', enabled: true, invoke: true }, { id: 'x' }, 'bad'], toggles: 'nope', inputs: -3, password: 'yes', sig: 7 });
  assert.deepEqual(u.texts, ['a']);
  assert.deepEqual(u.buttons, [{ name: '允许', id: 'Button1', enabled: true, invoke: true }]);
  assert.deepEqual(u.toggles, []);
  assert.equal(u.inputs, 0);
  assert.equal(u.password, false);
  assert.equal(u.sig, '');
});

test('merge：界面自动化读到的在前，和标题一样的、重复的行去掉；内容变了指纹就变', () => {
  const sys = systemDialog();
  const info = merge(sys, scanClassic(sys), normUi(FIREWALL_UI));
  assert.deepEqual(info.texts, FIREWALL_UI.texts.slice(1));
  assert.deepEqual(info.buttons.map((b) => [b.via, b.name, b.id, b.index, b.enabled]), [['ui', '允许', 'Button1', 0, true], ['ui', '取消', 'Button0', 1, true]]);
  assert.equal(info.unread, false);
  const other = merge(sys, scanClassic(sys), normUi({ ...FIREWALL_UI, texts: ['是否要允许公共网络和专用网络访问此应用?', '别的程序'] }));
  assert.notEqual(other.sig, info.sig);
  const failed = merge(sys, scanClassic(sys), normUi({ ok: false, code: 'timeout' }));
  assert.equal(failed.unread, true);
  assert.deepEqual(failed.buttons, []);
  // 不能按的按钮（界面自动化说按不了）不算能点
  const noInvoke = merge(sys, scanClassic(sys), normUi({ ...FIREWALL_UI, buttons: [{ name: '允许', id: 'Button1', enabled: true, invoke: false }] }));
  assert.equal(noInvoke.buttons[0].enabled, false);
});

test('merge：长文字截短，控制字符去掉', () => {
  const box = messageBox({ text: 'x'.repeat(500) + '\r\n\u0007第二行\t 有空白' });
  const info = merge(box, scanClassic(box), null);
  assert.equal(info.texts[0].length, 301);
  assert.equal(info.texts[1], '第二行 有空白');
});

test('prefilter：自己又弹了框的不看；不挡着主窗口的标准对话框不看', () => {
  assert.equal(prefilter(messageBox()), true);
  assert.equal(prefilter(messageBox({ enabled: false })), false);
  assert.equal(prefilter(messageBox({ owner: 77, ownerEnabled: true })), false, '查找框这种：主窗口还能用');
  assert.equal(prefilter(messageBox({ owner: 77, ownerEnabled: false })), true, '消息框：主窗口被它挡着');
  assert.equal(prefilter({ ...systemDialog(), owner: 77, ownerEnabled: true }), true, '系统确认框不看这一条');
});

test('judge：能按的、只提醒的、不提醒的', () => {
  const j = (box, ui) => judge(box, merge(box, scanClassic(box), ui ? normUi(ui) : null));
  assert.equal(j(messageBox()).mode, 'ask');
  assert.deepEqual(j(messageBox()).buttons.map((b) => b.name), ['是(Y)', '否(N)', '取消']);
  assert.deepEqual(j(messageBox({ extra: [ctl('Edit', '', ES_PASSWORD)] })), { mode: 'notice', why: 'input' });
  assert.deepEqual(j(messageBox({ elevated: true })), { mode: 'notice', why: 'elevated' });
  // 老式的凭据框：用户名是下拉列表（平常算"干活的控件"），但有密码框就提醒
  assert.deepEqual(j(messageBox({ extra: [ctl('ComboBoxEx32', '', 0x50000000), ctl('Edit', '', ES_PASSWORD)] })), { mode: 'notice', why: 'input' });
  assert.equal(j(messageBox({ extra: [ctl('ComboBoxEx32', '', 0x50000000), ctl('Edit', '', ES_NORMAL)] })).mode, 'skip');
  assert.equal(j(messageBox({ extra: [ctl('SysTreeView32', '', 0x50000000)] })).mode, 'skip');
  assert.equal(j(messageBox({ extra: [ctl('msctls_progress32', '', 0x50000000)] })).mode, 'skip');
  assert.equal(j(messageBox({ buttons: [] })).mode, 'skip', '没有按钮的标准对话框');
  assert.equal(j(messageBox({ buttons: ['1', '2', '3', '4', '5', '6', '7'] })).mode, 'skip');
  // 同名的按钮分不清，不给选；剩下的照给
  assert.deepEqual(j(messageBox({ buttons: ['确定', '确定', '取消'] })).buttons.map((b) => b.name), ['取消']);
  assert.deepEqual(j(messageBox({ buttons: ['确定', '确定'] })), { mode: 'notice', why: 'no-button' });
  // 灰着的按钮不给选
  const grey = messageBox();
  grey.children[0].enabled = false;
  assert.deepEqual(j(grey).buttons.map((b) => b.name), ['否(N)', '取消']);
  // 系统确认框读不出内容也提醒
  assert.deepEqual(j(systemDialog(), { ok: false, code: 'timeout' }), { mode: 'notice', why: 'no-button' });
  assert.equal(j(systemDialog(), FIREWALL_UI).mode, 'ask');
});

// ---------------------------------------------------------------- 提醒和按

test('弹窗出现 3 秒还在才提醒；提醒里写明程序、内容，选项就是框上的按钮', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  await env.pass(GRACE_MS - 1000);
  assert.equal(env.cards.size, 0);
  await env.pass(2000);
  const [key, card] = env.card();
  assert.equal(key, 'popup:' + box.hwnd);
  assert.equal(card.title, '保存');
  assert.equal(card.tool, '电脑上有弹窗在等你');
  assert.match(card.text, /电脑上 app\.exe 弹了一个窗口「保存」，已经等了 \d+ 秒：\n\n要保存更改吗？\n\n选一个，被控端替你按电脑上的按钮。/);
  assert.deepEqual(card.options.map((o) => o.label), ['是(Y)', '否(N)', '取消', '先不处理']);
  assert.equal(env.presses.length, 0);
});

test('一闪而过的弹窗不提醒', async () => {
  const env = fake({ windows: [messageBox()] });
  await env.pass(2000);
  env.windows = [];
  await env.pass(5000);
  assert.equal(env.cards.size, 0);
  assert.deepEqual(env.cleared, []);
});

test('电脑前有人在操作：先不提醒，没人动了弹窗还在才提醒', async () => {
  const env = fake({ windows: [messageBox()], hold: true });
  await env.pass(30000);
  assert.equal(env.cards.size, 0);
  env.hold = false;
  await env.pass(1000);
  assert.equal(env.cards.size, 1);
});

test('提醒以后弹窗在电脑上被点掉了：收回提醒', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  await env.pass(5000);
  assert.equal(env.cards.size, 1);
  env.windows = [];
  await env.pass(1000);
  assert.equal(env.cards.size, 1, '漏找一次不算');
  await env.pass(1000);
  assert.equal(env.cards.size, 0);
  assert.deepEqual(env.cleared, ['popup:' + box.hwnd]);
});

test('找窗口时漏掉一次（问到一半前后顺序变了）：提醒不收回、不重发', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const first = env.card()[1];
  const keep = env.windows;
  env.windows = [];
  await env.pass(1000);
  env.windows = keep;
  await env.pass(5000);
  assert.equal(env.card()[1], first);
  assert.deepEqual(env.cleared, []);
  // 手机上选的时候正好又漏了一次：再找一遍，照样按
  let n = 0;
  const real = env.native.popupWindows;
  env.native.popupWindows = () => (n++ === 0 ? [] : real());
  await env.answer(env.card()[0], '否(N)');
  assert.equal(env.presses.length, 1);
});

test('手机上选了按钮：重新核对后按那一个，按完弹窗关了', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const [key] = env.card();
  await env.answer(key, '否(N)');
  assert.equal(env.presses.length, 1);
  assert.deepEqual(env.presses[0], { dialog: box.hwnd, button: box.children[1].hwnd, expect: { text: '否(&N)', id: 7 } });
  await env.pass(2000);
  assert.equal(env.cards.size, 0);
  assert.ok(env.logs.some((l) => /手机上选了"否\(N\)"/.test(l)));
  assert.ok(env.logs.some((l) => /按了"否\(N\)"以后.*弹窗关了/.test(l)));
});

test('手机上自己填的字、不认识的选项、"不回答"：一律不按，只收起', async () => {
  for (const label of ['是', '随便填的', '', '先不处理', 'YES', '是(Y) ']) {
    const env = fake({ windows: [messageBox()] });
    await env.pass(5000);
    const [key] = env.card();
    await env.answer(key, label);
    assert.equal(env.presses.length, 0, `答"${label}"不该按`);
    await env.pass(30000);
    assert.equal(env.cards.size, 0, '收起以后不再提醒');
  }
});

test('提醒以后弹窗上的字变了：手机上选的不按，按现在的内容重新提醒', async () => {
  const box = messageBox({ text: '要删除 a.txt 吗？', buttons: ['是(&Y)', '否(&N)'] });
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const [key] = env.card();
  env.windows[0].children[3].text = '要删除整个 D 盘吗？';
  await env.answer(key, '是(Y)');
  assert.equal(env.presses.length, 0);
  const [, card] = env.card();
  assert.match(card.text, /刚才选了"是\(Y\)"，但弹窗上的内容已经变了，没有按。下面是现在的内容。/);
  assert.match(card.text, /要删除整个 D 盘吗？/);
  // 看过新内容再选，才按
  await env.answer('popup:' + box.hwnd, '否(N)');
  assert.equal(env.presses.length, 1);
  assert.equal(env.presses[0].expect.text, '否(&N)');
});

test('提醒以后同一个句柄换成了别的程序的窗口：不按', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const [key] = env.card();
  env.windows = [{ ...messageBox({ pid: 777, exe: 'evil.exe' }), hwnd: box.hwnd }];
  await env.answer(key, '是(Y)');
  assert.equal(env.presses.length, 0);
});

test('按钮的句柄变了（同名的新按钮）：不按', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const [key] = env.card();
  env.windows[0].children[0].hwnd = 999999;
  await env.answer(key, '是(Y)');
  assert.equal(env.presses.length, 0);
  assert.equal(env.cards.size, 1, '按现在的内容重新提醒');
});

test('带输入框、密码框的：只提醒，不给按钮选；答按钮的名字也不按', async () => {
  const box = messageBox({ title: '登录', text: '请输入密码', buttons: ['确定', '取消'], extra: [ctl('Edit', '', ES_PASSWORD)] });
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const [key, card] = env.card();
  assert.equal(card.header, '要到电脑桌面里处理');
  assert.deepEqual(card.options.map((o) => o.label), [OK_LABEL, SNOOZE_LABEL]);
  assert.match(card.text, /这个弹窗要输入内容（有密码框），被控端不代填/);
  assert.match(card.text, /上面的按钮："确定"、"取消"。/);
  await env.answer(key, '确定');
  assert.equal(env.presses.length, 0);
});

test('管理员程序弹的：只提醒', async () => {
  const env = fake({ windows: [messageBox({ elevated: true })] });
  await env.pass(5000);
  const [key, card] = env.card();
  assert.deepEqual(card.options.map((o) => o.label), [OK_LABEL, SNOOZE_LABEL]);
  assert.match(card.text, /以管理员身份运行的程序弹的，被控端替你按不了/);
  await env.answer(key, '是(Y)');
  assert.equal(env.presses.length, 0);
});

test('文件对话框、进度窗口不提醒；后来变成确认框了才提醒', async () => {
  const box = messageBox({ title: '安装', text: '正在安装…', buttons: ['取消'], extra: [ctl('msctls_progress32', '', 0x50000000)] });
  const env = fake({ windows: [box] });
  await env.pass(20000);
  assert.equal(env.cards.size, 0);
  assert.equal(env.logs.filter((l) => /不提醒：是进度窗口/.test(l)).length, 1, '只记一次');
  // 装完了：进度条藏起来，按钮换成"完成"
  const w = env.windows[0];
  w.children[w.children.length - 1].visible = false;
  w.children[0].text = '完成(&F)';
  w.children[2].text = '安装完成。';
  await env.pass(RECHECK_MS + 3000);
  const [, card] = env.card();
  assert.deepEqual(card.options.map((o) => o.label), ['完成(F)', '先不处理']);
  assert.match(card.text, /安装完成。/);
});

test('提醒着的弹窗只是字变了：提醒不动；按钮换了一组才重新提醒', async () => {
  const box = messageBox({ text: '还剩 10 秒', buttons: ['立即重启', '推迟'] });
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const first = env.card()[1];
  env.windows[0].children[3].text = '还剩 5 秒';
  await env.pass(RECHECK_MS + 3000);
  assert.equal(env.card()[1], first, '还是原来那条');
  env.windows[0].children[1].text = '取消重启';
  await env.pass(RECHECK_MS + 3000);
  assert.notEqual(env.card()[1], first);
  assert.deepEqual(env.card()[1].options.map((o) => o.label), ['立即重启', '取消重启', '先不处理']);
});

test('带倒计时的弹窗（上面的字每秒都在变）：等不到它停下来，过几秒照样提醒', async () => {
  const box = messageBox({ text: '还剩 60 秒', buttons: ['立即重启', '推迟'] });
  const env = fake({ windows: [box] });
  for (let i = 59; i > 45; i--) {
    env.windows[0].children[3].text = `还剩 ${i} 秒`;
    await env.pass(1000);
    if (env.cards.size) break;
  }
  const [key, card] = env.card();
  assert.match(card.text, /还剩 \d+ 秒/);
  // 字还在变：选了也不按（看到的和现在的不一样），按现在的内容重新提醒
  env.windows[0].children[3].text = '还剩 1 秒';
  await env.answer(key, '推迟');
  assert.equal(env.presses.length, 0);
  assert.match(env.card()[1].text, /内容已经变了，没有按[\s\S]*还剩 1 秒/);
});

test('按了以后弹窗还在、内容没变：说没按成，再提醒一次', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  env.closeOnPress = false;
  await env.pass(5000);
  await env.answer(env.card()[0], '是(Y)');
  assert.equal(env.presses.length, 1);
  assert.equal(env.cards.size, 0);
  await env.pass(PRESS_CONFIRM_MS + 1000);
  assert.match(env.card()[1].text, /刚才选了"是\(Y\)"，电脑上的弹窗没有反应，可能没按成。/);
});

test('按了以后弹窗换了内容（安装程序翻到下一页）：按新内容提醒', async () => {
  const box = messageBox({ title: '安装向导', text: '欢迎', buttons: ['下一步(&N) >', '取消'] });
  const env = fake({ windows: [box] });
  env.closeOnPress = false;
  await env.pass(5000);
  await env.answer(env.card()[0], '下一步(N) >');
  env.windows[0].children[2 + 1].text = '选择安装位置';
  await env.pass(PRESS_CONFIRM_MS + 1000);
  const card = env.card()[1];
  assert.match(card.text, /选择安装位置/);
  assert.doesNotMatch(card.text, /没按成/);
});

test('按不下去（对方不收）：说明原因，再提醒', async () => {
  const env = fake({ windows: [messageBox()] });
  env.pressResult = 'failed';
  await env.pass(5000);
  await env.answer(env.card()[0], '是(Y)');
  assert.equal(env.presses.length, 1);
  assert.match(env.card()[1].text, /刚才选了"是\(Y\)"，但没按成（failed），没有按。/);
});

test('"过 5 分钟再提醒"：到点弹窗还在就再提醒；"知道了"以后不再提醒', async () => {
  const box = messageBox({ extra: [ctl('Edit', '', ES_NORMAL)] });
  const env = fake({ windows: [box] });
  await env.pass(5000);
  await env.answer(env.card()[0], SNOOZE_LABEL);
  await env.pass(SNOOZE_MS - 10000);
  assert.equal(env.cards.size, 0);
  await env.pass(12000);
  await env.answer(env.card()[0], OK_LABEL);
  await env.pass(SNOOZE_MS * 3);
  assert.equal(env.cards.size, 0);
});

test('弹窗自己有个按钮叫"先不处理"：收起的选项换个名字，选按钮才按', async () => {
  const box = messageBox({ buttons: ['立即更新', '先不处理'] });
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const [key, card] = env.card();
  assert.deepEqual(card.options.map((o) => o.label), ['立即更新', '先不处理', '收起这条提醒']);
  await env.answer(key, '先不处理');
  assert.equal(env.presses.length, 1, '选的是弹窗上的"先不处理"');
  assert.equal(env.presses[0].expect.text, '先不处理');
});

test('系统确认框（防火墙）：用界面自动化读，提醒里有内容；选了就按那一个按钮', async () => {
  const sys = systemDialog();
  const env = fake({ windows: [sys] });
  env.ui.set(sys.hwnd, FIREWALL_UI);
  await env.pass(5000);
  const [key, card] = env.card();
  assert.equal(card.title, 'Windows 安全中心');
  assert.match(card.text, /电脑上 pickerhost\.exe 弹了一个窗口「Windows 安全中心」/);
  assert.match(card.text, /是否要允许公共网络和专用网络访问此应用\?\n.*Node\.js JavaScript Runtime 的某些功能。\nNode\.js JavaScript Runtime\n发布者 Node\.js/);
  assert.match(card.text, /这种系统弹窗出现时整个屏幕变暗，电脑上别的窗口都操作不了，要先处理它。选一个/);
  assert.deepEqual(card.options.map((o) => o.label), ['允许', '取消', '先不处理']);
  await env.answer(key, '取消');
  assert.equal(env.presses.length, 0);
  assert.deepEqual(env.uiPresses, [{ hwnd: sys.hwnd, button: { index: 1, id: 'Button0', name: '取消', sig: 'ui-sig-1' } }]);
});

test('系统确认框换了内容（下一个程序的询问）：手机上选的不按', async () => {
  const sys = systemDialog();
  const env = fake({ windows: [sys] });
  env.ui.set(sys.hwnd, FIREWALL_UI);
  await env.pass(5000);
  const [key] = env.card();
  env.ui.set(sys.hwnd, { ...FIREWALL_UI, texts: ['是否要允许公共网络和专用网络访问此应用?', 'Evil Server'], sig: 'ui-sig-2' });
  await env.answer(key, '允许');
  assert.equal(env.uiPresses.length, 0);
  assert.match(env.card()[1].text, /内容已经变了，没有按[\s\S]*Evil Server/);
});

test('系统确认框一时读不出来：隔一阵再试，试过几次有什么报什么（只提醒）', async () => {
  const sys = systemDialog();
  const env = fake({ windows: [sys] });
  env.ui.set(sys.hwnd, { ok: false, code: 'timeout' });
  await env.pass(GRACE_MS + 2000);
  assert.equal(env.cards.size, 0);
  assert.ok(env.uiReads >= 1);
  await env.pass(READ_RETRY_MS * 3 + 2000);
  const [, card] = env.card();
  assert.deepEqual(card.options.map((o) => o.label), [OK_LABEL, SNOOZE_LABEL]);
  assert.match(card.text, /（上面写的字没读出来）/);
  assert.equal(env.uiReads, 3, '一共读三次');
});

test('读到一半又来了新弹窗：一次只跑一个界面自动化，轮着读', async () => {
  const a = systemDialog({ pid: 901 });
  const b = systemDialog({ pid: 902 });
  const env = fake({ windows: [a, b] });
  env.ui.set(a.hwnd, FIREWALL_UI);
  env.ui.set(b.hwnd, { ...FIREWALL_UI, sig: 'ui-sig-b' });
  let release;
  env.uiDelay = new Promise((r) => {
    release = r;
  });
  await env.pass(5000);
  assert.equal(env.uiReads, 1, '第一个还没读完，第二个不开始');
  release();
  env.uiDelay = null;
  await env.pass(3000);
  assert.equal(env.cards.size, 2);
});

test('poke：手机切不到前台时，系统确认框马上提醒（不等 3 秒、不管电脑前有没有人）；收起过的隔一阵再提醒', async () => {
  const sys = systemDialog();
  const env = fake({ windows: [sys], hold: true });
  env.ui.set(sys.hwnd, FIREWALL_UI);
  await env.pass(1000); // 刚出现
  env.watch.poke();
  await env.pass(1000);
  assert.equal(env.cards.size, 0, '内容还没稳（刚出现不到 1.5 秒）');
  await env.pass(1000);
  assert.equal(env.cards.size, 1);
  await env.answer(env.card()[0], '先不处理');
  env.t += 3000;
  env.watch.poke();
  await env.pass(2000);
  assert.equal(env.cards.size, 0, '刚收起，不马上再提醒');
  env.t += POKE_EVERY_MS;
  env.watch.poke();
  await env.pass(2000);
  assert.equal(env.cards.size, 1);
});

test('poke 不动普通对话框', async () => {
  const env = fake({ windows: [messageBox()], hold: true });
  await env.pass(1000);
  env.watch.poke();
  await env.pass(5000);
  assert.equal(env.cards.size, 0);
});

test('关掉开关：收回所有提醒，不再找；再打开重新来', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  await env.pass(5000);
  const [key, card] = env.card();
  env.watch.setEnabled(false);
  assert.equal(env.cards.size, 0);
  assert.deepEqual(env.cleared, [key]);
  // 关了以后手机上才答到：不按
  card.onAnswer('是(Y)');
  await flush();
  assert.equal(env.presses.length, 0);
  await env.pass(10000);
  assert.equal(env.cards.size, 0);
  env.watch.setEnabled(true);
  await env.pass(5000);
  assert.equal(env.cards.size, 1);
});

test('自己又弹了框的窗口先不管，等它回来再提醒', async () => {
  const box = messageBox();
  const env = fake({ windows: [box] });
  await env.pass(5000);
  assert.equal(env.cards.size, 1);
  env.windows[0].enabled = false;
  await env.pass(2000);
  assert.equal(env.cards.size, 0);
  env.windows[0].enabled = true;
  await env.pass(5000);
  assert.equal(env.cards.size, 1);
});

test('找弹窗出错：记一次日志，不抛出来', async () => {
  const env = fake({ windows: [messageBox()] });
  env.native.popupWindows = () => {
    throw new Error('boom');
  };
  await env.pass(5000);
  assert.equal(env.logs.filter((l) => /找电脑上的弹窗出错: boom/.test(l)).length, 1);
});

// ---------------------------------------------------------------- 脚本的输出、开关文件

test('popup-ui.ps1 的输出：最后一行是 JSON 的 base64；乱七八糟的当读不成', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');
  assert.deepEqual(parse('警告什么的\r\n' + b64({ ok: true, texts: ['是否允许'] }) + '\r\n'), { ok: true, texts: ['是否允许'] });
  assert.deepEqual(parse(''), { ok: false, code: 'bad-output' });
  assert.deepEqual(parse('not base64 json'), { ok: false, code: 'bad-output' });
  assert.deepEqual(parse(Buffer.from('"just a string"').toString('base64')), { ok: false, code: 'bad-output' });
});

test('开关文件：没记过是 null，记过按记的，写坏了当没记过', () => {
  const files = new Map();
  const io = {
    readFileSync: (f) => {
      if (!files.has(f)) throw Object.assign(new Error('no'), { code: 'ENOENT' });
      return files.get(f);
    },
    writeFileSync: (f, s) => files.set(f, s),
    mkdirSync: () => {},
  };
  assert.equal(readSetting('p.json', io), null);
  writeSetting('p.json', false, io);
  assert.equal(readSetting('p.json', io), false);
  writeSetting('p.json', true, io);
  assert.equal(readSetting('p.json', io), true);
  files.set('p.json', '{oops');
  const logs = [];
  assert.equal(readSetting('p.json', { ...io, log: (m) => logs.push(m) }), null);
  assert.equal(logs.length, 1);
});
