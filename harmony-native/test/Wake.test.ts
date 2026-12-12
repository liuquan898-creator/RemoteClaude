// 开机器（协议 2.12，docs/14）的提示条、回执提示、配对步骤。条件和文字照网页端 web/app.js 的 offlineBanner、WAKE_ERROR_TEXT、onWakerCode
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Wake } from '../entry/src/main/ets/logic/Wake';
import type { OfflineBanner } from '../entry/src/main/ets/logic/Wake';
import type { WakerInfo } from '../entry/src/main/ets/protocol/Protocol';

const ONLINE_WAKER: WakerInfo = { id: 'esp32-a', name: '书房开机器', online: true };
const OFFLINE_WAKER: WakerInfo = { id: 'esp32-b', name: '客厅开机器', online: false };

interface BannerArgs {
  connected?: boolean;
  hostName?: string | null;
  online?: boolean;
  wake?: boolean;
  wakers?: WakerInfo[];
  busy?: boolean;
  sent?: boolean;
  failed?: boolean;
}

function banner(a: BannerArgs = {}): OfflineBanner {
  return Wake.banner(
    a.connected ?? true,
    a.hostName === undefined ? '书房' : a.hostName,
    a.online ?? false,
    a.wake ?? true,
    a.wakers ?? [ONLINE_WAKER],
    a.busy ?? false,
    a.sent ?? false,
    a.failed ?? false,
  );
}

test('提示条什么时候显示', () => {
  assert.equal(banner().show, true);
  // 账号下有开机器、这台电脑却开不了（服务器不知道网卡地址，或者开机器都不在线）：也显示，说明原因
  assert.equal(banner({ wake: false }).show, true);
  // 旧服务器（没有 wake、没有 wakers）、没用开机器：和原来一样不显示
  assert.equal(banner({ wake: false, wakers: [] }).show, false);
  // 电脑在线（即使带着 wake）、没选电脑、和服务器断开：不显示
  assert.equal(banner({ online: true }).show, false);
  assert.equal(banner({ hostName: null }).show, false);
  assert.equal(banner({ connected: false }).show, false);
  // 能开机但 wakers 是空的（不该出现，照网页的条件也显示）
  assert.equal(banner({ wakers: [] }).show, true);
});

test('能开机：标题、说明、"开机"按钮', () => {
  assert.deepEqual(banner(), {
    show: true,
    title: '电脑「书房」不在线',
    note: '可以让家里的开机器把它打开',
    button: true,
    buttonText: '开机',
    buttonEnabled: true,
  });
});

test('开不了机：没有按钮，说明原因', () => {
  const noMac = banner({ wake: false, wakers: [OFFLINE_WAKER, ONLINE_WAKER] });
  assert.equal(noMac.title, '电脑「书房」不在线');
  assert.equal(noMac.note, '服务器还不知道它的网卡地址：电脑开着时运行一次新版被控端就行');
  assert.equal(noMac.button, false);
  const noWaker = banner({ wake: false, wakers: [OFFLINE_WAKER] });
  assert.equal(noWaker.note, '开机器不在线，开不了机');
  assert.equal(noWaker.button, false);
});

test('正在开：按钮写"开机中…"、不能点', () => {
  const asking = banner({ busy: true });
  assert.equal(asking.title, '电脑「书房」正在开机');
  assert.equal(asking.note, '正在让开机器发开机信号…');
  assert.equal(asking.button, true);
  assert.equal(asking.buttonText, '开机中…');
  assert.equal(asking.buttonEnabled, false);
  assert.equal(banner({ busy: true, sent: true }).note, '开机信号已发出，等电脑开机、被控端上线（一般一两分钟）');
  // 正在开时服务器重发的 hosts 里没了 wake（开机器下线了）：按钮照样显示"开机中…"
  const lost = banner({ busy: true, sent: true, wake: false });
  assert.equal(lost.button, true);
  assert.equal(lost.buttonEnabled, false);
});

