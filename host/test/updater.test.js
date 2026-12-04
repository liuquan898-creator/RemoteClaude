'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createUpdater } = require('../updater');

test('平台不做自动升级（Mac 版第一版，docs/12）：装好的正式版也和开发版一样是 dev，不检查、不下载', () => {
  const app = { getVersion: () => '1.2.3', isPackaged: true };
  const u = createUpdater({ app, log: () => {}, getFeed: () => ({ url: 'https://x', token: 't' }), isIdle: () => true, enabled: false });
  assert.equal(u.state.status, 'dev');
  u.check();
  assert.equal(u.state.status, 'dev');
  assert.equal(u.install(), false);
});
