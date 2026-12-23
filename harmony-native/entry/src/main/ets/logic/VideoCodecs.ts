/** 只用到编码的 mimeType（@ohos/webrtc 的 RTCRtpCodec 有这个字段） */
export interface MimeTyped {
  mimeType: string;
}

/** 'video/VP9' -> 'vp9' */
function codecName(mimeType: string): string {
  const slash = mimeType.indexOf('/');
  return (slash >= 0 ? mimeType.substring(slash + 1) : mimeType).toLowerCase();
}

/**
 * 这个 App 接收视频时愿意用哪些编码。
 *
 * 不收 H.265：@ohos/webrtc 1.0.5 报自己能收 H.265，可一旦协商到它，App 就在 libohos_webrtc.so 的
 * worker_thread 里 SIGSEGV（访问 0 地址）闪退（2026-12-17 真机：被控端配置写了 "codec": "H265"，6 次连接
 * 6 次 cppcrash，日志里刚协商出 H265、建完接收流，连接还没连通就崩了）。去掉以后协商时就没有 H.265 可选。
 *
 * 留下的按被控端 offer 里的先后排：设了 setCodecPreferences，应答里编码的先后就跟着它走，被控端发的是应答里
 * 排第一的那种。按 getCapabilities 原来的顺序（这个库是 H264 打头），被控端就会落到 H.264，和手机协商出的
 * 受限基线档在电脑上是最糊的 OpenH264（同一天真机上见过）。按 offer 排，就和不设偏好时一样听被控端的
 */
export class VideoCodecs {
  /** offer 里各个 m=video 段 a=rtpmap 的编码名，按出现的先后、去重、小写，比如 ['h265', 'rtx', 'vp9'] */
  static offerOrder(sdp: string): string[] {
    const names: string[] = [];
    let inVideo = false;
    for (const line of sdp.split(/\r?\n/)) {
      if (line.startsWith('m=')) {
        inVideo = line.startsWith('m=video');
        continue;
      }
      if (!inVideo || !line.startsWith('a=rtpmap:')) {
        continue;
      }
      // a=rtpmap:98 VP9/90000
      const space = line.indexOf(' ');
      const slash = line.indexOf('/', space);
      if (space < 0 || slash < 0) {
        continue;
      }
      const name = line.substring(space + 1, slash).toLowerCase();
      if (!names.includes(name)) {
        names.push(name);
      }
    }
    return names;
  }

  /** 应答协商出的编码：被控端发的是应答里排第一的那种。小写，比如 'vp9'；没有视频段时是空字符串 */
  static negotiated(answerSdp: string): string {
    const names = VideoCodecs.offerOrder(answerSdp);
    return names.length > 0 ? names[0] : '';
  }

  /**
   * 去掉 H.265，其余的按 offer 里的先后排。getCapabilities 里 rtx 紧跟在各自的编码后面，排的时候连着一起挪
   * （H.265 后面的 rtx 跟着它一起去掉）；offer 里没有的排最后，排位一样的保持传进来的先后。不改传进来的数组
   */
  static receivable<T extends MimeTyped>(codecs: T[], offerSdp: string): T[] {
    const order = VideoCodecs.offerOrder(offerSdp);
    const groups: T[][] = [];
    for (const c of codecs) {
      if (codecName(c.mimeType) === 'rtx' && groups.length > 0) {
        groups[groups.length - 1].push(c);
      } else {
        groups.push([c]);
      }
    }
    const kept = groups.filter((g: T[]): boolean => codecName(g[0].mimeType) !== 'h265');
    const rank = (g: T[]): number => {
      const i = order.indexOf(codecName(g[0].mimeType));
      return i >= 0 ? i : order.length;
    };
    const idx: number[] = kept.map((_g: T[], i: number): number => i);
    idx.sort((a: number, b: number): number => (rank(kept[a]) - rank(kept[b])) || (a - b));
    const out: T[] = [];
    for (const i of idx) {
      for (const c of kept[i]) {
        out.push(c);
      }
    }
    return out;
  }
}
