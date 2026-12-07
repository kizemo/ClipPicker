/* webm.js —— WebM/Matroska 音频轨 → fMP4（Opus-in-MP4）重封装
 * ============================================================================
 * 背景（docs/handoff-xg-video-saver.md §14）：
 *   YouTube 在 Edge 上把画面和声音拆成两条独立轨塞进 MSE ——
 *   视频轨是 fMP4（av01 / avc1），音频轨却是 fWebM（Opus）。
 *   merge.js 只会拼 fMP4，所以这类页面在保存时被容器闸门拦下，
 *   报「该站分片不是纯 MP4(fMP4)，无法合轨：音频轨 WebM」。
 *
 * 本模块只做一件事：把「一条 WebM 音频轨的全部分片」重封装成等价的一条 fMP4 音频轨
 *     · init 段 = ftyp + moov（一个音轨，stsd 里是 Opus sample entry + dOps）
 *     · 每个媒体分片 = moof + mdat（tfhd / tfdt / trun 齐备，tfdt 单调递增）
 * 输出形态与真实 fMP4 分片完全一致，于是 merge.js 的双轨合轨、时间轴守卫、
 * 重定基、质量核算全部原样复用，不需要第二套合轨器。
 *
 * 硬约束（不碰的东西）：
 *   · 不重编码 —— Opus 包原样搬运，只换封装；
 *   · 不碰 DRM —— 只处理页面交给 MSE 的明文分片；
 *   · 不处理「视频轨也是 WebM」（VP9/AV1-in-Matroska）—— 那需要 vp09/av01 的
 *     sample entry 与 vpcC/av1C 配置，本轮不做，由 content.js 给出明确提示。
 *
 * 已知取舍：Opus 写进 MP4 是标准扩展（ISO/IEC 14496-12 + Opus-in-ISOBMFF），
 * Edge / Chrome / VLC / PotPlayer / ffmpeg 都认；Windows 自带「电影和电视」不认
 * Opus，可能没声音，这不是文件损坏。
 */
