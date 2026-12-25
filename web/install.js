'use strict';
/**
 * 安装到桌面：把网页控制端装成一个应用，从桌面（手机主屏幕）图标打开，没有地址栏。
 * 应用的名字、图标、颜色在 manifest.webmanifest。安装不靠 service worker（Chrome、Edge 现在不要求它；sw.js 只管通知）。
 * 不做离线缓存：断网时本来也连不上电脑，做了只会多出"网页更新了还显示旧的"这种问题。
 *
 * Chrome、Edge 觉得能装时发 beforeinstallprompt，留着它，点菜单时弹浏览器自己的安装框；
 * 没有这个事件的（iPhone、Firefox、不是 https 打开的、已经装过的）只能告诉用户怎么手动加。
 *
 * window.RcInstall：
 *   available()     要不要显示"安装到桌面"：已经是从桌面图标打开的就不显示
 *   prompt()        弹浏览器的安装框，返回 true；这时弹不了返回 false（要在点击里直接调，浏览器才让弹）
 *   guide(env)      手动安装的步骤；env 不给时看当前浏览器
 *   onInstalled(f)  装好时调用 f
 */
(() => {
  let promptEvent = null;
  let installedHere = false;
  let installedCallback = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    // 不让浏览器自己在页面底下弹安装条，由菜单里的"安装到桌面"来弹
    e.preventDefault();
    promptEvent = e;
    installedHere = false; // 卸载以后浏览器会重新发这个事件
  });
  window.addEventListener('appinstalled', () => {
    promptEvent = null;
    installedHere = true;
    if (installedCallback) installedCallback();
  });

  function available() {
    // navigator.standalone 是 iOS 的；其它浏览器看 display-mode
    if (navigator.standalone === true) return false;
    if (window.matchMedia('(display-mode: standalone)').matches) return false;
    return !installedHere;
  }

  function prompt() {
    if (!promptEvent) return false;
    const e = promptEvent;
    promptEvent = null; // 一个事件只能弹一次；用户取消了，浏览器以后会再发一个
    Promise.resolve(e.prompt()).catch(() => {});
    return true;
  }

  function guide(env = {
    ua: navigator.userAgent, platform: navigator.platform, touch: navigator.maxTouchPoints, secure: window.isSecureContext,
  }) {
    const { ua } = env;
    // iPadOS 的 Safari 自称是 Mac，靠触摸点数认出来
    if (/iPhone|iPad|iPod/.test(ua) || (env.platform === 'MacIntel' && env.touch > 1)) {
      return '1. 点浏览器的"分享"按钮（方框里一个向上的箭头）。\n'
        + '2. 往下找到"添加到主屏幕"，点"添加"。\n'
        + '第一次从图标打开时要重新登录一次。';
    }
    if (!env.secure) return '这个页面不是用 https 打开的，浏览器不让安装。换成 https 的地址打开，再来安装。';
    if (/Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua)) {
      return '在屏幕顶上的菜单栏点"文件"，再点"添加到程序坞"。';
    }
    const where = /Android/.test(ua)
      ? '打开浏览器的菜单，点"安装应用"或"添加到主屏幕"。'
      : '点地址栏右边的安装图标，或者打开浏览器的菜单，找"安装 RemoteClaude"。';
    return `${where}\n已经装过的话菜单里没有这一项，直接从桌面图标打开就行；没装过又找不到，换 Chrome 或 Edge 打开这个网址再试。`;
  }

  window.RcInstall = { available, prompt, guide, onInstalled: (f) => { installedCallback = f; } };
})();
