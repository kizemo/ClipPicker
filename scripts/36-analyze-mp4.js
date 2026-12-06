/*
 * 36-analyze-mp4.js —— 分析任意 MP4 的分片时间轴（按轨分组）
 * 用法: node scripts/36-analyze-mp4.js <file.mp4> [--json]
 * 输出：每轨的 timescale、分片数、tfdt 序列、是否单调、覆盖区间、缺口、末帧时间
 */
'use strict';
const fs = require('fs');
const path = require('path');

function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
function ty(b, o) { return String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]); }
function list(b, s, e) {
  const out = [];
  let off = s;
  while (off + 8 <= e) {
    let size = u32(b, off), t = ty(b, off), hdr = 8;
    if (size === 1) { if (off + 16 > e) break; size = u64(b, off + 8); hdr = 16; }
    else if (size === 0) size = e - off;
    if (size < hdr || off + size > e) break;
    out.push({ type: t, start: off, ps: off + hdr, end: off + size });
    off += size;
  }
  return out;
}
function walk(b, s, e, cb) { for (const x of list(b, s, e)) cb(x.type, x.ps, x.end); }

function tfdtOf(moof) {
  let res = null;
  walk(moof, 8, moof.length, (t, ps, be) => {
    if (t !== 'traf' || res) return;
    walk(moof, ps, be, (t2, ps2, be2) => {
      if (t2 !== 'tfdt' || res) return;
      const ver = moof[ps2];
      res = ver === 1 ? { value: u64(moof, ps2 + 4), ver } : { value: u32(moof, ps2 + 4), ver };
    });
  });
  return res;
}
function tfhdId(moof) {
  let id = 0;
  walk(moof, 8, moof.length, (t, ps, be) => {
    if (t !== 'traf') return;
    walk(moof, ps, be, (t2, ps2) => { if (t2 === 'tfhd') id = u32(moof, ps2 + 4); });
  });
  return id;
}
function moovTracks(b, ps0, end0) {
  const map = {};
  if (!b) return map;
  walk(b, ps0, end0, (t, ps, be) => {
    if (t !== 'trak') return;
    let ts = 0, id = 0, codec = null;
    walk(moov, ps, be, (t2, ps2, be2) => {
      if (t2 === 'mdia') {
        walk(b, ps2, be2, (t3, ps3, be3) => {
          if (t3 === 'mdhd') {
            const ver = b[ps3];
            ts = u32(b, ver === 1 ? ps3 + 4 + 8 + 8 : ps3 + 4 + 4 + 4);
          } else if (t3 === 'minf') {
            walk(b, ps3, be3, (t4, ps4, be4) => {
              if (t4 !== 'stbl') return;
              walk(b, ps4, be4, (t5, ps5, be5) => {
                if (t5 !== 'stsd') return;
                let o = ps5 + 8;
                while (o + 8 <= be5) {
                  const size = u32(b, o);
                  if (size < 8 || o + size > be5) break;
                  codec = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
                  return;
                }
              });
            });
          }
        });
      } else if (t2 === 'tkhd') {
        const ver = b[ps2];
        id = u32(b, ver === 1 ? ps2 + 4 + 8 + 8 : ps2 + 4 + 4 + 4);
      }
    });
    map[id] = { timescale: ts, codec: codec };
  });
  return map;
}

const file = process.argv[2];
if (!file) { console.error('用法: node 36-analyze-mp4.js <file.mp4>'); process.exit(2); }
const buf = new Uint8Array(fs.readFileSync(file));
const top = list(buf, 0, buf.length);
const moov = top.find(x => x.type === 'moov');
const tracks = moovTracks(buf, moov ? moov.ps : 0, moov ? moov.end : 0);
const moofs = top.filter(x => x.type === 'moof');

const per = {};
for (const m of moofs) {
  const moof = buf.subarray(m.start, m.end);
  const r = tfdtOf(moof);
  const tid = tfhdId(moof);
  const ts = (tracks[tid] && tracks[tid].timescale) || 0;
  if (!per[tid]) per[tid] = { trackId: tid, timescale: ts, codec: tracks[tid] ? tracks[tid].codec : null, seq: [] };
  per[tid].seq.push(r ? r.value : null);
}

let monotonic = true;
const backtracks = [];
for (const k of Object.keys(per)) {
  const p = per[k];
  const seqs = p.seq.filter(x => x !== null);
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i] < seqs[i - 1]) {
      monotonic = false;
      backtracks.push({ track: +k, index: i, from: seqs[i - 1], to: seqs[i], fromSec: +(seqs[i - 1] / (p.timescale || 1)).toFixed(3), toSec: +(seqs[i] / (p.timescale || 1)).toFixed(3) });
    }
  }
  const ts = p.timescale || 1;
  const secs = seqs.map(x => +(x / ts).toFixed(3));
  p.seconds = secs;
  p.start = secs.length ? secs[0] : 0;
  p.end = secs.length ? secs[secs.length - 1] : 0;
  p.segments = secs.length;
  p.gaps = [];
  for (let i = 1; i < secs.length; i++) {
    const d = secs[i] - secs[i - 1];
    if (d > Math.max(2.5, 0.05)) p.gaps.push([secs[i - 1], secs[i], +d.toFixed(2)]);
  }
}

const out = {
  file: path.resolve(file), bytes: buf.length,
  topBoxes: top.map(x => x.type),
  moofCount: moofs.length,
  tracks: per,
  monotonic, backtracks,
  totalGaps: Object.keys(per).reduce((a, k) => a + per[k].gaps.length, 0),
};
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log('文件:', out.file, '(' + out.bytes + ' B)');
  console.log('moof 数:', out.moofCount, ' 时间轴单调:', out.monotonic, ' 回退点:', out.backtracks.length, ' 缺口数:', out.totalGaps);
  for (const k of Object.keys(per)) {
    const p = per[k];
    console.log(`  轨 ${k} codec=${p.codec} timescale=${p.timescale} 分片=${p.segments} 覆盖 ${p.start}s → ${p.end}s` +
      (p.gaps.length ? '  缺口: ' + JSON.stringify(p.gaps.slice(0, 5)) : ''));
  }
  if (out.backtracks.length) console.log('  回退点:', JSON.stringify(out.backtracks.slice(0, 5)));
}
