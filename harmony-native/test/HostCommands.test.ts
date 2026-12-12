// 对照 android/app/src/test/.../windows/HostCommandsTest.kt 和 WindowCloseTest.kt
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostCommands, LockItem, PowerOp } from '../entry/src/main/ets/logic/HostCommands';
import type { HostCommandsMenu, HostMenuItemsPlan } from '../entry/src/main/ets/logic/HostCommands';
import { Wake } from '../entry/src/main/ets/logic/Wake';
import type { OfflineBanner } from '../entry/src/main/ets/logic/Wake';
import { WindowClose } from '../entry/src/main/ets/logic/WindowClose';

interface MenuArgs {
  online?: boolean;
  commands?: boolean;
  rtcConnected?: boolean;
  tileAvailable?: boolean;
  pcLocked?: boolean;
  unlockAvailable?: boolean;
  canRemember?: boolean;
}

function menu(a: MenuArgs = {}): HostCommandsMenu {
  return HostCommands.menu(
    a.online ?? true,
    a.commands ?? true,
    a.rtcConnected ?? false,
    a.tileAvailable ?? true,
    a.pcLocked ?? false,
    a.unlockAvailable ?? true,
    a.canRemember ?? false,
  );
}

/** shutdown 默认跟 lockEnabled 一样：这几个用例里，能锁能解锁时都是在线且推过状态 */
function m(tile: boolean, lock: LockItem, lockEnabled: boolean, privacy: boolean = false, shutdown: boolean = lockEnabled): HostCommandsMenu {
  return { tile, lock, lockEnabled, privacy, shutdown };
}

test('新版被控端：不连画面也全部显示', () => {
  assert.deepEqual(menu(), m(true, LockItem.Lock, true));
  // 平铺没在运行（比如旧的平铺插件还在跑）：只剩锁定
  assert.deepEqual(menu({ tileAvailable: false }), m(false, LockItem.Lock, true));
});

test('旧版被控端只在连着画面时能用', () => {
  assert.deepEqual(menu({ commands: false, tileAvailable: false }), m(false, LockItem.Lock, false));
  assert.deepEqual(menu({ commands: false, rtcConnected: true }), m(true, LockItem.Lock, true, false, false));
});

test('离线时全部不可用', () => {
  assert.deepEqual(menu({ online: false }), m(false, LockItem.Lock, false));
  assert.deepEqual(menu({ online: false, pcLocked: true }), m(false, LockItem.Unlock, false));
});

test('电脑锁着、装了解锁服务时可以解锁', () => {
  assert.deepEqual(menu({ pcLocked: true }), m(true, LockItem.Unlock, true));
  assert.deepEqual(menu({ pcLocked: true, unlockAvailable: false }), m(true, LockItem.Unlock, false, false, true));
  assert.equal(menu({ pcLocked: true }).lock === LockItem.Unlock, true);
  assert.equal(LockItem.Unlock.name, 'Unlock');
});

test('隐私屏那一项锁着时也显示（和安卓端一样）', () => {
  // 被控端 0.9.32 起、解锁服务能用：不锁、锁着都显示（0.9.33 起锁着时也接受，开着的话下次从手机解锁时盖上）
  assert.equal(menu({ canRemember: true }).privacy, true);
  assert.deepEqual(menu({ pcLocked: true, canRemember: true }), m(true, LockItem.Unlock, true, true));
  // 其他条件不变：被控端太旧（不认记住密码）、没推过状态、解锁服务不能用都不显示
  assert.equal(menu({ pcLocked: true, canRemember: false }).privacy, false);
  assert.equal(menu({ pcLocked: true, canRemember: true, commands: false, rtcConnected: true }).privacy, false);
  assert.equal(menu({ pcLocked: true, canRemember: true, unlockAvailable: false }).privacy, false);
  // 电脑不在线时照样显示，只是点不了（跟锁定那一项）
  assert.deepEqual(menu({ online: false, pcLocked: true, canRemember: true }), m(false, LockItem.Unlock, false, true));
});

