'use strict';
/**
 * 认 Claude 桌面端的主窗口。平铺（tiler/）和从手机打开、新建、关闭会话（sessions/）都用这一个判断。
 *
 * 主窗口的标题：Claude 19.24975 以前固定是 "Claude"；从 19.24975 起停在某个会话上时是"会话名 — Claude"，
 * 没有会话名时（新建会话页面等）还是 "Claude"。单独开出来的会话窗口标题就是会话名，附件窗口是"Claude · 名字"。
 *
 * 不依赖 Electron 和 Win32，测试里直接 require。
 */
const MAIN_TITLE = 'Claude';
const MAIN_TITLE_SUFFIX = ' — Claude';

/** 这个标题是不是 Claude 主窗口的 */
function isMainTitle(title) {
  return typeof title === 'string' && (title === MAIN_TITLE || title.endsWith(MAIN_TITLE_SUFFIX));
}

module.exports = { isMainTitle };
