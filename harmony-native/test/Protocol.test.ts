// 对照 android/app/src/test/.../protocol/ProtocolTest.kt。消息样例取自 docs/03-protocol.md（协议版本 2）和服务器的实际输出。
// Kotlin 的 Protocol.parse 对应 parseIncoming；数据通道上的 parseXxx 都合并成了 parseChannelMessage / parseFileReply。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowsCodexFreeText, codexCardAnswers, isCodexCard, isCodexNotice } from '../entry/src/main/ets/logic/CodexCard.ts';
import { WindowClose } from '../entry/src/main/ets/logic/WindowClose';
import {
  BUTTON_RIGHT,
  KEY_CONTEXT_MENU,
  KEY_META,
  MOD_SHIFT,
  MOD_WIN,
  PROTOCOL_VERSION,
  THUMBS_DONE,
  THUMBS_PENDING,
  answerMessage,
  approvalAnswerMessage,
  authMessage,
  closeWindowMessage,
  downEvent,
  fileBeginEvent,
  fileCancelEvent,
  fileEndEvent,
  followsCodex,
  hostCmdMessage,
  hostUpdateMessage,
  iceMessage,
  isCodexWindow,
  imageBeginEvent,
  imageEndEvent,
  keyEvent,
  listDirsMessage,
  listMessage,
  listSessionsMessage,
  lockNowEvent,
  makeDirMessage,
  moveEvent,
  newEnvMessage,
  newSessionMessage,
  openSessionMessage,
  parseAppUpdate,
  parseChannelMessage,
  parseFileReply,
  parseIncoming,
  pushRegisterMessage,
  pushUnregisterMessage,
  savedUnlockEvent,
  selectMessage,
  sessionOpenTimeoutMs,
  stopMessage,
  textEvent,
  tileEvent,
  unlockEvent,
  upEvent,
  wakeMessage,
  wakerCodeMessage,
  wakerRemoveMessage,
  wheelEvent,
} from '../entry/src/main/ets/protocol/Protocol';
import type { Incoming } from '../entry/src/main/ets/protocol/Protocol';

type Obj = Record<string, unknown>;

function obj(s: string): Obj {
  return JSON.parse(s) as Obj;
}

/** 解析并要求是某一类消息 */
function parseAs<T extends Incoming['type']>(text: string, type: T): Extract<Incoming, { type: T }> {
  const msg = parseIncoming(text);
  assert.ok(msg !== null, `应当能解析：${text}`);
  assert.equal(msg.type, type);
  return msg as Extract<Incoming, { type: T }>;
}

test('auth-ok 带电脑列表和 TURN 服务器', () => {
  const msg = parseAs(
    `{"type":"auth-ok","role":"viewer","id":"a1b2c3d4e5f6","email":"a@example.com",
      "iceServers":[{"urls":["turn:rc.example.com:3478?transport=udp"],"username":"1794990000","credential":"abc="},
                    {"urls":"stun:rc.example.com:3478"}],
      "hosts":[{"id":"k3J9","name":"办公室电脑","online":true},{"id":"home","name":"家里","online":false},{"name":"缺 id，应忽略"}]}`,
    'auth-ok',
  );
  assert.equal(msg.email, 'a@example.com');
  assert.equal(msg.id, 'a1b2c3d4e5f6');
  assert.deepEqual(msg.hosts, [
    { id: 'k3J9', name: '办公室电脑', online: true, wake: false },
    { id: 'home', name: '家里', online: false, wake: false },
  ]);
  // 旧服务器不带 wakers
  assert.deepEqual(msg.wakers, []);
  assert.equal(msg.iceServers.length, 2);
  assert.equal(msg.iceServers[0].username, '1794990000');
  assert.deepEqual(msg.iceServers[1].urls, ['stun:rc.example.com:3478']);
  assert.equal(msg.iceServers[1].credential, undefined);
});

test('auth-fail 和 hosts', () => {
  assert.deepEqual(parseIncoming('{"type":"auth-fail","reason":"revoked"}'), { type: 'auth-fail', reason: 'revoked' });
  assert.deepEqual(parseIncoming('{"type":"hosts","hosts":[{"id":"pc","name":"","online":false}]}'), {
    type: 'hosts',
    hosts: [{ id: 'pc', name: '电脑', online: false, wake: false }],
  });
});

test('开机器：auth-ok 和 hosts 里的 wake、wakers', () => {
  const ok = parseAs(
    `{"type":"auth-ok","role":"viewer","id":"a1","email":"a@example.com","iceServers":[],
      "hosts":[{"id":"k3J9","name":"书房","online":false,"wake":true},{"id":"pc2","name":"公司","online":true}],
      "wakers":[{"id":"esp32-a1b2c3d4e5f6","name":"书房开机器","online":true},{"id":"w2","name":"","online":false},{"name":"缺 id"}]}`,
    'auth-ok',
  );
  assert.deepEqual(ok.hosts, [
    { id: 'k3J9', name: '书房', online: false, wake: true },
    { id: 'pc2', name: '公司', online: true, wake: false },
  ]);
  assert.deepEqual(ok.wakers, [
    { id: 'esp32-a1b2c3d4e5f6', name: '书房开机器', online: true },
    { id: 'w2', name: '开机器', online: false },
  ]);
  // wake 不是 true 的都当没有
  assert.equal(parseAs('{"type":"hosts","hosts":[{"id":"pc","online":false,"wake":"yes"}]}', 'hosts').hosts[0].wake, false);
  assert.deepEqual(parseIncoming('{"type":"wakers","wakers":[{"id":"esp32-a1b2c3d4e5f6","name":"书房开机器","online":false}]}'), {
    type: 'wakers',
    wakers: [{ id: 'esp32-a1b2c3d4e5f6', name: '书房开机器', online: false }],
  });
  assert.deepEqual(parseAs('{"type":"wakers"}', 'wakers').wakers, []);
});

test('开机器：配对码和开机回执', () => {
  assert.deepEqual(parseIncoming('{"type":"waker-code","ok":true,"code":"K7QM-3XPA","expiresIn":600}'), {
    type: 'waker-code', ok: true, code: 'K7QM-3XPA', expiresIn: 600, error: '',
  });
  assert.deepEqual(parseIncoming('{"type":"waker-code","ok":false,"error":"too-many","retryAfter":1800}'), {
    type: 'waker-code', ok: false, code: '', expiresIn: 0, error: 'too-many',
  });
  assert.equal(parseAs('{"type":"waker-code","ok":false}', 'waker-code').error, 'failed');
  // 说成功却没给配对码：按失败
  assert.equal(parseAs('{"type":"waker-code","ok":true}', 'waker-code').ok, false);
  assert.deepEqual(parseIncoming('{"type":"wake-result","host":"k3J9","req":"w1","ok":true,"waker":"esp32-a1b2c3d4e5f6"}'), {
    type: 'wake-result', host: 'k3J9', req: 'w1', ok: true, code: '',
  });
  assert.deepEqual(parseIncoming('{"type":"wake-result","host":"k3J9","req":"w1","ok":false,"code":"no-waker"}'), {
    type: 'wake-result', host: 'k3J9', req: 'w1', ok: false, code: 'no-waker',
  });
  assert.equal(parseAs('{"type":"wake-result","req":"w2","ok":false}', 'wake-result').code, '');
});

test('开机器：发出去的消息', () => {
  assert.deepEqual(obj(wakeMessage('k3J9', 'w1')), { type: 'wake', host: 'k3J9', req: 'w1' });
  assert.deepEqual(obj(wakerCodeMessage()), { type: 'waker-code' });
  assert.deepEqual(obj(wakerRemoveMessage('esp32-a1b2c3d4e5f6')), { type: 'waker-remove', id: 'esp32-a1b2c3d4e5f6' });
});

