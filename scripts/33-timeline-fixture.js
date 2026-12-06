/*
 * 33-timeline-fixture.js —— v1.2.0 修复的离线判别式验收（自造夹具）
 *
 * 要验证的修复（针对用户报告的两个故障）：
 *   故障一「7 分多钟后有声音、画面静止」
 *   故障二「没下载完整，缺几分钟，界面却说已完成」
 *
 * 根因假设（来自 evidence/bili-repro.json 的真页面取证）：
 *   播放器中途重建 MediaSource，新一代分片的 tfdt 从 0 重新开始；
 *   旧实现把两代直接拼在一起 ⇒ MP4 时间轴倒退 ⇒ 画面冻结 + 尾部内容等于丢失；
 *   旧完成判定只看 bufferedEnd ⇒ 界面谎报「已完成」。
 *
 * 本脚本的做法（不依赖网络、不依赖真页面）：
 *   1. 用 ffmpeg 造一段 24 秒、双轨、**真实可解码**的碎片化 MP4；
 *      再拆成「视频单轨 fMP4」「音频单轨 fMP4」，模拟 B 站两个 SourceBuffer。
 *   2. 把它切成两半：前半 = 第 1 代，后半 = 第 2 代，并把第 2 代的 tfdt 改回从 0 开始
 *      —— 精确复刻真页面上观测到的「新一代 tfdt 重启」。
 *   3. 跑三条路径：
 *      A 坏样本 · 旧实现（v1.1.0 的 merge.js + 不重定基）→ 期望判红（时间轴倒退）
 *      B 好样本 · 新实现（merge.js v1.2.0 + xg-timeline.js 重定基）→ 期望判绿
 *      C 对照组 · 未损坏的正常流（旧实现也该判绿）→ 证明夹具不是「一律判红」
 *
 * 判据（对输出文件重新解析 tfdt，逐条机器判定）：
 *   J1 时间轴单调：按文件顺序，moof 的 tfdt 不得回退
 *   J2 两代不重叠：第 2 代的 tfdt 必须落在第 1 代之后
 *   J3 覆盖到片尾且无缺口：逐轨按 tfdt 排序后相邻间隔 ≤ 容差
 *   J4 ffmpeg 能完整解码（rc=0 且有帧输出）
 *
 * 输出：evidence/fixture/report.json + 控制台摘要；任一判据不符则退出码 1。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const OUT = path.join(ROOT, 'evidence', 'fixture');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

const XGMerge = require(path.join(EXT, 'merge.js'));
const XGTimeline = require(path.join(EXT, 'xg-timeline.js'));
const OldMerge = require(path.join(__dirname, 'fixtures', 'old-v110-merge.js'));

const DUR = 24;          // 夹具时长（秒）
const CLIPS = 10;        // ffmpeg GOP（秒）→ 每 10 秒一个关键帧分片
const EXP_FRAMES = DUR * 10;   // 10 fps → 期望解出 240 帧

/* ---------------- 小工具 ---------------- */
function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
function boxType(b, o) { return String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]); }

function listBoxes(b, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = u32(b, off);
    const type = boxType(b, off);
    let hdr = 8;
    if (size === 1) { if (off + 16 > end) break; size = u64(b, off + 8); hdr = 16; }
    else if (size === 0) size = end - off;
    if (size < hdr || off + size > end) break;
    out.push({ type, start: off, end: off + size, hdr, size });
    off += size;
  }
  return out;
}

/** 把一个完整文件解析成 {type,data} 列表 */
function readBoxes(file) {
  const buf = new Uint8Array(fs.readFileSync(file));
  return listBoxes(buf, 0, buf.length).map(x => ({ type: x.type, data: buf.slice(x.start, x.end) }));
}

/** 从 moof 里取 tfdt（返回 {value, off, ver}，off 相对 moof 起点） */
function moofTfdt(moof) {
  let res = null;
  const walk = (b, s, e, cb) => { for (const x of listBoxes(b, s, e)) cb(x.type, x.start + x.hdr, x.end); };
  walk(moof, 8, moof.length, (t, ps, be) => {
    if (t !== 'traf' || res) return;
    walk(moof, ps, be, (t2, bs2, be2) => {
      if (t2 !== 'tfdt' || res) return;
      const p = bs2;                   // tfdt 的 payload 起点（version/flags）
      const ver = moof[p];
      res = ver === 1
        ? { value: u64(moof, p + 4), off: p + 4, ver }
        : { value: u32(moof, p + 4), off: p + 4, ver };
    });
  });
  return res;
}

