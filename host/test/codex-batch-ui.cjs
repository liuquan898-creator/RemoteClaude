'use strict';
// Windows 上手动跑 node_modules/electron/dist/electron.exe test/codex-batch-ui.cjs。
// 只对本进程的模拟表单操作，不打开真实会话。
if (!process.versions.electron || process.platform !== 'win32') return;
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createSubmit, runQuestion } = require('../sessions/codex-question');
const sessionId = '11000000-0000-0000-0000-000000000001';
app.setPath('userData', require('node:fs').mkdtempSync(path.join(app.getPath('temp'), 'rc-codex-fixture-')));
app.commandLine.appendSwitch('force-renderer-accessibility');
const pages = [
  { question: '选择一种颜色？', options: ['浅蓝', '深绿'], index: 1 },
  { question: '选择 https://example.invalid/demo/ 的形状？', options: ['方形', '圆形'], index: 0 },
  { question: '选择一个尺寸？', options: ['大', '小'], index: 1 },
];

function form(items, auto, locale, initial = [], at = 0) {
  let page = at;
  const zh = locale === 'zh';
  const drafts = [...initial];
  window.result = { sent: [], skipped: 0, drafts };
  const root = document.getElementById('test');
  function draw() {
    root.replaceChildren();
    const card = document.createElement('div');
    card.setAttribute('role', 'group');
    root.append(card);
    const q = items[page];
    const last = page === items.length - 1;
    const add = (tag, label, parent = card) => {
      const el = document.createElement(tag);
      if (label) el.textContent = label;
      parent.append(el);
      return el;
    };
    const button = (name, click, disabled = false) => {
      const btn = add('button', name);
      btn.disabled = disabled;
      btn.onclick = click;
      return btn;
    };
    function proceed() {
      if (!last) { page++; draw(); }
      else { window.result.sent.push([...drafts]); root.replaceChildren(); }
    }
    add('span', zh ? '问题' : 'Question');
    if (items.length > 1) {
      button(zh ? '上一题' : 'Previous question', () => { page--; draw(); }, page === 0);
      add('span', zh ? '第 ' + (page + 1) + ' 题，共 ' + items.length + ' 题' : (page + 1) + ' of ' + items.length);
      button(zh ? '下一题' : 'Next question', () => { page++; draw(); }, last);
    }
    const title = add('div', q.question);
    if (q.question.includes('https://')) {
      const [prefix, url, suffix] = q.question.split(' ');
      title.replaceChildren(prefix + ' ');
      add('a', url, title).href = '#local';
      title.append(' ' + suffix);
    }
    title.setAttribute('role', 'group');
    title.className = 'Paragraph-test';
    const group = add('div');
    group.setAttribute('role', 'radiogroup');
    for (const opt of q.options) {
      const radio = add('input', '', group);
      radio.type = 'radio';
      radio.name = 'choice';
      radio.setAttribute('aria-label', opt);
      radio.checked = drafts[page] === opt;
      add('span', opt, group);
      radio.onchange = () => {
        drafts[page] = opt;
        submit.disabled = false;
        if (auto) setTimeout(proceed, 180);
      };
    }
    const edit = add('input');
    edit.value = q.options.includes(drafts[page]) ? '' : drafts[page] || '';
    edit.oninput = () => { drafts[page] = edit.value; submit.disabled = !edit.value; };
    button(zh ? '跳过' : 'Skip', () => window.result.skipped++);
    const submit = button(last ? (zh ? '发送' : 'Send') : (zh ? '下一步' : 'Next'), proceed, !drafts[page]);
  }
  draw();
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 505, height: 270, skipTaskbar: true, autoHideMenuBar: true,
    title: 'RemoteClaude 本地表单测试', webPreferences: { sandbox: true, nodeIntegration: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const body = '<meta charset=utf-8><h4>RemoteClaude 本地表单测试</h4><div class="thread-scroll-container" role="group"><div id="test" class="composer-question-open" role="group"></div></div>';
  await win.loadURL('data:text/html;charset=UTF-8,' + encodeURIComponent(body));
  win.focus();
  const hwnd = Number(win.getNativeWindowHandle().readBigUInt64LE());
  let replaceCard = false;
  const run = async (handle, payload) => {
    assert.equal(handle, hwnd);
    const result = await runQuestion(hwnd, payload);
    console.log(payload.action, result.ok, result.code || '');
    if (replaceCard && payload.action === 'prepare' && result.ok) {
      await render(two, true, 'zh', ['深绿'], 1);
      replaceCard = false;
    }
    return result;
  };
  const submit = createSubmit({ codex: { navigate: (_id, _isNew, fn) => fn(hwnd), accepts: h => h === hwnd },
    native: { foreground: () => win.isFocused() ? hwnd : 0 }, enabled: () => true, locked: () => false, run });
  const render = async (...args) => {
    await win.webContents.executeJavaScript('(' + form.toString() + ')(...' + JSON.stringify(args) + ')');
    await new Promise(resolve => setTimeout(resolve, 350));
  };
  const result = () => win.webContents.executeJavaScript('window.result');
  const choice = p => ({ question: p.question, options: p.options, label: p.options[p.index] });
  const two = pages.slice(0, 2);
  const answer = (batch) => submit({ sessionId, current: () => true, pages: batch });
  await render(two, true, 'zh');
  assert.deepEqual(await answer(two.map(choice)), {ok:true});
  assert.deepEqual((await result()).sent, [['深绿', '方形']]);
  assert.equal((await result()).skipped, 0);
  await render(two, true, 'zh');
  replaceCard = true;
  assert.deepEqual(await answer(two.map(choice)), { ok:false, code:'codex-stale' });
  assert.equal(replaceCard, false);
  assert.deepEqual((await result()).sent, []);
  assert.deepEqual((await result()).drafts, ['深绿']);
  await render(pages, false, 'en', [], 1);
  assert.deepEqual(await answer(pages.map(choice)), {ok:true});
  assert.deepEqual((await result()).sent, [['深绿', '方形', '小']]);
  await render(two, false, 'zh', [null, '电脑上的草稿']);
  assert.equal((await answer(two.map(choice))).ok, false);
  assert.deepEqual((await result()).sent, []);
  assert.deepEqual((await result()).drafts, [null, '电脑上的草稿']);
  await render(two, true, 'zh');
  assert.equal((await answer([choice(two[0]), {...choice(two[1]), question:'另一张卡'}])).ok, false);
  assert.deepEqual((await result()).sent, []);
  assert.deepEqual((await result()).drafts, []);
  await render(two, false, 'zh');
  assert.equal((await answer(pages.map(choice))).ok, false);
  assert.deepEqual((await result()).drafts, []);
  await render([pages[0]], false, 'zh');
  assert.deepEqual(await submit({ sessionId, current: () => true, ...choice(pages[0]) }), {ok:true});
  assert.deepEqual((await result()).sent, [['深绿']]);
  console.log('UI fixtures passed');
  app.exit(0);
}).catch(e => { console.error(e); app.exit(1); });
setTimeout(() => app.exit(2), 75000);
