/*
 * merge.js —— 纯 JS（浏览器 / Node 通用，无依赖）
 *
 * 把两条 fragmented-MP4 轨道（视频轨 + 音频轨）合并成单个双轨 MP4，不重编码。
 *
 * 原理：
 *   DASH/fMP4 的每条轨道都是「ftyp + moov(含本轨 trak + mvex/trex) + 一串 moof/mdat」。
 *   两轨合并 = 造一个含两个 trak 的 moov，后面把视频轨分片接在前、音频轨分片接在后。
 *   每段 moof 里的 tfhd 已经写明自己的 track_ID，两轨分片天然互不干扰；
 *   tfdt 携带各轨自己的绝对解码时间，播放时由播放器自行交织。
 *
 * 实测结论（依据多个 DASH/fMP4 流的实测）：
 *   · 源 init 段的 moov 里往往**同时带 trex(1) 和 trex(2)**，但只含本轨的 trak；
 *   · 因此合轨时应「按 trak 的原始 track_ID 去 mvex 里挑对应的 trex」，而不是 blind 取第一个；
 *   · 直接重建 mvex 会因为 trex 的默认采样参数与轨道错配而被播放器判为 trun track id unknown。
 *
 * v1.2.0（B 站「画面冻结 / 缺几分钟」的修复）：
 *   · 播放器**会在播放中途重建 MediaSource**（实测：endOfStream 之后又 addSourceBuffer 一对
 *     新视频/音频轨）。新一代的分片**tfdt 从 0 重新开始**，直接拼到旧一代后面会让 MP4 的
 *     时间轴倒退 —— 播放器表现为「画面冻结在某一帧、音频继续」，尾部几分钟的内容也等于丢失。
 *     解决办法：content.js 检测到新一代时，按播放头位置把新一代的 tfdt **重定基**回原时间轴，
 *     本模块提供 patchTfdt() 就地改写 tfdt 的值（盒子大小不变，不需要重写 moof）。
 *   · 解析改成**逐 chunk 解析**（带 carry 拼接跨 chunk 的半个盒子），不再假设整条流能一次解析完：
 *     旧实现一旦遇到跨 chunk 的半个 box，后面的所有分片会被静默丢掉（表现为「缺几分钟」）。
 *   · 检测到**多个 init 段**（中途换清晰度/换编码）时，统计出来报给界面，不再悄悄丢弃。
 *
 * 用法：XGMerge.merge(videoChunks, audioChunks) -> { parts: Uint8Array[], stats: {...} }
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XGMerge = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- 基础读写 ---------------- */
  function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
  function w32(b, o, v) { b[o] = (v >>> 24) & 255; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; }
  function typeAt(b, o) { return String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]); }
  function writeType(b, o, t) { for (let i = 0; i < 4; i++) b[o + i] = t.charCodeAt(i); }
  function u64(b, o) {
    return u32(b, o) * 4294967296 + u32(b, o + 4);
  }
  function w64(b, o, v) {
    const hi = Math.floor(v / 4294967296);
    w32(b, o, hi);
    w32(b, o + 4, v - hi * 4294967296);
  }

  /** 列出 [start, end) 区间内的同级 box */
  function listBoxes(b, start, end) {
    const out = [];
    let off = start;
    while (off + 8 <= end) {
      let size = u32(b, off);
      const type = typeAt(b, off);
      let hdr = 8;
      if (size === 1) {
        if (off + 16 > end) break;
        size = u64(b, off + 8);
        hdr = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < hdr || off + size > end) break;
      out.push({ type, start: off, end: off + size, hdr, size });
      off += size;
    }
    return out;
  }

  /** 遍历 [start,end) 的同级盒子，回调 (type, boxStart, payloadStart, boxEnd) */
  function walkBoxes(b, start, end, cb) {
    for (const x of listBoxes(b, start, end)) cb(x.type, x.start, x.start + x.hdr, x.end);
  }

  function concat(chunks) {
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.byteLength; }
    return out;
  }

  function copy(b) { return new Uint8Array(b); }

  /** 组装一个 box：type + 若干已含 8 字节头的子 box */
  function buildBox(type, children) {
    let len = 8;
    for (const c of children) len += c.length;
    const out = new Uint8Array(len);
    w32(out, 0, len);
    writeType(out, 4, type);
    let o = 8;
    for (const c of children) { out.set(c, o); o += c.length; }
    return out;
  }

  /* ---------------- 各字段的偏移 ---------------- */

  /** trak 里 tkhd 的 track_ID 位置（box 绝对偏移） */
  function tkhdTrackIdOffset(trakBytes) {
    const kids = listBoxes(trakBytes, 8, trakBytes.length);
    const tkhd = kids.find(x => x.type === 'tkhd');
    if (!tkhd) return -1;
    const p = tkhd.start + tkhd.hdr;   // version/flags
    const ver = trakBytes[p];
    return ver === 1 ? p + 4 + 8 + 8 : p + 4 + 4 + 4;
  }
  function getTrakTrackId(trakBytes) {
    const off = tkhdTrackIdOffset(trakBytes);
    return off < 0 ? 0 : u32(trakBytes, off);
  }
  function setTrakTrackId(trakBytes, id) {
    const off = tkhdTrackIdOffset(trakBytes);
    if (off >= 0) w32(trakBytes, off, id);
    const kids = listBoxes(trakBytes, 8, trakBytes.length);
    const tref = kids.find(x => x.type === 'tref');
    if (tref) {
      for (const k of listBoxes(trakBytes, tref.start + tref.hdr, tref.end)) {
        if (k.type === 'hint' || k.type === 'cdsc') w32(trakBytes, k.start + k.hdr, id);
      }
    }
    return trakBytes;
  }

  /** trex 的 track_ID 位置（box 绝对偏移） */
  function trexTrackIdOffset(trexBytes) { return 8 + 4; }
  function getTrexTrackId(trexBytes) { return u32(trexBytes, trexTrackIdOffset(trexBytes)); }
  function setTrexTrackId(trexBytes, id) { w32(trexBytes, trexTrackIdOffset(trexBytes), id); return trexBytes; }

  /** mvhd 的 next_track_ID 位置（box 绝对偏移） */
  function mvhdNextTrackIdOffset(mvhdBytes) {
    const p = 8;
    const ver = mvhdBytes[p];
    return ver === 1 ? p + 4 + 8 + 8 + 4 + 8 + 4 + 2 + 2 + 8 + 36 + 24
                     : p + 4 + 4 + 4 + 4 + 4 + 4 + 2 + 2 + 8 + 36 + 24;
  }
  function setMvhdNextTrackId(mvhdBytes, id) { w32(mvhdBytes, mvhdNextTrackIdOffset(mvhdBytes), id); return mvhdBytes; }

  /* ---------------- 流解析 ---------------- */

  const MEDIA_TYPES = ['moof', 'mdat', 'styp', 'sidx', 'free', 'emsg'];

  /** 在 moof 里找 traf/tfhd，返回 {value, off}（off = tfhd 里 track_ID 的偏移） */
  function findTfhd(moofBytes) {
    let res = null;
    walkBoxes(moofBytes, 8, moofBytes.length, (t, bs, ps, be) => {
      if (t !== 'traf' || res) return;
      walkBoxes(moofBytes, ps, be, (t2, bs2, ps2, be2) => {
        if (t2 !== 'tfhd' || res) return;
        if (ps2 + 8 > be2) return;
        res = { value: u32(moofBytes, ps2 + 4), off: ps2 + 4 };
      });
    });
    return res;
  }

  /** 就地改写 moof 里 tfhd 的 track_ID（让分片与新的 trak/trex 对上） */
  function setTfhdTrackId(moofBytes, id) {
    const r = findTfhd(moofBytes);
    if (!r) return false;
    w32(moofBytes, r.off, id);
    return true;
  }

  /** 在 moof 里找 traf/tfdt，返回 {value, ver, off}（off = tfdt 里 baseMediaDecodeTime 的偏移） */
  function findTfdt(moofBytes) {
    let res = null;
    walkBoxes(moofBytes, 8, moofBytes.length, (t, bs, ps, be) => {
      if (t !== 'traf' || res) return;
      walkBoxes(moofBytes, ps, be, (t2, bs2, ps2, be2) => {
        if (t2 !== 'tfdt' || res) return;
        const p = ps2;              // tfdt 的 payload 起点：version/flags 在这里
        const ver = moofBytes[p];
        if (ver === 1) {
          if (p + 12 > be2) return;
          res = { value: u64(moofBytes, p + 4), ver: 1, off: p + 4, end: be2 };
        } else {
          if (p + 8 > be2) return;
          res = { value: u32(moofBytes, p + 4), ver: 0, off: p + 4, end: be2 };
        }
      });
    });
    return res;
  }

  /** 取 moof 里 tfdt 的 baseMediaDecodeTime（数字，兼容 64 位） */
  function tfdtOf(stream, moofBox) {
    const b = stream.subarray(moofBox.start, moofBox.end);
    const r = findTfdt(b);
    return r ? r.value : null;
  }

  /**
   * 就地改写一个 chunk 里的 tfdt（moof -> traf -> tfdt）。
   * 盒子大小不变，所以不需要重写 moof。
   * @returns {boolean} 是否成功改写
   */
  function patchTfdt(chunkBytes, newValue) {
    const boxes = listBoxes(chunkBytes, 0, chunkBytes.length);
    for (const bx of boxes) {
      if (bx.type !== 'moof') continue;
      const moof = chunkBytes.subarray(bx.start, bx.end);
      const r = findTfdt(moof);
      if (!r) continue;
      if (r.ver === 1) {
        if (newValue > 9007199254740991) return false;
        w64(moof, r.off, newValue);
      } else {
        if (newValue > 4294967295) return false;   // 32 位装不下，只能放弃（不常见）
        w32(moof, r.off, newValue);
      }
      return true;
    }
    return false;
  }

  /** 解析一个 chunk：init 段 / tfdt / timescale / 编码 */
  function parseChunkMeta(bytes) {
    const out = { isInit: false, tfdt: null, timescale: 0, codec: null, hasMdat: false };
    for (const bx of listBoxes(bytes, 0, bytes.length)) {
      if (bx.type === 'moof') {
        const r = findTfdt(bytes.subarray(bx.start, bx.end));
        if (r) out.tfdt = r.value;
      } else if (bx.type === 'mdat') {
        out.hasMdat = true;
      } else if (bx.type === 'moov') {
        out.isInit = true;
        const m = parseMoov(bytes, bx.start + bx.hdr, bx.end);
        if (m.timescale) out.timescale = m.timescale;
        if (m.codec) out.codec = m.codec;
      }
    }
    return out;
  }

  /** 在 moov 里找 mdhd 的 timescale 与 stsd 的 sample entry（编码名） */
  function parseMoov(b, s, e) {
    const res = { timescale: 0, codec: null };
    walkBoxes(b, s, e, (t, bs, ps, be) => {
      if (t !== 'trak') return;
      walkBoxes(b, ps, be, (t2, bs2, ps2, be2) => {
        if (t2 !== 'mdia') return;
        walkBoxes(b, ps2, be2, (t3, bs3, ps3, be3) => {
          if (t3 === 'mdhd') {
            const p = ps3;                 // mdhd 的 payload 起点（version/flags 在这里）
            const ver = b[p];
            const tsOff = ver === 1 ? p + 4 + 8 + 8 : p + 4 + 4 + 4;
            if (tsOff + 4 <= be3) res.timescale = u32(b, tsOff);
          } else if (t3 === 'minf') {
            walkBoxes(b, ps3, be3, (t4, bs4, ps4, be4) => {
              if (t4 !== 'stbl') return;
              walkBoxes(b, ps4, be4, (t5, bs5, ps5, be5) => {
                if (t5 !== 'stsd') return;
                let o = ps5 + 8;
                while (o + 8 <= be5) {
                  const size = u32(b, o);
                  if (size < 8 || o + size > be5) break;
                  res.codec = typeAt(b, o);
                  return;
                }
              });
            });
          }
        });
      });
    });
    return res;
  }

  /**
   * 把 chunk 序列解析成 box 列表。
   * 跨 chunk 的「半个盒子」用 carry 拼起来 —— 旧实现把整条流当成一个大 buffer 一次解析，
   * 一旦某个盒子被 append 边界劈开，后面的分片会被静默丢掉（表现为成品缺几分钟）。
   */
  function parseChunks(chunks) {
    const boxes = [];
    let carry = null;
    let carryFrom = 0;
    for (let ci = 0; ci < chunks.length; ci++) {
      const c = chunks[ci];
      if (!c || !c.byteLength) continue;
      let buf = c;
      let base = ci;
      if (carry) {
        buf = new Uint8Array(carry.length + c.length);
        buf.set(carry, 0);
        buf.set(c, carry.length);
        base = carryFrom;
        carry = null;
      }
      let off = 0;
      while (off + 8 <= buf.length) {
        let size = u32(buf, off);
        const type = typeAt(buf, off);
        let hdr = 8;
        if (size === 1) {
          if (off + 16 > buf.length) break;
          size = u64(buf, off + 8);
          hdr = 16;
        } else if (size === 0) {
          size = buf.length - off;
        }
        if (size < hdr || off + size > buf.length) break;   // 盒子不完整 → 留给下一个 chunk
        // chunkIndex = 这个盒子**开始**于哪个 chunk（跨 chunk 拼起来的算前一个）
        boxes.push({ type, data: buf.slice(off, off + size), chunkIndex: off === 0 ? base : ci });
        off += size;
      }
      if (off < buf.length) { carry = buf.slice(off); carryFrom = base; }
    }
    if (carry && carry.length) boxes.push({ type: '__trailing__', data: carry, chunkIndex: carryFrom });
    return boxes;
  }

  /**
   * 判别容器族（纯函数，可离线夹具验收）：mime 优先，字节魔数兜底。
   * 返回 'mp4'（ISO-BMFF / fMP4）| 'webm'（WebM/Matroska，EBML）| 'unknown'。
   * 背景：YouTube 实测为混合封装（视频 mp4/av01 + 音频 webm/opus），
   * 合轨只支持双 fMP4 —— 必须在抓取时就按块识别容器，保存时对非 MP4 轨明确报错，
   * 而不是让合轨器抛误导性的「找不到 moov（init 段缺失？）」。
   */
  function detectContainer(mime, bytes) {
    const m = String(mime || '').toLowerCase();
    if (m.indexOf('webm') >= 0 || m.indexOf('matroska') >= 0) return 'webm';
    const b = bytes;
    const n = b ? Math.min(b.length, 8192) : 0;
    if (n >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
    if (m.indexOf('mp4') >= 0) return 'mp4';
    // 没有 mime 提示时：扫前 8KB 找 ISO-BMFF 盒子类型串（与 trackHasInit 同思路）
    for (let i = 0; i + 4 <= n; i++) {
      const t = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
      if (t === 'ftyp' || t === 'styp' || t === 'moov' || t === 'moof') return 'mp4';
    }
    return 'unknown';
  }

  /** 流开头是 EBML 魔数时，给出明确的「容器不对」报错，替代误导性的「init 段缺失」 */
  function ebmlError(head) {
    if (head && head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      return new Error('该轨是 WebM/Matroska（EBML）封装，不是 fMP4：本插件只支持 MP4(fMP4) 分片合轨。' +
        'YouTube 实测为混合封装（视频 MP4 + 音频 WebM），刷新重抓无法解决。');
    }
    return null;
  }

  function analyse(stream) {
    const boxes = listBoxes(stream, 0, stream.length);
    const moov = boxes.find(x => x.type === 'moov');
    if (!moov) throw ebmlError(stream) || new Error('MP4 流里找不到 moov（init 段缺失？）');
    const kids = listBoxes(stream, moov.start + moov.hdr, moov.end);
    const mvex = kids.find(x => x.type === 'mvex');
    const trexes = mvex ? listBoxes(stream, mvex.start + mvex.hdr, mvex.end).filter(x => x.type === 'trex') : [];
    return {
      boxes,
      ftyp: boxes.find(x => x.type === 'ftyp'),
      moov,
      mvhd: kids.find(x => x.type === 'mvhd'),
      trak: kids.find(x => x.type === 'trak'),
      mvex,
      trexes,
      media: boxes.filter(x => MEDIA_TYPES.includes(x.type)),
    };
  }

  /** 在 mvex 的 trex 里挑出 track_ID === wantId 的那一个；找不到就退回第一个 */
  function pickTrex(stream, info, wantId) {
    if (!info.trexes.length) return null;
    const hit = info.trexes.find(t => getTrexTrackId(stream.subarray(t.start, t.end)) === wantId);
    const chosen = hit || info.trexes[0];
    return copy(stream.subarray(chosen.start, chosen.end));
  }

  /**
   * 去重：播放器回看 / 重新拉取时会把同一段再 append 一次，
   * 合并前按 (tfdt, mdat 长度) 判重，避免同段重复导致播放错乱。
   * 现在作用在「box 列表」上（不再依赖整条流一次解析）。
   */
  function dedupeBoxes(boxes) {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.type === 'moof') {
        const r = findTfdt(b.data);
        const nxt = boxes[i + 1];
        const key = (r ? r.value : ('x' + i)) + ':' + (nxt && nxt.type === 'mdat' ? nxt.data.length : 0);
        if (seen.has(key)) {
          if (nxt && nxt.type === 'mdat') i++;   // 连同它的 mdat 一起跳过
          continue;
        }
        seen.add(key);
      }
      out.push(b);
    }
    return out;
  }

  /**
   * 时间轴守卫 —— 合轨阶段的最后一道关。
   *
   * 背景：播放器会在我们不知情的情况下重启时间轴（追加一段新的 init 段，
   * 紧接着给出 tfdt 从 0 重来的分片）。这种分片如果直接拼在末尾，
   * MP4 时间轴就会倒退 —— 播放器表现为「画面冻结在某一帧、音频继续」，
   * 尾部那段内容等于废掉。
   *
   * 真页面实测到的就是这种情形：某次抓取的每一轨最后一块 tfdt = 0，
   * 而该轨本身已经覆盖到片尾（0→745 秒连续、无缺口），所以这块是
   * 「多余内容」（重复段 / 下一 P 的开头），必须丢弃；
   * 如果该轨还没覆盖到片尾，那这块恰恰是缺的那一截，要重定基接回链尾。
   *
   * 规则与抓取阶段（xg-timeline.js）的判定保持一致：
   *   ① 链尾 >= 时长 - 容差 ⇒ 丢弃（多余分片）；
   *   ② 否则 ⇒ 重定基到链尾（内容不丢）。
   *
   * @param {Array} mediaBoxes 该轨的媒体 box 列表（moof/mdat/…）
   * @param {object} opts { timescale, durationSec, tol }
   * @returns {{boxes:Array, dropped:number, rebased:number, notes:Array}}
   */
  function guardTimeline(mediaBoxes, opts) {
    const o = opts || {};
    const ts = o.timescale || 0;
    const dur = o.durationSec || 0;
    const tol = o.tol === undefined ? 1.5 : o.tol;
    const notes = [];

    // ① 收集每块分片的 tfdt（moof 后面紧跟的 mdat 算它的一部分）
    const items = [];
    for (let i = 0; i < mediaBoxes.length; i++) {
      const b = mediaBoxes[i];
      if (b.type !== 'moof') continue;
      const r = findTfdt(b.data);
      const nxt = mediaBoxes[i + 1];
      const hasMdat = !!(nxt && nxt.type === 'mdat');
      items.push({
        i, moof: b,
        tfdt: r ? r.value : null,
        ver: r ? r.ver : 0,
        off: r ? r.off : 0,
        mdatIdx: hasMdat ? i + 1 : -1,
      });
    }
    if (!items.length) return { boxes: mediaBoxes, dropped: 0, rebased: 0, notes };

    // ② 分片时长：相邻 tfdt 差值的中位数（同一轨相邻分片时长基本一致）
    const diffs = [];
    for (let k = 1; k < items.length; k++) {
      const a = items[k - 1].tfdt, b = items[k].tfdt;
      if (a !== null && b !== null && b - a > 0) diffs.push(b - a);
    }
    diffs.sort((a, b) => a - b);
    const median = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 0;

    // ③ 按顺序走时间轴
    const dropSet = new Set();
    let lastTfdt = null;
    let chainEnd = null;          // 链尾（刻度）
    let rebased = 0, dropped = 0;
    for (const it of items) {
      if (it.tfdt === null) continue;
      if (lastTfdt !== null && it.tfdt < lastTfdt) {
        const chainEndSec = ts ? chainEnd / ts : 0;
        const complete = dur > 0 && chainEndSec >= dur - tol;
        if (complete) {
          dropSet.add(it.i);
          if (it.mdatIdx >= 0) dropSet.add(it.mdatIdx);
          dropped++;
          notes.push({
            action: 'drop', tfdt: it.tfdt,
            at: ts ? +(it.tfdt / ts).toFixed(3) : 0,
            reason: '该轨已覆盖到片尾，判为多余分片（重复段 / 下一 P 开头）',
          });
          continue;                       // 丢弃：不推进链尾
        }
        const from = it.tfdt;
        const target = chainEnd !== null ? chainEnd : lastTfdt;
        if (target !== null && target !== from) {
          if (it.ver === 1) {
            if (target <= 9007199254740991) w64(it.moof.data, it.off, target);
          } else if (target <= 4294967295) {
            w32(it.moof.data, it.off, target);
          }
          it.tfdt = target;
          rebased++;
          notes.push({
            action: 'rebase', from, to: target,
            reason: '时间轴倒退，重定基接回链尾',
          });
        }
      }
      lastTfdt = it.tfdt;
      const end = median > 0 ? it.tfdt + median : it.tfdt;
      chainEnd = chainEnd === null ? end : Math.max(chainEnd, end);
    }

    const boxes = dropSet.size ? mediaBoxes.filter((b, i) => !dropSet.has(i)) : mediaBoxes;
    return { boxes, dropped, rebased, notes };
  }

  /* ---------------- 主流程 ---------------- */

  /** 从 box 列表里取出该轨的 moov（第一个），以及所有 init 段的编码信息 */
  function trackInitInfo(boxes) {
    const moovs = boxes.filter(b => b.type === 'moov');
    if (!moovs.length) {
      // parseChunks 遇到 WebM 会把整条流留在 __trailing__（EBML 魔数被读成超大 size 立即 break）
      const head = boxes.length ? boxes[0].data : null;
      throw ebmlError(head) || new Error('MP4 流里找不到 moov（init 段缺失？）');
    }
    const first = moovs[0];
    const info = parseMoov(first.data, 8, first.data.length);
    const kids = listBoxes(first.data, 8, first.data.length);
    const trakBox = kids.find(x => x.type === 'trak');
    const mvhdBox = kids.find(x => x.type === 'mvhd');
    const mvexBox = kids.find(x => x.type === 'mvex');
    const trexBoxes = mvexBox
      ? listBoxes(first.data, mvexBox.start + mvexBox.hdr, mvexBox.end).filter(x => x.type === 'trex') : [];
    const slice = (x) => ({ data: first.data.slice(x.start, x.end) });
    const codecs = [];
    for (const m of moovs) {
      const mi = parseMoov(m.data, 8, m.data.length);
      codecs.push({ codec: mi.codec || '', timescale: mi.timescale || 0, bytes: m.data.length });
    }
    return {
      moovBox: first,
      trak: trakBox ? slice(trakBox) : null,
      mvhd: mvhdBox ? slice(mvhdBox) : null,
      trexes: trexBoxes.map(slice),
      codecs,
      moovCount: moovs.length,
      timescale: info.timescale,
      codec: info.codec,
    };
  }

  /**
   * 把 tfdt 覆盖值应用到已拼完整的 moof 上。
   * 匹配方式：**按 chunk 序号**（chunkIndex）定位，tfdt 值只作二次校验。
   * 为什么不能只按 tfdt 值匹配：新一代的 tfdt 从 0 重新开始，会和第一代的
   * 0/5/10… 完全撞车，按值匹配会把第一代的分片也改掉。
   *
   * 为什么在合轨阶段做、而不是抓取时就地改字节：
   *   抓取时的 appendBuffer 边界有可能正好劈在一个 moof 中间，此时 tfdt 所在的
   *   字节可能落在另一半里，就地改写根本无从下手（盒子不完整，解析不到）。
   *   合轨阶段用 carry 把跨 chunk 的半个盒子拼回来，moof 完整了，改写才有把握。
   * @param {Array} boxes 已解析出的 box 列表（moof 的 data 是可写副本）
   * @param {Array<{chunk:number, from:number, to:number}>} overrides 覆盖表
   * @returns {Array} 同一个数组（就地修改）
   */
  function applyTfdtOverrides(boxes, overrides) {
    if (!overrides || !overrides.length) return boxes;
    for (const ov of overrides) {
      for (const b of boxes) {
        if (b.type !== 'moof') continue;
        if (ov.chunk !== undefined && b.chunkIndex !== ov.chunk) continue;
        const r = findTfdt(b.data);
        if (!r) continue;
        if (ov.from !== undefined && r.value !== ov.from) continue;
        if (ov.to === r.value) break;
        if (r.ver === 1) {
          if (ov.to > 9007199254740991) break;
          w64(b.data, r.off, ov.to);
        } else {
          if (ov.to > 4294967295) break;   // 32 位装不下，只能放弃（不常见）
          w32(b.data, r.off, ov.to);
        }
        break;
      }
    }
    return boxes;
  }

  /**
   * @param {Array<Uint8Array>} videoChunks 视频轨分片（按 appendBuffer 顺序）
   * @param {Array<Uint8Array>} audioChunks 音频轨分片
   * @param {object} [opts] { tfdtOverrides: { video: [{from,to}], audio: [{from,to}] } }
   * @returns {{parts: Uint8Array[], stats: Object}}
   */
  function merge(videoChunks, audioChunks, opts) {
    const o = opts || {};
    const ov = (o.tfdtOverrides && o.tfdtOverrides.video) || [];
    const oa = (o.tfdtOverrides && o.tfdtOverrides.audio) || [];
    const vChunks = (videoChunks || []).filter(c => c && c.byteLength);
    const aChunks = (audioChunks || []).filter(c => c && c.byteLength);
    if (!vChunks.length && !aChunks.length) throw new Error('没有任何分片可合并');

    const vBoxes = applyTfdtOverrides(parseChunks(vChunks), ov);
    const aBoxes = applyTfdtOverrides(parseChunks(aChunks), oa);
    const vMedia = dedupeBoxes(vBoxes.filter(b => MEDIA_TYPES.includes(b.type)));
    const aMedia = dedupeBoxes(aBoxes.filter(b => MEDIA_TYPES.includes(b.type)));

    // 只有一条轨：原样输出（它本身就是合法的单轨 fMP4）
    if (!aChunks.length || !vChunks.length) {
      const boxes = vChunks.length ? vBoxes : aBoxes;
      const init = trackInitInfo(boxes);
      const ftyp = boxes.find(b => b.type === 'ftyp');
      const media = dedupeBoxes(boxes.filter(b => MEDIA_TYPES.includes(b.type)));
      // 时间轴守卫：单轨同样可能混进「时间轴重启」的分片
      // （opts.guard === false 时关闭，仅供离线夹具做「无守卫」对照）
      const g = o.guard === false
        ? { boxes: media, dropped: 0, rebased: 0, notes: [] }
        : guardTimeline(media, { timescale: init.timescale, durationSec: o.durationSec });
      const parts = [];
      if (ftyp) parts.push(copy(ftyp.data));
      parts.push(copy(init.moovBox.data));
      for (const m of g.boxes) parts.push(copy(m.data));
      return {
        parts,
        stats: {
          videoBytes: vChunks.length ? concat(vChunks).byteLength : 0,
          audioBytes: aChunks.length ? concat(aChunks).byteLength : 0,
          videoSegments: vChunks.length ? g.boxes.filter(b => b.type === 'moof').length : 0,
          audioSegments: 0,
          singleTrack: true,
          initCount: init.moovCount,
          initCodecs: init.codecs,
          timescale: init.timescale,
          codec: init.codec,
          guard: { dropped: g.dropped, rebased: g.rebased, notes: g.notes },
        },
      };
    }

    const V = trackInitInfo(vBoxes);
    const A = trackInitInfo(aBoxes);

    // 时间轴守卫：合轨前最后一道关 —— 把「时间轴倒退」的分片处理掉，
    // 否则成品尾部时间轴会回退（画面冻结 / 尾部内容作废）。
    const vGuard = o.guard === false
      ? { boxes: vMedia, dropped: 0, rebased: 0, notes: [] }
      : guardTimeline(vMedia, { timescale: V.timescale, durationSec: o.durationSec });
    const aGuard = o.guard === false
      ? { boxes: aMedia, dropped: 0, rebased: 0, notes: [] }
      : guardTimeline(aMedia, { timescale: A.timescale, durationSec: o.durationSec });
    const vOut = vGuard.boxes;
    const aOut = aGuard.boxes;

    // 分片里的 tfhd track_ID 必须跟着改：
    // 源流里两条轨的 track_ID 未必是 1/2（甚至可能都是 1），
    // 而上面的 trak/trex 已经被改写成 1/2 —— 不改 tfhd 的话，
    // 播放器会把音频分片当成视频轨的样本来解（画面卡住 / 音画错位）。
    // 只在双轨路径做：单轨输出保持源 track_ID 不动。
    for (const m of vOut) if (m.type === 'moof') setTfhdTrackId(m.data, 1);
    for (const m of aOut) if (m.type === 'moof') setTfhdTrackId(m.data, 2);

    const vtrak = copy(V.trak ? V.trak.data : new Uint8Array(0));
    const atrak = copy(A.trak ? A.trak.data : new Uint8Array(0));
    const vId = getTrakTrackId(vtrak);
    const aId = getTrakTrackId(atrak);
    setTrakTrackId(vtrak, 1);
    setTrakTrackId(atrak, 2);

    // trex 按「原始 track_ID 匹配」挑选，改写成 1 / 2
    const vtrex = V.trexes.length
      ? copy((V.trexes.find(t => getTrexTrackId(t.data) === vId) || V.trexes[0]).data) : null;
    const atrtrex = A.trexes.length
      ? copy((A.trexes.find(t => getTrexTrackId(t.data) === aId) || A.trexes[0]).data) : null;
    if (vtrex) setTrexTrackId(vtrex, 1);
    if (atrtrex) setTrexTrackId(atrtrex, 2);
    const mvexChildren = [];
    if (vtrex) mvexChildren.push(vtrex);
    if (atrtrex) mvexChildren.push(atrtrex);
    const mvex = buildBox('mvex', mvexChildren);

    let mvhd = null;
    if (V.mvhd) { mvhd = copy(V.mvhd.data); setMvhdNextTrackId(mvhd, 3); }

    const moov = buildBox('moov', [mvhd, vtrak, atrak, mvex].filter(Boolean));

    const parts = [];
    const vFtyp = vBoxes.find(b => b.type === 'ftyp');
    if (vFtyp) parts.push(copy(vFtyp.data));
    parts.push(moov);
    for (const m of vOut) parts.push(copy(m.data));
    for (const m of aOut) parts.push(copy(m.data));

    return {
      parts,
      stats: {
        videoBytes: concat(vChunks).byteLength,
        audioBytes: concat(aChunks).byteLength,
        videoSegments: vOut.filter(b => b.type === 'moof').length,
        audioSegments: aOut.filter(b => b.type === 'moof').length,
        sourceTrackIds: [vId, aId],
        singleTrack: false,
        initCount: V.moovCount + A.moovCount,
        initCodecs: { video: V.codecs, audio: A.codecs },
        timescale: { video: V.timescale, audio: A.timescale },
        codec: { video: V.codec, audio: A.codec },
        guard: {
          video: { dropped: vGuard.dropped, rebased: vGuard.rebased, notes: vGuard.notes },
          audio: { dropped: aGuard.dropped, rebased: aGuard.rebased, notes: aGuard.notes },
        },
      },
    };
  }

  /**
   * 容器闸门谓词（纯函数，可离线夹具验收）：返回「已确认为非 fMP4」的轨名数组。
   * 只有 'webm' 算确认；'unknown'/'' 未定论不拦（保存时由 trackHasInit / ebmlError 兜底）。
   * 入参是 { video: 容器, audio: 容器 }，只传有分片的轨。
   * 背景：WebM 分片没有 tfdt，覆盖核算恒为 0 —— turbo 也必须按此谓词立即中止，
   * 否则会无限空转等「覆盖完整」（YouTube 真页面实测：音频 0/19 秒，加速停不下来）。
   */
  function badContainerTracks(containers) {
    const c = containers || {};
    const out = [];
    if (c.video === 'webm') out.push('video');
    if (c.audio === 'webm') out.push('audio');
    return out;
  }

  return { merge, listBoxes, walkBoxes, concat, analyse, patchTfdt, applyTfdtOverrides, parseChunkMeta, findTfdt, guardTimeline, detectContainer, badContainerTracks };
});
