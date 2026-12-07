#!/usr/bin/env node
'use strict';
/**
 * 用 Node.js 跑的开机器（docs/13）：和 ESP32 固件（esp32-waker/）说同一套协议（协议文档 2.12）。
 * 家里已经有一台一直开着的设备（树莓派、NAS、软路由、另一台不关机的电脑）时可以直接用它，不用另买 ESP32；
 * 也用来在没有 ESP32 时联调。
 *
 *   node tools/waker.js --server rc.example.com --code ABCD-EFGH --name 书房树莓派   第一次：用配对码配对
 *   node tools/waker.js                                                             之后：用记下的令牌连
 *
 * 其它参数：
 *   --config <文件>   令牌存在哪，默认 ~/.remote-claude-waker.json（只有自己能读）
 *   --dry-run         收到开机指令时只打印、不真的发唤醒包（联调用）
 *
 * 要 Node.js 22 以上（自带 WebSocket），不用装别的包。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const crypto = require('crypto');

const VERSION = '0.1.0';
const PROTO = 2;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a.startsWith('--')) out[a.slice(2)] = argv[++i];
  }
  return out;
}

/** 服务器地址写法同手机 App 登录页：rc.example.com、https://…、http://127.0.0.1:8787 */
function wsUrlOf(server) {
  let s = String(server || '').trim();
  if (!s) return null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  const secure = u.protocol === 'https:' || u.protocol === 'wss:';
  return `${secure ? 'wss' : 'ws'}://${u.host}/ws`;
}

/** 本机各网卡所在网段的广播地址，再加上全网广播 */
function broadcastAddresses() {
  const set = new Set(['255.255.255.255']);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      // /32 的网卡（Tailscale 之类的虚拟网卡）没有可广播的网段
      if (a.family !== 'IPv4' || a.internal || !a.netmask || a.netmask === '255.255.255.255') continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      set.add(ip.map((b, i) => (b | (~mask[i] & 255)) & 255).join('.'));
    }
  }
  return [...set];
}

/** 魔术包：6 个 0xFF，再把网卡地址重复 16 遍 */
function magicPacket(mac) {
  const bytes = mac.split(':').map((h) => parseInt(h, 16));
  if (bytes.length !== 6 || bytes.some((b) => !(b >= 0 && b <= 255))) return null;
  const buf = Buffer.alloc(102, 0xff);
  for (let i = 0; i < 16; i++) Buffer.from(bytes).copy(buf, 6 + i * 6);
  return buf;
}

function sendMagic(macs) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const targets = broadcastAddresses();
    let pending = 0;
    let sent = 0;
    const done = () => {
      if (--pending === 0) {
        sock.close();
        resolve(sent);
      }
    };
    sock.bind(() => {
      sock.setBroadcast(true);
      for (const mac of macs) {
        const pkt = magicPacket(mac);
        if (!pkt) continue;
        for (const addr of targets) {
          for (const port of [9, 7]) {
            pending++;
            sock.send(pkt, port, addr, (err) => {
              if (!err) sent++;
              done();
            });
          }
        }
      }
      if (!pending) {
        sock.close();
        resolve(0);
      }
    });
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = path.resolve(args.config || path.join(os.homedir(), '.remote-claude-waker.json'));
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* 第一次用 */
  }
  if (args.server) cfg.server = args.server;
  if (args.name) cfg.name = args.name;
  if (!cfg.deviceId) cfg.deviceId = `node-${crypto.randomBytes(6).toString('hex')}`;
  const save = () => fs.writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });

  const url = wsUrlOf(cfg.server);
  if (!url) {
    console.error('没有服务器地址：第一次用时带上 --server rc.example.com --code 配对码');
    process.exit(2);
  }
  let code = args.code || '';
  if (!cfg.token && !code) {
    console.error('还没配对：带上 --code 配对码（手机 App 或网页：设置 → 开机器 → 添加）');
    process.exit(2);
  }
  save();

  let retry = 5000;
  const log = (...a) => console.log(new Date().toISOString(), ...a);

  function connect() {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => {
      const hello = cfg.token
        ? { type: 'auth', role: 'waker', token: cfg.token }
        : { type: 'pair', code, deviceId: cfg.deviceId, deviceName: cfg.name || `开机器 ${os.hostname()}` };
      ws.send(JSON.stringify({ ...hello, proto: PROTO, client: `node-waker/${VERSION}` }));
    });
    ws.addEventListener('message', async (e) => {
      let msg;
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      switch (msg.type) {
        case 'pair-ok':
          cfg.token = msg.token;
          cfg.name = msg.name;
          code = '';
          save();
          log(`配对成功：${msg.name}，令牌存在 ${file}`);
          break;
        case 'auth-ok':
          retry = 5000;
          log(`已上线：${msg.name}（${url}）`);
          break;
        case 'wake': {
          const macs = Array.isArray(msg.macs) ? msg.macs.filter((m) => typeof m === 'string') : [];
          let sent = macs.length;
          if (args.dryRun) log(`开机（只打印，没发）：${macs.join(', ')}`);
          else {
            sent = await sendMagic(macs);
            log(`开机：${macs.join(', ')}，发出 ${sent} 个包（${broadcastAddresses().join(' ')}）`);
          }
          ws.send(JSON.stringify({ type: 'wake-result', req: msg.req, ok: sent > 0, ...(sent ? {} : { code: 'send-failed' }) }));
          break;
        }
        case 'pair-fail':
        case 'auth-fail':
          log(`${msg.type}: ${msg.reason}`);
          if (msg.reason === 'locked') {
            retry = 15 * 60 * 1000;
            break;
          }
          if (msg.type === 'auth-fail' && (msg.reason === 'revoked' || msg.reason === 'bad-token')) {
            delete cfg.token;
            save();
            console.error('这台开机器已被移除或要重新配对：在手机上拿一个新的配对码，带上 --code 再运行');
          } else if (msg.type === 'pair-fail') {
            console.error('配对失败：配对码不对或过期了，在手机上重新拿一个');
          }
          process.exit(1);
          break;
        case 'replaced':
          log('同一台开机器又从别处连上了，1 分钟后再试');
          retry = 60 * 1000;
          break;
        default:
      }
    });
    ws.addEventListener('close', () => {
      log(`和服务器断开了，${Math.round(retry / 1000)} 秒后重连`);
      setTimeout(connect, retry);
    });
    ws.addEventListener('error', () => {});
  }

  connect();
}

if (require.main === module) main();

module.exports = { wsUrlOf, magicPacket, broadcastAddresses };