test('关机：电脑在线、推过 host-state 才显示，锁着时也能关', () => {
  assert.equal(menu().shutdown, true);
  assert.equal(menu({ pcLocked: true }).shutdown, true);
  // 锁着、没装解锁服务（解锁那项点不了）也照样能关机
  assert.equal(menu({ pcLocked: true, unlockAvailable: false }).shutdown, true);
  // 不在线、没推过状态（旧版被控端，即使连着画面）都不显示：关机只走信令通道
  assert.equal(menu({ online: false }).shutdown, false);
  assert.equal(menu({ commands: false }).shutdown, false);
  assert.equal(menu({ commands: false, rtcConnected: true }).shutdown, false);
  // 平铺没在运行不影响
  assert.equal(menu({ tileAvailable: false }).shutdown, true);
});

test('关机确认框的文字（三个控制端一字不差）', () => {
  assert.equal(HostCommands.SHUTDOWN_ITEM, '关机');
  assert.equal(HostCommands.shutdownTitle('「书房电脑」'), '让「书房电脑」关机？');
  assert.equal(HostCommands.shutdownTitle('这台电脑'), '让这台电脑关机？');
  assert.equal(
    HostCommands.shutdownMessage(true),
    '电脑会在几秒后关机：没保存的内容会丢失，正在运行的 Claude 任务会中断。\n\n关机后可以在这里点“开机”把它再打开。',
  );
  assert.equal(
    HostCommands.shutdownMessage(false),
    '电脑会在几秒后关机：没保存的内容会丢失，正在运行的 Claude 任务会中断。\n\n' +
      '这台电脑现在不能远程开机（没有在线的开机器，或者服务器还不知道它的网卡地址），关机后只能回到电脑前开机。',
  );
  assert.equal(HostCommands.SHUTDOWN_TIMEOUT_MS, 10000);
});

test('关机回执的提示', () => {
  assert.equal(HostCommands.shutdownText('「书房电脑」', HostCommands.OK), '「书房电脑」正在关机');
  assert.equal(HostCommands.shutdownText('这台电脑', HostCommands.OK), '这台电脑正在关机');
  assert.equal(HostCommands.shutdownText('x', null), '电脑没有回应，不知道关机了没有');
  assert.equal(HostCommands.shutdownText('x', 'closed'), '连接断开了，不知道关机了没有');
  assert.equal(HostCommands.shutdownText('x', 'bad-op'), '电脑上的被控端版本太旧，升级到 0.9.49 以后才能关机');
  assert.equal(HostCommands.shutdownText('x', 'mac-unsupported'), 'Mac 版被控端还不支持远程关机');
  assert.equal(HostCommands.shutdownText('x', 'failed'), '没能关机（failed）');
});

test('重启确认框的文字（三个控制端一字不差）', () => {
  assert.equal(HostCommands.RESTART_ITEM, '重启');
  assert.equal(PowerOp.Restart.item, '重启');
  assert.equal(PowerOp.Restart.op, 'restart');
  assert.equal(PowerOp.Shutdown.op, 'shutdown');
  assert.equal(HostCommands.restartTitle('「书房电脑」'), '让「书房电脑」重启？');
  assert.equal(HostCommands.powerTitle(PowerOp.Restart, '这台电脑'), '让这台电脑重启？');
  const msg =
    '电脑会在几秒后重启：没保存的内容会丢失，正在运行的 Claude 任务会中断。\n\n' +
    '重启后要等 Windows 自动登录、被控端自己启动，电脑才会重新上线；没设自动登录的话，要回到电脑前登录。';
  assert.equal(HostCommands.restartMessage(), msg);
  // 重启的第二段不看能不能远程开机
  assert.equal(HostCommands.powerMessage(PowerOp.Restart, true), msg);
  assert.equal(HostCommands.powerMessage(PowerOp.Restart, false), msg);
  // 关机那份照旧
  assert.equal(HostCommands.powerMessage(PowerOp.Shutdown, true), HostCommands.shutdownMessage(true));
  assert.equal(HostCommands.powerWarning(PowerOp.Shutdown), HostCommands.SHUTDOWN_WARNING);
});

