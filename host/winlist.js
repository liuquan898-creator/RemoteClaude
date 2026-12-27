'use strict';
/**
 * 应答控制端的 list（协议文档 2.3、2.4、2.11）。
 *
 * 窗口的标题、个数枚举一下就有，只要几毫秒；缩略图要给电脑上所有窗口各截一张，花掉大半秒，
 * 几十 KB 的图还要经服务器转给手机。两样捆在一条消息里，"已打开"列表就比只传文字的"全部会话"慢一截。
 * 所以控制端说了缩略图可以后补（list 带 thumbs: "later"）时分两次回：
 * 先回不带图的列表（thumbs: "pending"），截完图再回一份带图的（thumbs: "done"）。
 * 旧版控制端的 list 不带这个字段，照旧只回一份带图的。
 *
 * list 带 screens: true（0.9.35 起，"电脑桌面"页签）时，每一份回复里再带上显示器列表 screens 和 desktop，
 * 显示器的缩略图跟窗口的一样后补。
 *
 * 被控端页面用 <script> 直接加载（挂到 window.RcWinList），测试里用 require。
 */
(function (root) {
  // 主进程用已核验的窗口来源分组。同名的 Claude 会话也可能叫 Codex。
  function windowEntry(w, thumbs, isClosable) {
    return {
      hwnd: w.hwnd,
      title: w.title,
      codex: !!w.codex,
      minimized: w.minimized,
      width: w.width,
      height: w.height,
      thumb: thumbs.get(w.hwnd) || null,
      closable: w.codex ? w.closable === true && !w.minimized : isClosable(w),
    };
  }

  /**
   * @param {object} msg 服务器转发来的 list（带 from）
   * @param {(opts?: { thumbs: boolean }) => Promise<object[]>} listWindows 主进程的窗口列表，opts.thumbs 为 false 时不截图
   * @param {(obj: object) => void} send
   * @param {(opts?: { thumbs: boolean }) => Promise<{ desktop: string, screens: object[] } | null>} [listScreens] 主进程的显示器列表
   */
  async function reply(msg, listWindows, send, listScreens) {
    const to = msg.from;
    const wantScreens = msg.screens === true && typeof listScreens === 'function';
    const build = async (opts, extra) => {
      const [list, scr] = await Promise.all([listWindows(opts), wantScreens ? listScreens(opts) : null]);
      const out = { type: 'windows', to, ...extra, list };
      if (scr) {
        out.desktop = scr.desktop;
        out.screens = scr.screens;
      }
      return out;
    };
    if (msg.thumbs !== 'later') {
      send(await build(undefined, {}));
      return;
    }
    send(await build({ thumbs: false }, { thumbs: 'pending' }));
    send(await build(undefined, { thumbs: 'done' }));
  }

  if (typeof module === 'object' && module.exports) module.exports = { reply, windowEntry };
  else root.RcWinList = { reply };
})(typeof window !== 'undefined' ? window : globalThis);
