#!/usr/bin/env node
/*
 * 39-guard-fixture.js —— 「时间轴守卫」的判别式验收
 *
 * 背景（真页面抓到的真缺陷）：
 *   某次抓取的每一轨最后一块分片 tfdt = 0，而该轨本身已经覆盖到片尾
 *   （0→745 秒连续、无缺口）。这种分片直接拼到成品末尾，MP4 时间轴会倒退
 *   （ffmpeg 能解，但播放器表现为画面冻结在最后一帧 / 尾部内容作废）。
 *
 * 本脚本用**扩展真正在用的** extension/merge.js（不是复制品）做判别：
 *   好样本：同一批分片 + 尾部一块 tfdt=0 ⇒ 守卫必须把它处理掉 ⇒ 时间轴单调
 *   坏样本：**同一份代码**、opts.guard=false（关掉守卫）⇒ 必须复现时间轴倒退
 *            （这样判据才有鉴别力，不是「本来就单调」的假阳性）
 *
 * 用法: node scripts/39-guard-fixture.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const OUT = path.join(ROOT, 'evidence', 'fixture');
const XGMerge = require(path.join(EXT, 'merge.js'));

/* 输出目录可能不存在（例如只 clone 仓库、没跑过 33 号夹具） */
fs.mkdirSync(OUT, { recursive: true });

/* ---------------- 小工具 ---------------- */
function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function w32(b, o, v) { b[o] = (v >>> 24) & 255; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; }
function boxType(b, o) { return String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]); }

function listBoxes(b, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = u32(b, off);
    let hdr = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = u32(b, off + 8) * 4294967296 + u32(b, off + 12);
      hdr = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < hdr || off + size > end) break;
    out.push({ type: boxType(b, off), start: off, end: off + size, hdr });
    off += size;
  }
  return out;
}

/** 取 moof 的 track_ID（traf/tfhd 的 payload+4） */
function moofTrackId(moof) {
  for (const t of listBoxes(moof, 8, moof.length)) {     // 8 = 跳过 moof 自己的头，从子盒子开始
    if (t.type !== 'traf') continue;
    for (const t2 of listBoxes(moof, t.start + t.hdr, t.end)) {
      if (t2.type === 'tfhd') return u32(moof, t2.start + t2.hdr + 4);
    }
  }
  return 0;
}

/** 把一条轨的 MP4 拆成 chunk：第 0 块是 init（ftyp+moov+free），之后每块是一个 moof(+mdat) */
function splitTrack(file) {
  const buf = new Uint8Array(fs.readFileSync(file));
  const boxes = listBoxes(buf, 0, buf.length);
  const initParts = [];
  const chunks = [];
  let cur = null;
  for (const bx of boxes) {
    const data = buf.subarray(bx.start, bx.end);
    if (bx.type === 'ftyp' || bx.type === 'moov') { initParts.push(data); continue; }
    if (bx.type === 'moof') { cur = [data]; chunks.push(cur); continue; }
    if (bx.type === 'mdat') {
      if (!cur) { initParts.push(data); continue; }
      cur.push(data);
      continue;
    }
    if (cur) cur.push(data); else initParts.push(data);
  }
  const cat = (parts) => {
    let len = 0;
    for (const p of parts) len += p.length;
    const b = new Uint8Array(len);
    let o = 0;
    for (const p of parts) { b.set(p, o); o += p.length; }
    return b;
  };
  const out = [];
  if (initParts.length) out.push(cat(initParts));
  for (const c of chunks) out.push(cat(c));
  return out;
}

/**
 * 造一块「时间轴重启」的坏样本分片：把某块的 tfdt 改成 0。
 * 同时把 mdat 长度 +1（补 1 个字节），让 (tfdt, mdat 长度) 这对去重键唯一 ——
 * 否则它会和第一段（tfdt 也是 0）的去重键撞车，被去重逻辑直接删掉，测不到守卫。
 */
function makeRestartChunk(chunk) {
  const src = chunk;
  const boxes = listBoxes(src, 0, src.length);
  const moof = boxes.find(b => b.type === 'moof');
  const mdat = boxes.find(b => b.type === 'mdat');
  if (!moof || !mdat) return null;
  const c = new Uint8Array(src.length + 1);
  c.set(src, 0);
  const r = XGMerge.findTfdt(c.subarray(moof.start, moof.end));
  if (!r) return null;
  // tfdt 有 32 位（version 0）和 64 位（version 1）两种：64 位必须写满 8 字节，
  // 只写高 4 字节的话低位还留着原值，等于没改。
  if (r.ver === 1) {
    for (let i = 0; i < 8; i++) c[moof.start + r.off + i] = 0;
  } else {
    w32(c, moof.start + r.off, 0);
  }
  w32(c, mdat.start, (mdat.end - mdat.start) + 1);         // mdat 长度 +1（补的那个字节）
  c[src.length] = 0;
  return c;
}