test('重启回执的提示', () => {
  assert.equal(HostCommands.restartText('「书房电脑」', HostCommands.OK), '「书房电脑」正在重启');
  assert.equal(HostCommands.restartText('x', null), '电脑没有回应，不知道重启了没有');
  assert.equal(HostCommands.restartText('x', 'closed'), '连接断开了，不知道重启了没有');
  assert.equal(HostCommands.restartText('x', 'bad-op'), '电脑上的被控端版本太旧，升级到 0.9.50 以后才能重启');
  assert.equal(HostCommands.restartText('x', 'mac-unsupported'), 'Mac 版被控端还不支持远程重启');
  assert.equal(HostCommands.restartText('x', 'failed'), '没能重启（failed）');
  assert.equal(HostCommands.powerText(PowerOp.Restart, 'x', 'failed'), '没能重启（failed）');
});

interface ItemsArgs extends MenuArgs {
  linked?: boolean;
  hostOnline?: boolean;
  listPage?: boolean;
  banner?: OfflineBanner;
  unlockSaved?: boolean;
  tooOld?: boolean;
  powerBusy?: boolean;
}

const NO_BANNER: OfflineBanner = Wake.banner(true, '书房电脑', true, false, [], false, false, false);

function items(a: ItemsArgs = {}): HostMenuItemsPlan {
  const linked = a.linked ?? true;
  const hostOnline = a.hostOnline ?? true;
  return HostCommands.items(
    menu({ ...a, online: linked && hostOnline }),
    linked,
    hostOnline,
    a.listPage ?? true,
    a.banner ?? NO_BANNER,
    a.commands ?? true,
    a.unlockSaved ?? false,
    a.tooOld ?? false,
    a.powerBusy ?? false,
  );
}

test('电脑的操作菜单：在线、推过状态时各项都在，顺序里的每一项按原来的条件', () => {
  const p = items({ canRemember: true, unlockSaved: true });
  assert.equal(p.notice, '');
  assert.equal(p.wake, false);
  assert.equal(p.tile, true);
  assert.equal(p.lock, true);
  assert.equal(p.privacy, true);
  assert.equal(p.forget, true);
  assert.equal(p.newEnv, true);
  assert.equal(p.restart, true);
  assert.equal(p.shutdown, true);
  assert.equal(p.powerEnabled, true);
  assert.equal(p.upgrade, false);
  // 没记着密码就没有"忘掉记下的解锁密码"
  assert.equal(items().forget, false);
});

test('电脑的操作菜单：画面页没有新建环境、要先升级、开机', () => {
  assert.equal(items({ listPage: false }).newEnv, false);
  assert.equal(items({ listPage: false, commands: false, tooOld: true, rtcConnected: true }).upgrade, false);
  const banner = Wake.banner(true, '书房电脑', false, true, [], false, false, false);
  const p = items({ listPage: false, hostOnline: false, banner });
  assert.equal(p.wake, false);
  assert.equal(p.notice, '电脑不在线');
});

test('电脑的操作菜单：重启、关机条件同关机，等回执时两项都点不了', () => {
  assert.equal(items({ commands: false, rtcConnected: true }).restart, false);
  assert.equal(items({ commands: false, rtcConnected: true }).shutdown, false);
  assert.equal(items({ pcLocked: true, unlockAvailable: false }).restart, true);
  const busy = items({ powerBusy: true });
  assert.equal(busy.restart, true);
  assert.equal(busy.shutdown, true);
  assert.equal(busy.powerEnabled, false);
});

