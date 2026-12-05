'use strict';
/**
 * "系统弹窗提醒"的开关，记在用户资料目录的 popups.json 里（被控端窗口里那一栏的"打开""关闭"，docs/09 第 11 节）。
 * 没记过时按配置 popupNotice（默认开）。
 */
const fs = require('fs');
const path = require('path');

/**
 * 读记下的开关。文件不在（从没记过）返回 null；读不出、内容不对记一笔，也当没记过
 * @returns {boolean|null}
 */
function readSetting(file, { readFileSync = fs.readFileSync, log = () => {} } = {}) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code !== 'ENOENT') log(`读开关失败（${err.message}），当没记过`);
    return null;
  }
  try {
    const v = JSON.parse(text);
    if (v && typeof v.on === 'boolean') return v.on;
  } catch {
    /* 下面一起记 */
  }
  log(`开关的文件内容不对，当没记过：${file}`);
  return null;
}

function writeSetting(file, on, { writeFileSync = fs.writeFileSync, mkdirSync = fs.mkdirSync } = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ on: !!on }) + '\n');
}

module.exports = { readSetting, writeSetting };
