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
 * 实测结论（依据 dedao/火山引擎 DASH 流）：
 *   · 源 init 段的 moov 里往往**同时带 trex(1) 和 trex(2)**，但只含本轨的 trak；
 *   · 因此合轨时应「按 trak 的原始 track_ID 去 mvex 里挑对应的 trex」，而不是 blind 取第一个；
 *   · 直接重建 mvex 会因为 trex 的默认采样参数与轨道错配而被播放器判为 trun track id unknown。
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
        size = Number(BigInt(b[off + 8]) * 4294967296n + BigInt(b[off + 9]) * 16777216n +
                      BigInt(b[off + 10]) * 65536n + BigInt(b[off + 11]) * 256n + BigInt(b[off + 12]) * 4294967296n +
                      BigInt(b[off + 13]) * 16777216n + BigInt(b[off + 14]) * 65536n + BigInt(b[off + 15]) * 256n);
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
    // tref（通常没有）里的引用轨道号一起改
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
    const p = 8;                       // version/flags
    const ver = mvhdBytes[p];
    // version 0: creation(4) modification(4) timescale(4) duration(4) rate(4) volume(2) reserved(2) reserved(8) matrix(36) predefined(24)
    // version 1: creation(8) modification(8) timescale(4) duration(8) rate(4) volume(2) reserved(2) reserved(8) matrix(36) predefined(24)
    return ver === 1 ? p + 4 + 8 + 8 + 4 + 8 + 4 + 2 + 2 + 8 + 36 + 24
                     : p + 4 + 4 + 4 + 4 + 4 + 4 + 2 + 2 + 8 + 36 + 24;
  }
  function setMvhdNextTrackId(mvhdBytes, id) { w32(mvhdBytes, mvhdNextTrackIdOffset(mvhdBytes), id); return mvhdBytes; }

  /* ---------------- 流解析 ---------------- */

  const MEDIA_TYPES = ['moof', 'mdat', 'styp', 'sidx', 'free', 'emsg'];

  function analyse(stream) {
    const boxes = listBoxes(stream, 0, stream.length);
    const moov = boxes.find(x => x.type === 'moov');
    if (!moov) throw new Error('MP4 流里找不到 moov（init 段缺失？）');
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

  /** 取 moof 里 traf/tfdt 的 baseMediaDecodeTime（字符串，兼容 64 位） */
  function tfdtOf(stream, moofBox) {
    const kids = listBoxes(stream, moofBox.start + moofBox.hdr, moofBox.end);
    const traf = kids.find(x => x.type === 'traf');
    if (!traf) return null;
    const tk = listBoxes(stream, traf.start + traf.hdr, traf.end);
    const tfdt = tk.find(x => x.type === 'tfdt');
    if (!tfdt) return null;
    const p = tfdt.start + tfdt.hdr;
    const ver = stream[p];
    if (ver === 1) {
      const dv = new DataView(stream.buffer, stream.byteOffset + p + 4, 8);
      return dv.getBigUint64(0).toString();
    }
    return String(u32(stream, p + 4));
  }

  /**
   * 去重：播放器回看 / 重新拉取时会把同一段再 append 一次，
   * 合并前按 (tfdt, mdat 长度) 判重，避免同段重复导致播放错乱。
   */
  function dedupeMedia(stream, media) {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < media.length; i++) {
      const b = media[i];
      if (b.type === 'moof') {
        const nxt = media[i + 1];
        const key = (tfdtOf(stream, b) || ('x' + b.start)) + ':' + (nxt && nxt.type === 'mdat' ? nxt.size : 0);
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

  /* ---------------- 主流程 ---------------- */

  /**
   * @param {Array<Uint8Array>} videoChunks 视频轨分片（按 appendBuffer 顺序）
   * @param {Array<Uint8Array>} audioChunks 音频轨分片
   * @returns {{parts: Uint8Array[], stats: Object}}
   */
  function merge(videoChunks, audioChunks) {
    const vChunks = (videoChunks || []).filter(c => c && c.byteLength);
    const aChunks = (audioChunks || []).filter(c => c && c.byteLength);
    if (!vChunks.length && !aChunks.length) throw new Error('没有任何分片可合并');

    // 只有一条轨：原样输出（它本身就是合法的单轨 fMP4）
    if (!aChunks.length || !vChunks.length) {
      const only = vChunks.length ? vChunks : aChunks;
      const s = concat(only);
      const info = analyse(s);
      const media = dedupeMedia(s, info.media);
      const parts = [];
      if (info.ftyp) parts.push(copy(s.subarray(info.ftyp.start, info.ftyp.end)));
      parts.push(copy(s.subarray(info.moov.start, info.moov.end)));
      for (const m of media) parts.push(copy(s.subarray(m.start, m.end)));
      return {
        parts,
        stats: {
          videoBytes: vChunks.length ? concat(vChunks).byteLength : 0,
          audioBytes: aChunks.length ? concat(aChunks).byteLength : 0,
          videoSegments: vChunks.length ? media.filter(b => b.type === 'moof').length : 0,
          audioSegments: 0,
          singleTrack: true,
        },
      };
    }

    const v = concat(vChunks);
    const a = concat(aChunks);
    const V = analyse(v);
    const A = analyse(a);

    const vId = getTrakTrackId(copy(V.trak ? v.subarray(V.trak.start, V.trak.end) : new Uint8Array(0)));
    const aId = getTrakTrackId(copy(A.trak ? a.subarray(A.trak.start, A.trak.end) : new Uint8Array(0)));

    const vtrak = copy(v.subarray(V.trak.start, V.trak.end));
    const atrak = copy(a.subarray(A.trak.start, A.trak.end));
    setTrakTrackId(vtrak, 1);
    setTrakTrackId(atrak, 2);

    // trex 按「原始 track_ID 匹配」挑选，改写成 1 / 2
    const vtrex = pickTrex(v, V, vId);
    const atrtrex = pickTrex(a, A, aId);
    if (vtrex) setTrexTrackId(vtrex, 1);
    if (atrtrex) setTrexTrackId(atrtrex, 2);
    const mvexChildren = [];
    if (vtrex) mvexChildren.push(vtrex);
    if (atrtrex) mvexChildren.push(atrtrex);
    const mvex = buildBox('mvex', mvexChildren);

    let mvhd = null;
    if (V.mvhd) { mvhd = copy(v.subarray(V.mvhd.start, V.mvhd.end)); setMvhdNextTrackId(mvhd, 3); }

    const moov = buildBox('moov', [mvhd, vtrak, atrak, mvex].filter(Boolean));

    const parts = [];
    if (V.ftyp) parts.push(copy(v.subarray(V.ftyp.start, V.ftyp.end)));
    parts.push(moov);
    const vMedia = dedupeMedia(v, V.media);
    const aMedia = dedupeMedia(a, A.media);
    for (const m of vMedia) parts.push(copy(v.subarray(m.start, m.end)));
    for (const m of aMedia) parts.push(copy(a.subarray(m.start, m.end)));

    return {
      parts,
      stats: {
        videoBytes: v.byteLength,
        audioBytes: a.byteLength,
        videoSegments: vMedia.filter(b => b.type === 'moof').length,
        audioSegments: aMedia.filter(b => b.type === 'moof').length,
        sourceTrackIds: [vId, aId],
        singleTrack: false,
      },
    };
  }

  return { merge, listBoxes, concat, analyse };
});
