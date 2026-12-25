'use strict';
/** 网页的"安装到桌面"：应用说明文件和图标服务器给得对不对，web/install.js 什么时候能弹安装框、弹不了时给哪种步骤 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { startServer } = require('./helpers');

const WEB = path.resolve(__dirname, '../../web');

/** PNG 的宽高写在文件头的固定位置 */
const pngSize = (buf) => `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;

test('应用说明文件、图标都取得到，图标尺寸和写的一样，页面引用了它们', async (t) => {
  const s = await startServer();
  t.after(() => s.close());

  const res = await fetch(`${s.base}/manifest.webmanifest`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/manifest\+json/);
  const m = await res.json();
  assert.equal(m.display, 'standalone');
  assert.equal(new URL(m.start_url, res.url).pathname, '/');
  // Chrome 要有 192 和 512 的图标才让安装
  assert.deepEqual(m.icons.filter((i) => i.purpose === 'any').map((i) => i.sizes), ['192x192', '512x512']);

  const html = await (await fetch(`${s.base}/`)).text();
  assert.match(html, /<link rel="manifest" href="manifest\.webmanifest">/);
  const linked = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"/g)].map((x) => ({ src: x[1] }));
  assert.equal(linked.length, 2);
  for (const icon of [...m.icons, ...linked]) {
    const r = await fetch(new URL(icon.src, `${s.base}/`));
    assert.equal(r.status, 200, icon.src);
    assert.equal(r.headers.get('content-type'), 'image/png');
    if (icon.sizes) assert.equal(pngSize(Buffer.from(await r.arrayBuffer())), icon.sizes, icon.src);
  }
});

/** 在假的浏览器环境里跑 install.js */
function load({ standalone, iosStandalone } = {}) {
  const listeners = {};
  const window = {
    addEventListener: (type, f) => { listeners[type] = f; },
    matchMedia: () => ({ matches: !!standalone }),
  };
  vm.runInNewContext(fs.readFileSync(path.join(WEB, 'install.js'), 'utf8'), { window, navigator: { standalone: iosStandalone }, Promise });
  return { api: window.RcInstall, fire: (type, e) => listeners[type](e) };
}

function promptEvent() {
  const e = { prevented: 0, prompted: 0, preventDefault: () => { e.prevented++; }, prompt: async () => { e.prompted++; } };
  return e;
}

test('浏览器说能装时弹它的安装框，一个事件只弹一次；装好后不再显示这一项', () => {
  const { api, fire } = load();
  let done = 0;
  api.onInstalled(() => { done++; });
  assert.equal(api.available(), true);
  assert.equal(api.prompt(), false, '还没收到事件，弹不了');

  const first = promptEvent();
  fire('beforeinstallprompt', first);
  assert.equal(first.prevented, 1);
  assert.equal(api.prompt(), true);
  assert.equal(api.prompt(), false);
  assert.equal(first.prompted, 1);

  // 用户取消以后浏览器再发一个，又能弹
  fire('beforeinstallprompt', promptEvent());
  assert.equal(api.prompt(), true);

  fire('appinstalled', {});
  assert.equal(done, 1);
  assert.equal(api.available(), false);
  // 卸载以后浏览器重新发事件
  fire('beforeinstallprompt', promptEvent());
  assert.equal(api.available(), true);
});

test('已经是从桌面图标打开的，不显示这一项', () => {
  assert.equal(load({ standalone: true }).api.available(), false);
  assert.equal(load({ iosStandalone: true }).api.available(), false);
});

test('手动安装的步骤按浏览器给', () => {
  const { api } = load();
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ';
  const g = (ua, over = {}) => api.guide({ ua, platform: '', touch: 0, secure: true, ...over });
  assert.match(g('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari/604.1'), /添加到主屏幕/);
  assert.match(g(`${mac}Version/19.0 Safari/605.1.15`, { platform: 'MacIntel', touch: 5 }), /添加到主屏幕/, 'iPad 自称是 Mac');
  assert.match(g(`${mac}Version/19.0 Safari/605.1.15`, { platform: 'MacIntel' }), /程序坞/);
  assert.match(g(`${mac}Chrome/150.0.0.0 Safari/537.36`, { platform: 'MacIntel' }), /地址栏右边/);
  assert.match(g('Mozilla/5.0 (Linux; Android 15) Chrome/150.0.0.0 Mobile Safari/537.36'), /安装应用/);
  assert.match(g('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/150.0.0.0 Safari/537.36', { secure: false }), /不是用 https/);
});
