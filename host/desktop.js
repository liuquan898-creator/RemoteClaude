'use strict';
/**
 * 看整个桌面（0.9.35 起，协议文档 2.11）：列出电脑上的显示器，把显示器和 Electron 的采集源对上，换算坐标。
 *
 * 显示器用 Windows 的编号（\\.\DISPLAY3 的 3）标识，和托盘菜单"屏幕顺序"、ScreenCheat 的"遮挡范围"是同一套编号。
 * Electron 的采集源只认它自己的显示器编号（display_id，一串哈希），它的显示器坐标又是按缩放换算过的逻辑坐标，
 * 和 Win32 的物理像素对不齐：只能先用 screen.dipToScreenRect 换成物理像素（会差一两个像素），再按左上角找最近的显示器。
 *
 * macOS（docs/12）没有这样的编号：显示器从 Electron 取（macMonitors），按从左到右编成 1、2、3……；
 * 位置是全局点坐标（和 CGEvent 一样），采集到的画面是点 × 缩放倍数（Retina 是 2）的像素。
 *
 * 纯计算，不碰 Electron 和 Win32，有单元测试；main.js 把取来的数据交进来。
 */

/** 物理像素左上角差多少以内算同一块屏：dipToScreenRect 按缩放来回换算，实测会差一两个像素 */
const MATCH_SLACK = 8;

/** "\\.\DISPLAY3" -> 3；认不出时 0 */
function displayNumber(device) {
  const m = /DISPLAY(\d+)$/i.exec(String(device || ''));
  return m ? Number(m[1]) : 0;
}

/**
 * 把三样东西对上，返回按从左到右（同样靠左的从上到下）排好的显示器：
 *   { screen, device, rect: [l, t, r, b], width, height, primary, name, displayId, sourceId }
 * rect 和 monitors 的一样，是注入输入用的坐标；width、height 是采集到的画面的像素（rect 的大小 × monitors 的 scale）。
 * 对不上采集源的显示器（sourceId 为 null）照样列出来，选它时才报找不到。
 *
 * @param {{ device: string, rect: number[], primary: boolean, scale?: number }[]} monitors Win32 的显示器（物理像素，scale 不写），
 *   或者 macMonitors 给的（点坐标，scale 是缩放倍数）
 * @param {{ id: number|string, label?: string, phys: { x: number, y: number } }[]} displays Electron 的显示器，phys 是换成 monitors 那套坐标的左上角
 * @param {{ id: string, display_id: string }[]} [sources] desktopCapturer 的屏幕采集源，不要采集源时不传
 */
function matchScreens(monitors, displays, sources) {
  const byDisplay = new Map();
  for (const s of sources || []) if (s && s.display_id) byDisplay.set(String(s.display_id), s.id);
  const taken = new Set();
  const list = [];
  for (const m of monitors || []) {
    const [l, t, r, b] = m.rect;
    let best = null;
    let bestDist = Infinity;
    for (const d of displays || []) {
      if (taken.has(d) || !d.phys) continue;
      const dist = Math.abs(d.phys.x - l) + Math.abs(d.phys.y - t);
      if (dist < bestDist) {
        best = d;
        bestDist = dist;
      }
    }
    if (best && bestDist > MATCH_SLACK) best = null;
    if (best) taken.add(best);
    const displayId = best ? String(best.id) : null;
    const scale = m.scale > 0 ? m.scale : 1;
    list.push({
      screen: displayNumber(m.device),
      device: m.device,
      rect: [l, t, r, b],
      width: Math.round((r - l) * scale),
      height: Math.round((b - t) * scale),
      primary: !!m.primary,
      name: best && best.label ? String(best.label) : '',
      displayId,
      sourceId: displayId ? byDisplay.get(displayId) || null : null,
    });
  }
  return list.filter((s) => s.screen > 0).sort((a, b) => a.rect[0] - b.rect[0] || a.rect[1] - b.rect[1] || a.screen - b.screen);
}

/**
 * macOS 的显示器（platform/darwin 的 allMonitors）：Electron 的显示器按从左到右（同样靠左的从上到下）排，编号 1、2、3……
 * device 写成 "DISPLAY<编号>" 让 displayNumber 认得。Electron 在 macOS 上的显示器坐标就是全局点坐标，原样用
 * @param {{ id: number, bounds: { x: number, y: number, width: number, height: number }, scaleFactor?: number }[]} displays screen.getAllDisplays()
 * @param {number} primaryId screen.getPrimaryDisplay().id
 */
function macMonitors(displays, primaryId) {
  return (displays || [])
    .filter((d) => d && d.bounds && d.bounds.width > 0 && d.bounds.height > 0)
    .map((d) => ({
      rect: [d.bounds.x, d.bounds.y, d.bounds.x + d.bounds.width, d.bounds.y + d.bounds.height],
      primary: d.id === primaryId,
      scale: d.scaleFactor > 0 ? d.scaleFactor : 1,
    }))
    .sort((a, b) => a.rect[0] - b.rect[0] || a.rect[1] - b.rect[1])
    .map((m, i) => ({ device: `DISPLAY${i + 1}`, ...m }));
}

/** 给控制端看的标题 */
function screenTitle(s) {
  return `屏幕 ${s.screen}`;
}

/** 把屏幕内的归一化坐标 (0~1) 换算成这块屏上的位置（Windows 是物理像素，macOS 是点），超出的贴到边上 */
function toScreenPoint(rect, nx, ny) {
  const [l, t, r, b] = rect;
  const w = r - l;
  const h = b - t;
  const cx = Math.min(Math.max(nx, 0), 1);
  const cy = Math.min(Math.max(ny, 0), 1);
  return { x: l + Math.min(w - 1, Math.round(cx * (w - 1))), y: t + Math.min(h - 1, Math.round(cy * (h - 1))) };
}

/**
 * 发送时缩小几倍，让长边不超过 [maxSize]（0 表示不缩）。4K 屏原样发太费带宽，手机也解不动；
 * 不在采集时缩（采集约束可能补黑边，坐标就对不上了），交给编码器整体等比缩
 */
function sendScale(width, height, maxSize) {
  const long = Math.max(width || 0, height || 0);
  if (!maxSize || maxSize <= 0 || long <= maxSize) return 1;
  return long / maxSize;
}

/** 输入目标：窗口是句柄（数字），整块屏是 "screen:<编号>" */
const SCREEN_TARGET = /^screen:(\d{1,3})$/;

function screenTarget(n) {
  return `screen:${n}`;
}

/** "screen:3" -> 3；不是屏幕目标时 0 */
function parseScreenTarget(target) {
  const m = typeof target === 'string' ? SCREEN_TARGET.exec(target) : null;
  return m ? Number(m[1]) : 0;
}

module.exports = { displayNumber, matchScreens, macMonitors, screenTitle, toScreenPoint, sendScale, screenTarget, parseScreenTarget, MATCH_SLACK };