/** 解析成品：按 track_ID 分组统计 tfdt 序列，统计时间轴回退次数 */
function analyzeOutput(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const buf = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  const tracks = {};
  let backtracks = 0;
  const details = [];
  for (const bx of listBoxes(buf, 0, buf.length)) {
    if (bx.type !== 'moof') continue;
    const moof = buf.subarray(bx.start, bx.end);
    const r = XGMerge.findTfdt(moof);
    if (!r) continue;
    const tid = moofTrackId(moof) || 1;
    if (!tracks[tid]) tracks[tid] = [];
    const arr = tracks[tid];
    if (arr.length && r.value < arr[arr.length - 1]) {
      backtracks++;
      details.push({ track: tid, from: arr[arr.length - 1], to: r.value });
    }
    arr.push(r.value);
  }
  return { tracks, backtracks, details, bytes: len };
}

/* ---------------- 主流程 ---------------- */
function main() {
  const vFile = path.join(OUT, 'v.mp4');
  const aFile = path.join(OUT, 'a.mp4');
  if (!fs.existsSync(vFile) || !fs.existsSync(aFile)) {
    console.error('缺少夹具 MP4，请先跑 node scripts/33-timeline-fixture.js');
    process.exit(2);
  }

  const vChunks = splitTrack(vFile);
  const aChunks = splitTrack(aFile);
  const durationSec = 24;   // 夹具视频时长（秒），与 33 号脚本一致

  // 好样本 / 坏样本用的是**同一批分片**，唯一区别：尾部多一块 tfdt=0 的分片
  const vBad = vChunks.slice();
  const aBad = aChunks.slice();
  const vExtra = makeRestartChunk(vChunks[vChunks.length - 1]);
  const aExtra = makeRestartChunk(aChunks[aChunks.length - 1]);
  if (!vExtra || !aExtra) {
    console.error('造坏样本失败：夹具分片里没找到可改写的 tfdt');
    process.exit(2);
  }
  vBad.push(vExtra);
  aBad.push(aExtra);

  const results = [];
  let failed = 0;

  // ---- 好样本：新 merge（守卫开）----
  const res = XGMerge.merge(vBad, aBad, { durationSec });
  const an = analyzeOutput(res.parts);
  const gv = (res.stats.guard && res.stats.guard.video) || {};
  const ga = (res.stats.guard && res.stats.guard.audio) || {};
  const okNew = an.backtracks === 0 && (gv.dropped || 0) >= 1 && (ga.dropped || 0) >= 1;
  console.log('[好样本·守卫开] 回退点=%d 视频丢弃=%d 音频丢弃=%d 字节=%d ⇒ %s',
    an.backtracks, gv.dropped || 0, ga.dropped || 0, an.bytes, okNew ? '判绿' : '判红');
  console.log('  守卫详情: %s', JSON.stringify(res.stats.guard));
  console.log('  timescale: %s 媒体段数: 视频%s 音频%s', JSON.stringify(res.stats.timescale),
    res.stats.videoSegments, res.stats.audioSegments);
  if (!okNew) failed++;
  results.push({ case: '守卫开+尾部tfdt=0', backtracks: an.backtracks, dropped: { v: gv.dropped, a: ga.dropped }, pass: okNew });

  // ---- 坏样本（负控）：同一份代码、关掉守卫 ⇒ 必须复现时间轴倒退 ----
  let oldBack = -1, oldErr = '';
  try {
    const oldRes = XGMerge.merge(vBad, aBad, { durationSec, guard: false });
    oldBack = analyzeOutput(oldRes.parts).backtracks;
  } catch (e) {
    oldErr = String(e && e.message || e);
  }
  const okOld = oldBack > 0;      // 关掉守卫必须复现倒退，否则判据没有鉴别力
  console.log('[坏样本·同代码关掉守卫] 回退点=%d %s⇒ %s',
    oldBack, oldErr ? '(' + oldErr + ') ' : '', okOld ? '判红(符合预期)' : '判红失败(判据无鉴别力)');
  if (!okOld) failed++;
  results.push({ case: '守卫关+尾部tfdt=0', backtracks: oldBack, error: oldErr, pass: okOld });

  // ---- 对照组：不带坏分片，守卫开 ⇒ 原样通过（确认没误伤）----
  const res2 = XGMerge.merge(vChunks, aChunks, { durationSec });
  const an2 = analyzeOutput(res2.parts);
  const gv2 = (res2.stats.guard && res2.stats.guard.video) || {};
  const okCtl = an2.backtracks === 0 && (gv2.dropped || 0) === 0;
  console.log('[对照组·未损坏] 回退点=%d 丢弃=%d 字节=%d ⇒ %s',
    an2.backtracks, gv2.dropped || 0, an2.bytes, okCtl ? '判绿' : '判红');
  if (!okCtl) failed++;
  results.push({ case: '对照组', backtracks: an2.backtracks, dropped: gv2.dropped, pass: okCtl });

  const report = { at: new Date().toISOString(), failed, results };
  fs.writeFileSync(path.join(OUT, 'guard-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('结论: %s（失败用例 %d）  报告: evidence/fixture/guard-report.json',
    failed === 0 ? 'PASS' : 'FAIL', failed);
  process.exit(failed === 0 ? 0 : 1);
}

main();