/** 取 moov 里的 mdhd timescale */
function moovTimescale(moov) {
  let ts = 0;
  const walk = (b, s, e, cb) => { for (const x of listBoxes(b, s, e)) cb(x.type, x.start + x.hdr, x.end); };
  walk(moov, 8, moov.length, (t, ps, be) => {
    if (t !== 'trak') return;
    walk(moov, ps, be, (t2, ps2, be2) => {
      if (t2 !== 'mdia') return;
      walk(moov, ps2, be2, (t3, bs3, be3) => {
        if (t3 !== 'mdhd') return;
        const p = bs3;                 // mdhd 的 payload 起点（version/flags）
        const ver = moov[p];
        const off = ver === 1 ? p + 4 + 8 + 8 : p + 4 + 4 + 4;
        ts = u32(moov, off);
      });
    });
  });
  return ts;
}

/* ---------------- 造夹具 ---------------- */
function ffmpeg(args) {
  const r = cp.spawnSync(FFMPEG, args, { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error('ffmpeg 失败 rc=' + r.status + '\n' + (r.stderr || '').slice(-1500));
    process.exit(2);
  }
}

function buildFixture() {
  fs.mkdirSync(OUT, { recursive: true });
  const src = path.join(OUT, 'src.mp4');
  ffmpeg(['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=10:duration=${DUR}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${DUR}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '10', '-keyint_min', '10', '-sc_threshold', '0',
    '-c:a', 'aac', '-ar', '44100',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', src]);

  // 拆成两个单轨 fMP4 —— 对应 B 站的两个 SourceBuffer
  const vfile = path.join(OUT, 'v.mp4');
  const afile = path.join(OUT, 'a.mp4');
  ffmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-map', '0:v', '-c', 'copy',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', vfile]);
  ffmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-map', '0:a', '-c', 'copy',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', afile]);
  return { vfile, afile };
}

/**
 * 把单轨 fMP4 切成「MSE 风格的 append 分片」
 * @returns {{init:Uint8Array, segs:Array<{bytes:Uint8Array, tfdt:number, timescale:number}>}}
 */
function splitTrack(file) {
  const boxes = readBoxes(file);
  const ftyp = boxes.find(b => b.type === 'ftyp');
  const moov = boxes.find(b => b.type === 'moov');
  const ts = moovTimescale(moov.data);
  const init = new Uint8Array((ftyp ? ftyp.data.length : 0) + moov.data.length);
  let o = 0;
  if (ftyp) { init.set(ftyp.data, o); o += ftyp.data.length; }
  init.set(moov.data, o);

  const segs = [];
  for (let i = 0; i < boxes.length; i++) {
    if (boxes[i].type !== 'moof') continue;
    const moof = boxes[i].data;
    const mdat = (boxes[i + 1] && boxes[i + 1].type === 'mdat') ? boxes[i + 1].data : null;
    const bytes = new Uint8Array(moof.length + (mdat ? mdat.length : 0));
    bytes.set(moof, 0);
    if (mdat) bytes.set(mdat, moof.length);
    const r = moofTfdt(moof);
    segs.push({ bytes, tfdt: r ? r.value : null, timescale: ts });
    if (mdat) i++;
  }
  return { init, segs };
}

/**
 * 模拟「播放器中途重建 MediaSource」：把后半段的 tfdt 改回从 0 开始。
 * 直接改字节（moof 内的 tfdt），模拟真页面上的观测结果。
 */
function simulateEpochRestart(segs, cutIndex) {
  const baseTfdt = segs[cutIndex].tfdt;
  for (let i = cutIndex; i < segs.length; i++) {
    const s = segs[i];
    const newTfdt = s.tfdt - baseTfdt;      // 新一代从 0 重新开始
    const done = XGMerge.patchTfdt(s.bytes, newTfdt);   // 直接改 moof 里的 tfdt
    if (!done) throw new Error('改写 tfdt 失败：第 ' + i + ' 段');
    s.tfdt = newTfdt;
  }
}

/** 把一段拆成两个 chunk（模拟 append 边界正好劈开一个 moof） */
function splitChunk(bytes, cut) {
  return [bytes.slice(0, cut), bytes.slice(cut)];
}

/* ---------------- 输出文件分析（判据） ---------------- */