test('关机命令必须带 req', () => {
  assert.deepEqual(obj(hostCmdMessage('k3J9', 'shutdown', 's1')), { type: 'host-cmd', host: 'k3J9', op: 'shutdown', req: 's1' });
  const r = parseAs('{"type":"host-cmd-result","host":"k3J9","req":"s1","op":"shutdown","ok":false,"code":"bad-op"}', 'host-cmd-result');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'bad-op');
});

test('窗口列表带 host', () => {
  const msg = parseAs(
    `{"type":"windows","host":"pc-1","list":[
      {"hwnd":40571112,"title":"Claude窗口远程控制工具","minimized":false,"width":854,"height":1380,"thumb":"data:image/jpeg;base64,AAAA"},
      {"hwnd":3150534,"title":"已最小化的会话","minimized":true,"width":0,"height":0,"thumb":null},
      {"title":"缺少句柄，应被忽略"}]}`,
    'windows',
  );
  assert.equal(msg.host, 'pc-1');
  assert.equal(msg.list.length, 2);
  assert.equal(msg.list[0].hwnd, 40571112);
  assert.equal(msg.list[0].width, 854);
  assert.equal(msg.list[0].thumb, 'data:image/jpeg;base64,AAAA');
  assert.equal(msg.list[1].minimized, true);
  assert.equal(msg.list[1].thumb, null);
  // 一次回完的列表（旧版被控端）没有 thumbs
  assert.equal(msg.thumbs, null);
});

test('窗口列表可以先到，缩略图后补', () => {
  const list = obj(listMessage('pc'));
  assert.equal(list['type'], 'list');
  assert.equal(list['thumbs'], 'later');

  const first = parseAs(
    `{"type":"windows","host":"pc-1","thumbs":"pending","list":[
      {"hwnd":7,"title":"会话","minimized":false,"width":854,"height":1380,"thumb":null,"closable":true}]}`,
    'windows',
  );
  assert.equal(first.thumbs, THUMBS_PENDING);
  assert.equal(first.list[0].title, '会话');
  assert.equal(first.list[0].thumb, null);

  const second = parseAs(
    `{"type":"windows","host":"pc-1","thumbs":"done","list":[
      {"hwnd":7,"title":"会话","minimized":false,"width":854,"height":1380,"thumb":"data:image/jpeg;base64,AAAA","closable":true}]}`,
    'windows',
  );
  assert.equal(second.thumbs, THUMBS_DONE);
  assert.equal(second.list[0].thumb, 'data:image/jpeg;base64,AAAA');
});

test('已打开按来源分组，兼容旧版窗口标题，补缩略图后来源保持一致', () => {
  const list = [
    { hwnd: 1, title: '项目', codex: true, minimized: true },
    { hwnd: 2, title: 'Codex · 同名项目', codex: false },
    { hwnd: 3, title: 'Codex · 旧项目', closable: false },
    { hwnd: 4, title: 'Codex', closable: true },
    { hwnd: 5, title: 'Codex' },
    { hwnd: 6, title: 'Codex 讨论' },
    { hwnd: 7, title: 'Codex · 同名项目', closable: true },
    { hwnd: 8, title: 'Claude' },
  ];
  for (const thumbs of [THUMBS_PENDING, THUMBS_DONE]) {
    const msg = parseAs(JSON.stringify({ type: 'windows', host: 'pc', list, thumbs }), 'windows');
    assert.deepEqual(msg.list.filter(w => w.codex).map(w => w.hwnd), [1, 3, 5]);
    assert.deepEqual(msg.list.filter(w => !w.codex).map(w => w.hwnd), [2, 4, 6, 7, 8]);
    assert.equal(msg.list[2].title, 'Codex · 旧项目');
    assert.equal(msg.list[0].minimized, true);
  }
});

test('缩略图不是图片的 data URL 时丢掉', () => {
  const msg = parseAs('{"type":"windows","host":"h","list":[{"hwnd":1,"thumb":"javascript:alert(1)"}]}', 'windows');
  assert.equal(msg.list[0].thumb, null);
});

