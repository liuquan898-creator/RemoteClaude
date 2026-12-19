'use strict';
// 在发送端裁剪，手机、网页和录像统计看到的都是实际视频尺寸。映射随采集轨道走，不能跨窗口复用。
const RcCodexView = (() => {
  const states = new WeakMap();

  function rect(box, width, height) {
    if (!box || Math.abs(box.width - width) > 2 || Math.abs(box.height - height) > 2) return null;
    const even = (n) => Math.floor(n / 2) * 2;
    const x = even(box.left), y = even(box.top);
    const w = even(Math.min(width, box.right) - x), h = even(Math.min(height, box.bottom) - y);
    if (!(x >= 0 && y >= 0 && w >= 200 && h >= 160)) return null;
    return { x, y, width: w, height: h, frameWidth: width, frameHeight: height };
  }

  function mapPoint(r, event) {
    if (!r) return event;
    const ev = { ...event };
    for (const name of ['x', 'x0']) {
      if (Number.isFinite(ev[name])) ev[name] = (r.x + ev[name] * (r.width - 1)) / (r.frameWidth - 1);
    }
    for (const name of ['y', 'y0']) {
      if (Number.isFinite(ev[name])) ev[name] = (r.y + ev[name] * (r.height - 1)) / (r.frameHeight - 1);
    }
    return ev;
  }

  function focus(raw, measure, report) {
    if (typeof MediaStreamTrackProcessor === 'undefined' || typeof MediaStreamTrackGenerator === 'undefined' ||
        typeof VideoFrame === 'undefined') return raw;
    const source = raw.getVideoTracks()[0];
    const track = new MediaStreamTrackGenerator({ kind: 'video' });
    const stream = new MediaStream([track]);
    const reader = new MediaStreamTrackProcessor({ track: source }).readable.getReader();
    const writer = track.writable.getWriter();
    const state = { rect: null, close, resizing: false };
    states.set(stream, state);
    let closed = false, timer, box, cropped, resizeDeadline;
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      reader.cancel().catch(() => {});
      writer.close().catch(() => {});
      raw.getTracks().forEach((t) => t.stop());
      states.delete(stream);
    }
    async function update() {
      try { box = await measure(); } catch { box = null; }
      if (!closed) timer = setTimeout(update, state.resizing ? 150 : 1000);
    }
    async function pump() {
      await update(); // 第一帧也等定位完成，避免刚选会话时闪过整窗
      while (!closed) {
        const { done, value: frame } = await reader.read();
        if (done) break;
        let out;
        try {
          const r = rect(box, frame.displayWidth, frame.displayHeight);
          // 字号重排时视频尺寸先变，UIA 的边界会晚一帧到达。短时保留上一帧，避免闪出整窗和侧栏。
          const old = state.rect;
          if (!r && old && (frame.displayWidth !== old.frameWidth || frame.displayHeight !== old.frameHeight)) {
            if (!state.resizing) {
              state.resizing = true;
              resizeDeadline = Date.now() + 2400;
            }
            if (Date.now() < resizeDeadline) continue;
          }
          if (r) {
            const { x, y, width, height } = r;
            out = new VideoFrame(frame, { visibleRect: { x, y, width, height },
              displayWidth: width, displayHeight: height });
          }
          await writer.write(out || frame);
          state.rect = r;
          state.resizing = false;
          if (cropped !== !!r) {
            cropped = !!r;
            report(cropped ? 'Codex 已定位对话区' : 'Codex 当前显示整个窗口');
          }
        } finally {
          out?.close();
          frame.close();
        }
      }
    }
    pump().catch((err) => { if (!closed) report('Codex 采集结束：' + err.message); }).finally(close);
    return stream;
  }
  function stop(stream) {
    states.get(stream)?.close();
    stream?.getTracks().forEach((t) => t.stop());
  }
  function input(stream, ev) {
    const state = states.get(stream);
    // 旧画面的位置不能用于点击新布局。仍允许松键、结束手势和连续调字号。
    if (state?.resizing && ['m', 'd', 'w', 'pt', 'ps'].includes(ev.t)) return null;
    return mapPoint(state?.rect, ev);
  }
  return { focus, stop, rect, mapPoint, input };
})();
if (typeof module !== 'undefined') module.exports = RcCodexView;
