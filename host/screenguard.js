'use strict';
/**
 * 防录屏（ScreenCheat）和看整个桌面（0.9.35 起，协议文档 2.11"防录屏"）。
 *
 * ScreenCheat 在选中的显示器上盖一层截屏里是黑色的窗口（SetWindowDisplayAffinity(WDA_MONITOR)），
 * 所以它开着时整屏采集拿到的是全黑，只看单个窗口不受影响。手机要看被盖住的屏时：
 *   1. 被控端回 guard-on，手机上问一次"关掉防录屏吗"（用户要求二次确认）；
 *   2. 确认后 select 带 guardOff，被控端 `ScreenCheat.exe --off`（等屏幕上真的生效才返回），记下"是我关的"；
 *   3. 没有控制端在看桌面了（回列表、切到会话窗口、断线），等几秒还是没人看，就 `--on` 打开。
 * 只重新打开自己关掉的：用户自己关的、看的过程中用户自己又打开或退出了 ScreenCheat，都不动。
 * 被控端被强行结束、没来得及打开的，下次启动时按记下的标记补开。
 *
 * 命令行约定见 ScreenCheat 的 README：--status 退出码 1 开着、0 关着、2 没在运行；--on、--off 等生效后才返回；
 * 没在运行时 --on 会把它启动成常驻程序（不能等它退出）。设置在 %APPDATA%\ScreenCheat\settings.json，
 * 其中 Monitors 是要盖的显示器设备名（\\.\DISPLAY1），空的表示全部。
 *
 * 没装 ScreenCheat（找不到程序）时什么都不做。依赖都从参数传进来，方便测试。
 */

const STATUS_ON = 1;
const STATUS_OFF = 0;
const STATUS_NOT_RUNNING = 2;

/** 状态问过后多久内直接用：列屏幕、选屏幕常常前后脚，每次都起一个进程要两三百毫秒 */
const STATUS_TTL_MS = 1500;
/** 没人看桌面以后等多久再打开：从一块屏切到另一块、回列表再点进来，不用每次都开一下关一下 */
const RESTORE_DELAY_MS = 5000;

/**
 * @param {object} o
 * @param {() => boolean} o.present 装没装 ScreenCheat
 * @param {(args: string[]) => Promise<number>} o.run 运行 ScreenCheat 并等它退出，返回退出码；运行不了时抛错
 * @param {(args: string[]) => void} o.launch 运行但不等（没在运行时的 --on 会常驻）
 * @param {() => string[] | null} o.coveredDevices 设置里要盖的显示器设备名，空数组表示全部；读不到设置时 null（当成全部）
 * @param {{ exists: () => boolean, write: () => void, remove: () => void }} o.marker "是我关掉的"标记文件
 * @param {(msg: string) => void} [o.log]
 * @param {() => number} [o.now]
 * @param {(fn: () => void, ms: number) => any} [o.setTimer]
 * @param {(t: any) => void} [o.clearTimer]
 * @param {number} [o.restoreDelayMs]
 */
