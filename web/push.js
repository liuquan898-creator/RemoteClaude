'use strict';
/**
 * 网页的系统通知（Web Push，docs/09 第 13 节）：向浏览器订阅，订阅交给服务器，服务器有新的提问、审批时推过来，由 sw.js 弹通知。
 * 主要给 iPhone 用：iOS 16.4 起，添加到主屏幕、从图标打开的网页才能收；Safari 里直接打开的不行。
 *
 * 只管和浏览器打交道；向服务器登记、设置里的开关在 app.js。
 *
 * window.RcWebPush.blocked()      现在开不了通知的原因（给用户看的一句话），能开时是空串
 * window.RcWebPush.enable(key)    问用户同不同意，同意了就订阅，返回订阅（JSON 字符串）；没开成时抛出给用户看的错误。
 *                                 必须在点击里直接调用，不然苹果不弹询问框。key 是服务器的公钥（auth-ok 的 webPushKey）
 * window.RcWebPush.token(key)     用户已经同意过：返回现在的订阅，没有就补订一个（苹果会不打招呼地取消订阅）；不行时返回空串
 * window.RcWebPush.disable()      取消订阅，返回取消掉的那个，没有时是空串
 * window.RcWebPush.clear()        清掉通知栏里这个网页的通知
 */
(() => {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  // iPad 默认冒充 Mac，靠多点触摸认出来
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

  function blocked() {
    if (supported) return Notification.permission === 'denied' ? '通知被禁止了，要先到系统（或浏览器）的设置里允许 RemoteClaude 发通知' : '';
    if (!window.isSecureContext) return '网页要用 https 打开才能发通知';
    if (!ios) return '这个浏览器不支持通知';
    return navigator.standalone === true
      ? '要 iOS 16.4 以上才能发通知。系统够新的话，删掉主屏幕上的图标，用 Safari 重新添加一次'
      : '苹果手机要先在 Safari 里点“分享 → 添加到主屏幕”，再从主屏幕的图标打开，才能发通知';
  }

  function keyBytes(key) {
    const bin = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }

  /** 订阅记着的公钥和服务器现在的不一样（服务器换过密钥）：这个订阅已经没用了 */
  function staleKey(sub, want) {
    const buf = sub.options && sub.options.applicationServerKey;
    if (!buf) return false;
    const have = new Uint8Array(buf);
    return have.length !== want.length || have.some((b, i) => b !== want[i]);
  }

  /** 最多等一分钟：有的浏览器问了没人点、连不上推送服务时一直没有结果，不能一直卡着 */
  function atMost(promise) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('等太久了')), 60000); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  }

  /** 订阅、取消订阅排着队一个一个来：订阅要好几秒，同时跑的话，晚到的取消会把刚订好的也取消掉 */
  let queue = Promise.resolve();
  function inTurn(job) {
    const run = queue.then(() => atMost(job()));
    queue = run.catch(() => {});
    return run;
  }

  const subscribe = (key) => inTurn(async () => {
    await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    const { pushManager } = await navigator.serviceWorker.ready;
    const want = keyBytes(key);
    let sub = await pushManager.getSubscription();
    if (sub && staleKey(sub, want)) {
      await sub.unsubscribe();
      sub = null;
    }
    if (!sub) sub = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
    return JSON.stringify(sub);
  });

  async function enable(key) {
    const answer = await atMost(Notification.requestPermission()).catch(() => '');
    if (answer !== 'granted') throw new Error(blocked() || '没有同意发通知，没打开');
    try {
      return await subscribe(key);
    } catch (err) {
      console.warn('网页推送订阅失败', err);
      throw new Error('浏览器没能连上推送服务，过一会儿再试');
    }
  }

  async function token(key) {
    if (!supported || Notification.permission !== 'granted') return '';
    try {
      return await subscribe(key);
    } catch (err) {
      console.warn('网页推送订阅失败', err);
      return '';
    }
  }

  const registration = () => (supported ? navigator.serviceWorker.getRegistration() : Promise.resolve(null));

  const disable = () => inTurn(async () => {
    const reg = await registration();
    const sub = reg && (await reg.pushManager.getSubscription());
    if (!sub) return '';
    const gone = JSON.stringify(sub);
    await sub.unsubscribe();
    return gone;
  }).catch((err) => { console.warn('取消网页推送订阅失败', err); return ''; });

  async function clear() {
    try {
      const reg = await registration();
      if (reg) for (const n of await reg.getNotifications()) n.close();
    } catch { /* 清不掉不要紧 */ }
  }

  window.RcWebPush = { blocked, enable, token, disable, clear };
})();
