'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { macAddresses } = require('../wakeinfo');

const v4 = (mac, extra = {}) => ({ address: '192.168.1.10', family: 'IPv4', internal: false, mac, ...extra });
const v6 = (mac) => ({ address: 'fe80::1', family: 'IPv6', internal: false, mac });

test('只报物理网卡，有线的在前，同一块网卡的 IPv4、IPv6 只算一次', () => {
  const ifaces = {
    WLAN: [v4('3C:A9:F4:11:22:33')],
    '以太网 2': [v6('a8:a1:59:aa:bb:cc'), v4('a8:a1:59:aa:bb:cc')],
    'vEthernet (WSL)': [v4('00:15:5d:01:02:03')],
    'VMware Network Adapter VMnet8': [v4('00:50:56:c0:00:08')],
    'Loopback Pseudo-Interface 1': [v4('00:00:00:00:00:00', { internal: true })],
    Tailscale: [v4('00:00:00:00:00:00')],
    'Wi-Fi Direct': [v4('3e:a9:f4:11:22:33')], // 本地管理位为 1：随机地址
  };
  assert.deepEqual(macAddresses(ifaces), ['a8:a1:59:aa:bb:cc', '3c:a9:f4:11:22:33']);
});

test('macOS、Linux 的接口名', () => {
  const ifaces = {
    lo0: [v4('00:00:00:00:00:00', { internal: true })],
    en0: [v4('f0:18:98:01:02:03')],
    utun3: [v4('00:00:00:00:00:00')],
    bridge0: [v4('36:00:00:00:00:00')],
    eth0: [v4('dc:a6:32:01:02:03')],
    wlan0: [v4('dc:a6:32:01:02:04')],
  };
  // en0 在 Mac 上可能是有线也可能是 Wi-Fi，名字看不出来，算在后面
  assert.deepEqual(macAddresses(ifaces), ['dc:a6:32:01:02:03', 'dc:a6:32:01:02:04', 'f0:18:98:01:02:03']);
});

test('没有网卡、格式不对时是空的；最多 8 个', () => {
  assert.deepEqual(macAddresses({}), []);
  assert.deepEqual(macAddresses({ x: [{ mac: 'zz' }, null] }), []);
  const many = {};
  for (let i = 0; i < 12; i++) many[`以太网 ${i}`] = [v4(`a8:a1:59:00:00:${String(i).padStart(2, '0')}`)];
  assert.equal(macAddresses(many).length, 8);
  assert.ok(Array.isArray(macAddresses()), '不传参数时读本机');
});
