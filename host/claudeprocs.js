'use strict';
/**
 * 列出正在运行的某个程序的进程，连同启动参数和几个指定的环境变量（claudehomes.js 用来看 Claude 用的是哪个目录）。
 *
 * 环境变量里可能有密钥，所以只挑 ENV_NAMES 里的几个目录带出来，别的不留、不记日志。
 * 读法：进程的 PEB 里有 ProcessParameters，它指着命令行和环境变量块。PEB 的这几个位置是 64 位 Windows 一直没变过的
 * （System Informer、Process Explorer 也这么读）；被控端和 Claude 都只有 64 位的。别的用户的、管理员权限的进程打不开，跳过。
 *
 * 一加载就用 koffi 打开系统库，只能在 Windows 上 require，经 platform/win32.js 拿。
 */
const koffi = require('koffi');
const path = require('path');
const { processExePath } = require('./win32');

const kernel32 = koffi.load('kernel32.dll');
const ntdll = koffi.load('ntdll.dll');
const EnumProcesses = kernel32.func('bool __stdcall K32EnumProcesses(_Out_ uint32_t *pids, uint32_t bytes, _Out_ uint32_t *needed)');
const OpenProcess = kernel32.func('uintptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)');
const CloseHandle = kernel32.func('bool __stdcall CloseHandle(uintptr_t h)');
const ReadProcessMemory = kernel32.func(
  'bool __stdcall ReadProcessMemory(uintptr_t h, uint64_t address, _Out_ uint8_t *buf, size_t size, _Out_ size_t *read)'
);
const NtQueryInformationProcess = ntdll.func(
  'int32_t __stdcall NtQueryInformationProcess(uintptr_t h, int cls, _Out_ uint8_t *info, uint32_t size, _Out_ uint32_t *returned)'
);

const PROCESS_QUERY_INFORMATION = 0x0400;
const PROCESS_VM_READ = 0x0010;
const PROCESS_BASIC_INFORMATION_SIZE = 48;
/** PROCESS_BASIC_INFORMATION.PebBaseAddress、PEB.ProcessParameters，和 RTL_USER_PROCESS_PARAMETERS 里的几项（64 位） */
const PBI_PEB = 8;
const PEB_PARAMS = 0x20n;
const PARAMS_COMMAND_LINE = 0x70n;
const PARAMS_ENVIRONMENT = 0x80n;
const PARAMS_ENVIRONMENT_SIZE = 0x3f0n;
/** 环境变量块不会比这更大，读出更大的数就是读错了 */
const MAX_ENV_BYTES = 1024 * 1024;

const ENV_NAMES = ['CLAUDE_CONFIG_DIR', 'USERPROFILE'];

function readMemory(h, address, size) {
  const buf = Buffer.alloc(size);
  if (!size || !address || !ReadProcessMemory(h, address, buf, size, [0])) return null;
  return buf;
}

function readPointer(h, address) {
  const b = readMemory(h, address, 8);
  return b ? b.readBigUInt64LE(0) : 0n;
}

/** 环境变量块（名字=值，用 \0 隔开）里要的那几个，名字不分大小写 */
function pickEnv(block) {
  const out = {};
  for (const item of block.toString('utf16le').split('\0')) {
    const eq = item.indexOf('=', 1); // "=C:=C:\..." 这种隐藏变量以等号开头
    const name = item.slice(0, Math.max(eq, 0)).toUpperCase();
    if (ENV_NAMES.includes(name)) out[name] = item.slice(eq + 1);
  }
  return out;
}

/** 一个进程的启动参数和那几个环境变量；打不开、读不出来返回 null */
function readParams(pid) {
  const h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);
  if (!h) return null;
  try {
    const info = Buffer.alloc(PROCESS_BASIC_INFORMATION_SIZE);
    if (NtQueryInformationProcess(h, 0, info, info.length, [0]) !== 0) return null;
    const params = readPointer(h, info.readBigUInt64LE(PBI_PEB) + PEB_PARAMS);
    if (!params) return null;
    const cmd = readMemory(h, params + PARAMS_COMMAND_LINE, 16); // UNICODE_STRING：长度（字节）、容量、指针
    const args = cmd && readMemory(h, cmd.readBigUInt64LE(8), cmd.readUInt16LE(0));
    const envSize = Number(readPointer(h, params + PARAMS_ENVIRONMENT_SIZE));
    const env = envSize <= MAX_ENV_BYTES ? readMemory(h, readPointer(h, params + PARAMS_ENVIRONMENT), envSize) : null;
    return { args: args ? args.toString('utf16le') : '', env: env ? pickEnv(env) : {} };
  } finally {
    CloseHandle(h);
  }
}

/** 正在运行的、可执行文件名是 exeName 的进程 */
function list(exeName = 'claude.exe') {
  const pids = new Uint32Array(8192);
  const needed = [0];
  if (!EnumProcesses(pids, pids.byteLength, needed)) throw new Error('列不出进程');
  const want = exeName.toLowerCase();
  const out = [];
  for (const pid of pids.subarray(0, needed[0] / 4)) {
    const exe = processExePath(pid);
    if (path.win32.basename(exe).toLowerCase() !== want) continue;
    const p = readParams(pid);
    if (p) out.push({ pid, exe, ...p });
  }
  return out;
}

module.exports = { list };
