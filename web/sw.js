'use strict';
/**
 * 网页推送的后台脚本（service worker，docs/09 第 13 节）：收到服务器的推送就弹系统通知，点了通知打开网页、找到那一条。
 * 网页没开着时浏览器也会把它叫起来。只管通知，不缓存页面、不拦请求。
 *
 * 苹果规定每次推送都要马上弹通知，有 3 次没弹就取消订阅，以后再也收不到。所以 push 里：
 *   - 内容读不出来也弹一条通用的；
 *   - 不因为网页正开着就不弹（要不要发由服务器决定）；
 *   - 弹通知之前不等别的事（查窗口、读存储、请求网络），showNotification 的 Promise 一定交给 waitUntil。
 */
const text = (v) => (typeof v === 'string' ? v : '');

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let msg = null;
  try { msg = e.data.json(); } catch { /* 没带内容、不是 JSON */ }
  const { title, body, approvalId } = msg || {};
  e.waitUntil(self.registration.showNotification(text(title) || 'RemoteClaude', {
    body: text(body) || '有新消息，打开查看',
    tag: text(approvalId) || 'remoteclaude',
    icon: 'icons/icon-192.png',
    data: { approvalId: text(approvalId) },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(openPage(text(e.notification.data && e.notification.data.approvalId)));
});

/** 网页开着就翻到前台、告诉它是哪一条（不重新加载，免得画面断开）；没开着就打开，编号放在网址里 */
async function openPage(approvalId) {
  const scope = self.registration.scope;
  const pages = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((p) => p.url.startsWith(scope));
  const page = pages.find((p) => p.visibilityState === 'visible') || pages[0];
  if (page) {
    if (approvalId) page.postMessage({ type: 'open-approval', approvalId });
    try {
      await page.focus();
      return;
    } catch { /* 翻不到前台：下面另开一个 */ }
  }
  await self.clients.openWindow(approvalId ? `${scope}?approval=${encodeURIComponent(approvalId)}` : scope);
}