test('电脑的操作菜单：不在线时只有开机，或者一项不可点的说明', () => {
  // 能远程开机
  const can = items({ hostOnline: false, banner: Wake.banner(true, '书房电脑', false, true, [], false, false, false) });
  assert.equal(can.wake, true);
  assert.equal(can.wakeText, '开机');
  assert.equal(can.wakeEnabled, true);
  assert.equal(can.wakeNote, '');
  assert.equal(can.notice, '');
  assert.equal(can.tile || can.lock || can.privacy || can.forget || can.newEnv || can.restart || can.shutdown, false);
  // 正在开这台
  const busy = items({ hostOnline: false, banner: Wake.banner(true, '书房电脑', false, true, [], true, false, false) });
  assert.equal(busy.wakeText, '开机中…');
  assert.equal(busy.wakeEnabled, false);
  assert.equal(busy.wakeNote, '');
  // 有开机器但服务器不知道网卡地址：开机点不了，说原因（同提示条第二行）
  const online = [{ id: 'w1', name: '开机器', online: true }];
  const noMac = items({ hostOnline: false, banner: Wake.banner(true, '书房电脑', false, false, online, false, false, false) });
  assert.equal(noMac.wake, true);
  assert.equal(noMac.wakeEnabled, false);
  assert.equal(noMac.wakeNote, '服务器还不知道它的网卡地址：电脑开着时运行一次新版被控端就行');
  // 账号下没有开机器、这台也不能开：只有"电脑不在线"
  const none = items({ hostOnline: false, banner: Wake.banner(true, '书房电脑', false, false, [], false, false, false) });
  assert.equal(none.wake, false);
  assert.equal(none.notice, '电脑不在线');
  // 没连上服务器
  assert.equal(items({ linked: false }).notice, '没连上服务器');
  assert.equal(items({ linked: false }).lock, false);
});

test('电脑的操作菜单：在线但一项能做的都没有时只有一项说明，不弹空菜单', () => {
  // 还没收到 host-state、也没连着画面：锁定那项点不了，其它都不显示
  const p = items({ commands: false });
  assert.equal(p.notice, '电脑还没准备好，过几秒再试');
  assert.equal(p.lock, false);
  assert.equal(p.restart || p.shutdown || p.tile || p.newEnv, false);
  // 旧版被控端：有"要先升级被控端"那一项，不算空
  const old = items({ commands: false, tooOld: true });
  assert.equal(old.notice, '');
  assert.equal(old.upgrade, true);
  assert.equal(old.lock, true);
  // 只剩点不了的锁定、能关机：照旧显示（锁定那项灰着）
  const locked = items({ pcLocked: true, unlockAvailable: false, tileAvailable: false });
  assert.equal(locked.notice, '');
  assert.equal(locked.lock, true);
  // 关机等回执时（两项灰着）也不算空
  assert.equal(items({ tileAvailable: false, pcLocked: true, unlockAvailable: false, powerBusy: true }).notice, '');
});

test('回过窗口列表却没推过状态才提示升级', () => {
  assert.equal(HostCommands.needsUpgrade(true, true), true);
  assert.equal(HostCommands.needsUpgrade(true, false), false);
  assert.equal(HostCommands.needsUpgrade(false, true), false);
});

test('解锁提示文字', () => {
  assert.equal(HostCommands.unlockText(HostCommands.OK), '电脑已解锁');
  assert.equal(HostCommands.unlockText(null), '电脑没有回应，电脑上的被控端可能需要更新');
  assert.equal(HostCommands.unlockText('closed'), '连接断开了，不知道电脑解锁了没有');
  assert.equal(HostCommands.unlockText('bad-key'), '电脑上的被控端刚重启过，请再试一次');
  assert.equal(HostCommands.unlockText('replayed'), '电脑上的被控端刚重启过，请再试一次');
  // 要先盖隐私屏却没盖上，被控端没解锁：说清楚为什么、怎么办（和安卓端一样；设置里没有那个开关了，指到菜单里）
  assert.equal(
    HostCommands.unlockText('privacy-failed'),
    '隐私屏没盖上，没有解锁。电脑上的解锁服务可能要重新安装；也可以先在菜单里“关闭隐私屏”再解锁',
  );
  assert.equal(HostCommands.unlockText('saved-wrong'), '记下的密码不对了（可能改过密码），已经删掉，请重新输入');
  assert.ok((HostCommands.unlockText('no-saved') ?? '').includes('请输入'));
  // 其余的错误码（still-locked、rate-limited…）用和画面页一样的提示
  assert.equal(HostCommands.unlockText('still-locked'), null);
  assert.equal(HostCommands.unlockText('rate-limited'), null);
  assert.ok(HostCommands.UNSUPPORTED_TEXT.includes(HostCommands.MIN_HOST_VERSION));
  assert.ok(HostCommands.UNSUPPORTED_TOAST.includes(HostCommands.MIN_HOST_VERSION));
});