test('上次等了 3 分钟没上线：说可能的原因，还能再点', () => {
  const b = banner({ failed: true });
  assert.equal(b.title, '电脑「书房」不在线');
  assert.equal(b.note, '上次发了开机信号，3 分钟没等到它上线。看看 BIOS 里的网络唤醒、Windows 的快速启动和网线，见说明文档');
  assert.equal(b.buttonText, '开机');
  assert.equal(b.buttonEnabled, true);
  // 正在开优先
  assert.equal(banner({ failed: true, busy: true }).note, '正在让开机器发开机信号…');
});

test('开机回执的提示', () => {
  assert.equal(Wake.resultText('online'), '电脑已经在线了');
  assert.equal(Wake.resultText('no-host'), '账号下没有这台电脑');
  assert.equal(Wake.resultText('no-mac'), '服务器还不知道这台电脑的网卡地址：电脑开着时运行一次新版被控端，就会报上来');
  assert.equal(Wake.resultText('no-waker'), '开机器不在线：看看它通着电、连着家里的 Wi-Fi 没有');
  assert.equal(Wake.resultText('rate-limited'), '开机太频繁了，稍后再试');
  assert.equal(Wake.resultText('send-failed'), '开机器没能发出开机信号');
  assert.equal(Wake.resultText('timeout'), '开机器没有回应，稍后再试');
  assert.equal(Wake.resultText('unsupported'), '服务器版本太旧，还不支持开机器');
  assert.equal(Wake.resultText('weird'), '开机失败（weird）');
  assert.equal(Wake.resultText(''), '开机失败（未知错误）');
  assert.equal(Wake.SENT_TOAST, '开机信号已经发出，等电脑开机…');
  assert.equal(Wake.onlineText('书房'), '电脑「书房」已经开机上线');
  assert.equal(Wake.gaveUpText('书房'), '等了 3 分钟，电脑「书房」还没上线');
  assert.equal(Wake.WAIT_MS, 180000);
});

test('配对码', () => {
  assert.equal(Wake.codeErrorText('too-many'), '配对码要得太频繁了，过一会儿再试');
  assert.equal(Wake.codeErrorText('unsupported'), '服务器版本太旧，还不支持开机器');
  assert.equal(Wake.codeErrorText('failed'), '没能拿到配对码');
  assert.equal(Wake.codeTitle('K7QM-3XPA'), '配对码 K7QM-3XPA');
  assert.equal(
    Wake.pairingText(600, 'rc.example.com'),
    '10 分钟内有效，用一次就作废。\n' +
      '1. 给开机器通上电。还没配过的开机器会开一个名字以“RC-Waker”开头的 Wi-Fi 热点。\n' +
      '2. 手机连上这个热点，会自动弹出设置页（没弹出就在浏览器里打开 192.168.4.1）。\n' +
      '3. 选家里的 Wi-Fi、填密码，服务器填 rc.example.com，再填这个配对码，保存。\n' +
      '开机器连上以后，这里的列表会显示它“在线”。',
  );
  // 没带有效期按 10 分钟；本机测试的服务器原样写（和登录页填的一样）
  assert.ok(Wake.pairingText(0, 'http://192.168.1.5:8787').startsWith('10 分钟内有效'));
  assert.ok(Wake.pairingText(0, 'http://192.168.1.5:8787').includes('服务器填 http://192.168.1.5:8787，'));
  assert.ok(Wake.pairingText(300, 'x').startsWith('5 分钟内有效'));
});

test('设置里的开机器', () => {
  assert.equal(Wake.removeTitle('书房开机器'), '移除开机器「书房开机器」？');
  assert.equal(Wake.REMOVE_TEXT, '移除后它就收不到开机指令了，它自己会回到配网模式；想再用，在这里重新添加、填新的配对码就行。');
  assert.ok(Wake.SETTINGS_NOTE.includes('在“电脑不在线”的提示上点“开机”'));
});
