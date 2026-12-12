'use strict';
/**
 * 视频编码的配置（docs/05 的 2.71 之后的实测）：用哪种编码、要不要硬件编码。
 *
 *   codec           优先用的编码。配置里写了就照用；没写时一律 VP9（pickCodec）
 *   hardwareEncode  默认开：有显卡编码器就用。只有写成 false 才在启动时加 disable-accelerated-video-encode，全用软编
 *
 * 0.9.52 曾经给有 NVIDIA 显卡的电脑自动选 H264，发布后真机上落到了 OpenH264（见 pickCodec 里的说明），0.9.53 改回一律 VP9。
 *
 * 各种编码的实测（i7-14700HX 加 NVIDIA 显卡那台电脑上，深色聊天界面、窗口 640x1008 物理像素，本机两个页面对连）：
 * - NVIDIA 的 H.264 硬件编码（MediaFoundationVideoEncodeAccelerator，NVIDIA H.264 Encoder MFT）：静止时文字区域 PSNR
 *   约 52dB，和原画看不出差别；画面变化后第一帧约 70ms，稀疏变化时端到端 97～124ms。**只在本机对连里量到过，
 *   和安卓手机连时没走到它。**
 * - VP9：有显卡编码器就走硬件（那台是 Intel 的 VP9 MFT），文字最清楚（约 56dB），可画面很少变化时（每秒 1～4 帧，
 *   打字回显、点一下界面）每帧要几十到几百毫秒，端到端中位数 120～340ms。没有 NVIDIA 时仍用它（0.9.51 的行为）。
 * - H.264 软编（OpenH264）：屏幕内容模式下量化参数被钉在 26～35（OpenH264 的 MIN_SCREEN_QP，WebRTC 不设），
 *   文字区域只有约 42dB，比 VP8 还糊，不当默认。
 * - VP9 软编（libvpx）：稀疏变化后第一帧多数要等约 1 秒，不当默认；所以硬件编码默认开。
 * - Intel、AMD 的 H.264 硬件编码没测过，AV1 控制端能不能解没验证，都不当默认。
 */

/** NVIDIA 的 PCI 厂商号 */
const NVIDIA = 0x10de;

/**
 * @param {object} raw 配置文件的内容
 * @returns {{ codec: string|null, hardwareEncode: boolean }} codec 为 null 表示没写，等拿到显卡信息再选（pickCodec）
 */
function encodeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const codec = typeof r.codec === 'string' && r.codec.trim() ? r.codec.trim() : null;
  return { codec, hardwareEncode: r.hardwareEncode !== false };
}

/** app.getGPUInfo('basic') 的结果 -> 显卡厂商号列表；拿不到时空列表 */
function gpuVendorIdsOf(info) {
  const devs = info && Array.isArray(info.gpuDevice) ? info.gpuDevice : [];
  return devs.map((d) => Number(d && d.vendorId)).filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * 定下优先用的编码。
 * @param {{ configured: string|null, gpuVendorIds: number[]|null, hardwareEncode?: boolean }} o  configured 是配置里写的
 *   （没写为 null），gpuVendorIds 是显卡厂商号（拿不到为 null 或空），hardwareEncode 是硬件编码开没开（不给当开着）
 * @returns {{ codec: string, why: string }}
 */
function pickCodec({ configured, gpuVendorIds, hardwareEncode = true }) {
  if (configured) return { codec: configured, why: `配置里写了 ${configured}` };
  // 0.9.52 在这里给有 NVIDIA 显卡的电脑自动选了 H264，图的是 NVIDIA 的硬件编码。本机对连测试里确实走硬编，
  // 可发布后真机（安卓手机）一连上，stream.log 里编码器是 OpenH264：和手机协商出来的 H.264 没走硬件，
  // 落到了最糊的软编。原因查清、在真机上确认走硬编之前不自动选 H264（0.9.53 起），一律 VP9，和 0.9.51 一样。
  // 显卡、硬件编码开没开只写进日志，方便以后对照
  if (!hardwareEncode) return { codec: 'VP9', why: '硬件编码关着，优先 VP9' };
  if (Array.isArray(gpuVendorIds) && gpuVendorIds.includes(NVIDIA)) return { codec: 'VP9', why: '有 NVIDIA 显卡，优先 VP9' };
  if (!Array.isArray(gpuVendorIds) || !gpuVendorIds.length) return { codec: 'VP9', why: '没拿到显卡信息，优先 VP9' };
  return { codec: 'VP9', why: '没有 NVIDIA 显卡，优先 VP9' };
}

/** 启动时要加的 Chromium 开关：[[名字, 值?], ...] */
function encodeSwitches(enc) {
  return enc.hardwareEncode ? [] : [['disable-accelerated-video-encode']];
}

/**
 * 启动日志里的一句，比如「视频编码：有 NVIDIA 显卡，优先 H264；硬件编码：开」
 * @param {{ hardwareEncode: boolean }} enc
 * @param {{ why: string }} pick pickCodec 的结果
 */
function encodeLogLine(enc, pick) {
  const hw = enc.hardwareEncode ? '硬件编码：开' : '硬件编码：关（配置 hardwareEncode 是 false）';
  return `视频编码：${pick.why}；${hw}`;
}

/**
 * 画面不变时每秒至少送几帧给编码器（配置 minFps，默认 5，0 为关）。
 *
 * 窗口画面不变时屏幕采集不出新帧，编码器就闲着。实测（i7-14700HX，Intel 的 VP9 硬件编码，docs/05 的 2.71 之后）
 * 闲下来超过一两秒后，下一帧要 200～500ms 才编出来（打字回显、点一下界面就慢半拍；真机 stream.log 里
 * "编码 233.7ms/帧"）；画面不变时也按每秒 5 帧送，每帧稳定在 4～5ms，采到→收到最大 12ms，清晰度不变，
 * 代价是看着静止画面时码率从约 100kbps 涨到约 170kbps。每秒 10 帧以上没有更多好处，只多费流量。
 * 送帧靠采集约束 minFrameRate：Chromium 对视频轨道按最低帧率定时要刷新帧，屏幕采集源停着不出帧时
 * 就把上一帧再送一遍（media_stream_video_track.cc 的 StartTimerForRequestingFrames）
 */
const DEFAULT_MIN_FPS = 5;

/**
 * @param {object} raw 配置文件的内容
 * @param {number} maxFps 帧率上限（已解析好的）
 * @returns {number} 0 表示不补帧；不是数字、负数用默认值；大于 maxFps 时取 maxFps
 */
function minFpsOf(raw, maxFps) {
  const v = raw && typeof raw === 'object' ? raw.minFps : undefined;
  let n = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : DEFAULT_MIN_FPS;
  if (maxFps > 0 && n > maxFps) n = maxFps;
  return n;
}

/** 启动日志里的一句，比如「画面不变时补帧：每秒 5 帧」 */
function minFpsLogLine(minFps) {
  return minFps > 0
    ? `画面不变时补帧：每秒 ${minFps} 帧（编码器不闲下来，稀疏变化时不慢半拍；配置 minFps 写 0 关掉）`
    : '画面不变时补帧：关（配置 minFps 是 0）';
}

module.exports = { NVIDIA, DEFAULT_MIN_FPS, encodeConfig, gpuVendorIdsOf, pickCodec, encodeSwitches, encodeLogLine, minFpsOf, minFpsLogLine };