test('电脑发来的 offer、ice、selected、window-closed、error', () => {
  assert.deepEqual(parseIncoming('{"type":"offer","host":"h","sdp":{"type":"offer","sdp":"v=0\\r\\n"},"hwnd":7,"title":"T"}'), {
    type: 'offer',
    host: 'h',
    sdp: 'v=0\r\n',
    hwnd: 7,
    title: 'T',
    screen: 0,
    codex: null,
  });
  assert.deepEqual(
    parseIncoming(
      '{"type":"ice","host":"h","candidate":{"candidate":"candidate:1 1 udp 1 1.2.3.4 5 typ host","sdpMid":"0","sdpMLineIndex":0}}',
    ),
    { type: 'ice', host: 'h', candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0', sdpMLineIndex: 0 } },
  );
  assert.deepEqual(parseIncoming('{"type":"selected","host":"h","hwnd":9,"title":"S"}'), {
    type: 'selected',
    host: 'h',
    hwnd: 9,
    title: 'S',
    screen: 0,
    codex: null,
  });
  assert.deepEqual(parseIncoming('{"type":"window-closed","host":"h"}'), { type: 'window-closed', host: 'h' });
  assert.deepEqual(parseIncoming('{"type":"error","code":"host-offline","host":"h"}'), {
    type: 'error',
    host: 'h',
    code: 'host-offline',
    screen: 0,
  });
});

test('不认识的和格式不对的返回 null', () => {
  assert.equal(parseIncoming('{"type":"something-new"}'), null);
  assert.equal(parseIncoming('not json'), null);
  assert.equal(parseIncoming('["array"]'), null);
  assert.equal(parseIncoming('null'), null);
  assert.equal(parseIncoming('{"type":"offer","sdp":"wrong shape"}'), null);
  assert.equal(parseIncoming('{"type":"ice","host":"h","candidate":{}}'), null);
});

test('数据通道上的输入错误', () => {
  assert.deepEqual(parseChannelMessage('{"t":"err","code":"covered"}'), { t: 'err', code: 'covered' });
  assert.equal(parseChannelMessage('{"t":"m","x":0.5,"y":0.5}'), null);
  assert.equal(parseChannelMessage('不是 JSON'), null);
});

test('登录和信令消息', () => {
  const auth = obj(authMessage('tok', 'harmony/0.1.0'));
  assert.equal(auth['type'], 'auth');
  assert.equal(auth['role'], 'viewer');
  assert.equal(auth['token'], 'tok');
  assert.equal(auth['proto'], 2);
  assert.equal(PROTOCOL_VERSION, 2);
  assert.equal(auth['client'], 'harmony/0.1.0');

  assert.equal(obj(listMessage('pc'))['host'], 'pc');
  const select = obj(selectMessage('pc', 40571112));
  assert.deepEqual(select, { type: 'select', host: 'pc', hwnd: 40571112 });
  // 用户亲手点的才带 unlock（电脑锁着时用记下的密码先解开），重连自己发的不带
  assert.deepEqual(obj(selectMessage('pc', 1, true)), { type: 'select', host: 'pc', hwnd: 1, unlock: true });
  assert.deepEqual(obj(stopMessage('pc')), { type: 'stop', host: 'pc' });

  const answer = obj(answerMessage('pc', 'v=0\r\na=x\r\n'));
  assert.equal(answer['host'], 'pc');
  assert.deepEqual(answer['sdp'], { type: 'answer', sdp: 'v=0\r\na=x\r\n' });

  const ice = obj(iceMessage('pc', { candidate: 'candidate:x', sdpMid: '0', sdpMLineIndex: 0 }));
  assert.equal(ice['host'], 'pc');
  assert.deepEqual(ice['candidate'], { candidate: 'candidate:x', sdpMid: '0', sdpMLineIndex: 0 });
  // sdpMid 为 null 时照样带上
  assert.deepEqual(obj(iceMessage('pc', { candidate: 'c', sdpMid: null, sdpMLineIndex: 1 }))['candidate'], {
    candidate: 'c',
    sdpMid: null,
    sdpMLineIndex: 1,
  });
});

test('输入事件符合协议', () => {
  const click = obj(downEvent(0.123456789, 0.5, BUTTON_RIGHT));
  assert.equal(click['t'], 'd');
  assert.equal(click['x'], 0.12346);
  assert.equal(click['b'], 2);
  assert.ok(downEvent(0.123456789, 0.5, BUTTON_RIGHT).includes('"x":0.12346'));
  assert.deepEqual(obj(moveEvent(0.5, 1)), { t: 'm', x: 0.5, y: 1 });
  assert.deepEqual(obj(upEvent(0, 0.999999, 0)), { t: 'u', x: 0, y: 1, b: 0 });

  const wheel = obj(wheelEvent(0.123456789, 0.5, 0, -120));
  assert.equal(wheel['t'], 'w');
  assert.equal(wheel['dx'], 0);
  assert.equal(wheel['dy'], -120);

  const key = obj(keyEvent('Enter', MOD_SHIFT));
  assert.equal(key['k'], 'Enter');
  assert.equal(key['m'], 2);
});

test('文字事件保留中文、表情和换行', () => {
  const s = '你好，Claude! abc 123 😀\n第二行';
  assert.equal(obj(textEvent(s))['s'], s);
});

test('图片消息符合 4.5 节', () => {
  assert.deepEqual(obj(imageBeginEvent('k3f9a2', 'image/jpeg', 345678)), {
    t: 'img',
    id: 'k3f9a2',
    mime: 'image/jpeg',
    size: 345678,
  });
  assert.deepEqual(obj(imageEndEvent('k3f9a2')), { t: 'img-end', id: 'k3f9a2' });
});

test('文件消息符合 4.8 节', () => {
  assert.deepEqual(obj(fileBeginEvent('f1a2', '季度报告 v2.pdf', 123_456_789)), {
    t: 'file',
    id: 'f1a2',
    name: '季度报告 v2.pdf',
    size: 123_456_789,
  });
  assert.deepEqual(obj(fileEndEvent('f1a2', 'ab'.repeat(32))), { t: 'file-end', id: 'f1a2', sha256: 'ab'.repeat(32) });
  assert.deepEqual(obj(fileCancelEvent('f1a2')), { t: 'file-cancel', id: 'f1a2' });
});

test('文件回执和 file-caps', () => {
  assert.deepEqual(
    parseFileReply(
      '{"t":"file-ok","id":"f1","path":"C:\\\\Users\\\\a\\\\Downloads\\\\RemoteClaude\\\\x (1).pdf","name":"x (1).pdf","pasted":true}',
    ),
    { id: 'f1', path: 'C:\\Users\\a\\Downloads\\RemoteClaude\\x (1).pdf', name: 'x (1).pdf', pasted: true, code: null },
  );
  // 存下了但没粘贴上
  assert.deepEqual(
    parseFileReply('{"t":"file-ok","id":"f1","path":"C:\\\\d\\\\x.pdf","name":"x.pdf","pasted":false,"code":"locked"}'),
    { id: 'f1', path: 'C:\\d\\x.pdf', name: 'x.pdf', pasted: false, code: 'locked' },
  );
  // 没粘贴上又没给原因，当作 failed
  assert.equal(parseFileReply('{"t":"file-ok","id":"f1","path":"C:\\\\d\\\\x.pdf","pasted":false}')?.code, 'failed');
  assert.deepEqual(parseFileReply('{"t":"err","code":"disk-full","id":"f1"}'), {
    id: 'f1',
    path: null,
    name: null,
    pasted: false,
    code: 'disk-full',
  });
  assert.equal(parseFileReply('{"t":"file-ok","id":"f1"}'), null);
  assert.equal(parseFileReply('{"t":"err","code":"covered"}'), null);

  assert.deepEqual(parseChannelMessage('{"t":"file-caps","max":52428800}'), { t: 'file-caps', max: 52_428_800 });
  assert.equal(parseChannelMessage('{"t":"file-caps"}'), null);
  assert.equal(parseChannelMessage('{"t":"file-caps","max":0}'), null);
  // 别的消息不会被当成 file-caps
  assert.equal(parseChannelMessage('{"t":"tile-state","available":true}')?.t, 'tile-state');
});

test('图片回执', () => {
  assert.deepEqual(parseChannelMessage('{"t":"img-ok","id":"k3f9a2"}'), {
    t: 'image-reply',
    reply: { id: 'k3f9a2', code: null },
  });
  assert.deepEqual(parseChannelMessage('{"t":"err","code":"image-bad","id":"k3f9a2"}'), {
    t: 'image-reply',
    reply: { id: 'k3f9a2', code: 'image-bad' },
  });
  // 不带 id 的错误是普通输入错误
  assert.deepEqual(parseChannelMessage('{"t":"err","code":"covered"}'), { t: 'err', code: 'covered' });
  assert.equal(parseChannelMessage('{"t":"img-ok"}'), null);
});

test('锁定和解锁消息符合 4.6 节', () => {
  assert.deepEqual(parseChannelMessage('{"t":"lock","locked":true,"unlock":false}'), {
    t: 'lock',
    state: { locked: true, unlockAvailable: false, unlockUntrusted: false, saved: false },
  });
  assert.deepEqual(parseChannelMessage('{"t":"lock","locked":false,"unlock":true}'), {
    t: 'lock',
    state: { locked: false, unlockAvailable: true, unlockUntrusted: false, saved: false },
  });
  // 解锁服务核实不过（旧版要重新安装）：和"没装"分开；能解锁时 untrusted 不算数
  assert.deepEqual(parseChannelMessage('{"t":"lock","locked":true,"unlock":false,"untrusted":true}'), {
    t: 'lock',
    state: { locked: true, unlockAvailable: false, unlockUntrusted: true, saved: false },
  });
  assert.deepEqual(parseChannelMessage('{"t":"lock","locked":true,"unlock":true,"untrusted":true}'), {
    t: 'lock',
    state: { locked: true, unlockAvailable: true, unlockUntrusted: false, saved: false },
  });
  // 电脑记着解锁密码（被控端 0.9.32 起）；解锁服务不能用时不算数
  assert.deepEqual(parseChannelMessage('{"t":"lock","locked":true,"unlock":true,"saved":true}'), {
    t: 'lock',
    state: { locked: true, unlockAvailable: true, unlockUntrusted: false, saved: true },
  });
  assert.deepEqual(parseChannelMessage('{"t":"lock","locked":true,"unlock":false,"saved":true}'), {
    t: 'lock',
    state: { locked: true, unlockAvailable: false, unlockUntrusted: false, saved: false },
  });

  assert.deepEqual(parseChannelMessage('{"t":"unlock-result","id":"u1","ok":true}'), {
    t: 'unlock-result',
    result: { id: 'u1', code: null },
  });
  assert.deepEqual(parseChannelMessage('{"t":"unlock-result","id":"u1","ok":false,"code":"still-locked"}'), {
    t: 'unlock-result',
    result: { id: 'u1', code: 'still-locked' },
  });
  assert.deepEqual(parseChannelMessage('{"t":"unlock-result","id":"u1","ok":false}'), {
    t: 'unlock-result',
    result: { id: 'u1', code: 'failed' },
  });
  assert.equal(parseChannelMessage('{"t":"unlock-result","ok":true}'), null);

  assert.deepEqual(parseChannelMessage('{"t":"tile-state","available":true,"paused":true}'), {
    t: 'tile-state',
    state: { available: true, paused: true },
  });
  assert.deepEqual(obj(tileEvent('arrange')), { t: 'tile', op: 'arrange' });
  assert.deepEqual(obj(lockNowEvent()), { t: 'lock-now' });
  // 解开后记不记住密码（被控端 0.9.32 起）：记、不记都明说，旧版被控端忽略。
  // 不再带 privacy：盖不盖隐私屏由被控端记下的开关定（docs/11 第 4.4 节，0.9.33 起）
  assert.deepEqual(obj(unlockEvent('u1', 'p@ss 中文"引号', true)), {
    t: 'unlock',
    id: 'u1',
    p: 'p@ss 中文"引号',
    save: true,
  });
  assert.deepEqual(obj(unlockEvent('u2', 'x', false)), { t: 'unlock', id: 'u2', p: 'x', save: false });
  // 被控端不认"记住密码"时不带 save
  assert.deepEqual(obj(unlockEvent('u5', 'x', null)), { t: 'unlock', id: 'u5', p: 'x' });
  // 用电脑记下的密码：不带 p、不带 save、不带 privacy
  assert.deepEqual(obj(savedUnlockEvent('u3')), { t: 'unlock', id: 'u3', saved: true });
});

test('审批消息符合 2.7 节', () => {
  const list = parseAs(
    `{"type":"approvals","host":"pc-1","list":[
      {"id":"aaaa","kind":"permission","title":"会话","cwd":"F:\\\\p","agent":"","tool":"Bash","description":"删目录",
       "params":[{"key":"command","value":"rm -rf build"}],"complete":false,"questions":[],"createdAt":5},
      {"id":"bbbb","kind":"ask","title":"t","questions":[{"question":"选哪个？","header":"方案","multiSelect":true,
       "options":[{"label":"A","description":"甲"}]}]},
      {"kind":"ask"}]}`,
    'approvals',
  );
  assert.equal(list.host, 'pc-1');
  assert.equal(list.list.length, 2);
  const p = list.list[0];
  assert.equal(p.kind, 'permission');
  assert.equal(p.cwd, 'F:\\p');
  assert.deepEqual(p.params, [{ key: 'command', value: 'rm -rf build' }]);
  assert.equal(p.complete, false);
  assert.equal(p.createdAt, 5);
  const q = list.list[1];
  assert.equal(q.kind, 'ask');
  assert.equal(q.complete, true);
  assert.deepEqual(q.questions[0], {
    question: '选哪个？',
    header: '方案',
    multiSelect: true,
    options: [{ label: 'A', description: '甲' }],
  });

  // 托管的会话里到点会自动处理（被控端 0.9.72 起）；没带、格式不对的是 null
  const auto = parseAs(
    `{"type":"approvals","host":"pc-1","list":[{"id":"a","auto":{"at":1795051127204,"text":"自动允许"}},
      {"id":"b"},{"id":"c","auto":{"at":"x","text":"y"}},{"id":"d","auto":{"at":5}},{"id":"e","auto":"y"}]}`,
    'approvals',
  );
  assert.deepEqual(auto.list.map((x) => x.auto), [{ at: 1795051127204, text: '自动允许' }, null, null, null, null]);

  const allow = obj(approvalAnswerMessage('pc-1', 'aaaa', 'r1', 'allow', '', null));
  assert.equal(allow['type'], 'approval-answer');
  assert.equal(allow['choice'], 'allow');
  assert.ok(!('answers' in allow));
  const ans = obj(approvalAnswerMessage('pc-1', 'bbbb', 'r2', 'allow', '', { '单选？': 'A', '多选？': ['甲', '乙'] }));
  assert.deepEqual(ans['answers'], { '单选？': 'A', '多选？': ['甲', '乙'] });

  assert.deepEqual(parseIncoming('{"type":"approval-result","host":"pc-1","id":"aaaa","req":"r1","ok":false,"code":"gone"}'), {
    type: 'approval-result',
    host: 'pc-1',
    id: 'aaaa',
    req: 'r1',
    ok: false,
    code: 'gone',
  });
});

test('Codex 仅提醒兼容旧版工具名，不影响桌面卡片和钩子提问', () => {
  const base = { kind: 'ask', provider: 'codex', tool: '会话提醒' };
  const cases = [
    { codexNotice: true, tool: '提醒' }, {}, { codexNotice: false }, { codexCard: true },
    { tool: 'request_user_input' }, { tool: 'request_user_input', codexNotice: 'true' },
    { provider: 'claude', codexNotice: true }, { kind: 'permission', codexNotice: true },
  ];
  const list = cases.map((flags, i) => ({ id: String(i), ...base, ...flags }));
  const items = parseAs(JSON.stringify({ type: 'approvals', host: 'pc', list }), 'approvals').list;
  assert.deepEqual(items.map(isCodexNotice), [true, true, false, false, false, false, false, false]);
  assert.ok(isCodexCard(items[3]));
});

test('旧版 Codex 桌面问题卡片只接受原题选项，其他审批保留旧行为', () => {
  const list = parseAs(
    `{"type":"approvals","host":"pc","list":[
      {"id":"card","kind":"ask","provider":"codex","codexCard":true,"questions":[
        {"question":"选哪项？","options":[{"label":"一"},{"label":"二"},{"label":"三"}]}]},
      {"id":"old","kind":"ask","provider":"codex"},
      {"id":"invalid","kind":"ask","provider":"codex","codexCard":"true"},
      {"id":"other","kind":"ask","provider":"claude","codexCard":true},
      {"id":"permission","kind":"permission","provider":"codex","codexCard":true}]}`,
    'approvals',
  );
  assert.deepEqual(list.list.map(isCodexCard), [true, false, false, false, false]);
  const card = list.list[0];
  assert.equal(allowsCodexFreeText(card), false);
  assert.equal(codexCardAnswers(card, [[]], ['自填']), null);
  assert.equal(codexCardAnswers(card, []), null);
  assert.equal(codexCardAnswers(card, [['自由输入']]), null);
  assert.equal(codexCardAnswers(card, [['一', '二']]), null);
  assert.equal(codexCardAnswers({ ...card, complete: false }, [['二']]), null);
  const answers = codexCardAnswers(card, [['三']]);
  assert.deepEqual(answers, { '选哪项？': '三' });
  assert.deepEqual(obj(approvalAnswerMessage('pc', card.id, 'r1', 'allow', '', answers))['answers'], answers);
  assert.ok(!('answers' in obj(approvalAnswerMessage('pc', card.id, 'r2', 'deny', '', null))));
});

test('Codex 只有主机明确允许的完整单题单选卡可自填', () => {
  const q = { question: '你的意见？', options: [{ label: '一' }, { label: '二' }] };
  const card = { kind: 'ask', provider: 'codex', codexCard: true, codexFreeText: true, complete: true, questions: [q] };
  const variants = [
    {}, { codexFreeText: 'true' }, { codexFreeText: 1 }, { codexFreeText: false },
    { complete: false }, { provider: 'claude' }, { codexCard: false }, { kind: 'permission' },
    { questions: [] }, { questions: [q, { ...q, question: '第二题' }] },
    { questions: [{ ...q, multiSelect: true }] }, { questions: [{ ...q, options: q.options.slice(1) }] },
    { questions: [{ ...q, options: [q.options[0], q.options[0]] }] },
  ];
  const list = variants.map((fields, i) => ({ ...card, id: String(i), ...fields }));
  const items = parseAs(JSON.stringify({ type: 'approvals', host: 'pc', list }), 'approvals').list;
  assert.equal(items.length, variants.length);
  assert.equal(allowsCodexFreeText(items[0]), true);
  for (const item of items.slice(1)) {
    assert.equal(allowsCodexFreeText(item), false, item.id);
    assert.equal(codexCardAnswers(item, [[]], ['新回答']), null, item.id);
  }
});

test('Codex 自填与原选项互斥，保留中文换行，按 UTF-16 校验并传原题', () => {
  const card = parseAs(`{"type":"approvals","host":"pc","list":[{
    "id":"card","kind":"ask","provider":"codex","codexCard":true,"codexFreeText":true,"complete":true,
    "questions":[{"question":"你的意见？","options":[{"label":"一"},{"label":"二"}]}]}]}`, 'approvals').list[0];
  assert.equal(codexCardAnswers(card, [[]]), null);
  assert.equal(codexCardAnswers(card, [[]], [' \n ']), null);
  assert.equal(codexCardAnswers(card, [['一']], ['另一个回答']), null);
  assert.deepEqual(codexCardAnswers(card, [['二']], ['']), { '你的意见？': '二' });
  assert.deepEqual(codexCardAnswers(card, [[]], [' 二 ']), { '你的意见？': '二' });
  const max = '🙂'.repeat(1000);
  assert.deepEqual(codexCardAnswers(card, [[]], [max]), { '你的意见？': max });
  assert.equal(codexCardAnswers(card, [[]], [max + '中']), null);
  const answers = codexCardAnswers(card, [[]], ['  先检查\n等我确认。 \n']);
  assert.deepEqual(obj(approvalAnswerMessage('pc', card.id, 'r1', 'allow', '', answers))['answers'],
    { '你的意见？': '先检查\n等我确认。' });
  assert.ok(!('answers' in obj(approvalAnswerMessage('pc', card.id, 'r2', 'deny', '', null))));
});

test('升级相关消息', () => {
  const sha = 'a'.repeat(64);
  assert.deepEqual(
    parseAppUpdate(
      `{"package":"com.remoteclaude.android","versionCode":8,"versionName":"0.7.0","notes":"修了些问题","size":1234,"sha256":"${sha.toUpperCase()}","url":"/download/android/RemoteClaude-0.7.0.apk"}`,
    ),
    {
      packageName: 'com.remoteclaude.android',
      versionCode: 8,
      versionName: '0.7.0',
      notes: '修了些问题',
      size: 1234,
      sha256: sha,
      url: '/download/android/RemoteClaude-0.7.0.apk',
    },
  );
  // 没有哈希、地址不是本服务器的下载路径、没有包名，都不认
  assert.equal(parseAppUpdate('{"package":"p","versionCode":8,"url":"/download/android/x.apk"}'), null);
  assert.equal(parseAppUpdate(`{"package":"p","versionCode":8,"sha256":"${sha}","url":"https://evil.example/x.apk"}`), null);
  assert.equal(parseAppUpdate(`{"versionCode":8,"sha256":"${sha}","url":"/download/android/x.apk"}`), null);

  assert.deepEqual(obj(hostUpdateMessage('pc-1', 'install')), { type: 'host-update', host: 'pc-1', op: 'install' });
  assert.deepEqual(
    parseIncoming('{"type":"host-update-state","host":"pc-1","version":"0.7.0","status":"downloading","newVersion":"0.7.1","percent":35}'),
    { type: 'host-update-state', host: 'pc-1', state: { version: '0.7.0', status: 'downloading', newVersion: '0.7.1', percent: 35 } },
  );
  // 百分比限制在 0 到 100
  const over = parseAs('{"type":"host-update-state","host":"pc-1","percent":250}', 'host-update-state');
  assert.equal(over.state.percent, 100);
  assert.equal(over.state.status, 'idle');
});

test('会话消息符合 2.5 节', () => {
  assert.deepEqual(obj(listSessionsMessage('pc-1')), { type: 'list-sessions', host: 'pc-1' });
  assert.deepEqual(obj(openSessionMessage('pc-1', 'local_ab-12', 's1')), {
    type: 'open-session',
    host: 'pc-1',
    session: 'local_ab-12',
    req: 's1',
  });
  assert.deepEqual(obj(newSessionMessage('pc-1', 'env-9', 's2')), { type: 'new-session', host: 'pc-1', env: 'env-9', req: 's2' });

  const sessions = parseAs(
    `{"type":"sessions","host":"pc-1","available":true,"groups":[
      {"key":"env:e1","name":"RemoteClaude","folder":"F:\\\\SVN\\\\RC","env":"e1","sessions":[
        {"id":"local_1","title":"远程控制","at":1795051127204,"open":true},{"title":"缺 id 的跳过"},
        {"id":"local_2","title":"托管的","at":2,"open":false,"managed":"self"},
        {"id":"local_3","title":"跟着的","at":1,"open":false,"managed":"parent","managedBy":"托管的"}]},
      {"key":"dir:x","name":"GitProjects","folder":"E:\\\\Git","env":null,"sessions":[]},
      {"name":"缺 key 的组跳过"}]}`,
    'sessions',
  );
  assert.equal(sessions.host, 'pc-1');
  assert.equal(sessions.available, true);
  assert.deepEqual(sessions.groups, [
    {
      key: 'env:e1',
      name: 'RemoteClaude',
      folder: 'F:\\SVN\\RC',
      env: 'e1',
      sessions: [
        { id: 'local_1', title: '远程控制', at: 1795051127204, open: true, managed: '', managedBy: '' },
        { id: 'local_2', title: '托管的', at: 2, open: false, managed: 'self', managedBy: '' },
        { id: 'local_3', title: '跟着的', at: 1, open: false, managed: 'parent', managedBy: '托管的' },
      ],
    },
    { key: 'dir:x', name: 'GitProjects', folder: 'E:\\Git', env: null, sessions: [] },
  ]);
  const none = parseAs('{"type":"sessions","host":"pc-1","available":false,"reason":"no-claude","groups":[]}', 'sessions');
  assert.equal(none.reason, 'no-claude');
  assert.equal(none.available, false);

  assert.deepEqual(
    parseIncoming('{"type":"session-opened","host":"pc-1","req":"s2","hwnd":42,"title":"新会话","created":true,"envOk":false}'),
    { type: 'session-opened', host: 'pc-1', req: 's2', hwnd: 42, title: '新会话', created: true, envOk: false, codexSession: null },
  );
  // 打开已有会话的回执不带 envOk，当作选好了
  assert.deepEqual(parseIncoming('{"type":"session-opened","host":"pc-1","req":"s1","hwnd":7,"title":"t","created":false}'), {
    type: 'session-opened',
    host: 'pc-1',
    req: 's1',
    hwnd: 7,
    title: 't',
    created: false,
    envOk: true,
    codexSession: null,
  });
  assert.equal(parseIncoming('{"type":"session-opened","host":"pc-1","req":"s1"}'), null);
  assert.deepEqual(parseIncoming('{"type":"session-failed","host":"pc-1","req":"s1","code":"locked"}'), {
    type: 'session-failed',
    host: 'pc-1',
    req: 's1',
    code: 'locked',
  });
});

test('核验后的 Codex 会话随窗口 select 发送，手选窗口或整屏不带绑定', () => {
  const codexSession = 'codex:01949b23-8fff-7f6b-96af-360f22e9cd44';
  const opened = (id: unknown) => parseAs(JSON.stringify({
    type: 'session-opened', host: 'pc', req: 's1', hwnd: 9, codexSession: id,
  }), 'session-opened');
  const bound = opened(codexSession);
  assert.equal(bound.codexSession, codexSession);
  const select = (unlock = false, screen = 0) => obj(selectMessage('pc', bound.hwnd, unlock, screen, false, bound.codexSession));
  assert.deepEqual(select(), { type: 'select', host: 'pc', hwnd: 9, codexSession });
  assert.equal('codexSession' in select(true), false);
  assert.equal('codexSession' in select(false, 2), false);
  assert.equal(opened(1).codexSession, null);
  assert.equal(opened('local_1').codexSession, null);
  assert.deepEqual(parseChannelMessage('{"t":"err","code":"codex-changed"}'), { t: 'err', code: 'codex-changed' });
});

test('只有打开已有 Codex 聊天延长等待，草稿和 Claude 保持一分钟', () => {
  assert.equal(sessionOpenTimeoutMs('codex:01949b23-8fff-7f6b-96af-360f22e9cd44'), 190000);
  for (const id of [null, 'local_1', 'codex:new', 'codex:project:test']) {
    assert.equal(sessionOpenTimeoutMs(id), 60000);
  }
});

test('独立窗口通知仅跟随当前原窗口，新建或历史聊天的重连都带回核验过的会话编号', () => {
  const id = 'codex:01949b23-8fff-7f6b-96af-360f22e9cd44';
  const result = { type: 'selected', host: 'pc', previousHwnd: 5, hwnd: 9, codex: true, codexSession: id };
  const msg = parseAs(JSON.stringify(result), 'selected');
  assert.equal(followsCodex(msg, 5, 5, null), true);
  assert.equal(followsCodex(msg, 5, 5, id), true);
  assert.equal(followsCodex(msg, 5, 4, null), false);
  assert.equal(followsCodex(msg, 4, 5, null), false);
  assert.equal(followsCodex(msg, 5, 5, 'codex:other'), false);
  assert.deepEqual(obj(selectMessage('pc', msg.hwnd, false, 0, false, msg.codexSession)), {
    type: 'select', host: 'pc', hwnd: 9, codexSession: id,
  });
  for (const patch of [{ codex: false }, { screen: 1 }, { previousHwnd: true }, { previousHwnd: 5.5 },
    { hwnd: 0 }, { hwnd: 5 }, { codexSession: 'codex:new' }, { codexSession: undefined }]) {
    assert.equal(parseIncoming(JSON.stringify({ ...result, ...patch })), null);
  }
  const ordinary = parseAs('{"type":"selected","host":"pc","hwnd":9,"codex":true}', 'selected');
  assert.equal(followsCodex(ordinary, 5, 5, null), false);
});

test('Codex 仅明确允许的独立窗口显示关闭按钮，保留原始标题发回主机', () => {
  const list = [true, false, undefined, 'true'].map((closable, i) =>
    ({ hwnd: i + 1, codex: true, title: 'Codex · 项目', closable }));
  const parsed = parseAs(JSON.stringify({ type: 'windows', host: 'pc', list }), 'windows');
  assert.ok(parsed.list.every((w) => w.codex));
  const targets = parsed.list.filter((w) => WindowClose.showButton(w.codex, w.closable));
  assert.deepEqual(targets.map((w) => w.hwnd), [1]);
  const [w] = targets;
  assert.equal(obj(closeWindowMessage('pc', w.hwnd, w.title, 'c1')).title, 'Codex · 项目');
  assert.equal(WindowClose.showButton(false, null), true);
  assert.equal(WindowClose.showButton(false, false), false);
  assert.match(WindowClose.resultText(true, '', w.title, true), /聊天记录已保留/);
  for (const code of ['not-closable', 'codex-changed', 'locked']) {
    assert.equal(WindowClose.removesCard(false, code), false);
    assert.doesNotMatch(WindowClose.resultText(false, code, w.title, true), /Claude/);
  }
});

test('关闭窗口的消息', () => {
  // 0.9.1 起的被控端在窗口列表里标出能不能关；旧版本没有这个字段，解析成 null
  const list = parseAs(
    `{"type":"windows","host":"pc-1","list":[
      {"hwnd":1,"title":"Claude","minimized":false,"width":900,"height":700,"thumb":null,"closable":false},
      {"hwnd":2,"title":"通知声音提醒功能","minimized":false,"width":850,"height":1391,"thumb":null,"closable":true},
      {"hwnd":3,"title":"旧被控端","minimized":false,"width":850,"height":1391,"thumb":null}]}`,
    'windows',
  );
  assert.deepEqual(
    list.list.map((w) => w.closable),
    [false, true, null],
  );

  assert.deepEqual(obj(closeWindowMessage('pc-1', 4524954, '已打开卡片加关闭按钮', 'c3')), {
    type: 'close-window',
    host: 'pc-1',
    hwnd: 4524954,
    title: '已打开卡片加关闭按钮',
    req: 'c3',
  });

  assert.deepEqual(parseIncoming('{"type":"close-window-result","host":"pc-1","req":"c3","hwnd":4524954,"ok":true}'), {
    type: 'close-window-result',
    host: 'pc-1',
    req: 'c3',
    hwnd: 4524954,
    ok: true,
    code: '',
  });
  assert.deepEqual(parseIncoming('{"type":"close-window-result","host":"pc-1","req":"c4","hwnd":9,"ok":false,"code":"changed"}'), {
    type: 'close-window-result',
    host: 'pc-1',
    req: 'c4',
    hwnd: 9,
    ok: false,
    code: 'changed',
  });
  // 失败却没给原因的，当作 failed
  assert.deepEqual(parseIncoming('{"type":"close-window-result","host":"pc-1","req":"c5","ok":false}'), {
    type: 'close-window-result',
    host: 'pc-1',
    req: 'c5',
    hwnd: 0,
    ok: false,
    code: 'failed',
  });
});

test('host-state 和不连画面的命令符合 2.9 节', () => {
  assert.deepEqual(
    parseIncoming('{"type":"host-state","host":"pc-1","lock":{"locked":true,"unlock":true},"tile":{"available":true,"paused":false},"key":"MIIB"}'),
    {
      type: 'host-state',
      host: 'pc-1',
      state: {
        lock: { locked: true, unlockAvailable: true, unlockUntrusted: false, saved: false },
        tile: { available: true, paused: false },
        key: 'MIIB',
        privacy: false,
        canRemember: false,
      },
    },
  );
  // 被控端刚启动、公钥还没生成好时不带 key；缺的字段都当 false
  assert.deepEqual(parseIncoming('{"type":"host-state","host":"pc-1","lock":{"locked":false},"key":""}'), {
    type: 'host-state',
    host: 'pc-1',
    state: {
      lock: { locked: false, unlockAvailable: false, unlockUntrusted: false, saved: false },
      tile: { available: false, paused: false },
      key: null,
      privacy: false,
      canRemember: false,
    },
  });
  assert.deepEqual(parseAs('{"type":"host-state","host":"pc-1","lock":{"locked":true,"unlock":false,"untrusted":true}}', 'host-state').state.lock, {
    locked: true,
    unlockAvailable: false,
    unlockUntrusted: true,
    saved: false,
  });
  assert.deepEqual(parseAs('{"type":"host-state","host":"pc-1","tile":{"paused":true}}', 'host-state').state.tile, {
    available: false,
    paused: true,
  });
  // 记着解锁密码（lock.saved）、隐私屏开着（privacy，0.9.33 起是记下的开关、锁着时也带），被控端 0.9.32 起；
  // 旧版没有这两个字段，当作没有
  const saved = parseAs('{"type":"host-state","host":"pc-1","lock":{"locked":true,"unlock":true,"saved":true},"privacy":true}', 'host-state');
  assert.equal(saved.state.lock.saved, true);
  assert.equal(saved.state.privacy, true);
  // 0.9.32 起的 host-state 总带布尔的 privacy，拿它认"记住密码"能不能用；关着也算
  assert.equal(saved.state.canRemember, true);
  assert.equal(parseAs('{"type":"host-state","host":"pc-1","privacy":false}', 'host-state').state.canRemember, true);
  assert.equal(parseAs('{"type":"host-state","host":"pc-1","lock":{"locked":true,"unlock":false,"saved":true}}', 'host-state').state.lock.saved, false);
  const odd = parseAs('{"type":"host-state","host":"pc-1","privacy":"yes"}', 'host-state').state;
  assert.equal(odd.privacy, false);
  assert.equal(odd.canRemember, false);

  const arrange = obj(hostCmdMessage('pc-1', 'arrange'));
  assert.deepEqual(Object.keys(arrange).sort(), ['host', 'op', 'type']);
  assert.deepEqual(arrange, { type: 'host-cmd', host: 'pc-1', op: 'arrange' });
  const unlock = obj(hostCmdMessage('pc-1', 'unlock', 'u1', 'QUJD'));
  assert.deepEqual([unlock['op'], unlock['req'], unlock['enc']], ['unlock', 'u1', 'QUJD']);
  assert.deepEqual(Object.keys(unlock).sort(), ['enc', 'host', 'op', 'req', 'type'], '没给的附加字段不带');
  // 解锁时记住密码；用记下的密码时不带 enc（被控端 0.9.32 起）。
  // 都不带 privacy：盖不盖隐私屏由被控端记下的开关定（docs/11 第 4.4 节，0.9.33 起）
  assert.deepEqual(obj(hostCmdMessage('pc-1', 'unlock', 'u2', 'QUJD', { save: false })), {
    type: 'host-cmd',
    host: 'pc-1',
    op: 'unlock',
    req: 'u2',
    enc: 'QUJD',
    save: false,
  });
  assert.deepEqual(Object.keys(obj(hostCmdMessage('pc-1', 'unlock', 'u6', 'QUJD', {}))).sort(), [
    'enc',
    'host',
    'op',
    'req',
    'type',
  ]);
  assert.deepEqual(obj(hostCmdMessage('pc-1', 'unlock', 'u3', null, { saved: true })), {
    type: 'host-cmd',
    host: 'pc-1',
    op: 'unlock',
    req: 'u3',
    saved: true,
  });
  // 隐私屏开关、忘掉记下的密码、结束控制（docs/11）
  assert.deepEqual(obj(hostCmdMessage('pc-1', 'privacy', 'p1', null, { on: true })), {
    type: 'host-cmd',
    host: 'pc-1',
    op: 'privacy',
    req: 'p1',
    on: true,
  });
  assert.equal(obj(hostCmdMessage('pc-1', 'privacy', 'p2', null, { on: false }))['on'], false);
  assert.deepEqual(obj(hostCmdMessage('pc-1', 'managed', 'g1', null, { session: 'local_1', on: true })), {
    type: 'host-cmd',
    host: 'pc-1',
    op: 'managed',
    req: 'g1',
    session: 'local_1',
    on: true,
  });
  assert.deepEqual(obj(hostCmdMessage('pc-1', 'forget-password', 'f1', null, {})), {
    type: 'host-cmd',
    host: 'pc-1',
    op: 'forget-password',
    req: 'f1',
  });
  assert.deepEqual(obj(hostCmdMessage('pc-1', 'release')), { type: 'host-cmd', host: 'pc-1', op: 'release' });

  assert.deepEqual(parseIncoming('{"type":"host-cmd-result","host":"pc-1","req":"u1","op":"unlock","ok":true}'), {
    type: 'host-cmd-result',
    host: 'pc-1',
    req: 'u1',
    op: 'unlock',
    ok: true,
    code: '',
    listing: null,
    mkdirPath: null,
    newEnv: null,
  });
  assert.deepEqual(parseIncoming('{"type":"host-cmd-result","host":"pc-1","req":"u2","op":"unlock","ok":false,"code":"still-locked"}'), {
    type: 'host-cmd-result',
    host: 'pc-1',
    req: 'u2',
    op: 'unlock',
    ok: false,
    code: 'still-locked',
    listing: null,
    mkdirPath: null,
    newEnv: null,
  });
  assert.equal(parseAs('{"type":"host-cmd-result","host":"pc-1","req":"u4","op":"unlock","ok":false,"code":"saved-wrong"}', 'host-cmd-result').code, 'saved-wrong');
  assert.deepEqual(parseIncoming('{"type":"host-cmd-result","host":"pc-1","req":"u3","ok":false}'), {
    type: 'host-cmd-result',
    host: 'pc-1',
    req: 'u3',
    op: '',
    ok: false,
    code: 'failed',
    listing: null,
    mkdirPath: null,
    newEnv: null,
  });
});

test('新建环境的三条命令和回执符合 2.9 节', () => {
  // 成功的回执按 op 解析出结果，别的两项是 null
  const dirs = parseAs(
    String.raw`{"type":"host-cmd-result","host":"pc-1","req":"d1","op":"list-dirs","ok":true,"path":"F:\\Work","parent":"F:\\","dirs":["a"],"trusted":true}`,
    'host-cmd-result',
  );
  assert.deepEqual(dirs.listing, { path: 'F:\\Work', parent: 'F:\\', dirs: ['a'], more: false, trusted: true, envs: [], places: [] });
  assert.equal(dirs.mkdirPath, null);
  assert.equal(dirs.newEnv, null);
  const made = parseAs(String.raw`{"type":"host-cmd-result","host":"pc-1","req":"m1","op":"mkdir","ok":true,"path":"F:\\Work\\新项目"}`, 'host-cmd-result');
  assert.equal(made.mkdirPath, 'F:\\Work\\新项目');
  assert.equal(made.listing, null);
  assert.equal(made.newEnv, null);
  const env = parseAs(
    '{"type":"host-cmd-result","host":"pc-1","req":"s1","op":"new-env","ok":true,"hwnd":42,"title":"新会话","env":"新项目","envOk":true,"trustPending":false}',
    'host-cmd-result',
  );
  assert.deepEqual(env.newEnv, { hwnd: 42, title: '新会话', env: '新项目', envOk: true, trustPending: false });
  assert.equal(env.listing, null);
  assert.equal(env.mkdirPath, null);
  // 失败的回执不带结果（旧版被控端回 bad-op）
  const old = parseAs('{"type":"host-cmd-result","host":"pc-1","req":"d2","op":"list-dirs","ok":false,"code":"bad-op"}', 'host-cmd-result');
  assert.deepEqual([old.ok, old.code, old.listing], [false, 'bad-op', null]);
  assert.equal(parseAs('{"type":"host-cmd-result","host":"pc-1","req":"s2","op":"new-env","ok":false,"code":"busy","hwnd":1}', 'host-cmd-result').newEnv, null);
  // 说是成功、内容却不对：列目录没有 path、新建环境没有窗口句柄
  assert.equal(parseAs('{"type":"host-cmd-result","host":"pc-1","req":"d3","op":"list-dirs","ok":true}', 'host-cmd-result').listing, null);
  assert.equal(parseAs('{"type":"host-cmd-result","host":"pc-1","req":"s3","op":"new-env","ok":true,"title":"x"}', 'host-cmd-result').newEnv, null);

  assert.equal(
    listDirsMessage('pc-1', 'F:\\Work', 'd1'),
    String.raw`{"type":"host-cmd","host":"pc-1","op":"list-dirs","req":"d1","path":"F:\\Work"}`,
  );
  assert.equal(
    makeDirMessage('pc-1', 'F:\\Work', '新项目', 'm1'),
    String.raw`{"type":"host-cmd","host":"pc-1","op":"mkdir","req":"m1","path":"F:\\Work","name":"新项目"}`,
  );
  assert.equal(
    newEnvMessage('pc-1', 'F:\\Work\\新项目', '新项目', true, 's1'),
    String.raw`{"type":"host-cmd","host":"pc-1","op":"new-env","req":"s1","folder":"F:\\Work\\新项目","name":"新项目","trust":true}`,
  );
  // 信任过的文件夹不带 trust
  assert.equal(
    newEnvMessage('pc-1', 'F:\\Work', 'Work', false, 's2'),
    String.raw`{"type":"host-cmd","host":"pc-1","op":"new-env","req":"s2","folder":"F:\\Work","name":"Work"}`,
  );
});

test('推送令牌登记', () => {
  assert.deepEqual(obj(pushRegisterMessage('tk')), { type: 'push-register', platform: 'harmony', token: 'tk' });
  assert.deepEqual(obj(pushUnregisterMessage('tk')), { type: 'push-unregister', token: 'tk' });
  assert.deepEqual(parseIncoming('{"type":"push-register-result","ok":true}'), { type: 'push-register-result', ok: true, code: '' });
  assert.deepEqual(parseIncoming('{"type":"push-register-result","ok":false}'), {
    type: 'push-register-result',
    ok: false,
    code: 'failed',
  });
});

// ------------------------------------------------------------------ 看整个桌面（协议 2.11）

test('窗口列表里的显示器', () => {
  const msg = parseAs(
    `{"type":"windows","host":"pc-1","thumbs":"done","list":[],"desktop":"on","screens":[
      {"screen":3,"title":"屏幕 3","name":"Q2490W1","primary":true,"width":2560,"height":1440,"x":0,"y":0,"thumb":"data:image/jpeg;base64,AAAA"},
      {"screen":1,"title":"屏幕 1","name":"U2790B","primary":false,"width":3840,"height":2160,"x":2560,"y":-234,"guarded":true,"thumb":null},
      {"title":"缺编号，应忽略"}]}`,
    'windows',
  );
  assert.equal(msg.desktop, 'on');
  assert.deepEqual(msg.screens.map((s) => s.screen), [3, 1]);
  assert.equal(msg.screens[0].primary, true);
  assert.equal(msg.screens[0].guarded, false);
  assert.equal(msg.screens[0].thumb, 'data:image/jpeg;base64,AAAA');
  assert.equal(msg.screens[1].guarded, true);
  assert.equal(msg.screens[1].thumb, null);
  assert.equal(msg.screens[1].width, 3840);
  assert.equal(msg.screens[1].name, 'U2790B');
});

test('显示器缺标题时叫"屏幕 N"，编号不对的丢掉，缩略图不是图片的 data URL 时丢掉', () => {
  const msg = parseAs(
    `{"type":"windows","host":"pc-1","list":[],"desktop":"on","screens":[
      {"screen":2,"thumb":"javascript:alert(1)"},{"screen":0},{"screen":-1},{"screen":"1"}]}`,
    'windows',
  );
  assert.deepEqual(msg.screens, [
    { screen: 2, title: '屏幕 2', name: '', primary: false, width: 0, height: 0, guarded: false, thumb: null },
  ]);
});

test('没要显示器时的窗口列表不带 desktop', () => {
  const msg = parseAs('{"type":"windows","host":"pc-1","list":[]}', 'windows');
  assert.equal(msg.desktop, null);
  assert.deepEqual(msg.screens, []);
  const off = parseAs('{"type":"windows","host":"pc-1","list":[],"desktop":"off","screens":[]}', 'windows');
  assert.equal(off.desktop, 'off');
});

test('只在想要时才要显示器列表', () => {
  assert.equal('screens' in obj(listMessage('pc')), false);
  assert.equal(obj(listMessage('pc', false))['screens'], undefined);
  assert.deepEqual(obj(listMessage('pc', true)), { type: 'list', host: 'pc', thumbs: 'later', screens: true });
});

test('看显示器的 select 带 screen 不带 hwnd', () => {
  assert.deepEqual(obj(selectMessage('pc', 0, true, 2, true)), {
    type: 'select',
    host: 'pc',
    screen: 2,
    unlock: true,
    guardOff: true,
  });
  // 没同意关防录屏时不带 guardOff；看窗口时也不带
  assert.deepEqual(obj(selectMessage('pc', 0, false, 2)), { type: 'select', host: 'pc', screen: 2 });
  assert.deepEqual(obj(selectMessage('pc', 123, false, 0, true)), { type: 'select', host: 'pc', hwnd: 123 });
});

test('offer、selected 的 Codex 来源优先于标题，旧版只兼容指定窗口标题', () => {
  const initial = parseAs('{"type":"offer","host":"pc","sdp":{"type":"offer","sdp":"v=0"},"hwnd":7,"title":"项目","codex":true}', 'offer');
  assert.equal(initial.codex, true);
  assert.equal(isCodexWindow(initial.hwnd, initial.title, initial.screen, initial.codex), true);
  const changed = parseAs('{"type":"selected","host":"pc","hwnd":8,"title":"Codex · 项目","codex":false}', 'selected');
  assert.equal(changed.codex, false);
  assert.equal(isCodexWindow(changed.hwnd, changed.title, changed.screen, changed.codex), false);
  assert.equal(isCodexWindow(7, 'Codex', 0, null), true);
  assert.equal(isCodexWindow(7, 'Codex · 项目', 0, null), true);
  assert.equal(isCodexWindow(7, 'Codex 项目', 0, null), false);
  assert.equal(isCodexWindow(7, 'Codex', 1, true), false);
  assert.equal(isCodexWindow(0, 'Codex', 0, null), false);
});

test('offer、selected、error 里的显示器编号', () => {
  const offer = parseAs('{"type":"offer","host":"pc","sdp":{"type":"offer","sdp":"v=0"},"hwnd":0,"title":"屏幕 1","screen":1}', 'offer');
  assert.equal(offer.screen, 1);
  assert.equal(offer.hwnd, 0);
  assert.deepEqual(parseIncoming('{"type":"selected","host":"pc","hwnd":0,"title":"屏幕 3","screen":3}'), {
    type: 'selected',
    host: 'pc',
    hwnd: 0,
    title: '屏幕 3',
    screen: 3,
    codex: null,
  });
  assert.equal(parseAs('{"type":"selected","host":"pc","hwnd":9,"title":"会话"}', 'selected').screen, 0);
  assert.deepEqual(parseIncoming('{"type":"error","host":"pc","code":"guard-on","screen":1}'), {
    type: 'error',
    host: 'pc',
    code: 'guard-on',
    screen: 1,
  });
  assert.equal(parseAs('{"type":"error","host":"pc","code":"capture-failed"}', 'error').screen, 0);
});

test('Win 键和系统键', () => {
  assert.equal(MOD_WIN, 8);
  assert.deepEqual(obj(keyEvent('d', MOD_WIN)), { t: 'k', k: 'd', m: 8 });
  assert.deepEqual(obj(keyEvent(KEY_META, 0)), { t: 'k', k: 'Meta', m: 0 });
  assert.deepEqual(obj(keyEvent(KEY_CONTEXT_MENU, 0)), { t: 'k', k: 'ContextMenu', m: 0 });
});