function createScreenGuard(o) {
  const log = o.log || (() => {});
  const now = o.now || Date.now;
  const setTimer = o.setTimer || setTimeout;
  const clearTimer = o.clearTimer || clearTimeout;
  const restoreDelayMs = o.restoreDelayMs == null ? RESTORE_DELAY_MS : o.restoreDelayMs;

  /** 防录屏是不是我关掉的（看完要打开） */
  let ours = false;
  let cached = null; // { code, at }
  /** 正在看桌面的控制端 */
  const viewers = new Set();
  let restoreTimer = null;
  /** 正在跑的 --off / --on，免得两条叠在一起 */
  let busy = Promise.resolve();

  function serial(fn) {
    const task = busy.then(fn, fn);
    busy = task.catch(() => {});
    return task;
  }

  async function status(fresh) {
    if (!o.present()) return STATUS_NOT_RUNNING;
    if (!fresh && cached && now() - cached.at < STATUS_TTL_MS) return cached.code;
    let code;
    try {
      code = await o.run(['--status']);
    } catch (err) {
      log(`问不到 ScreenCheat 的状态：${err.message}`);
      code = STATUS_NOT_RUNNING;
    }
    if (![STATUS_ON, STATUS_OFF, STATUS_NOT_RUNNING].includes(code)) code = STATUS_NOT_RUNNING;
    cached = { code, at: now() };
    return code;
  }

  /** 这块屏（设备名 \\.\DISPLAYn）在不在遮挡范围里 */
  function covers(device) {
    const list = o.coveredDevices();
    if (!list || !list.length) return true;
    const want = String(device || '').toUpperCase();
    return list.some((d) => String(d).toUpperCase() === want);
  }

  /**
   * 这块屏现在被防录屏盖着吗（整屏采集会是黑的）。[fresh] 为真时不用缓存的状态
   */
  async function guarded(device, fresh) {
    if (!o.present()) return false;
    return (await status(fresh)) === STATUS_ON && covers(device);
  }

  /** 关掉防录屏（手机上确认过了）。返回关成了没有；本来就关着也算成 */
  function suspend() {
    return serial(async () => {
      cancelRestore();
      const st = await status(true);
      if (st !== STATUS_ON) return true;
      let code;
      try {
        code = await o.run(['--off']);
      } catch (err) {
        log(`关不掉防录屏：${err.message}`);
        return false;
      }
      cached = null;
      if (code !== 0) {
        log(`关不掉防录屏：ScreenCheat --off 退出码 ${code}`);
        return false;
      }
      if (!ours) {
        ours = true;
        try {
          o.marker.write();
        } catch (err) {
          log(`记不下"防录屏是被控端关的"：${err.message}`);
        }
      }
      log('手机要看桌面，已关掉防录屏（看完自动打开）');
      return true;
    });
  }

  /** 把我关掉的防录屏打开。用户在这期间自己开了、退出了 ScreenCheat 的，就不动 */
  function restore(reason) {
    return serial(async () => {
      cancelRestore();
      if (!ours) return;
      ours = false;
      try {
        o.marker.remove();
      } catch {
        /* 删不掉下次启动会再开一次，--on 对开着的没影响 */
      }
      const st = await status(true);
      cached = null;
      if (st === STATUS_OFF) {
        try {
          const code = await o.run(['--on']);
          log(code === 0 ? `已重新打开防录屏（${reason}）` : `重新打开防录屏没成功：退出码 ${code}`);
        } catch (err) {
          log(`重新打开防录屏没成功：${err.message}`);
        }
      } else if (st === STATUS_NOT_RUNNING) {
        log('ScreenCheat 已经退出了，不再打开防录屏');
      }
    });
  }

  function cancelRestore() {
    if (restoreTimer) {
      clearTimer(restoreTimer);
      restoreTimer = null;
    }
  }

  /** 控制端开始看（[watching] 为真）或不再看桌面了 */
  function view(viewerId, watching) {
    if (watching) {
      viewers.add(viewerId);
      cancelRestore();
      return;
    }
    if (!viewers.delete(viewerId) || viewers.size || !ours || restoreTimer) return;
    restoreTimer = setTimer(() => {
      restoreTimer = null;
      if (!viewers.size) restore('没人看桌面了');
    }, restoreDelayMs);
  }

  /** 被控端启动时：上次关掉的没来得及打开（被强行结束、崩溃），补开 */
  function recover() {
    let left = false;
    try {
      left = o.marker.exists();
    } catch {
      left = false;
    }
    if (!left) return Promise.resolve();
    ours = true;
    return restore('上次被控端退出前没来得及打开');
  }

  /**
   * 被控端要退出了：同步地把我关掉的打开（退出过程中等不了异步的）。
   * 只发命令不等：ScreenCheat 在运行时 --on 很快返回；没在运行就不发，免得把它拉起来常驻
   */
  function restoreOnQuit(statusSync) {
    cancelRestore();
    if (!ours) return;
    ours = false;
    try {
      if (statusSync() === STATUS_OFF) o.launch(['--on']);
      o.marker.remove();
    } catch (err) {
      log(`退出前重新打开防录屏没成功：${err.message}`);
    }
  }

  return {
    present: () => o.present(),
    status,
    covers,
    guarded,
    suspend,
    restore,
    view,
    recover,
    restoreOnQuit,
    get ours() {
      return ours;
    },
    get watching() {
      return viewers.size;
    },
  };
}

module.exports = { createScreenGuard, STATUS_ON, STATUS_OFF, STATUS_NOT_RUNNING, RESTORE_DELAY_MS };
