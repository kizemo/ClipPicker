/*
 * 40-merge-repro.js —— 离线复现「合轨 + 时间轴守卫」在真实字节上的行为
 *
 * 用途：真页面 e2e 里保存卡住/失败时，用盘上已有的成品 MP4 反推合轨环节
 *       到底报什么错（不依赖浏览器）。
 *
 * 做法：把一个已合轨的 MP4（moov + 交错的 moof/mdat）拆回「分片数组」，
 *       按 tfhd.track_ID 分成视频轨/音频轨，再喂给 extension/merge.js 的
 *       merge()（与扩展里同��份代码），打印结果或异常。
 *
 * 用法：node scripts/40-merge-repro.js [file.mp4] [--duration 744]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const XGMerge = require(path.join(__dirname, '..', 'extension', 'merge.js'));

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--')) || path.join(ROOT, 'evidence', 'bili-dl', 'bili-e2e-v110.mp4');
let durationSec = 744;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--duration') durationSec = parseFloat(args[i + 1]) || 0;
}

function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
function typeAt(b, o) { return String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]); }

/** 顶层盒子列表：[{type, start, size, end}] */
function topBoxes(buf) {
  const out = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    let size = u32(buf, off);
    const type = typeAt(buf, off);
    let hdr = 8;
    if (size === 1) { size = u64(buf, off + 8); hdr = 16; }
    else if (size === 0) size = buf.length - off;
    if (size < hdr || off + size > buf.length) break;
    out.push({ type, start: off, size, end: off + size, hdr });
    off += size;
  }
  return out;
}

/** 在 moof 里找 traf→tfhd 的 track_ID（payload+4） */
function trackIdOfMoof(buf, start, end) {
  let off = start + 8;
  while (off + 8 <= end) {
    const size = u32(buf, off);
    const type = typeAt(buf, off);
    if (size < 8 || off + size > end) break;
    if (type === 'traf') {
      let o2 = off + 8;
      while (o2 + 8 <= off + size) {
        const s2 = u32(buf, o2);
        const t2 = typeAt(buf, o2);
        if (s2 < 8 || o2 + s2 > off + size) break;
        if (t2 === 'tfhd') return u32(buf, o2 + 12); // payload+4 = track_ID
        o2 += s2;
      }
    }
    off += size;
  }
  return -1;
}

function main() {
  if (!fs.existsSync(file)) {
    console.error('找不到输入文件:', file);
    console.error('用法：node scripts/40-merge-repro.js <某个已合轨的.mp4> [--duration 秒]');
    console.error('（本脚本需要一个真实的成品 MP4，仓库不附带；可先用扩展保存一个，或用 33 号夹具的产物代替）');
    process.exit(2);
  }
  const buf = fs.readFileSync(file);
  const boxes = topBoxes(buf);
  const moov = boxes.find(b => b.type === 'moov');
  if (!moov) { console.error('没有 moov：', file); process.exit(2); }

  const videoChunks = [];
  const audioChunks = [];
  const initBytes = buf.slice(moov.start, moov.end);
  videoChunks.push(initBytes);
  audioChunks.push(initBytes);

  let pending = null;
  for (const b of boxes) {
    if (b.type === 'moof') { pending = { track: trackIdOfMoof(buf, b.start, b.end), parts: [buf.slice(b.start, b.end)] }; continue; }
    if (!pending) continue;
    if (b.type === 'mdat' || b.type === 'free') { pending.parts.push(buf.slice(b.start, b.end)); }
    if (b.type === 'mdat') {
      const bytes = Buffer.concat(pending.parts);
      if (pending.track === 1) videoChunks.push(bytes); else if (pending.track === 2) audioChunks.push(bytes);
      pending = null;
    }
  }
  console.log('输入:', path.basename(file), buf.length, 'B');
  console.log('拆回分片: 视频', videoChunks.length - 1, '音频', audioChunks.length - 1);

  let res;
  try {
    res = XGMerge.merge(videoChunks, audioChunks, { durationSec });
  } catch (e) {
    console.log('❌ merge 抛错:', (e && e.message) || e);
    console.log((e && e.stack || '').split('\n').slice(0, 6).join('\n'));
    process.exit(1);
  }
  const st = res.stats || {};
  console.log('✅ merge 成功, parts =', res.parts.length);
  console.log('stats.guard =', JSON.stringify(st.guard));
  console.log('stats.totalBytes =', st.totalBytes, 'durationSec =', st.durationSec);
  const out = path.join(ROOT, 'evidence', 'fixture', 'merge-repro.mp4');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.concat(res.parts.map(p => Buffer.from(p))));
  console.log('写出:', out, fs.statSync(out).size, 'B');
}

main();
