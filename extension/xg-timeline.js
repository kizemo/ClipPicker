/*
 * xg-timeline.js —— 纯 JS（浏览器 / Node 通用，无依赖）
 *
 * 把「时间轴重定基」与「覆盖核算」从 content.js 里抽出来，做成可离线测试的纯函数模块。
 * 存在的理由：v1.2.0 的两个核心修复（新一代分片接回原时间轴、按真实覆盖判定完成）
 * 必须能用自造夹具做判别式验证，而不是只能靠真机肉眼判断。
 *
 * 用法（浏览器）：
 *   manifest 里 content_scripts.js 与 background 的 executeScript 都要把本文件放在
 *   content.js **之前**加载，content.js 通过 window.XGTimeline 访问。
 * 用法（Node）：
 *   const XGTimeline = require('./extension/xg-timeline.js');
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XGTimeline = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- 覆盖核算 ---------------- */

  /**
   * 按「分片起点（秒，全局时间轴）」计算连续覆盖与缺口。
   * @param {number[]} starts 每轨分片起点（秒），顺序不限
   * @param {object} [opts] { tolFloor: 容差下限（秒），默认 0.6；tolFactor: 中位数倍数，默认 1.6；
   *                          endExact: 已知的精确覆盖末尾（秒），给了就用它收尾 }
   * @returns {{segments:number, median:number, gaps:Array, gapSeconds:number,
   *            covered:number, end:number, start:number}}
   */
  function computeCoverage(starts, opts) {
    const o = opts || {};
    const tolFloor = o.tolFloor === undefined ? 0.6 : o.tolFloor;
    const tolFactor = o.tolFactor === undefined ? 1.6 : o.tolFactor;
    const cov = { segments: 0, median: 0, gaps: [], gapSeconds: 0, covered: 0, end: 0, start: 0 };
    const arr = (starts || []).filter(x => typeof x === 'number' && isFinite(x));
    if (!arr.length) return cov;

    const sorted = arr.slice().sort((a, b) => a - b);
    const uniq = [];
    for (const v of sorted) {
      if (!uniq.length || v - uniq[uniq.length - 1] > 0.02) uniq.push(v);
    }
    const diffs = [];
    for (let i = 1; i < uniq.length; i++) diffs.push(uniq[i] - uniq[i - 1]);
    const dsorted = diffs.slice().sort((a, b) => a - b);
    const median = dsorted.length ? dsorted[Math.floor(dsorted.length / 2)] : 0;
    const tol = Math.max(median * tolFactor, tolFloor);

    let cursor = uniq[0];
    let contiguousEnd = uniq[0];
    let broken = false;
    const gaps = [];
    for (let i = 1; i < uniq.length; i++) {
      if (uniq[i] - cursor <= tol) {
        cursor = uniq[i];
        if (!broken) contiguousEnd = uniq[i];
      } else {
        gaps.push([+cursor.toFixed(2), +uniq[i].toFixed(2)]);
        broken = true;
        cursor = uniq[i];
      }
    }
    cov.segments = uniq.length;
    cov.median = +median.toFixed(3);
    cov.gaps = gaps.slice(0, 8);
    cov.gapSeconds = +gaps.reduce((a, g) => a + (g[1] - g[0]), 0).toFixed(2);
    cov.covered = +(contiguousEnd - uniq[0] + median).toFixed(2);
    cov.end = +(cursor + median).toFixed(2);
    // ---- v1.5.1：已知精确末尾时用它收尾 ----
    // WebM 分片没有 tfdt，起点粒度就是一个 Cluster（YouTube 音频实测 ~10 秒），
    // 「最后起点 + 中位间隔」会把末尾多估近一个 Cluster（实测多报 8.2 秒），
    // 让 coverageComplete 在尾部还差几秒时就判「抓全了」。探针能给出真实的流尾，
    // 有它就以它为准，只在「确实比估算短」时才覆盖（永远不会把末尾往前推）。
    if (o.endExact > 0 && cov.end > o.endExact) {
      cov.end = +Math.max(o.endExact, cov.start).toFixed(2);
    }
    cov.start = +uniq[0].toFixed(2);
    cov.tol = +tol.toFixed(3);
    return cov;
  }

  /**
   * 是否真的抓全了：两轨都有分片、都没有缺口、且覆盖到片尾。
   * @param {object} cov {video:coverage, audio:coverage}
   * @param {number} dur 页面时长（秒）
   */
  function coverageComplete(cov, dur) {
    if (!dur || dur <= 0) return false;
    const v = cov && cov.video, a = cov && cov.audio;
    if (!v || !a) return false;
    if (!v.segments || !a.segments) return false;
    if (v.gaps.length || a.gaps.length) return false;
    return v.end >= dur - 1.5 && a.end >= dur - 1.5;
  }

  /**
   * 某一条轨是不是已经抓完整 —— 用来判断「换代」到底意味着什么：
   *   抓完整了才换代 ⇒ 播放器进了下一 P，新分片应当丢弃；
   *   还没抓完整就换代 ⇒ 同一支视频的时间轴重启，应当重定基接回原时间轴。
   * @param {object} cov 单轨覆盖
   * @param {number} dur 页面时长（秒）
   */
  function trackComplete(cov, dur) {
    if (!cov || !cov.segments) return false;
    if (cov.gaps && cov.gaps.length) return false;
    if (!dur || dur <= 0) return false;
    return cov.end >= dur - 1.5;
  }

  /* ---------------- 换片判定（本 P vs 下一 P） ---------------- */

  /**
   * 判据：<video>.duration 相对「本 P 时长」的变化量。
   * 超过容差 ⇒ 播放器已经换到下一支视频（下一 P），后续分片必须丢弃。
   *
   * 为什么用时长而不是 URL 的 p 参数：p 参数要靠解析 location.search，
   * 而 B 站切 P 时 URL 还会附带 spm_id_from 等一堆参数，最稳的信号是
   * 「同一个 <video> 元素的 duration 变了」——那是内容本身的属性。
   * 容差取 max(1 秒, 本 P 时长的 1%)：同一支视频的 duration 可能有零点几秒的抖动，
   * 但换 P 通常差几十秒，不可能混在容差里。
   */
  function durationShift(curDur, partDur, opts) {
    const o = opts || {};
    const tolFloor = o.tolFloor === undefined ? 1 : o.tolFloor;
    const tolFactor = o.tolFactor === undefined ? 0.01 : o.tolFactor;
    if (!curDur || !partDur || !isFinite(curDur) || !isFinite(partDur) || curDur <= 0 || partDur <= 0) {
      return { shifted: false, delta: 0, tol: 0 };
    }
    const tol = Math.max(tolFloor, partDur * tolFactor);
    const delta = curDur - partDur;
    return { shifted: Math.abs(delta) > tol, delta: +delta.toFixed(3), tol: +tol.toFixed(3) };
  }

  /**
   * 更新「本 P 的时长」：
   *   · 首次观测 → 记下来；
   *   · 同片微调（|delta| ≤ 容差）→ 允许更新；
   *   · 偏差超过容差 → 换片了，**冻结**旧值（不能被下一 P 的时长覆盖）；
   *   · frozen（本 P 已抓完整）→ 一律不改。
   * @returns {{duration:number, switched:boolean, frozen:boolean, delta:number, tol:number}}
   */
  function updatePartDuration(curDur, partDur, frozen, opts) {
    const base = partDur || 0;
    if (!curDur || !isFinite(curDur) || curDur <= 0) {
      return { duration: base, switched: false, frozen: !!frozen, delta: 0, tol: 0 };
    }
    if (!base) return { duration: curDur, switched: false, frozen: !!frozen, delta: 0, tol: 0 };
    const sh = durationShift(curDur, base, opts);
    if (sh.shifted) {
      return { duration: base, switched: true, frozen: !!frozen, delta: sh.delta, tol: sh.tol };
    }
    if (frozen) return { duration: base, switched: false, frozen: true, delta: sh.delta, tol: sh.tol };
    return { duration: curDur, switched: false, frozen: false, delta: sh.delta, tol: sh.tol };
  }

  /* ---------------- 时间轴重定基 ---------------- */

  /**
   * 播放器中途「换了一条时间轴」时，新一代分片的 tfdt 会从 0 重新开始。
   * 直接拼到旧一代后面 ⇒ MP4 时间轴倒退 ⇒ 画面冻结 + 尾部内容等于丢失。
   *
   * v1.2.0 补的关键一课：**换代不只看 MediaSource（msId）**。
   * 真页面实测到两种都会让时间轴归零：
   *   ① 播放器重建 MediaSource（msId 变）
   *   ② 同一个 MediaSource 里换了 SourceBuffer（msId 不变、sbId 变）—— B 站实测
   *      addSourceBuffer#1+#2 → addSourceBuffer#3+#4 出现在同一个 msId 下
   *   ③ 连 SourceBuffer 都没换，只是重新 append 了一段 init，时间轴照样归零
   * 所以判定必须按「每轨自己的代」来做：
   *   代键 = msId:sbId；代键变了 ⇒ 新一代；
   *   代键没变但 tfdt 明显回退 ⇒ 同样是新一代（时间轴重启）。
   *
   * createRebaser 维护「每轨的代 + 每代起点」，把新一代的 tfdt 就地平移到原时间轴。
   * 真正的字节改写由 merge.js 的 patchTfdt 完成（盒子大小不变，不用重写 moof）。
   */
  function createRebaser() {
    const st = {
      epoch: 0,               // 检测到的「时间轴重启」次数（全局计数）
      epochMsId: 0,
      epochSbId: 0,
      epochBase: 0,
      epochAbsolute: false,
      epochFirstTfdt: { video: null, audio: null },
      epochs: [],
      rebased: 0,
      timescale: { video: 0, audio: 0 },
      gen: { video: null, audio: null },   // 每轨自己的「代」
      genSeq: 0,
    };

    /** 开一个新的代（track 维度） */
    function newTrackGen(track, msId, sbId, reason) {
      st.genSeq++;
      st.epoch = st.genSeq;
      const g = {
        n: st.genSeq, track: track,
        msId: msId || 0, sbId: sbId || 0,
        key: (msId || 0) + ':' + (sbId || 0),
        firstTfdt: null, absolute: false, base: 0, lastRaw: null,
        reason: reason || '',
      };
      st.gen[track] = g;
      st.epochs.push({ n: g.n, track: track, msId: g.msId, sbId: g.sbId, reason: g.reason });
      return g;
    }

    /**
     * 喂入一个分片的时间信息。
     * @param {'video'|'audio'} track
     * @param {number|null} tfdt 原始 tfdt（媒体时间刻度）
     * @param {number} timescale 该轨 timescale
     * @param {number} msId MediaSource 实例序号
     * @param {number} sbId SourceBuffer 序号（同 msId 下换 SB 也是换代）
     * @param {number} baseSeconds 换代时新一代应当接回的位置（秒）
     * @returns {{tfdt:number|null, rebased:boolean, epoch:number, absolute:boolean, newGen:boolean, gen:number}}
     */
    function feed(track, tfdt, timescale, msId, sbId, baseSeconds) {
      // 兼容旧调用（track, tfdt, timescale, msId, playhead）：把第 5 个参数当 base
      if (arguments.length < 6) { baseSeconds = sbId; sbId = msId; }

      if (timescale) st.timescale[track] = timescale;
      const ts = timescale || st.timescale[track] || 0;
      const key = (msId || 0) + ':' + (sbId || 0);

      let g = st.gen[track];
      let newGen = false;
      let reason = '';

      if (!g) {
        g = newTrackGen(track, msId, sbId, 'first');
        g.absolute = true;          // 第一代就是原始时间轴，不重定基
      } else if ((msId || 0) !== 0 && g.key !== key) {
        reason = 'source-buffer-changed';
        newGen = true;
      } else if (tfdt !== null && tfdt !== undefined && g.lastRaw !== null && ts) {
        // 代键没变，但时间轴归零了（重新 append 了一段 init）——同样是新一代
        const curSec = tfdt / ts, lastSec = g.lastRaw / ts;
        if (curSec < lastSec - 1.0) { reason = 'tfdt-restart'; newGen = true; }
      }

      if (newGen) {
        g = newTrackGen(track, msId, sbId, reason);
        g.base = baseSeconds > 0.5 ? baseSeconds : 0;
        st.epochMsId = g.msId;
        st.epochSbId = g.sbId;
        st.epochBase = g.base;
      }

      if (tfdt === null || tfdt === undefined || !ts) {
        return { tfdt: tfdt === undefined ? null : tfdt, rebased: false, epoch: st.epoch, absolute: g.absolute, newGen: newGen, gen: g.n };
      }

      if (!g.absolute && g.firstTfdt === null) {
        g.firstTfdt = tfdt;
        const firstSec = tfdt / ts;
        // 新一代的 tfdt 若已经接近续接位置，说明它本来就是绝对时间，不需要偏移
        if (firstSec > 1.0 && firstSec > g.base - 2.0) g.absolute = true;
      }

      let out = tfdt;
      let rebased = false;
      if (!g.absolute) {
        const baseUnits = Math.round(g.base * ts);
        const candidate = baseUnits + (tfdt - g.firstTfdt);
        if (candidate !== tfdt) { out = candidate; rebased = true; st.rebased++; }
      }
      g.lastRaw = tfdt;

      return { tfdt: out, rebased: rebased, epoch: st.epoch, absolute: g.absolute, newGen: newGen, gen: g.n };
    }

    function snapshot() {
      const gv = st.gen.video, ga = st.gen.audio;
      return {
        epoch: st.epoch,
        epochMsId: st.epochMsId,
        epochSbId: st.epochSbId,
        epochBase: st.epochBase,
        epochAbsolute: !!(gv && gv.absolute),
        epochs: st.epochs.slice(),
        rebased: st.rebased,
        timescale: { video: st.timescale.video, audio: st.timescale.audio },
        gen: {
          video: gv ? { n: gv.n, key: gv.key, base: gv.base, absolute: gv.absolute, reason: gv.reason } : null,
          audio: ga ? { n: ga.n, key: ga.key, base: ga.base, absolute: ga.absolute, reason: ga.reason } : null,
        },
      };
    }

    return { feed, snapshot, state: st };
  }

  /* ---------------- 加速闸门（v1.5.1） ---------------- */

  /**
   * 判断「加速抓全片」是否必须被拦下：放行返回 null，否则返回原因码。
   * 纯函数，只吃快照，不碰 DOM / 全局状态，便于夹具做判别式验证。
   *
   * 快照字段：
   *   videoLen        已捕获视频分片数（含 init）
   *   video           视频轨容器判定（'mp4' | 'webm' | 'unknown'）
   *   audioLen        已捕获音频分片数（含 init）
   *   audio           音频轨容器判定
   *   audioChunks     音频分片计数（含 init）
   *   initAudio       音频 init 分片数
   *   webmProbeAudio  音频轨探针成功解出的 Cluster 数
   *
   * 规则：
   *   - 'video-webm'：视频轨是 WebM。保存路径也不支持 WebM 视频轨，加速没有意义。
   *   - 'webm-audio-no-timecode'：音频轨 WebM，已收到媒体分片
   *     （audioChunks > initAudio），但一块 Cluster 时间码都解不出。
   *     覆盖核算没有依据，加速只会空转。
   *   - 其余放行：包括「音频 WebM 但探针成功」（v1.5.1 主路径）
   *     与「只收到 init 段、还没有媒体分片」（此时无从判断，先不拦）。
   */
  function accelerateGate(s) {
    const snap = s || {};
    if (snap.videoLen > 0 && snap.video === 'webm') return 'video-webm';
    if (snap.audioLen > 0 && snap.audio === 'webm'
      && snap.audioChunks > snap.initAudio && !snap.webmProbeAudio) {
      return 'webm-audio-no-timecode';
    }
    return null;
  }

  return {
    computeCoverage, coverageComplete, trackComplete,
    createRebaser, durationShift, updatePartDuration, accelerateGate,
  };
});
