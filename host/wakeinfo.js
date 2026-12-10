'use strict';
/**
 * 报给服务器的网卡地址（开机器，docs/14、协议文档 2.12）：被控端每次连上服务器报一次，
 * 电脑关机以后，家里的开机器拿它在局域网里发网络唤醒包。
 *
 * 只报物理网卡：虚拟网卡（Hyper-V、WSL、VMware、VPN……）、随机地址（本地管理位为 1）唤醒不了电脑，报了只是多发几个包。
 * 有线网卡排在前面：关机状态下的网络唤醒一般只有有线网卡支持。os.networkInterfaces() 只列有 IP 的网卡，
 * 没插网线的那块不在里面——电脑平时用哪块上网，就报哪块。
 */
const os = require('os');

const MAX = 8;
const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
/** 按网卡名认出来的虚拟网卡（Windows 的"连接名"、macOS 和 Linux 的接口名） */
const VIRTUAL_RE = /vEthernet|Hyper-V|WSL|VMware|VirtualBox|Virtual|Loopback|Bluetooth|蓝牙|Tailscale|ZeroTier|WireGuard|OpenVPN|TAP-|Docker|^vbox|^utun|^awdl|^llw|^bridge|^veth|^anpi|^ap\d|^lo\d*$/i;
/** 按网卡名认出来的有线网卡 */
const WIRED_RE = /以太网|Ethernet|^eth|^en[opsx]/i;

/**
 * @param {ReturnType<typeof os.networkInterfaces>} [ifaces] 测试时传假的
 * @returns {string[]} 小写、冒号分隔，有线的在前，各自按地址排序（每次连上报的顺序一样，服务器就不用重写）
 */
function macAddresses(ifaces = os.networkInterfaces()) {
  const wired = [];
  const other = [];
  for (const [name, addrs] of Object.entries(ifaces || {})) {
    if (VIRTUAL_RE.test(name)) continue;
    for (const a of addrs || []) {
      if (!a || a.internal || typeof a.mac !== 'string') continue;
      const mac = a.mac.toLowerCase();
      if (!MAC_RE.test(mac) || mac === '00:00:00:00:00:00') continue;
      // 第一个字节的最低位是组播，次低位是本地管理（随机地址、虚拟网卡）
      if (parseInt(mac.slice(0, 2), 16) & 3) continue;
      if (wired.includes(mac) || other.includes(mac)) continue;
      (WIRED_RE.test(name) ? wired : other).push(mac);
    }
  }
  return [...wired.sort(), ...other.sort()].slice(0, MAX);
}

module.exports = { macAddresses };