test('用记下的密码解锁：不对了或没有时才弹输入框，只试一次', () => {
  assert.equal(HostCommands.needsPassword('saved-wrong'), true);
  assert.equal(HostCommands.needsPassword('no-saved'), true);
  for (const code of [HostCommands.OK, 'still-locked', 'rate-limited', 'privacy-failed', 'busy', 'closed', null]) {
    assert.equal(HostCommands.needsPassword(code), false, String(code));
  }
});

test('隐私屏开关的提示', () => {
  assert.equal(HostCommands.privacyText(true, HostCommands.OK, false), '已打开隐私屏：电脑的显示器盖上了黑幕');
  // 锁着时打开只是记下，下次从手机解锁时才盖上
  assert.equal(HostCommands.privacyText(true, HostCommands.OK, true), '已打开隐私屏：从手机解锁后，电脑的显示器会盖上黑幕');
  assert.equal(HostCommands.privacyText(false, HostCommands.OK, false), '已关闭隐私屏');
  assert.equal(HostCommands.privacyText(false, HostCommands.OK, true), '已关闭隐私屏');
  assert.equal(HostCommands.privacyText(true, null, true), '电脑没有回应');
  assert.equal(HostCommands.privacyText(true, 'bad-op', false), '电脑上的被控端太旧，不支持隐私屏，请升级');
  assert.equal(HostCommands.privacyText(true, 'failed', true), '隐私屏没打开，电脑上的解锁服务可能要重新安装');
  assert.equal(HostCommands.privacyText(false, 'failed', false), '隐私屏没关掉');
});

test('忘掉记下的解锁密码的提示', () => {
  assert.equal(HostCommands.forgetText(HostCommands.OK), '电脑已经忘掉记下的解锁密码');
  assert.equal(HostCommands.forgetText(null), '电脑没有回应');
  assert.equal(HostCommands.forgetText('bad-op'), '电脑上的被控端太旧，请升级');
  assert.equal(HostCommands.forgetText('closed'), '没能忘掉记下的密码（closed）');
});

test('关掉了或本来就没有窗口时拿掉卡片', () => {
  assert.equal(WindowClose.removesCard(true, ''), true);
  assert.equal(WindowClose.removesCard(false, 'gone'), true);
  for (const code of ['changed', 'still-open', 'not-closable', 'failed']) {
    assert.equal(WindowClose.removesCard(false, code), false, code);
  }
});

test('关闭窗口的提示文字', () => {
  assert.equal(WindowClose.resultText(true, '', '推杆系统网口版调试'), '已关闭「推杆系统网口版调试」，会话还在「全部会话」里');
  assert.equal(WindowClose.resultText(false, 'gone', '新会话'), '「新会话」已经关掉了');
  assert.equal(WindowClose.resultText(false, 'changed', 'x'), '这个窗口刚换成了别的会话，没有关，列表已刷新');
  assert.equal(WindowClose.resultText(false, 'not-closable', 'Claude'), 'Claude 主窗口不能从手机关');
  assert.equal(WindowClose.resultText(false, 'still-open', 'x'), '电脑上的「x」没有关掉，请在电脑上看看');
  assert.equal(WindowClose.resultText(false, 'failed', ''), '没能关掉「这个窗口」（failed）');
  assert.ok(WindowClose.UNSUPPORTED_TEXT.includes(WindowClose.MIN_HOST_VERSION));
  assert.equal(WindowClose.TIMEOUT_MS, 10000);
});