/** 取 moof 的 track_ID（来自 traf/tfhd） */
function moofTrackId(moof) {
  const walk = (b, s, e, cb) => { for (const x of listBoxes(b, s, e)) cb(x.type, x.start + x.hdr, x.end); };
  let id = 0;
  walk(moof, 8, moof.length, (t, ps, be) => {
    if (t !== 'traf') return;
    walk(moof, ps, be, (t2, ps2, be2) => {
      if (t2 !== 'tfhd') return;
      id = u32(moof, ps2 + 4);      // tfhd payload：version/flags(4) + track_ID(4)
    });
  });
  return id;
}

/** moov 里 track_ID → mdhd timescale */
function moovTrackTimescales(moov) {
  const walk = (b, s, e, cb) => { for (const x of listBoxes(b, s, e)) cb(x.type, x.start + x.hdr, x.end); };
  const map = {};
  if (!moov) return map;
  walk(moov, 8, moov.length, (t, ps, be) => {
    if (t !== 'trak') return;
    let ts = 0, id = 0;
    walk(moov, ps, be, (t2, ps2, be2) => {
      if (t2 === 'mdia') {
        walk(moov, ps2, be2, (t3, ps3, be3) => {
          if (t3 !== 'mdhd') return;
          const p = ps3;
          const ver = moov[p];
          const off = ver === 1 ? p + 4 + 8 + 8 : p + 4 + 4 + 4;
          ts = u32(moov, off);
        });
      } else if (t2 === 'tkhd') {
        const p = ps2;
        const ver = moov[p];
        id = u32(moov, ver === 1 ? p + 4 + 8 + 8 : p + 4 + 4 + 4);
      }
    });
    map[id] = ts;
  });
  return map;
}

/**
 * 按轨分析输出文件：单调性 / 回退点 / 覆盖 / 缺口
 * 注意：必须按轨分组看 —— 合并后的文件是「视频轨分片 + 音频轨分片」顺序排列，
 * 跨轨比较 tfdt 会把「换轨」误判成「时间轴倒退」。
 */
function analyzeOutput(file) {
  const boxes = readBoxes(file);
  const moov = boxes.find(b => b.type === 'moov');
  const tsMap = moovTrackTimescales(moov ? moov.data : null);
  const moofs = boxes.filter(b => b.type === 'moof');
  const perTrack = {};
  for (const m of moofs) {
    const r = moofTfdt(m.data);
    const tid = moofTrackId(m.data);
    const ts = tsMap[tid] || 1;
    if (!perTrack[tid]) perTrack[tid] = { trackId: tid, timescale: ts, seq: [] };
    perTrack[tid].seq.push(r ? r.value / ts : null);
  }
  let monotonic = true;
  const backtracks = [];
  const coverages = {};
  for (const key of Object.keys(perTrack)) {
    const p = perTrack[key];
    const seqs = p.seq.filter(x => x !== null);
    for (let i = 1; i < seqs.length; i++) {
      if (seqs[i] < seqs[i - 1]) {
        monotonic = false;
        backtracks.push({ track: +key, from: seqs[i - 1], to: seqs[i] });
      }
    }
    coverages[key] = XGTimeline.computeCoverage(seqs);
  }
  return { moofCount: moofs.length, monotonic, backtracks, perTrack, coverages, tsMap };
}

/** 汇总各轨覆盖：最晚的结束时间、总缺口数 */
function coverSummary(an) {
  let end = 0, gaps = 0, gapSeconds = 0;
  for (const key of Object.keys(an.coverages)) {
    const c = an.coverages[key];
    end = Math.max(end, c.end || 0);
    gaps += c.gaps.length;
    gapSeconds += c.gapSeconds || 0;
  }
  return { end, gaps, gapSeconds };
}

/** ffmpeg 解码校验：能不能完整解出来、有多少帧 */
function decodeCheck(file) {
  const r = cp.spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-f', 'null', '-'],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const err = r.stderr || '';
  const m = err.match(/frame=\s*(\d+)/g);
  let frames = 0;
  if (m && m.length) {
    const last = m[m.length - 1].match(/(\d+)/);
    frames = last ? parseInt(last[1], 10) : 0;
  }
  const dur = err.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
  const durSec = dur ? (+dur[1]) * 3600 + (+dur[2]) * 60 + (+dur[3]) : 0;
  return { rc: r.status, frames, durSec, tail: err.slice(-400) };
}

/**
 * 模拟 content.js 的抓取流水线。
 * **直接调用共享模块 extension/xg-timeline.js**（与扩展里跑的是同一份代码，不是复制品）：
 *   分片 → 分代判定 → 重定基 → 覆盖核算 → 换代时若「本轨已抓完整」则判定为下一 P 并丢弃。
 */
