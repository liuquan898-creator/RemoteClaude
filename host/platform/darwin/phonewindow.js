'use strict';
/**
 * 从手机打开、新建的会话窗口调成竖的（Mac 版没有窗口平铺，Claude 开出来的窗口固定是 900×700，在竖屏手机上字很小）。
 *
 * 这里只有纯函数，不碰系统接口，测试里直接 require。真正改窗口在 native.js 的 setFrame，接线在 index.js 的 fitPhoneWindow、
 * main.js 的 rc:open-session 和 rc:new-session。
 */

/** 默认多大（点）。Claude 的会话窗口最窄 400（2026-12-21 实测）；480 宽在手机上字接近原大，再窄输入框那一行会挤 */
const DEFAULT_SIZE = { width: 480, height: 900 };
const MIN_WIDTH = 400;
const MIN_HEIGHT = 500;

/** Claude 新开会话窗口时的大小。本来就开着的窗口还是这么大，说明没人动过，可以调；别的大小是人摆的，不动 */
const CLAUDE_DEFAULT = { width: 900, height: 700 };

/**
 * 配置 phoneWindow：不写用默认大小；写 false 关掉；写 { width, height } 用自己的大小（太小的抬到下限，写错的那一项用默认）。
 * @returns {{ width: number, height: number } | null} null 表示不调
 */
function sizeOf(raw) {
  if (raw === false) return null;
  const r = raw && typeof raw === 'object' ? raw : {};
  const pick = (v, def, min) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.max(min, Math.round(v)) : def);
  return { width: pick(r.width, DEFAULT_SIZE.width, MIN_WIDTH), height: pick(r.height, DEFAULT_SIZE.height, MIN_HEIGHT) };
}

/** 这个窗口该不该调：刚开出来的都调；本来就开着的，只调还是 Claude 默认大小的 */
function shouldFit(bounds, created) {
  if (!bounds) return false;
  return created || (bounds.width === CLAUDE_DEFAULT.width && bounds.height === CLAUDE_DEFAULT.height);
}

/**
 * 调完的位置：水平方向保持中心不动，再收进所在显示器的可用范围（菜单栏、程序坞以外）里；屏幕不够大时缩小。
 * @param {{ left: number, top: number, width: number, height: number }} bounds 窗口现在的范围
 * @param {{ x: number, y: number, width: number, height: number }} area 可用范围（Electron 的 display.workArea）
 * @param {{ width: number, height: number }} size
 */
function targetFrame(bounds, area, size) {
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  const clamp = (v, lo, hi) => Math.round(Math.max(lo, Math.min(v, hi)));
  return {
    left: clamp(bounds.left + (bounds.width - width) / 2, area.x, area.x + area.width - width),
    top: clamp(bounds.top, area.y, area.y + area.height - height),
    width,
    height,
  };
}

module.exports = { DEFAULT_SIZE, MIN_WIDTH, MIN_HEIGHT, sizeOf, shouldFit, targetFrame };