(function () {
  'use strict';

  /* ---------------- EBML 元素 ID（含长度标记位，按原始字节算数值） ---------------- */
  const ID = {
    EBML: 0x1A45DFA3,
    DocType: 0x4282,
    Segment: 0x18538067,
    Info: 0x1549A966,
    TimecodeScale: 0x2AD7B1,
    Duration: 0x4489,
    Tracks: 0x1654AE6B,
    TrackEntry: 0xAE,
    TrackNumber: 0xD7,
    TrackType: 0x83,
    CodecID: 0x86,
    CodecPrivate: 0x63A2,
    DefaultDuration: 0x23E383,
    CodecDelay: 0x56AA,
    SeekPreRoll: 0x56BB,
    Video: 0xE0,
    PixelWidth: 0xB0,
    PixelHeight: 0xBA,
    Audio: 0xE1,
    SamplingFrequency: 0xB5,
    Channels: 0x9F,
    Cluster: 0x1F43B675,
    Timecode: 0xE7,
    SimpleBlock: 0xA3,
    BlockGroup: 0xA0,
    Block: 0xA1,
    BlockDuration: 0x9B,
  };

  const OPUS_RATE = 48000;         // Opus 内部固定 48 kHz，MP4 轨时间基也用它
  const FRAG_FRAMES = OPUS_RATE * 2;   // 每 ~2 秒一个 moof（与真实分片量级相当）

  /* ============================================================================
   * 一、字节源：把若干 chunk 视作一条连续流
   * 为什么要这么做：抓到的分片是 appendBuffer 的原始切块，边界和 Cluster 边界无关，
   * 甚至可能劈在一个 Block 中间。这里用「前缀偏移 + 二分」随机访问，
   * 需要跨越 chunk 的少量字节才复制，整轨不做一次性 concat（大视频会翻倍占内存）。
   * ========================================================================== */

  function makeSource(chunks) {
    const arr = [];
    const starts = [];
    let total = 0;
    for (const c of chunks || []) {
      if (!c || !c.byteLength) continue;
      starts.push(total);
      arr.push(c);
      total += c.byteLength;
    }
    return { arr: arr, starts: starts, total: total };
  }

  function chunkIndexAt(src, off) {
    let lo = 0;
    let hi = src.starts.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (src.starts[mid] <= off) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return ans;
  }

  /** 取 [off, off+len) 的字节；在单个 chunk 内直接给视图（零拷贝），跨界才复制 */
  function bytesAt(src, off, len) {
    if (!(len > 0)) return new Uint8Array(0);
    if (off < 0 || off + len > src.total) {
      throw new Error('WebM 读取越界（偏移 ' + off + ' + 长度 ' + len + ' > 总长 ' + src.total + '）');
    }
    const i = chunkIndexAt(src, off);
    const c = src.arr[i];
    const local = off - src.starts[i];
    if (local + len <= c.byteLength) return c.subarray(local, local + len);
    const out = new Uint8Array(len);
    let got = 0;
    let idx = i;
    let pos = local;
    while (got < len && idx < src.arr.length) {
      const cc = src.arr[idx];
      const take = Math.min(cc.byteLength - pos, len - got);
      out.set(cc.subarray(pos, pos + take), got);
      got += take;
      idx++;
      pos = 0;
    }
    if (got < len) throw new Error('WebM 读取越界（尾部字节不足）');
    return out;
  }

  function u8(src, off) {
    return bytesAt(src, off, 1)[0];
  }

  function readUint(src, off, len) {
    const b = bytesAt(src, off, len);
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + b[i];
    return v;
  }

  function readAscii(src, off, len) {
    const b = bytesAt(src, off, len);
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(b[i]);
    return s;
  }

  function readFloat(src, off, len) {
    const b = bytesAt(src, off, len);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (len === 4) return dv.getFloat32(0);
    if (len === 8) return dv.getFloat64(0);
    return 0;
  }

  /**
   * 读 EBML 变长整数。
   * keepMarker=true 用于**元素 ID**（长度标记位属于 ID 的一部分，不能去掉）；
   * keepMarker=false 用于**元素大小 / 轨道号**，同时识别「未知大小」（全 1）。
   */
  function readVint(src, off, keepMarker) {
    const first = u8(src, off);
    if (!first) throw new Error('EBML 变长整数非法（首字节 0x00）');
    let len = 1;
    let mask = 0x80;
    while (!(first & mask)) { mask >>= 1; len++; }
    if (len > 8) throw new Error('EBML 变长整数长度非法');
    let v = keepMarker ? first : (first & (mask - 1));
    let unknown = !keepMarker && (first & (mask - 1)) === (mask - 1);
    for (let i = 1; i < len; i++) {
      const b = u8(src, off + i);
      if (b !== 0xFF) unknown = false;
      v = v * 256 + b;
    }
    return { value: v, len: len, unknown: unknown };
  }

  /** 读一个有符号 EBML 变长整数（EBML lacing 的差值用它） */
  function readVintSigned(src, off) {
    const v = readVint(src, off, false);
    const bias = Math.pow(2, 7 * v.len - 1) - 1;
    return { value: v.value - bias, len: v.len };
  }

  /** 读一个元素头（ID + 大小），返回它的载荷区间 */
  function readElement(src, off, end) {
    if (off + 2 > end) throw new Error('WebM 元素头被截断（偏移 ' + off + '）');
    const id = readVint(src, off, true);
    const sz = readVint(src, off + id.len, false);
    const payload = off + id.len + sz.len;
    const stop = sz.unknown ? end : payload + sz.value;
    if (stop > end) {
      throw new Error('WebM 元素越界（偏移 ' + off + '，声明 ' + sz.value + ' 字节，只剩 ' + (end - payload) + '）');
    }
    return { id: id.value, size: sz.unknown ? -1 : sz.value, start: off, payload: payload, end: stop, unknown: sz.unknown };
  }

  /* ============================================================================
   * 二、解析：Info / Tracks / Cluster → 样本列表
   * ========================================================================== */

  function parseInfo(src, e, out) {
    let off = e.payload;
    while (off < e.end) {
      const c = readElement(src, off, e.end);
      if (c.id === ID.TimecodeScale) out.timecodeScale = readUint(src, c.payload, c.size) || 1000000;
      else if (c.id === ID.Duration) out.duration = readFloat(src, c.payload, c.size);
      off = c.end;
    }
  }

  function parseAudioCfg(src, e) {
    const a = { rate: 48000, channels: 2 };
    let off = e.payload;
    while (off < e.end) {
      const c = readElement(src, off, e.end);
      if (c.id === ID.SamplingFrequency) a.rate = readFloat(src, c.payload, c.size) || 48000;
      else if (c.id === ID.Channels) a.channels = readUint(src, c.payload, c.size) || 2;
      off = c.end;
    }
    return a;
  }

  function parseVideoCfg(src, e) {
    const v = { width: 0, height: 0 };
    let off = e.payload;
    while (off < e.end) {
      const c = readElement(src, off, e.end);
      if (c.id === ID.PixelWidth) v.width = readUint(src, c.payload, c.size);
      else if (c.id === ID.PixelHeight) v.height = readUint(src, c.payload, c.size);
      off = c.end;
    }
    return v;
  }

  function parseTrackEntry(src, e) {
    const t = {
      number: 0, type: 0, codecId: '', codecPrivate: null,
      defaultDuration: 0, codecDelay: 0, seekPreRoll: 0, audio: null, video: null,
    };
    let off = e.payload;
    while (off < e.end) {
      const c = readElement(src, off, e.end);
      switch (c.id) {
        case ID.TrackNumber: t.number = readUint(src, c.payload, c.size); break;
        case ID.TrackType: t.type = readUint(src, c.payload, c.size); break;
        case ID.CodecID: t.codecId = readAscii(src, c.payload, c.size); break;
        case ID.CodecPrivate: t.codecPrivate = bytesAt(src, c.payload, c.size).slice(); break;
        case ID.DefaultDuration: t.defaultDuration = readUint(src, c.payload, c.size); break;
        case ID.CodecDelay: t.codecDelay = readUint(src, c.payload, c.size); break;
        case ID.SeekPreRoll: t.seekPreRoll = readUint(src, c.payload, c.size); break;
        case ID.Audio: t.audio = parseAudioCfg(src, c); break;
        case ID.Video: t.video = parseVideoCfg(src, c); break;
        default: break;
      }
      off = c.end;
    }
    return t;
  }

  function parseTracks(src, e) {
    const list = [];
    let off = e.payload;
    while (off < e.end) {
      const c = readElement(src, off, e.end);
      if (c.id === ID.TrackEntry) list.push(parseTrackEntry(src, c));
      off = c.end;
    }
    return list;
  }

  /**
   * 拆 SimpleBlock / Block 里的帧。lacing：0 无、1 Xiph、2 固定、3 EBML。
   * YouTube 的 Opus 通常一块一帧（无 lacing），其余分支是防御性支持。
   */
  function splitFrames(src, off, end, lacing) {
    if (lacing === 0) return [{ data: bytesAt(src, off, end - off), durTick: 0 }];
    const count = u8(src, off);
    const n = count + 1;
    if (!n || n > 256) throw new Error('WebM lacing 帧数异常：' + n);
    off += 1;

    const sizes = [];
    if (lacing === 1) {
      for (let i = 0; i < n - 1; i++) {
        let s = 0;
        let b = 255;
        while (b === 255) { b = u8(src, off); off += 1; s += b; }
        sizes.push(s);
      }
    } else if (lacing === 3) {
      const first = readVint(src, off, false);
      off += first.len;
      sizes.push(first.value);
      let prev = first.value;
      for (let i = 1; i < n - 1; i++) {
        const d = readVintSigned(src, off);
        off += d.len;
        prev += d.value;
        if (prev < 0) throw new Error('WebM EBML lacing 尺寸非法');
        sizes.push(prev);
      }
    } else {
      const each = Math.floor((end - off) / n);
      for (let i = 0; i < n - 1; i++) sizes.push(each);
    }

    let used = 0;
    for (const s of sizes) used += s;
    const tail = end - off - used;
    if (tail < 0) throw new Error('WebM lacing 尺寸超出元素长度');
    sizes.push(tail);

    const frames = [];
    let p = off;
    for (const s of sizes) {
      frames.push({ data: bytesAt(src, p, s), durTick: 0 });
      p += s;
    }
    return frames;
  }

  function readBlock(src, blockEl, clusterTick, durTick, out) {
    // SimpleBlock / Block 载荷：轨道号(vint) + 相对时间码(int16) + 标志(u8) + 帧
    const tn = readVint(src, blockEl.payload, false);
    let off = blockEl.payload + tn.len;
    let rel = readUint(src, off, 2);
    if (rel & 0x8000) rel -= 0x10000;      // 有符号 16 位
    off += 2;
    const flags = u8(src, off);
    off += 1;

    const key = (flags & 0x80) !== 0;
    const lacing = (flags >> 1) & 0x03;
    const frames = splitFrames(src, off, blockEl.end, lacing);
    const tick = clusterTick + rel;

    let list = out.blocks[tn.value];
    if (!list) { list = []; out.blocks[tn.value] = list; }
    // 一块多帧时：整块时长平均分给各帧（无 BlockDuration 时按下一帧推算）
    const per = frames.length > 1 ? (durTick ? durTick / frames.length : 0) : durTick;
    for (const f of frames) {
      list.push({ tick: tick, data: f.data, key: key, durTick: per || 0 });
    }
  }

  /**
   * readElement 的容错版：只把「尾部字节不够」当成抓取截断（返回 null），
   * 其他结构错误照旧抛出——否则真正的解析 bug 会被静默吞掉。
   */
  function readElementLoose(src, off, end) {
    try {
      return readElement(src, off, end);
    } catch (err) {
      if (String(err && err.message).indexOf('越界') >= 0) return null;
      throw err;
    }
  }

  /**
   * 只为「容器元素」准备的读取器：声明长度越过抓取边界时，把结束位置夹到边界照用。
   * 真实抓取里 Segment 声明的长度常比实际抓到的字节多几十字节（浏览器在段尾断开），
   * 若按 readElement 判越界就把整段丢掉，该段已抓到的 Cluster 会全部作废——
   * 实测 YouTube 音频三段流里第一段就是这样被整段丢掉的（0..255393 一个样本都没解出来）。
   * 返回 null 表示连元素头都放不下；判断「是否被夹」看 clamped 字段。
   */
  function readElementClamped(src, off, end) {
    if (off + 2 > end) return null;
    const id = readVint(src, off, true);
    const sz = readVint(src, off + id.len, false);
    const payload = off + id.len + sz.len;
    const stop = sz.unknown ? end : payload + sz.value;
    const over = stop > end;
    return {
      id: id.value, size: sz.unknown ? -1 : sz.value, start: off, payload: payload,
      end: over ? end : stop, unknown: sz.unknown, clamped: over,
    };
  }

  function parseCluster(src, e, out) {
    let off = e.payload;
    let tc = 0;
    const pending = [];
    while (off < e.end) {
      const c = readElementLoose(src, off, e.end);
      if (!c || c.id === ID.EBML) {
        // 抓取在 Cluster 中途断开（真实 YouTube 抓取很常见）：丢掉残缺尾巴，前面解出的样本照常可用
        out.truncated = (out.truncated || 0) + 1;
        break;
      }
      if (c.id === ID.Timecode) tc = readUint(src, c.payload, c.size);
      else if (c.id === ID.SimpleBlock) pending.push({ el: c, dur: 0 });
      else if (c.id === ID.BlockGroup) {
        let boff = c.payload;
        let block = null;
        let dur = 0;
        while (boff < c.end) {
          const g = readElementLoose(src, boff, c.end);
          if (!g) break;
          if (g.id === ID.Block) block = g;
          else if (g.id === ID.BlockDuration) dur = readUint(src, g.payload, g.size);
          boff = g.end;
        }
        if (block) pending.push({ el: block, dur: dur });
      }
      off = c.end;
    }
    for (const p of pending) readBlock(src, p.el, tc, p.dur, out);
  }

  function walkLevel(src, start, end, out) {
    let off = start;
    while (off < end) {
      let e = null;
      try {
        e = readElementClamped(src, off, end);
      } catch (err) {
        // 头部空间还很充裕却读不出来 ⇒ 真的坏数据，不要静默吞掉
        if (end - off >= 12) throw err;
        out.truncated = (out.truncated || 0) + 1;
        break;
      }
      if (!e) {
        out.truncated = (out.truncated || 0) + 1;   // 文件尾部被切断
        break;
      }
      // Segment / Cluster 被边界夹断时照常往里走（已抓到的子元素仍然有效）；
      // 叶子元素被夹断说明它的载荷不全，整块丢掉，避免把半帧算成一个样本。
      if (e.clamped && e.id !== ID.Segment && e.id !== ID.Cluster) {
        out.truncated = (out.truncated || 0) + 1;
        break;
      }
      switch (e.id) {
        case ID.EBML: break;       // 段与段之间的 EBML 头：多段流已在 parseAll 里切开，这里跳过
        case ID.Segment: walkLevel(src, e.payload, e.end, out); break;
        case ID.Info: parseInfo(src, e, out); break;
        case ID.Tracks: out.tracks = out.tracks.concat(parseTracks(src, e)); break;
        case ID.Cluster: parseCluster(src, e, out); break;
        default: break;
      }
      off = e.end;
    }
  }

  const EBML_MAGIC = [0x1A, 0x45, 0xDF, 0xA3];

  /** 扫顶层 EBML 魔数，返回所有「看着像一段新 WebM 开头」的偏移（逐块扫描，不逐字节做二分） */
  function findStreamStarts(src, from, to) {
    const res = [];
    let ci = chunkIndexAt(src, from);
    while (ci < src.arr.length) {
      const ch = src.arr[ci];
      const base = src.starts[ci];
      const st = Math.max(0, from - base);
      const en = Math.min(ch.byteLength, to - base);
      if (en > st) {
        for (let i = st; i < en; i++) {
          if (ch[i] !== 0x1A) continue;
          const real = base + i;
          if (real + 4 > to) break;
          let ok = true;
          for (let k = 1; k < 4; k++) {
            if (u8(src, real + k) !== EBML_MAGIC[k]) { ok = false; break; }
          }
          if (ok) res.push(real);
        }
      }
      if (base + en >= to) break;
      ci++;
    }
    return res;
  }

  /** 该偏移真的是「EBML 头 + Segment」吗——防止样本数据里恰好出现魔数被误当分段点 */
  function looksLikeStreamStart(src, off, end) {
    try {
      // 用夹断读取器：段尾被切断时 Segment 的声明长度会越过抓取边界，严格读会把它判成非法
      const e = readElementClamped(src, off, end);
      if (!e || e.id !== ID.EBML || e.size > 8192 || e.end >= end) return false;
      const s = readElementClamped(src, e.end, end);
      return !!s && s.id === ID.Segment;
    } catch (err) {
      return false;
    }
  }

  function parseAll(chunks) {
    const src = makeSource(chunks);
    if (!src.total) throw new Error('没有可用的 WebM 字节');
    const b0 = bytesAt(src, 0, Math.min(4, src.total));
    const isEbml = b0.length >= 4 && b0[0] === 0x1A && b0[1] === 0x45 && b0[2] === 0xDF && b0[3] === 0xA3;
    const isBareCluster = b0.length >= 2 && b0[0] === 0x1F && b0[1] === 0x43;    // 有些站只补 Cluster
    if (!isEbml && !isBareCluster) throw new Error('不是 WebM/Matroska 分片（缺 EBML 魔数）');

    /* 真实抓取会得到「多段独立 WebM 首尾相接」：页面重建 MediaSource 时会再发一整套
     * EBML 头 + Segment，每段的时间码都从 tick 0 重新开始。直接串起来会让时间轴倒流、
     * 样本重复，所以逐段独立解析，再挑覆盖（时间跨度）最长的一段作为这一轨。
     */
    const starts = [0];
    if (isEbml) {
      const found = findStreamStarts(src, 0, src.total);
      for (const s of found) {
        if (s <= 0) continue;
        if (looksLikeStreamStart(src, s, src.total)) starts.push(s);
      }
    }

    const streams = [];
    for (let i = 0; i < starts.length; i++) {
      const from = starts[i];
      const to = i + 1 < starts.length ? starts[i + 1] : src.total;
      const out = { timecodeScale: 1000000, duration: 0, tracks: [], blocks: {}, truncated: 0 };
      walkLevel(src, from, to, out);
      const audio = (out.tracks || []).filter(function (t) { return t.type === 2; })[0];
      let samples = 0;
      let bytes = 0;
      let head = null;
      let minTick = Infinity;
      let maxTick = -Infinity;
      if (audio) {
        const arr = out.blocks[audio.number] || [];
        samples = arr.length;
        for (const b of arr) {
          if (b.tick < minTick) minTick = b.tick;
          if (b.tick > maxTick) maxTick = b.tick;
          bytes += b.data ? b.data.length : 0;
        }
        if (arr.length) head = arr[0].data;
      }
      streams.push({
        start: from,
        end: to,
        parsed: out,
        hasAudio: !!audio,
        samples: samples,
        bytes: bytes,
        head: head,
        span: samples > 1 ? maxTick - minTick : 0,
      });
    }

    const usable = streams.filter(function (s) { return s.hasAudio && s.samples > 0; });
    const pool = usable.length ? usable : streams;

    /* 这些段是「同内容重复抓」还是「顺序续抓」？
     * 判据用整段签名：首包字节指纹 + 样本数 + 包总字节。页面重放会让每段都从 tick 0
     * 重来一遍同样的音频，三项全同；续抓（播放途中重建 MediaSource）几乎不可能三项全同。
     * 只用首包指纹不够——静音段的 Opus 包可能字节完全一样。
     */
    const kept = [];
    const sigs = {};
    for (const s of pool) {
      const sig = [fingerprint(s.head), s.samples, s.bytes].join('|');
      if (s.samples && sigs[sig]) { s.duplicate = true; continue; }
      if (s.samples) sigs[sig] = true;
      kept.push(s);
    }

    let parsed;
    let mode;
    if (!kept.length) { parsed = streams[0].parsed; mode = 'empty'; }
    else if (kept.length === 1) { parsed = kept[0].parsed; mode = 'single'; }
    else { parsed = stitchStreams(kept); mode = 'stitch'; }

    parsed.streamCount = streams.length;
    parsed.stitchedStreams = mode === 'stitch' ? kept.length : 1;
    parsed.droppedDuplicates = streams.length - kept.length;
    parsed.parseMode = mode;
    parsed.pickedStream = parsed.streamCount === 1 ? 1 : 0;   // 0 表示多段拼接
    parsed.streamSpans = streams.map(function (s) {
      return +(s.span * (s.parsed.timecodeScale || 1000000) / 1e9).toFixed(3);
    });
    parsed.streamSamples = streams.map(function (s) { return s.samples; });
    return { src: src, parsed: parsed, streams: streams };
  }

  /** 首包字节指纹（FNV-1a）：用来判断两段流是不是同一段内容的重复抓 */
  function fingerprint(bytes) {
    if (!bytes || !bytes.length) return '';
    const n = Math.min(bytes.length, 64);
    let h = 2166136261;
    for (let i = 0; i < n; i++) { h ^= bytes[i]; h = Math.imul(h, 16777619) >>> 0; }
    return h.toString(16);
  }

  /** 一段音频流的「链尾」：最后一块时间码 + 该块时长（tick 单位） */
  function streamEndTick(s) {
    const track = (s.parsed.tracks || []).filter(function (t) { return t.type === 2; })[0];
    const arr = track ? (s.parsed.blocks[track.number] || []) : [];
    if (!arr.length) return 0;
    const last = arr[arr.length - 1];
    let dur = last.durTick || 0;
    if (!dur && arr.length > 1) dur = Math.max(0, last.tick - arr[arr.length - 2].tick);
    if (!dur && track && track.defaultDuration) {
      dur = Math.round(track.defaultDuration / (s.parsed.timecodeScale || 1000000));
    }
    if (!dur) dur = 20;    // 1e6 纳秒刻度下 20 tick = 20 ms
    return last.tick + dur;
  }

  /**
   * 顺序续抓：按抓取顺序把各段接在上一段链尾（与 merge.js 对视频轨「时间轴倒退就重定基」
   * 是同一语义）。每段时间码都从 0 重启，所以第 k 段整体加上前面各段长度之和。
   */
  function stitchStreams(list) {
    const out = {
      timecodeScale: list[0].parsed.timecodeScale || 1000000,
      duration: 0,
      tracks: [],
      blocks: {},
      truncated: 0,
    };
    let offset = 0;
    for (const s of list) {
      const p = s.parsed;
      out.truncated += p.truncated || 0;
      if (!out.duration && p.duration) out.duration = p.duration;
      for (const t of p.tracks || []) {
        if (!out.tracks.some(function (x) { return x.number === t.number; })) out.tracks.push(t);
      }
      for (const k in p.blocks) {
        let dst = out.blocks[k];
        if (!dst) { dst = []; out.blocks[k] = dst; }
        for (const b of p.blocks[k]) {
          dst.push({ tick: b.tick + offset, data: b.data, key: b.key, durTick: b.durTick });
        }
      }
      offset += streamEndTick(s);
    }
    return out;
  }

  /* ============================================================================
   * 三、Opus 配置（OpusHead → dOps）
   * ========================================================================== */

  function asciiOf(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function parseOpusHead(cp) {
    const fb = { channels: 2, preSkip: 0, inputRate: OPUS_RATE, gain: 0, mappingFamily: 0, mapping: [], streamCount: 0, coupledCount: 0 };
    if (!cp || cp.length < 19) return fb;
    if (asciiOf(cp.subarray(0, 8)) !== 'OpusHead') return fb;
    const dv = new DataView(cp.buffer, cp.byteOffset, cp.byteLength);
    const o = {
      channels: cp[9] || 2,
      preSkip: dv.getUint16(10, true),        // OpusHead 里是小端
      inputRate: dv.getUint32(12, true),
      gain: dv.getInt16(16, true),
      mappingFamily: cp[18],
      mapping: [],
      streamCount: 0,
      coupledCount: 0,
    };
    if (o.mappingFamily && cp.length >= 21 + o.channels) {
      o.streamCount = cp[19];
      o.coupledCount = cp[20];
      for (let i = 0; i < o.channels; i++) o.mapping.push(cp[21 + i]);
    }
    if (!o.inputRate) o.inputRate = OPUS_RATE;
    return o;
  }

  /* ============================================================================
   * 四、fMP4 写出器
   * ========================================================================== */

  function Writer(cap) {
    this.b = new Uint8Array(cap || 256);
    this.n = 0;
  }
  Writer.prototype.need = function (k) {
    if (this.n + k <= this.b.length) return;
    let c = this.b.length * 2;
    while (c < this.n + k) c *= 2;
    const nb = new Uint8Array(c);
    nb.set(this.b.subarray(0, this.n));
    this.b = nb;
  };
  Writer.prototype.u8 = function (v) { this.need(1); this.b[this.n++] = v & 0xFF; };
  Writer.prototype.u16 = function (v) { this.need(2); this.b[this.n++] = (v >>> 8) & 0xFF; this.b[this.n++] = v & 0xFF; };
  Writer.prototype.i16 = function (v) { this.u16(v & 0xFFFF); };
  Writer.prototype.u32 = function (v) {
    this.need(4);
    this.b[this.n++] = (v >>> 24) & 0xFF;
    this.b[this.n++] = (v >>> 16) & 0xFF;
    this.b[this.n++] = (v >>> 8) & 0xFF;
    this.b[this.n++] = v & 0xFF;
  };
  Writer.prototype.i32 = function (v) { this.u32(v >>> 0); };
  Writer.prototype.bytes = function (a) { this.need(a.length); this.b.set(a, this.n); this.n += a.length; };
  Writer.prototype.fourcc = function (s) { for (let i = 0; i < 4; i++) this.u8(s.charCodeAt(i)); };
  Writer.prototype.zero = function (k) { this.need(k); for (let i = 0; i < k; i++) this.b[this.n++] = 0; };
  Writer.prototype.out = function () { return this.b.slice(0, this.n); };

  function box(type, fill) {
    const w = new Writer(192);
    w.u32(0);                 // 先占位，写完回填真实大小
    w.fourcc(type);
    fill(w);
    const a = w.out();
    const size = a.length;
    a[0] = (size >>> 24) & 0xFF;
    a[1] = (size >>> 16) & 0xFF;
    a[2] = (size >>> 8) & 0xFF;
    a[3] = size & 0xFF;
    return a;
  }

  function fullBox(type, version, flags, fill) {
    return box(type, function (w) {
      w.u8(version);
      w.u8((flags >>> 16) & 0xFF);
      w.u8((flags >>> 8) & 0xFF);
      w.u8(flags & 0xFF);
      if (fill) fill(w);
    });
  }

  function unityMatrix(w) {
    w.u32(0x00010000); w.u32(0); w.u32(0);
    w.u32(0); w.u32(0x00010000); w.u32(0);
    w.u32(0); w.u32(0); w.u32(0x40000000);
  }

  const TRACK_ID = 1;
  const MOVIE_TS = 1000;

  function buildDops(o) {
    return box('dOps', function (w) {
      w.u8(0);                        // Version
      w.u8(o.channels & 0xFF);
      w.u16(o.preSkip);
      w.u32(o.inputRate);
      w.i16(o.gain);
      w.u8(o.mappingFamily & 0xFF);
      if (o.mappingFamily) {
        w.u8((o.streamCount || o.channels) & 0xFF);
        w.u8((o.coupledCount || 0) & 0xFF);
        for (let i = 0; i < o.mapping.length; i++) w.u8(o.mapping[i]);
      }
    });
  }

  /** Opus 音轨的 sample entry：标准 AudioSampleEntry(v0) + dOps */
  function buildOpusEntry(o) {
    return box('Opus', function (w) {
      w.zero(6);                      // reserved
      w.u16(1);                       // data_reference_index
      w.u16(0);                       // version
      w.u16(0);                       // revision
      w.u32(0);                       // vendor
      w.u16(o.channels);              // channelcount
      w.u16(16);                      // samplesize
      w.u16(0);                       // pre_defined
      w.u16(0);                       // reserved
      w.u32(OPUS_RATE * 65536);       // samplerate（16.16 定点，48000）
      w.bytes(buildDops(o));
    });
  }

  function buildInit(o) {
    const durMovie = Math.max(0, Math.round(o.durationSec * MOVIE_TS));

    const ftyp = box('ftyp', function (w) {
      w.fourcc('isom');
      w.u32(0x200);
      w.fourcc('isom'); w.fourcc('iso2'); w.fourcc('mp41');
    });

    const mvhd = fullBox('mvhd', 0, 0, function (w) {
      w.u32(0); w.u32(0);
      w.u32(MOVIE_TS);
      w.u32(durMovie);
      w.u32(0x00010000);              // rate 1.0
      w.u16(0x0100);                  // volume 1.0
      w.u16(0);
      w.u32(0); w.u32(0);
      unityMatrix(w);
      w.zero(24);                     // pre_defined[6]
      w.u32(2);                       // next_track_ID
    });

    const tkhd = fullBox('tkhd', 0, 0x000003, function (w) {
      w.u32(0); w.u32(0);
      w.u32(TRACK_ID);
      w.u32(0);
      w.u32(durMovie);
      w.u32(0); w.u32(0);
      w.u16(0);                       // layer
      w.u16(0);                       // alternate_group
      w.u16(0x0100);                  // volume 1.0
      w.u16(0);
      unityMatrix(w);
      w.u32(0); w.u32(0);             // width / height
    });

    const mdhd = fullBox('mdhd', 0, 0, function (w) {
      w.u32(0); w.u32(0);
      w.u32(OPUS_RATE);
      w.u32(o.totalFrames);
      w.u16(0x55C4);                  // language 'und'
      w.u16(0);
    });

    const hdlr = fullBox('hdlr', 0, 0, function (w) {
      w.u32(0);
      w.fourcc('soun');
      w.u32(0); w.u32(0); w.u32(0);
      w.bytes(new Uint8Array([0x53, 0x6F, 0x75, 0x6E, 0x64, 0x48, 0x61, 0x6E, 0x64, 0x6C, 0x65, 0x72, 0x00])); // "SoundHandler\0"
    });

    const smhd = fullBox('smhd', 0, 0, function (w) { w.u16(0); w.u16(0); });

    const dinf = box('dinf', function (w) {
      w.bytes(fullBox('dref', 0, 0, function (ww) {
        ww.u32(1);
        ww.bytes(fullBox('url ', 0, 0x000001, null));
      }));
    });

    const stsd = fullBox('stsd', 0, 0, function (w) {
      w.u32(1);
      w.bytes(buildOpusEntry(o.opus));
    });

    // 分片式 MP4 的样本表留空（样本都在 moof/trun 里），与真实 init 段一致
    const stbl = box('stbl', function (w) {
      w.bytes(stsd);
      w.bytes(fullBox('stts', 0, 0, function (ww) { ww.u32(0); }));
      w.bytes(fullBox('stsc', 0, 0, function (ww) { ww.u32(0); }));
      w.bytes(fullBox('stsz', 0, 0, function (ww) { ww.u32(0); ww.u32(0); }));
      w.bytes(fullBox('stco', 0, 0, function (ww) { ww.u32(0); }));
    });

    const minf = box('minf', function (w) {
      w.bytes(smhd);
      w.bytes(dinf);
      w.bytes(stbl);
    });

    const mdia = box('mdia', function (w) {
      w.bytes(mdhd);
      w.bytes(hdlr);
      w.bytes(minf);
    });

    const trak = box('trak', function (w) {
      w.bytes(tkhd);
      w.bytes(mdia);
    });

    const trex = fullBox('trex', 0, 0, function (w) {
      w.u32(TRACK_ID);
      w.u32(1);                       // default_sample_description_index
      w.u32(0);                       // default_sample_duration
      w.u32(0);                       // default_sample_size
      w.u32(0x02000000);              // default_sample_flags
    });

    const moov = box('moov', function (w) {
      w.bytes(mvhd);
      w.bytes(trak);
      w.bytes(box('mvex', function (ww) { ww.bytes(trex); }));
    });

    const parts = [ftyp, moov];
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let o2 = 0;
    for (const p of parts) { out.set(p, o2); o2 += p.length; }
    return out;
  }

  /** 一个分片 = moof + mdat。tfdt 单调、tfhd track_ID=1（合轨时会被改写成 2） */
  function buildFragment(items, seq) {
    let payload = 0;
    for (const s of items) payload += s.data.length;

    function makeMoof(dataOffset) {
      const mfhd = fullBox('mfhd', 0, 0, function (w) { w.u32(seq); });
      const tfhd = fullBox('tfhd', 0, 0x020000, function (w) { w.u32(TRACK_ID); });
      const tfdt = fullBox('tfdt', 1, 0, function (w) {
        const t = items[0].t;
        w.u32(Math.floor(t / 4294967296));
        w.u32(t >>> 0);
      });
      const trun = fullBox('trun', 0, 0x000701, function (w) {
        w.u32(items.length);
        w.i32(dataOffset);
        for (const s of items) {
          w.u32(s.dur);
          w.u32(s.data.length);
          w.u32(0x02000000);          // 音频样本：sync、depends_on=unknown
        }
      });
      // 必须包 traf：moof 直接挂 tfhd/tfdt/trun 是非法结构，解复用器会当这段没有样本
      const traf = box('traf', function (w) {
        w.bytes(tfhd);
        w.bytes(tfdt);
        w.bytes(trun);
      });
      return box('moof', function (w) {
        w.bytes(mfhd);
        w.bytes(traf);
      });
    }

    // data_offset 相对 moof 起点；它依赖 moof 自身长度，所以先建一次占位再回填
    const probe = makeMoof(0);
    const moof = makeMoof(probe.length + 8);

    const mdatSize = payload + 8;
    const out = new Uint8Array(moof.length + mdatSize);
    out.set(moof, 0);
    let o = moof.length;
    out[o++] = (mdatSize >>> 24) & 0xFF;
    out[o++] = (mdatSize >>> 16) & 0xFF;
    out[o++] = (mdatSize >>> 8) & 0xFF;
    out[o++] = mdatSize & 0xFF;
    out[o++] = 0x6D; out[o++] = 0x64; out[o++] = 0x61; out[o++] = 0x74; // 'mdat'
    for (const s of items) { out.set(s.data, o); o += s.data.length; }
    return out;
  }

  /* ============================================================================
   * 五、对外接口
   * ========================================================================== */

  /**
   * 把一条 WebM 音频轨重封装成 fMP4 音频轨。
   * @param {Array<Uint8Array>} chunks 该轨的全部分片（按 appendBuffer 顺序）
   * @param {object} [opts] { kind: 'audio' }
   * @returns {{chunks: Array<Uint8Array>, codec: string, stats: object}}
   */
  function toFmp4(chunks, opts) {
    const o = opts || {};
    const kind = o.kind || 'audio';
    if (kind !== 'audio') throw new Error('本轮只支持把 WebM 音频轨重封装成 MP4');
    const parsedRes = parseAll(chunks);
    const src = parsedRes.src;
    const p = parsedRes.parsed;

    const track = (p.tracks || []).filter(function (t) { return t.type === 2; })[0];
    if (!track) throw new Error('WebM 里找不到音频轨（Tracks 中没有 TrackType=2）');
    if (track.codecId !== 'A_OPUS') {
      throw new Error('音频轨编码是 ' + (track.codecId || '未知') + '，本轮只支持 Opus（A_OPUS）');
    }

    const raw = (p.blocks && p.blocks[track.number]) || [];
    if (!raw.length) throw new Error('WebM 音频轨里没有解析到样本（可能只抓到 init 段，请重播几秒）');

    const scale = p.timecodeScale || 1000000;          // 纳秒 / tick
    const toFrames = function (tick) { return Math.round(tick * scale * OPUS_RATE / 1e9); };

    const samples = [];
    let lastT = -1;
    for (const s of raw) {
      const t = toFrames(s.tick);
      if (t <= lastT) continue;                        // 时间倒退/重复：丢掉（少见，防护）
      lastT = t;
      samples.push({ t: t, data: s.data, dur: s.durTick ? toFrames(s.durTick) : 0 });
    }
    if (!samples.length) throw new Error('WebM 音频轨样本时间戳全部无效');

    const defDur = track.defaultDuration
      ? Math.round(track.defaultDuration * OPUS_RATE / 1e9)
      : 960;                                            // 20 ms
    const minDur = Math.round(OPUS_RATE * 0.0025);      // 2.5 ms 下限

    for (let i = 0; i < samples.length; i++) {
      const next = samples[i + 1];
      if (next) samples[i].dur = next.t - samples[i].t;  // 相邻时间差就是最可靠的时长
      else if (!samples[i].dur) samples[i].dur = defDur;
      if (!(samples[i].dur > 0)) samples[i].dur = defDur;
      if (samples[i].dur < minDur) samples[i].dur = minDur;
    }

    const opus = parseOpusHead(track.codecPrivate);
    if (!opus.preSkip && track.codecDelay) {
      opus.preSkip = Math.min(65535, Math.round(track.codecDelay * OPUS_RATE / 1e9));
    }
    if (track.audio && track.audio.channels && track.audio.channels !== opus.channels) {
      opus.channels = track.audio.channels;             // 容器声明的声道数优先
    }

    const totalFrames = samples[samples.length - 1].t + samples[samples.length - 1].dur;
    const init = buildInit({
      opus: opus,
      totalFrames: totalFrames,
      durationSec: totalFrames / OPUS_RATE,
    });

    // 按 ~2 秒切分片：既贴近真实 fMP4 的量级，也让时间轴守卫有足够的判断样本
    const frags = [];
    let cur = null;
    let curDur = 0;
    for (const s of samples) {
      if (!cur) { cur = []; curDur = 0; }
      cur.push(s);
      curDur += s.dur;
      if (curDur >= FRAG_FRAMES) { frags.push(cur); cur = null; }
    }
    if (cur && cur.length) frags.push(cur);

    const chunksOut = [init];
    for (let i = 0; i < frags.length; i++) chunksOut.push(buildFragment(frags[i], i + 1));

    let bytes = 0;
    for (const c of chunksOut) bytes += c.byteLength;

    return {
      chunks: chunksOut,
      codec: 'opus',
      stats: {
        sourceContainer: 'webm',
        sourceCodec: track.codecId,
        targetContainer: 'mp4',
        targetCodec: 'Opus',
        trackNumber: track.number,
        timecodeScaleNs: scale,
        channels: opus.channels,
        preSkip: opus.preSkip,
        samples: samples.length,
        fragments: frags.length,
        durationSec: +(totalFrames / OPUS_RATE).toFixed(3),
        bytes: bytes,
        sourceBytes: src.total,
        sourceStreams: p.streamCount || 1,       // 抓到的独立 WebM 段数（>1 说明页面重建过 MediaSource）
        parseMode: p.parseMode || 'single',      // single / stitch（顺序续抓接链） / empty
        stitchedStreams: p.stitchedStreams || 1, // 实际接起来的段数
        droppedDuplicates: p.droppedDuplicates || 0,   // 被判为重复抓而丢掉的段数
        streamSpans: p.streamSpans || [],        // 各段覆盖时长（秒），便于判断是不是重复抓
        truncatedTail: p.truncated || 0,         // 被截断丢弃的尾巴个数
      },
    };
  }

  /** 只判断一条流像不像 WebM（供诊断用，不做解析） */
  function looksWebm(bytes) {
    return !!(bytes && bytes.length > 3
      && bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3);
  }

  /* ============================================================================
   * 分片时间码探测（v1.5.1）
   *
   * 为什么需要：加速的完成判据是「每块分片的起点」连起来覆盖到片尾
   * （xg-timeline.computeCoverage）。content.js 原来只从 MP4 的 tfdt 取起点，
   * WebM/Matroska 分片没有 moof/tfdt，覆盖恒为 0，加速只会空转 ——
   * YouTube 的音频轨（fWebM/Opus）就是这样。
   * 但 WebM 自己的时间码够用：Cluster 的 Timecode（tick）+ Block 头里的相对
   * 时间码（有符号 16 位），乘 TimecodeScale 就是秒。
   *
   * 只读、只算时间：不参与重封装，不改任何字节，也不进 rebaser。
   * ========================================================================== */

  /** 在一条流的原始字节里找签名（只用于本文件内的小规模扫描） */
  function scanMagic(src, sig) {
    const res = [];
    for (let ci = 0; ci < src.arr.length; ci++) {
      const ch = src.arr[ci];
      const base = src.starts[ci];
      const lim = ch.byteLength - sig.length;
      for (let i = 0; i <= lim; i++) {
        if (ch[i] !== sig[0]) continue;
        let m = true;
        for (let k = 1; k < sig.length; k++) {
          if (ch[i + k] !== sig[k]) { m = false; break; }
        }
        if (m) res.push(base + i);
      }
    }
    return res;
  }

  /** 找 Info/TimecodeScale（单位纳秒/tick）；找不到返回 0，调用方用 1e6 兜底 */
  function probeTimecodeScale(src) {
    const hits = scanMagic(src, [0x2A, 0xD7, 0xB1]).slice(0, 64);
    for (const off of hits) {
      let e = null;
      try { e = readElement(src, off, src.total); } catch (err) { continue; }
      if (e.id !== ID.TimecodeScale || e.size < 1 || e.size > 8) continue;
      const v = readUint(src, e.payload, e.size);
      if (v >= 1000 && v <= 1000000000) return v;
    }
    return 0;
  }

  /** 该偏移真的像 Cluster 吗：头能读出来，且第一个子元素是 Timecode / SimpleBlock / BlockGroup */
  function asCluster(src, off) {
    let e = null;
    try { e = readElementClamped(src, off, src.total); } catch (err) { return null; }
    if (!e || e.id !== ID.Cluster || e.payload >= e.end) return null;
    let c = null;
    try { c = readElementClamped(src, e.payload, e.end); } catch (err) { return null; }
    if (!c) return null;
    if (c.id !== ID.Timecode && c.id !== ID.SimpleBlock && c.id !== ID.BlockGroup) return null;
    return e;
  }

  /**
   * 探测一块 WebM 分片覆盖的时间跨度（秒，该段流自己的时间轴）。
   * 分片可以劈在 Cluster 中间：只认能完整读头、且第一个子元素合法的 Cluster。
   * @param {Uint8Array} bytes 一块 appendBuffer 分片
   * @returns {{start:number, end:number, blocks:number, timecodeScaleNs:number}|null}
   *          init 段（没有 Cluster）或一个 Block 都解不出时返回 null
   */
  function probeTimeline(bytes) {
    if (!bytes || bytes.length < 12) return null;
    const src = makeSource([bytes]);
    const scale = probeTimecodeScale(src) || 1000000;
    const out = { blocks: {}, truncated: 0 };
    const hits = scanMagic(src, [0x1F, 0x43, 0xB6, 0x75]);
    let i = 0;
    while (i < hits.length) {
      const e = asCluster(src, hits[i]);
      if (!e) { i++; continue; }
      try { parseCluster(src, e, out); } catch (err) { /* 半截 Cluster：已解出的样本照用 */ }
      while (i < hits.length && hits[i] < e.end) i++;   // 跳过载荷，避免块数据里的假魔数
    }
    const all = [];
    for (const k in out.blocks) {
      const arr = out.blocks[k] || [];
      for (let j = 0; j < arr.length; j++) all.push(arr[j]);
    }
    if (!all.length) return null;
    all.sort(function (a, b) { return a.tick - b.tick; });
    const first = all[0];
    const last = all[all.length - 1];
    let dur = last.durTick || 0;
    if (!dur && all.length > 1) dur = Math.max(0, last.tick - all[all.length - 2].tick);
    if (!dur) dur = Math.round(20000000 / scale);        // 20 ms 兜底，按刻度换算
    const sec = function (tick) { return +(tick * scale / 1e9).toFixed(3); };
    return { start: sec(first.tick), end: sec(last.tick + dur), blocks: all.length, timecodeScaleNs: scale };
  }

  /**
   * 把一块 WebM 分片的时间跨度接到全局时间轴（纯函数，供离线夹具验证）。
   * 页面重建 MediaSource 时新的一段流会从 tick 0 重来（真实抓取实测：三段各
   * 19.001 / 20.081 / 11.741 秒），直接用会让覆盖核算倒流、始终原地 ——
   * 这里把新段接在上一段链尾，与 parseAll 的 stitch（保存路径）同一语义。
   *
   * 判据是「**流内**原始时间码倒退」：rawTail 是当前这段流自己的最大 tick（秒），
   * 不能用全局 offset 后的位置去比 —— 同一段流内部第 2 块分片的 raw 起点本来就会
   * 比全局尾小一大截（全局尾已经含了 offset），那样比会把同一段流的正常推进误判成换流。
   *
   * @param {{offset:number, rawTail:number, end:number}} seg 该轨的接链状态（就地更新）
   * @param {{start:number, end:number}} probe probeTimeline 的结果
   * @returns {{start:number, offset:number, end:number, restarted:boolean}}
   *          start = 该分片在全局时间轴上的起点；end = 已覆盖到的精确全局末尾
   *          （比 computeCoverage 的「最后起点 + 中位间隔」准，WebM 用它收尾）
   */
  function appendWebmSpan(seg, probe) {
    let restarted = false;
    if (seg.rawTail > 0 && probe.start + 0.5 < seg.rawTail) {  // 流内时间码倒退 ⇒ 新的那段流
      seg.offset += seg.rawTail;
      seg.rawTail = 0;
      restarted = true;
    }
    if (probe.end > seg.rawTail) seg.rawTail = probe.end;
    seg.end = +(seg.offset + seg.rawTail).toFixed(3);
    return {
      start: +(probe.start + seg.offset).toFixed(3),
      offset: seg.offset,
      end: seg.end,
      restarted: restarted,
    };
  }

  const api = {
    toFmp4: toFmp4,
    looksWebm: looksWebm,
    probeTimeline: probeTimeline,
    appendWebmSpan: appendWebmSpan,
  };

  if (typeof window !== 'undefined') window.XGWebM = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();