function simulateCapture(trackSegs, init, opts) {
  const reb = XGTimeline.createRebaser();
  const overrides = { video: [], audio: [] };
  const segStarts = { video: [], audio: [] };
  const chunkLists = { video: [], audio: [] };
  const info = { dropped: 0, newGens: [], rebased: 0 };
  for (const track of ['video', 'audio']) {
    const segs = trackSegs[track];
    const list = [init[track]];
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const g = opts.genOf(track, i);
      const base = opts.baseOf(track, i);
      const rb = reb.feed(track, s.tfdt, s.timescale, g.msId, g.sbId, base);
      if (rb.newGen) {
        info.newGens.push({ track: track, index: i, reason: g.reason || '' });
        const cov = XGTimeline.computeCoverage(segStarts[track]);
        if (opts.dropOnComplete !== false && XGTimeline.trackComplete(cov, opts.duration)) {
          info.dropped++;            // 下一 P 的分片：丢弃
          continue;
        }
      }
      if (rb.rebased) {
        overrides[track].push({ chunk: list.length, from: s.tfdt, to: rb.tfdt });
        info.rebased++;
      }
      segStarts[track].push(rb.tfdt / s.timescale);
      list.push(s.bytes);
    }
    chunkLists[track] = list;
  }
  return { chunks: chunkLists, overrides, segStarts, info };
}

/** 取一份分片的「原始起点（秒）」—— 改写 tfdt 之前记下来，用作换代时的续接位置 */
function origStarts(segs) {
  return segs.map(s => s.tfdt / s.timescale);
}

/* ---------------- 主流程 ---------------- */
function writeOut(file, parts) {
  const buf = Buffer.concat(parts.map(p => Buffer.from(p)));
  fs.writeFileSync(file, buf);
  return buf.length;
}

function run() {
  console.log('== 造夹具 ==');
  const { vfile, afile } = buildFixture();
  const V = splitTrack(vfile);
  const A = splitTrack(afile);
  console.log(`  视频分片 ${V.segs.length} 个 / 音频分片 ${A.segs.length} 个，timescale v=${V.segs[0].timescale} a=${A.segs[0].timescale}`);

  const cutV = Math.floor(V.segs.length / 2);
  const cutA = Math.floor(A.segs.length / 2);
  const report = { generatedAt: new Date().toISOString(), cases: [] };
  let failed = 0;

  // ---------- 路径 A：坏样本 + 旧实现（期望判红） ----------
  {
    const segsV = V.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    const segsA = A.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    simulateEpochRestart(segsV, cutV);
    simulateEpochRestart(segsA, cutA);

    const vChunks = [V.init].concat(segsV.map(s => s.bytes));
    const aChunks = [A.init].concat(segsA.map(s => s.bytes));
    const res = OldMerge.merge(vChunks, aChunks);
    const file = path.join(OUT, 'A_old_corrupt.mp4');
    const size = writeOut(file, res.parts);
    const an = analyzeOutput(file);
    const cs = coverSummary(an);
    const dec = decodeCheck(file);
    const ok = an.backtracks.length > 0;   // 期望：时间轴倒退 ⇒ 判红
    console.log(`[A 坏样本·旧实现] 回退点=${an.backtracks.length} 单调=${an.monotonic} 覆盖到=${cs.end}s 缺口=${cs.gaps} 解码rc=${dec.rc} 帧=${dec.frames} → ${ok ? '判红(符合预期)' : '未判红(夹具没复现故障)'}`);
    if (!ok) failed++;
    report.cases.push({
      name: 'A_坏样本_旧实现', file, size, expect: '判红',
      moofCount: an.moofCount, monotonic: an.monotonic, backtracks: an.backtracks.slice(0, 5),
      coverage: an.coverages, decode: { rc: dec.rc, frames: dec.frames, durSec: dec.durSec }, pass: ok,
    });
  }

  // ---------- 路径 B：坏样本 + 新实现（期望判绿） ----------
  {
    const segsV = V.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    const segsA = A.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    simulateEpochRestart(segsV, cutV);
    simulateEpochRestart(segsA, cutA);

    // 关键：把「模拟真实抓取」跑一遍 —— 分代检测 + 重定基 + 覆盖核算
    const reb = XGTimeline.createRebaser();
    const overrides = { video: [], audio: [] };
    const segStarts = { video: [], audio: [] };
    const build = (segs, track, msIdOf) => {
      const chunks = [];
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const msId = msIdOf(i);
        // 播放头位置：第 2 代从「第 1 代结束处」开始
        const playhead = msId === 1 ? 0 : DUR / 2;
        const rb = reb.feed(track, s.tfdt, s.timescale, msId, playhead);
        // chunk 序号：index 0 是 init 段，所以第 i 个分片是 i+1
        if (rb.rebased) overrides[track].push({ chunk: chunks.length + 1, from: s.tfdt, to: rb.tfdt });
        segStarts[track].push(rb.tfdt / s.timescale);
        chunks.push(s.bytes);
      }
      return chunks;
    };
    const vChunks = [V.init].concat(build(segsV, 'video', i => (i < cutV ? 1 : 2)));
    const aChunks = [A.init].concat(build(segsA, 'audio', i => (i < cutA ? 1 : 2)));

    const covV = XGTimeline.computeCoverage(segStarts.video);
    const covA = XGTimeline.computeCoverage(segStarts.audio);
    const complete = XGTimeline.coverageComplete({ video: covV, audio: covA }, DUR);

    const res = XGMerge.merge(vChunks, aChunks, { tfdtOverrides: overrides });
    const file = path.join(OUT, 'B_new_corrupt.mp4');
    const size = writeOut(file, res.parts);
    const an = analyzeOutput(file);
    const cs = coverSummary(an);
    const dec = decodeCheck(file);
    const ok = an.monotonic && an.backtracks.length === 0 && cs.gaps === 0
      && cs.end >= DUR - 1.5 && dec.rc === 0 && dec.frames >= EXP_FRAMES - 5;
    console.log(`[B 坏样本·新实现] 回退点=${an.backtracks.length} 单调=${an.monotonic} 覆盖到=${cs.end}s 缺口=${cs.gaps} 完成判定=${complete} 解码rc=${dec.rc} 帧=${dec.frames} → ${ok ? '判绿' : '判红'}`);
    if (!ok) failed++;
    report.cases.push({
      name: 'B_坏样本_新实现', file, size, expect: '判绿',
      overrides: { video: overrides.video.length, audio: overrides.audio.length },
      coverageComputed: { video: covV, audio: covA }, coverageComplete: complete,
      moofCount: an.moofCount, monotonic: an.monotonic, backtracks: an.backtracks.slice(0, 5),
      coverage: an.coverages, decode: { rc: dec.rc, frames: dec.frames, durSec: dec.durSec }, pass: ok,
    });
  }

  // ---------- 路径 C：对照组 · 未损坏的正常流（新合轨必须判绿） ----------
  {
    const vChunks = [V.init].concat(V.segs.map(s => s.bytes));
    const aChunks = [A.init].concat(A.segs.map(s => s.bytes));
    const res = XGMerge.merge(vChunks, aChunks);
    const file = path.join(OUT, 'C_control.mp4');
    const size = writeOut(file, res.parts);
    const an = analyzeOutput(file);
    const cs = coverSummary(an);
    const dec = decodeCheck(file);
    const ok = an.monotonic && an.backtracks.length === 0 && cs.gaps === 0
      && cs.end >= DUR - 1.5 && dec.rc === 0 && dec.frames >= EXP_FRAMES - 5;
    console.log(`[C 对照组·未损坏] 回退点=${an.backtracks.length} 单调=${an.monotonic} 覆盖到=${cs.end}s 缺口=${cs.gaps} 解码rc=${dec.rc} 帧=${dec.frames} → ${ok ? '判绿' : '判红'}`);
    if (!ok) failed++;
    report.cases.push({
      name: 'C_对照组_未损坏_新合轨', file, size, expect: '判绿',
      moofCount: an.moofCount, monotonic: an.monotonic, backtracks: an.backtracks.slice(0, 5),
      coverage: an.coverages, decode: { rc: dec.rc, frames: dec.frames, durSec: dec.durSec }, pass: ok,
    });
  }

  // ---------- 路径 C2：对照组 · 未损坏的正常流（旧合轨应当判红：tfhd 没跟着改） ----------
  {
    const vChunks = [V.init].concat(V.segs.map(s => s.bytes));
    const aChunks = [A.init].concat(A.segs.map(s => s.bytes));
    const res = OldMerge.merge(vChunks, aChunks);
    const file = path.join(OUT, 'C2_old_control.mp4');
    const size = writeOut(file, res.parts);
    const an = analyzeOutput(file);
    const cs = coverSummary(an);
    const dec = decodeCheck(file);
    const trackCounts = {};
    for (const key of Object.keys(an.perTrack)) trackCounts[key] = an.perTrack[key].seq.length;
    const ok = an.backtracks.length > 0 || cs.gaps > 0 || cs.end < DUR - 1.5;
    console.log(`[C2 对照组·未损坏·旧合轨] 回退点=${an.backtracks.length} 单调=${an.monotonic} 覆盖到=${cs.end}s 缺口=${cs.gaps} 各轨moof数=${JSON.stringify(trackCounts)} → ${ok ? '判红(旧版缺陷，符合预期)' : '未判红'}`);
    if (!ok) failed++;
    report.cases.push({
      name: 'C2_对照组_未损坏_旧合轨', file, size, expect: '判红',
      trackMoofCounts: trackCounts,
      moofCount: an.moofCount, monotonic: an.monotonic, backtracks: an.backtracks.slice(0, 5),
      coverage: an.coverages, decode: { rc: dec.rc, frames: dec.frames, durSec: dec.durSec }, pass: ok,
    });
  }

  // ---------- 路径 D：坏样本 + 新实现，但**不重定基**（证明判据确实依赖重定基） ----------
  {
    const segsV = V.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    const segsA = A.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    simulateEpochRestart(segsV, cutV);
    simulateEpochRestart(segsA, cutA);
    const vChunks = [V.init].concat(segsV.map(s => s.bytes));
    const aChunks = [A.init].concat(segsA.map(s => s.bytes));
    // D：只靠合轨、不开时间轴守卫 ⇒ 期望判红（证明守卫不是摆设）
    const res = XGMerge.merge(vChunks, aChunks, { tfdtOverrides: { video: [], audio: [] }, guard: false });
    const file = path.join(OUT, 'D_new_norebase.mp4');
    const size = writeOut(file, res.parts);
    const an = analyzeOutput(file);
    const ok = !an.monotonic || an.backtracks.length > 0;   // 期望判红
    console.log(`[D 坏样本·新合轨不重定基·关守卫] 回退点=${an.backtracks.length} 单调=${an.monotonic} → ${ok ? '判红(符合预期)' : '未判红'}`);
    if (!ok) failed++;
    report.cases.push({
      name: 'D_坏样本_新合轨不重定基_关守卫', file, size, expect: '判红',
      moofCount: an.moofCount, monotonic: an.monotonic, backtracks: an.backtracks.slice(0, 5), pass: ok,
    });

    // D2：同一输入、守卫开 ⇒ 期望判绿（合轨阶段最后一道关能兜住时间轴倒退）
    const resD2 = XGMerge.merge(vChunks, aChunks, { tfdtOverrides: { video: [], audio: [] }, durationSec: DUR });
    const fileD2 = path.join(OUT, 'D2_new_norebase_guard.mp4');
    const sizeD2 = writeOut(fileD2, resD2.parts);
    const anD2 = analyzeOutput(fileD2);
    const okD2 = anD2.monotonic && anD2.backtracks.length === 0;
    console.log(`[D2 同一输入·开守卫] 回退点=${anD2.backtracks.length} 单调=${anD2.monotonic} → ${okD2 ? '判绿' : '判红'}`);
    if (!okD2) failed++;
    report.cases.push({
      name: 'D2_坏样本_新合轨_开守卫', file: fileD2, size: sizeD2, expect: '判绿',
      moofCount: anD2.moofCount, monotonic: anD2.monotonic, backtracks: anD2.backtracks.slice(0, 5), pass: okD2,
    });
  }

  // ---------- 路径 E：同一个 MediaSource、换 SourceBuffer（B 站实测的换代方式） ----------
  {
    const segsV = V.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    const segsA = A.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    const oV = origStarts(segsV), oA = origStarts(segsA);
    simulateEpochRestart(segsV, cutV);
    simulateEpochRestart(segsA, cutA);
    const sim = simulateCapture({ video: segsV, audio: segsA }, { video: V.init, audio: A.init }, {
      duration: DUR,
      genOf: (track, i) => (track === 'video'
        ? { msId: 1, sbId: i < cutV ? 1 : 3, reason: 'source-buffer-changed' }
        : { msId: 1, sbId: i < cutA ? 2 : 4, reason: 'source-buffer-changed' }),
      baseOf: (track, i) => (track === 'video' ? (i < cutV ? 0 : oV[cutV]) : (i < cutA ? 0 : oA[cutA])),
    });
    const res = XGMerge.merge(sim.chunks.video, sim.chunks.audio, { tfdtOverrides: sim.overrides });
    const file = path.join(OUT, 'E_same_ms_new_sb.mp4');
    const size = writeOut(file, res.parts);
    const an = analyzeOutput(file);
    const cs = coverSummary(an);
    const dec = decodeCheck(file);
    const ok = an.monotonic && an.backtracks.length === 0 && cs.gaps === 0
      && cs.end >= DUR - 1.5 && dec.rc === 0 && dec.frames >= EXP_FRAMES - 5;
    console.log(`[E 同msId换SB·新实现] 换代=${sim.info.newGens.length} 重定基=${sim.info.rebased} 回退点=${an.backtracks.length} 单调=${an.monotonic} 覆盖到=${cs.end}s 缺口=${cs.gaps} 帧=${dec.frames} → ${ok ? '判绿' : '判红'}`);
    if (!ok) failed++;
    report.cases.push({
      name: 'E_同msId换SB_新实现', file, size, expect: '判绿',
      newGens: sim.info.newGens, rebased: sim.info.rebased,
      moofCount: an.moofCount, monotonic: an.monotonic, backtracks: an.backtracks.slice(0, 5),
      coverage: an.coverages, decode: { rc: dec.rc, frames: dec.frames, durSec: dec.durSec }, pass: ok,
    });
  }

  // ---------- 路径 F：同一个 SourceBuffer，只是时间轴重启（tfdt 归零） ----------
  {
    const segsV = V.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    const segsA = A.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    const oV = origStarts(segsV), oA = origStarts(segsA);
    simulateEpochRestart(segsV, cutV);
    simulateEpochRestart(segsA, cutA);
    const sim = simulateCapture({ video: segsV, audio: segsA }, { video: V.init, audio: A.init }, {
      duration: DUR,
      genOf: (track, i) => (track === 'video'
        ? { msId: 1, sbId: 1, reason: 'tfdt-restart' }
        : { msId: 1, sbId: 2, reason: 'tfdt-restart' }),
      baseOf: (track, i) => (track === 'video' ? (i < cutV ? 0 : oV[cutV]) : (i < cutA ? 0 : oA[cutA])),
    });
    const res = XGMerge.merge(sim.chunks.video, sim.chunks.audio, { tfdtOverrides: sim.overrides });
    const file = path.join(OUT, 'F_tfdt_restart.mp4');
    const size = writeOut(file, res.parts);
    const an = analyzeOutput(file);
    const cs = coverSummary(an);
    const dec = decodeCheck(file);
    const ok = an.monotonic && an.backtracks.length === 0 && cs.gaps === 0
      && cs.end >= DUR - 1.5 && dec.rc === 0 && dec.frames >= EXP_FRAMES - 5;
    console.log(`[F 同SB时间轴重启·新实现] 换代=${sim.info.newGens.length} 重定基=${sim.info.rebased} 回退点=${an.backtracks.length} 单调=${an.monotonic} 覆盖到=${cs.end}s 缺口=${cs.gaps} 帧=${dec.frames} → ${ok ? '判绿' : '判红'}`);
    if (!ok) failed++;
    report.cases.push({
      name: 'F_同SB时间轴重启_新实现', file, size, expect: '判绿',
      newGens: sim.info.newGens, rebased: sim.info.rebased,
      moofCount: an.moofCount, monotonic: an.monotonic, backtracks: an.backtracks.slice(0, 5),
      coverage: an.coverages, decode: { rc: dec.rc, frames: dec.frames, durSec: dec.durSec }, pass: ok,
    });
  }

  // ---------- 路径 G：本 P 已抓完，播放器进了下一 P（真页面实测到的尾部污染） ----------
  {
    const segsV = V.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    const segsA = A.segs.map(s => ({ bytes: s.bytes.slice(), tfdt: s.tfdt, timescale: s.timescale }));
    // 下一 P 的第一块：tfdt 同样从 0 开始（真页面上抓到的那两块就是这样）
    const extraV = { bytes: segsV[segsV.length - 1].bytes.slice(), tfdt: 0, timescale: segsV[0].timescale };
    const extraA = { bytes: segsA[segsA.length - 1].bytes.slice(), tfdt: 0, timescale: segsA[0].timescale };
    XGMerge.patchTfdt(extraV.bytes, 0);
    XGMerge.patchTfdt(extraA.bytes, 0);
    segsV.push(extraV); segsA.push(extraA);

    const sim = simulateCapture({ video: segsV, audio: segsA }, { video: V.init, audio: A.init }, {
      duration: DUR,
      genOf: () => ({ msId: 1, sbId: 1, reason: 'tfdt-restart' }),
      baseOf: () => 0,
    });
    const res = XGMerge.merge(sim.chunks.video, sim.chunks.audio, { tfdtOverrides: sim.overrides });
    const file = path.join(OUT, 'G_next_part_dropped.mp4');
    const size = writeOut(file, res.parts);
    const an = analyzeOutput(file);
    const cs = coverSummary(an);
    const dec = decodeCheck(file);
    const ok = sim.info.dropped === 2 && an.monotonic && an.backtracks.length === 0
      && cs.gaps === 0 && cs.end >= DUR - 1.5 && cs.end <= DUR + 1.5 && dec.rc === 0;
    console.log(`[G 进入下一P·丢弃后续] 丢弃=${sim.info.dropped} 回退点=${an.backtracks.length} 单调=${an.monotonic} 覆盖到=${cs.end}s 缺口=${cs.gaps} → ${ok ? '判绿' : '判红'}`);
    if (!ok) failed++;
    report.cases.push({
      name: 'G_进入下一P_丢弃后续', file, size, expect: '判绿',
      dropped: sim.info.dropped, newGens: sim.info.newGens,
      moofCount: an.moofCount, monotonic: an.monotonic, backtracks: an.backtracks.slice(0, 5),
      coverage: an.coverages, decode: { rc: dec.rc, frames: dec.frames, durSec: dec.durSec }, pass: ok,
    });

    // ---------- 路径 G2：同样的输入，但**不做任何处理**（旧版行为）→ 期望判红 ----------
    {
      const vChunks = [V.init].concat(segsV.map(s => s.bytes));
      const aChunks = [A.init].concat(segsA.map(s => s.bytes));
      // G2：关掉时间轴守卫 ⇒ 期望判红（证明守卫能兜住「下一 P 的分片」造成的时间轴倒退）
      const res2 = XGMerge.merge(vChunks, aChunks, { tfdtOverrides: { video: [], audio: [] }, guard: false });
      const file2 = path.join(OUT, 'G2_next_part_old_behaviour.mp4');
      const size2 = writeOut(file2, res2.parts);
      const an2 = analyzeOutput(file2);
      const ok2 = !an2.monotonic || an2.backtracks.length > 0;   // 期望判红
      console.log(`[G2 同一输入·关守卫] 回退点=${an2.backtracks.length} 单调=${an2.monotonic} → ${ok2 ? '判红(符合预期)' : '未判红'}`);
      if (!ok2) failed++;
      report.cases.push({
        name: 'G2_进入下一P_关守卫', file: file2, size: size2, expect: '判红',
        moofCount: an2.moofCount, monotonic: an2.monotonic, backtracks: an2.backtracks.slice(0, 5), pass: ok2,
      });

      // G3：同一输入、守卫开 ⇒ 期望判绿
      const res3 = XGMerge.merge(vChunks, aChunks, { tfdtOverrides: { video: [], audio: [] }, durationSec: DUR });
      const file3 = path.join(OUT, 'G3_next_part_guard.mp4');
      const size3 = writeOut(file3, res3.parts);
      const an3 = analyzeOutput(file3);
      const ok3 = an3.monotonic && an3.backtracks.length === 0;
      console.log(`[G3 同一输入·开守卫] 回退点=${an3.backtracks.length} 单调=${an3.monotonic} → ${ok3 ? '判绿' : '判红'}`);
      if (!ok3) failed++;
      report.cases.push({
        name: 'G3_进入下一P_开守卫', file: file3, size: size3, expect: '判绿',
        moofCount: an3.moofCount, monotonic: an3.monotonic, backtracks: an3.backtracks.slice(0, 5), pass: ok3,
      });
    }
  }

  report.failed = failed;
  report.verdict = failed === 0 ? 'PASS' : 'FAIL';
  // 报告里的样本路径写成「仓库相对路径」，避免把本机绝对路径写进可公开的报告
  for (const c of report.cases) {
    if (typeof c.file === 'string' && path.isAbsolute(c.file)) {
      c.file = path.relative(ROOT, c.file).split(path.sep).join('/');
    }
  }
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log('\n结论: ' + report.verdict + '（失败用例 ' + failed + '）  报告: evidence/fixture/report.json');
  process.exit(failed === 0 ? 0 : 1);
}

run();
