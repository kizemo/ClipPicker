/*
 * content.js —— 运行在 ISOLATED world
 *
 * 职责：
 *   1. 接收 MAIN world 转发的 MSE 明文分片，按视频轨 / 音频轨分别累积；
 *   2. 探测页面里正在播放的 <video>，提供「加速抓全片」（16 倍速 + 卡住才跳）；
 *   3. **分代与重定基**：播放器可能中途重建 MediaSource（B 站实测），新一代的 tfdt 从 0
 *      重新开始，必须按播放头位置接回原时间轴，否则成品会出现「画面冻结 + 尾部缺失」；
 *   4. **按真实覆盖判定完成**：不再用 bufferedEnd 一言堂说「全片已拉取完毕」；
 *   5. 合并两轨为单个双轨 MP4，零拷贝转移给扩展域 bridge 落地下载；
 *   6. 把状态上报给 background，供 popup 显示；并能被 background 主动 ping（防 SW 回收）。
 */
(() => {
  if (window.__xgContentInstalled) return;
  window.__xgContentInstalled = true;

  const TAG = '__XG_MSE__';

  const state = {
    video: [],
    audio: [],
    videoBytes: 0,
    audioBytes: 0,
    videoChunks: 0,
    audioChunks: 0,
    videoMime: '',
    audioMime: '',
    turbo: false,
    turboDone: false,
    duration: 0,
    width: 0,
    height: 0,
    currentTime: 0,
    bufferedEnd: 0,
    pageTitle: document.title || '',
    pageUrl: location.href,
    status: 'idle',      // idle | capturing | turbo | saving | saved | error
    lastError: null,
    saved: null,
    saveWarning: null,   // v1.5.2：已保存但抓取不完整的附注（不是报错，别塞进 lastError）
    // ---- 诊断用（v1.1.0 新增，用于「什么都没抓到」时给出原因）----
    hasVideoEl: false,
    videoCount: 0,
    srcKind: 'none',     // none | mse | url | data
    diag: null,          // MAIN world 回传的钩子状态
    // ---- v1.2.0：分代 / 时间轴 / 覆盖核算 ----
    epoch: 0,                    // 当前代数（每次播放器重建 MediaSource +1）
    epochMsId: 0,
    epochBase: 0,                // 当前代的全局起点（秒）
    epochAbsolute: false,        // 当前代的 tfdt 本身就是绝对时间（无需重定基）
    epochFirstTfdt: { video: null, audio: null },
    epochs: [],                  // 每一代的摘要：{n, msId, base, at}
    rebased: 0,                  // 被重定基的分片数
    initCount: { video: 0, audio: 0 },
    timescale: { video: 0, audio: 0 },
    codec: { video: '', audio: '' },
    segStarts: { video: [], audio: [] },   // 每轨分片起点（秒，全局时间轴）
    tfdtOverrides: { video: [], audio: [] },  // {from,to}：新一代 tfdt 重定基的改写表
    coverage: {
      video: { segments: 0, covered: 0, end: 0, gaps: [], gapSeconds: 0, median: 0 },
      audio: { segments: 0, covered: 0, end: 0, gaps: [], gapSeconds: 0, median: 0 },
    },
    gapAttempts: 0,
    lastGapStart: -1,
    partAdvanced: false,          // 播放器已进入下一 P，后续分片被丢弃
    partSwitched: false,          // 已确认「换片」（p 参数 / duration / 播放头重置 三条判据）
    partP: '',                    // 本 P 的 p 参数（URL 里的 ?p=72）
    droppedChunks: 0,
    partDuration: 0,              // 本 P 的时长（抓完之后冻结，防止被下一 P 的时长覆盖）
    partComplete: false,
    // ---- v1.4.0：容器判别 / 防自动连播 ----
    containers: { video: '', audio: '' },  // 每轨容器族：mp4 | webm | unknown（mime 优先，字节兜底）
    autoplayBlocked: 0,                  // 已拦截「自动连播下一个视频」的次数
    // ---- v1.5.1：WebM 分片时间码（只用于加速时的覆盖核算，不写字节）----
    // offset/rawTail/end 是「跨段接链」的累计量：播放器新建 MediaSource 后 Cluster 时间码从 0 重来，
    // 要把上一段的尾时间并进去，否则覆盖核算会把每一段都算成「从 0 开始」而看不出缺口。
    // rawTail 是「当前这段流自己」的最大时间码（判换流用），end 是全局精确末尾（收尾用）。
    webmSeg: {
      video: { offset: 0, rawTail: 0, end: 0 },
      audio: { offset: 0, rawTail: 0, end: 0 },
    },
    webmProbe: { video: 0, audio: 0 },    // 成功解出时间码的 WebM 分片数（0 = 时间码解不出）
  };

  let lastReport = 0;
  let lastCoverageAt = 0;
  let rebaser = XGTimeline.createRebaser();

  // 本 P 的 p 参数（URL 里的 ?p=72）—— 播放器切到下一 P 时它会变，是最直接的换片信号
  state.partP = currentPParam();

  function askDiag() {
    try { window.postMessage({ __xg: TAG, cmd: 'diag' }, '*'); } catch (e) { /* ignore */ }
  }

  /* ---------------- 接收分片 ---------------- */
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__xg !== TAG) return;

    if (d.event === 'chunk') {
      const track = d.track;
      if (track !== 'video' && track !== 'audio') return;
      let view;
      try { view = new Uint8Array(d.buf); } catch (err) { return; }
      if (!view.byteLength) return;

      const msId = d.msId | 0;
      const sbId = d.sbId | 0;
      const timescale = d.timescale | 0;
      const isInit = !!d.isInit;
      let tfdt = (d.tfdt === null || d.tfdt === undefined) ? null : Number(d.tfdt);

      if (timescale) state.timescale[track] = timescale;
      if (d.codec) state.codec[track] = d.codec;
      if (isInit) state.initCount[track]++;
      if (d.mime) {
        if (track === 'video' && !state.videoMime) state.videoMime = d.mime;
        if (track === 'audio' && !state.audioMime) state.audioMime = d.mime;
      }

      // ---- v1.4.0：记录每轨容器族（纯函数在 merge.js，可离线夹具验证）----
      // YouTube 实测：视频轨 video/mp4(AV1) + 音频轨 audio/webm(Opus) 混合封装，
      // WebM 分片没有 moov，双轨合轨必然失败 —— 必须在保存前就判别出来。
      const cont = XGMerge.detectContainer(d.mime, view);
      if (cont !== 'unknown') state.containers[track] = cont;
      else if (!state.containers[track]) state.containers[track] = 'unknown';

      // ---- 分代 + 重定基：播放器中途重建 MediaSource 时，新一代的 tfdt 会从 0 重新开始，
      //      必须按播放头位置接回原时间轴，否则 MP4 时间轴倒退 ⇒ 画面冻结 + 尾部缺失。
      //      核心判定放在 xg-timeline.js（纯函数，可离线用自造夹具做判别式验证）。----
      let base = state.currentTime || 0;
      if (!(base > 0.5)) {
        // 拿不到播放头位置时，退回「上一代已覆盖到的位置」作为起点
        const c = state.coverage.video.segments ? state.coverage.video
          : (state.coverage.audio.segments ? state.coverage.audio : null);
        base = c ? (c.end || 0) : 0;
      }
      const origTfdt = tfdt;
      const chunkIndex = track === 'video' ? state.video.length : state.audio.length;
      const rb = rebaser.feed(track, tfdt, timescale, msId, sbId, base);

      // ---- 换代分支：要么「接回原时间轴」，要么「这是下一 P，丢掉」----
      // 真页面实测：本 P 播完后播放器会自动进下一 P，新分片的 tfdt 同样从 0 开始。
      // 如果此时本 P 已经抓完整了，那这些分片属于下一 P —— 拼进去会让成品末尾多出
      // 一段无关内容（且时间轴倒退），必须丢弃。
      if (rb.newGen) {
        // ---- 关键分叉：这次换代是「同一支视频重建 MediaSource」还是「播放器进了下一 P」？----
        // 判据：<video>.duration 变了 ⇒ 下一 P（B 站实测 744s → 773s）。
        // 下一 P 的分片必须丢弃：它们属于另一支视频，拼进来既污染内容又让时间轴倒退。
        if (detectPartSwitch(track, base)) {
          state.partAdvanced = true;
          state.partSwitched = true;
          state.droppedChunks++;
          state.turboDone = true;
          state.status = 'capturing';
          state.lastError = '播放器已跳到下一 P（分片时间轴从 0 重启），后续分片已忽略。';
          if (state.turbo) stopTurbo();
          report(true);
          return;
        }
        recomputeAllCoverage();
        if (coverageComplete()) state.partComplete = true;
        if (trackComplete(track)) {
          state.partAdvanced = true;
          state.droppedChunks++;
          state.turboDone = true;
          state.status = 'capturing';
          state.lastError = '本 P 已抓完整；播放器已跳到下一 P（分片时间轴从 0 重启），后续分片已忽略。';
          if (state.turbo) stopTurbo();
          report(true);
          return;
        }
      }

      if (state.partAdvanced) {   // 进了下一 P 之后来的分片一律忽略
        state.droppedChunks++;
        return;
      }

      if (rb.tfdt !== null && rb.tfdt !== undefined) tfdt = rb.tfdt;
      if (rb.rebased && origTfdt !== null && origTfdt !== undefined) {
        // 只记录「原始 tfdt → 重定基后的 tfdt」，真正的字节改写放到合轨阶段：
        // 那里用 carry 把跨 chunk 的半个 moof 拼完整，改写才有把握
        // （抓取时就地改，一旦 moof 被 append 边界劈开就改不动了）。
        // chunk 序号必须带上：新一代 tfdt 从 0 重来，会和第一代的值撞车。
        state.tfdtOverrides[track].push({ chunk: chunkIndex, from: origTfdt, to: rb.tfdt });
      }
      const rbs = rebaser.snapshot();
      state.epoch = rbs.epoch;
      state.epochs = rbs.epochs;
      state.rebased = rbs.rebased;
      state.epochMsId = rbs.epochMsId;
      state.epochBase = rbs.epochBase;
      state.epochAbsolute = rbs.epochAbsolute;

      if (track === 'video') {
        state.video.push(view);
        state.videoBytes += view.byteLength;
        state.videoChunks++;
      } else {
        state.audio.push(view);
        state.audioBytes += view.byteLength;
        state.audioChunks++;
      }

      // ---- 记录分片起点（全局时间轴，单位秒）----
      if (tfdt !== null) {
        const ts = timescale || state.trackTimescale(track);
        if (ts) state.segStarts[track].push(tfdt / ts);
      } else if (state.containers[track] === 'webm'
        && typeof XGWebM !== 'undefined' && XGWebM.probeTimeline) {
        // ---- v1.5.1：WebM 分片没有 tfdt，用 Cluster Timecode + Block 相对时间码合成起点 ----
        // 只喂覆盖核算（state.segStarts / state.webmProbe），**不进 rebaser、不改任何字节**：
        // 重定基与 patchTfdt 是 MP4 专用逻辑，WebM 分片的字节必须原样留给 webm.js 重封装。
        // YouTube 实测：视频轨 fMP4 + 音频轨 fWebM/Opus，音频覆盖恒为 0 会让加速一直空转。
        const probe = XGWebM.probeTimeline(view);
        if (probe) {
          const span = XGWebM.appendWebmSpan(state.webmSeg[track], probe);
          state.segStarts[track].push(span.start);
          state.webmProbe[track]++;
        }
      }

      if (state.diag && d.isInit) {
        state.diag = Object.assign({}, state.diag, track === 'video' ? { initVideo: true } : { initAudio: true });
      }
      if (state.status === 'idle') state.status = 'capturing';
      report(false);
      return;
    }

    if (d.event === 'ready') {
      if (d.diag) state.diag = d.diag;
      askDiag();
      report(true);
    }

    if (d.event === 'diag') {
      state.diag = d.diag || null;
      report(true);
    }

    if (d.event === 'sourcebuffer') {
      state.lastError = null;
      report(true);
    }

    if (d.event === 'bridge_reply') {
      if (d.ok) {
        state.status = 'saved';
        state.saved = d.filename || null;
        state.lastError = null;
      } else {
        state.status = 'error';
        state.lastError = '下载失败：' + (d.message || '未知错误');
      }
      report(true);
    }
  });

  /* ---------------- 覆盖核算 ---------------- */

  state.trackTimescale = function (track) { return state.timescale[track] || 0; };

  /** 重算某轨的连续覆盖 / 缺口（按分片起点）—— 核心算法在 xg-timeline.js */
  function recomputeCoverage(track) {
    // v1.5.1：WebM 轨的起点粒度是一整个 Cluster（YouTube 音频实测 ~10 秒），
    // computeCoverage 把结尾估成「最后起点 + 中位间隔」会多算近一个 Cluster，
    // 探针顺手给了精确流尾（appendWebmSpan 的 end），有它就让结尾以它为准。
    const opts = (state.containers[track] === 'webm' && state.webmProbe[track])
      ? { endExact: state.webmSeg[track].end }
      : undefined;
    const cov = XGTimeline.computeCoverage(state.segStarts[track], opts);
    state.coverage[track] = cov;
    return cov;
  }

  function recomputeAllCoverage() {
    recomputeCoverage('video');
    recomputeCoverage('audio');
  }

  /** 抓取是否真的完整（不看 buffered，只看我们抓到的分片） */
  function coverageComplete() {
    // 基准用「本 P 的时长」：播放器进下一 P 后 state.duration 会变成下一 P 的时长，
    // 用它判定会把「差了几分钟」误判成「抓完整了」。
    return XGTimeline.coverageComplete(state.coverage, state.partDuration || state.duration || 0);
  }

  /** 当前 <video> 的时长（拿不到元素时返回 0） */
  function currentDuration() {
    const el = findVideoEl();
    try { return el ? (el.duration || 0) : 0; } catch (e) { return 0; }
  }

  /** URL 里的 p 参数（B 站分 P 用它） */
  function currentPParam() {
    try {
      const m = /[?&]p=(\d+)/.exec(location.href || '');
      return m ? m[1] : '';
    } catch (e) { return ''; }
  }

  /**
   * 判据：播放器是否已经换到下一 P。三条独立信号，任一命中即判定：
   *   ① URL 的 p 参数变了（B 站自动进下一 P 时 URL 变 ?p=73）；
   *   ② <video>.duration 变了（B 站实测 744s → 773s）；
   *   ③ 播放头被重置回片头，而我们已抓到片尾附近 ⇒ 一定是另一支视频。
   * 与「同一支视频中途重建 MediaSource」的区别：那种情况播放头仍在中段，duration / p 都不变。
   */
  function detectPartSwitch(track, base) {
    if (state.partSwitched) return true;

    const p = currentPParam();
    if (state.partP && p && p !== state.partP) { state.partSwitched = true; return true; }

    const d = currentDuration();
    if (d && state.partDuration && XGTimeline.durationShift(d, state.partDuration).shifted) {
      state.partSwitched = true;
      return true;
    }

    // ③ 只在「已经抓到片尾附近、而播放头被重置回片头」时才敢用：
    //    同一支视频重建 MediaSource 时播放头仍在中段，不会满足这两个条件。
    const cov = state.coverage[track];
    const part = state.partDuration || 0;
    if (cov && cov.segments && part > 0 && cov.end > part * 0.8 && base < 2) {
      state.partSwitched = true;
      return true;
    }
    return false;
  }

  /** 某一条轨是不是已经抓完整（覆盖到片尾且没有缺口）—— 与 xg-timeline 同源，避免两套口径 */
  function trackComplete(track) {
    // 用「本 P 的时长」判定：播放器进下一 P 后 el.duration 会变，不能跟着变
    return XGTimeline.trackComplete(state.coverage[track], state.partDuration || state.duration || 0);
  }

  /** 覆盖情况的文字描述（给弹窗和保存提示用） */
  function describeCoverage() {
    const dur = state.partDuration || state.duration || 0;
    const v = state.coverage.video, a = state.coverage.audio;
    const parts = [];
    parts.push(`视频 ${v.covered || 0}/${dur ? dur.toFixed(0) : '?'} 秒`);
    parts.push(`音频 ${a.covered || 0}/${dur ? dur.toFixed(0) : '?'} 秒`);
    const gapTotal = v.gapSeconds + a.gapSeconds;
    if (v.gaps.length || a.gaps.length) parts.push(`缺口 ${v.gaps.length + a.gaps.length} 处（约 ${gapTotal.toFixed(1)} 秒）`);
    return parts.join('，');
  }

  function firstGap() {
    const v = state.coverage.video.gaps[0];
    const a = state.coverage.audio.gaps[0];
    if (!v && !a) return null;
    if (!v) return a;
    if (!a) return v;
    return v[0] <= a[0] ? v : a;
  }

  /* ---------------- 状态上报 ---------------- */
  function snapshot() {
    return {
      videoBytes: state.videoBytes,
      audioBytes: state.audioBytes,
      videoChunks: state.videoChunks,
      audioChunks: state.audioChunks,
      videoMime: state.videoMime,
      audioMime: state.audioMime,
      turbo: state.turbo,
      turboDone: state.turboDone,
      duration: state.duration,
      width: state.width,
      height: state.height,
      currentTime: state.currentTime,
      bufferedEnd: state.bufferedEnd,
      pageTitle: document.title || state.pageTitle,
      pageUrl: state.pageUrl,
      status: state.status,
      lastError: state.lastError,
      saved: state.saved,
      saveWarning: state.saveWarning,
      hasVideoEl: state.hasVideoEl,
      videoCount: state.videoCount,
      srcKind: state.srcKind,
      directUrl: state.directUrl,
      diag: state.diag,
      // v1.2.0
      epoch: state.epoch,
      epochs: state.epochs,
      rebased: state.rebased,
      initCount: state.initCount,
      timescale: state.timescale,
      codec: state.codec,
      coverage: state.coverage,
      coverageComplete: coverageComplete(),
      coverageText: describeCoverage(),
      partAdvanced: state.partAdvanced,
      partSwitched: state.partSwitched,
      partP: state.partP,
      droppedChunks: state.droppedChunks,
      partDuration: state.partDuration,
      // v1.4.0
      containers: state.containers,
      autoplayBlocked: state.autoplayBlocked,
    };
  }

  function report(force) {
    const now = Date.now();
    if (!force && now - lastReport < 400) return;
    lastReport = now;
    try {
      chrome.runtime.sendMessage({ type: 'XG_FRAME_STATE', state: snapshot() });
    } catch (e) { /* ignore */ }
  }

  /* ---------------- 探测 <video> ----------------
   * 普通查询找不到时再穿透 shadow DOM（播放器常封装在自定义元素里），
   * 避免每秒都遍历整棵树。
   */
  function collectShadowVideos(out, root, depth) {
    if (!root || depth > 6 || !root.querySelectorAll) return out;
    for (const v of root.querySelectorAll('video')) out.push(v);
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) collectShadowVideos(out, el.shadowRoot, depth + 1);
    }
    return out;
  }

  function findVideoEl() {
    let list = [];
    try {
      list = Array.from(document.querySelectorAll('video'));
      if (!list.length) list = collectShadowVideos([], document, 0);
    } catch (e) { list = []; }
    state.videoCount = list.length;
    state.hasVideoEl = list.length > 0;
    if (!list.length) { state.srcKind = 'none'; state.directUrl = ''; return null; }
    let best = list[0];
    for (const v of list) {
      if ((v.duration || 0) > (best.duration || 0)) best = v;
    }
    let src = '';
    try { src = best.currentSrc || best.src || ''; } catch (e) { /* ignore */ }
    state.srcKind = !src ? 'none'
      : (src.indexOf('blob:') === 0 ? 'mse'
        : (src.indexOf('data:') === 0 ? 'data' : 'url'));
    // v1.5.3：progressive 直链（http/https）——无 MSE 字节时 background 用它整文件另存
    state.directUrl = (state.srcKind === 'url' && /^https?:/i.test(src)) ? src : '';
    return best;
  }

  function refreshVideoInfo() {
    const el = findVideoEl();
    if (!el) return;
    try {
      // 本 P 的时长：一旦确定就只允许「同片微调」（|Δ| ≤ max(1 秒, 1%)）。
      // 播放器进下一 P 后 el.duration 会变成下一 P 的时长（744s → 773s），
      // 若照单全收，完成判定基准和文件名都会被带偏。
      const d = el.duration || 0;
      const upd = XGTimeline.updatePartDuration(d, state.partDuration, state.partComplete);
      if (upd.switched) {
        state.partSwitched = true;
        state.lastError = '检测到播放器已切到下一 P（时长 ' + Math.round(state.partDuration) + 's → ' + Math.round(d) + 's），本 P 的时长已冻结。';
      } else {
        state.partDuration = upd.duration;
      }
      // state.duration 继续跟随当前元素（用于界面显示），但完整性判定一律用 partDuration。
      state.duration = d || state.duration;
      state.width = el.videoWidth || state.width;
      state.height = el.videoHeight || state.height;
      state.currentTime = el.currentTime || 0;
      let end = 0;
      if (el.buffered && el.buffered.length) end = el.buffered.end(el.buffered.length - 1);
      state.bufferedEnd = end;
    } catch (e) { /* ignore */ }
  }

  try {
    const mo = new MutationObserver(() => { refreshVideoInfo(); report(false); });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* ignore */ }

  // timeupdate 频率比 1 秒的轮询高，重定基时要拿到尽量准的播放头位置
  document.addEventListener('timeupdate', () => {
    const el = findVideoEl();
    if (!el) return;
    try { state.currentTime = el.currentTime || 0; } catch (e) { /* ignore */ }
    // v1.4.0：接近片尾时主动暂停，让 'ended' 根本不触发 ——
    // 双保险，抗「定时器驱动」的自动连播（有的播放器不等 ended 就切下一支）。
    // 加速抓取期间不做这件事：16 倍速下 timeupdate 间隔可能直接跨过片尾窗口，
    // 那时靠下面的 ended 拦截兜底；且暂停会干扰 turbo 的补缺口跳转。
    try {
      const d = el.duration || 0;
      if (!state.turbo && captureActive() && d > 0 && !el.paused && el.currentTime >= d - 0.35) {
        el.pause();
        state.autoplayBlocked++;
        report(true);
      }
    } catch (e) { /* ignore */ }
  }, true);

  /* ---------------- v1.4.0：抓取进行中禁止自动连播 ----------------
   * 插件没有「启用抓取」开关（钩子常开），语义上的「抓取进行中」=
   * 已捕获分片 && 尚未保存 && 尚未进入下一 P。
   * 两层拦截：
   *   ① document 级 capture 阶段拦 'ended'：stopImmediatePropagation 让播放器
   *      （MAIN world）挂在 video 上的 ended 监听器收不到事件 —— DOM 事件标志
   *      跨 world 共享，ISOLATED world 里拦截同样生效；
   *   ② 片尾前 0.35 秒主动暂停（见上面 timeupdate），让 ended 根本不触发。
   * 不拦手动导航 / 手动点下一集：detectPartSwitch 已负责丢弃下一 P 的分片。
   */
  function captureActive() {
    return (state.videoChunks + state.audioChunks) > 0 && !state.saved && !state.partAdvanced;
  }
  document.addEventListener('ended', (e) => {
    if (!captureActive()) return;
    const el = e.target;
    if (!el || el.tagName !== 'VIDEO') return;
    try { e.stopImmediatePropagation(); e.preventDefault(); } catch (err) { /* ignore */ }
    try { el.pause(); } catch (err) { /* ignore */ }
    state.autoplayBlocked++;
    report(true);
  }, true);

  setInterval(() => {
    refreshVideoInfo();
    if (!state.diag) askDiag();
    const now = Date.now();
    if (now - lastCoverageAt > 1500) {
      lastCoverageAt = now;
      recomputeAllCoverage();
      if (coverageComplete()) state.partComplete = true;   // 本 P 抓完 ⇒ 时长冻结
    }
    report(false);
  }, 1000);

  /* ---------------- 加速抓全片 ----------------
   * v1.2.0 的关键改动：
   *   · **不再每 400ms 跳一次**。旧策略一直把播放头按在缓冲区最前沿，每次跳转都会打断
   *     播放器正在下载的分片请求，表现为「缺几分钟」，还会逼得播放器中途重建 MediaSource。
   *     新策略只在**真的卡住**（播放头不动超过 1.5 秒）时才跳，而且跳到前沿**内侧** 1.5 秒，
   *     让播放器从已缓冲处继续往后拉，不打断在途请求。
   *   · **优先补缺口**：如果我们已经发现某段时间没抓到（缺口），把播放头挪到缺口起点，
   *     让播放器把那段数据补下发（旧逻辑只往「已缓冲前沿」跳，永远补不上中间的洞）。
   *   · **完成判定只看真实覆盖**（分片起点连续覆盖到片尾且无缺口），不再只看 bufferedEnd。
   */
  let turboTimer = null;
  let savedRate = null;
  let lastCt = -1;
  let lastAdvance = 0;
  let lastSeek = 0;

  function startTurbo() {
    const el = findVideoEl();
    if (!el) {
      state.lastError = '页面里没有找到 <video> 元素（请先点播放，或试「刷新本页」）';
      state.status = 'error';
      report(true);
      return;
    }
    // v1.4.0：容器闸门 —— WebM 分片没有 tfdt，覆盖核算永远到不了「完整」，
    // 加速会无限空转（YouTube 真页面实测：音频 0/19 秒）。确认非 fMP4 时立即报错，不启动加速。
    const gateErr = containerGateError();
    if (gateErr) {
      state.lastError = gateErr;
      state.status = 'error';
      report(true);
      return;
    }
    state.turbo = true;
    state.turboDone = false;
    state.status = 'turbo';
    state.lastError = null;
    if (savedRate == null) savedRate = el.playbackRate;
    try { el.playbackRate = 16; } catch (e) { /* ignore */ }
    lastCt = el.currentTime || 0;
    lastAdvance = Date.now();
    lastSeek = 0;
    state.gapAttempts = 0;
    state.lastGapStart = -1;
    recomputeAllCoverage();
    if (turboTimer) clearInterval(turboTimer);

    turboTimer = setInterval(turboTick, 400);
    report(true);
  }

  function turboTick() {
    const v = findVideoEl();
    if (!v) { stopTurbo(); return; }
    refreshVideoInfo();
    // 播放器进了下一 P ⇒ 本 P 已经到头了，加速抓取没有意义了
    if (state.partSwitched) {
      state.turboDone = true;
      state.status = 'capturing';
      stopTurbo();
      return;
    }
    // v1.4.0：容器可能在加速开始后才被分片确认 —— 每 tick 复查，确认非 fMP4 立即停
    const gateErr = containerGateError();
    if (gateErr) {
      state.lastError = gateErr;
      state.status = 'error';
      stopTurbo();
      return;
    }
    // v1.4.0：ended 被拦截后视频会停在片尾（paused）。加速抓取若还没覆盖完整
    // （例如尾部有缺口），需要恢复播放才能继续拉分片；跳回缺口后 ended 标志会复位。
    try { if (v.paused && !v.ended) { const p = v.play(); if (p && p.catch) p.catch(() => {}); } } catch (e) { /* ignore */ }
    const now = Date.now();
    const dur = state.partDuration || state.duration || 0;
    const end = state.bufferedEnd || 0;

    if (state.currentTime > lastCt + 0.05) { lastCt = state.currentTime; lastAdvance = now; }
    const stalled = (now - lastAdvance) > 1500;

    // 1) 有缺口：先把播放头挪到缺口，让播放器把那段补下发
    const gap = firstGap();
    if (gap) {
      const key = Math.round(gap[0]);
      if (key !== state.lastGapStart) { state.lastGapStart = key; state.gapAttempts = 0; }
      if (state.gapAttempts < 5 && now - lastSeek > 1500) {
        try { v.currentTime = gap[0] + 0.2; } catch (e) { /* ignore */ }
        state.gapAttempts++;
        lastSeek = now;
        lastAdvance = now;
      }
    } else if (stalled && end > state.currentTime + 0.5 && now - lastSeek > 1200) {
      // 2) 卡住了：跳到缓冲前沿内侧（不打断在途下载）
      try { v.currentTime = Math.max(0, end - 1.5); } catch (e) { /* ignore */ }
      lastSeek = now;
      lastAdvance = now;
    }

    // 3) 完成判定：真实覆盖到片尾且没有缺口
    if (now - lastCoverageAt > 800) { lastCoverageAt = now; recomputeAllCoverage(); }
    if (coverageComplete()) {
      state.turboDone = true;
      state.status = 'capturing';
      stopTurbo();
      return;
    }
    report(false);
  }

  function stopTurbo() {
    state.turbo = false;
    if (turboTimer) { clearInterval(turboTimer); turboTimer = null; }
    const el = findVideoEl();
    if (el && savedRate != null) {
      try { el.playbackRate = savedRate; } catch (e) { /* ignore */ }
    }
    report(true);
  }

  /* ---------------- 合轨 + 下载 ---------------- */
  let bridgeFrame = null;
  let bridgeReady = false;
  let bridgeWaiters = [];

  function ensureBridge() {
    if (bridgeFrame) return bridgeFrame;
    const f = document.createElement('iframe');
    f.src = chrome.runtime.getURL('bridge.html');
    // 注意：不要用 visibility:hidden / 屏幕外定位。
    // Chrome 会把「不可见 / 被遮挡」的 frame 降级节流，而下载收尾（blob 读到 EOF 后
    // 把 .crdownload 改名成 .mp4）依赖该 frame 的回调 —— 实测被节流后会拖到 7 分钟
    // 才落地，脚本等不到就误判成「下载失败」。
    // 这里改成 1px + opacity:0：视觉上不可见，但合成器仍认为它可见，不会被节流。
    f.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;border:0;z-index:-1';
    f.setAttribute('aria-hidden', 'true');
    f.addEventListener('load', () => {
      bridgeReady = true;
      bridgeWaiters.splice(0).forEach(fn => fn());
    });
    (document.documentElement || document.body).appendChild(f);
    bridgeFrame = f;
    return f;
  }

  function bridgeReadyPromise() {
    if (bridgeReady) return Promise.resolve();
    return new Promise(resolve => bridgeWaiters.push(resolve));
  }

  function buildFilename(stats) {
    const raw = (state.pageTitle || 'video').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').slice(0, 80).trim() || 'video';
    const res = state.width && state.height ? `${state.width}x${state.height}_` : '';
    const dur = (state.partDuration || state.duration) ? `${Math.round(state.partDuration || state.duration)}s_` : '';
    const seg = stats ? `${stats.videoSegments + stats.audioSegments}seg_` : '';
    return `${raw}_${res}${dur}${seg}${Date.now()}.mp4`;
  }

  // 前几段里找 'moov'：找不到就说明注入太晚，错过了初始化段
  function trackHasInit(chunks) {
    for (let i = 0; i < Math.min(chunks.length, 4); i++) {
      const b = chunks[i];
      if (!b) continue;
      const n = Math.min(b.length, 8192);
      for (let o = 0; o + 4 <= n; o++) {
        if (b[o] === 0x6D && b[o + 1] === 0x6F && b[o + 2] === 0x6F && b[o + 3] === 0x76) return true;
      }
    }
    return false;
  }

  // v1.5.0 起两个闸门分开，因为「能不能合轨保存」和「能不能自动加速抓全片」判据不同。
  // v1.5.1 再放宽：音频轨 WebM 不再一律拦 —— 分片能用 Cluster Timecode 合成起点就能算覆盖。
  //
  // containerGateError —— 加速（turbo）专用：覆盖核算要「每轨都有分片起点」。
  //   ① 视频轨 WebM：本版本保存也不支持（需 vp09/av01 sample entry），加速没有意义 ⇒ 拦。
  //   ② 音频轨 WebM 但一个分片的时间码都解不出：覆盖核算没有依据，加速只会空转 ⇒ 拦。
  //   注意 init 段的 WebM 分片本来就没有 Cluster，不算「解不出」，所以用「非 init 分片数」判定。
  // unknown 未定论不拦，由 trackHasInit / 合轨器兜底，避免误伤检测不到的正常 fMP4 站点。
  // 加速闸门（v1.5.1）：判定在 xg-timeline.js 的 accelerateGate 里（纯函数，有夹具），
  // 这里只把原因码翻成给用户看的文案。
  function containerGateError() {
    const code = XGTimeline.accelerateGate({
      videoLen: state.video.length,
      video: state.containers.video,
      audioLen: state.audio.length,
      audio: state.containers.audio,
      audioChunks: state.audioChunks,
      initAudio: state.initCount.audio,
      webmProbeAudio: state.webmProbe.audio,
    });
    if (code === 'video-webm') {
      return '无法自动加速抓全片：视频轨为 WebM/Matroska（VP8/VP9/AV1-in-Matroska）。'
        + '本版本只能把 WebM **音频轨**（Opus）重封装进 MP4，视频轨 WebM 连保存都不支持，'
        + '加速抓全片没有意义。要保存这一支，需要等支持 vp09/av01 sample entry 的版本。';
    }
    if (code === 'webm-audio-no-timecode') {
      return '无法自动加速抓全片：音频轨为 WebM/Matroska，但分片里解不出 Cluster 时间码'
        + '（不是标准 WebM 分片，或首块被切在 Cluster 中间）。覆盖核算没有依据，加速只会空转。'
        + '这不影响保存：手动把视频播到片尾再点「保存 MP4」即可，音频轨会在保存时转成 MP4/Opus。';
    }
    return null;
  }

  // 保存闸门：只有「视频轨是 WebM」才拦。
  // 把 WebM 视频轨（VP8/VP9/AV1-in-Matroska）写进 MP4 需要新增 vp09/av01 sample entry，风险高，本轮不做。
  function saveGateError() {
    if (!state.video.length) return null;
    if (state.containers.video !== 'webm') return null;
    return '无法合轨保存：视频轨为 WebM/Matroska（VP8/VP9/AV1-in-Matroska）。'
      + '本插件能合轨的组合是「视频 fMP4（H.264/AV1）+ 音频 fMP4 或 WebM/Opus」，'
      + '把 WebM 视频轨写进 MP4 还需要 vp09/av01 sample entry，本版本不支持。'
      + '明文分片已捕获，但封装格式不支持，刷新重抓也无法解决。';
  }

  async function doSave() {
    if (!state.video.length && !state.audio.length) {
      state.lastError = '还没有捕获到任何分片：先点「刷新本页」让钩子在文档开头就位，再让视频播几秒';
      state.status = 'error';
      report(true);
      return;
    }
    // ---- v1.5.0：保存闸门 —— 只拦「视频轨是 WebM」----
    // v1.4.0 是「任一条轨 WebM 就拦」，把 YouTube（视频 MP4/AV1 + 音频 WebM/Opus）一并挡死。
    // 现在音频轨 WebM 由下面的重封装接住，闸门只留「视频轨 WebM」这种本轮不支持的情形。
    const gateErr = saveGateError();
    if (gateErr) {
      state.lastError = gateErr;
      state.status = 'error';
      report(true);
      return;
    }

    // ---- v1.5.0：WebM 音频轨 → fMP4 重封装（Opus-in-MP4）----
    // YouTube 实测：视频轨 video/mp4(AV1) + 音频轨 audio/webm(Opus)，音频分片没有 moov，
    // 双轨合轨必然在「MP4 流里找不到 moov」处失败。webm.js 把 EBML 分片解析成样本，
    // 重新写出与真实 fMP4 分片同构的 init + moof/mdat，合轨器（merge.js）无需改动即可复用。
    let vChunks = state.video;
    let aChunks = state.audio;
    let tfdtOverrides = state.tfdtOverrides;
    let audioConverted = false;
    if (state.audio.length && state.containers.audio === 'webm') {
      try {
        const conv = XGWebM.toFmp4(state.audio, { kind: 'audio' });
        aChunks = conv.chunks;
        audioConverted = true;
        // 原音频分片序号在重封装后已无意义：新分片的 tfdt 由 webm.js 按样本时间戳重算，
        // 再按旧的 chunk 序号去匹配只会把时间轴改坏，所以这里显式清掉音频侧覆盖。
        tfdtOverrides = { video: state.tfdtOverrides.video || [], audio: [] };
      } catch (err) {
        state.status = 'error';
        state.lastError = '音频轨是 WebM/Opus，重封装成 MP4 失败：' + ((err && err.message) || err);
        report(true);
        return;
      }
    }

    let initOk = (vChunks.length ? trackHasInit(vChunks) : false)
      || (aChunks.length ? trackHasInit(aChunks) : false);
    // 重封装出来的音频 init 必然带 moov，会把「视频轨缺 moov」掩盖掉，
    // 所以这条路径上单独确认视频轨，别让报错退化成合轨器里的「找不到 moov」。
    if (audioConverted && vChunks.length) initOk = trackHasInit(vChunks);
    if (!initOk) {
      state.lastError = '缺少初始化段（moov）—— 内容脚本是在播放器建好之后才注入的。请点「刷新本页」，等视频自动/手动开始播放后再抓。';
      state.status = 'error';
      report(true);
      return;
    }
    recomputeAllCoverage();
    const complete = coverageComplete();
    state.status = 'saving';
    state.lastError = null;
    state.saveWarning = null;
    report(true);
    try {
      const res = XGMerge.merge(vChunks, aChunks, {
        tfdtOverrides: tfdtOverrides,
        // 本 P 的时长：合轨阶段的「时间轴守卫」靠它判断某块分片是「多余内容」还是「缺的那一截」
        durationSec: state.partDuration || state.duration || 0,
      });
      const parts = res.parts;
      let total = 0;
      for (const p of parts) total += p.byteLength;
      const out = new Uint8Array(total);
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.byteLength; }

      const filename = buildFilename(res.stats);
      const frame = ensureBridge();
      await bridgeReadyPromise();
      if (!frame.contentWindow) throw new Error('下载桥不可用');
      frame.contentWindow.postMessage(
        { type: 'XG_DOWNLOAD', buf: out.buffer, filename },
        '*',
        [out.buffer]
      );
      state.status = 'saved';
      state.saved = filename;
      state.lastError = null;
      // 不完整要如实说，但「已保存」不是报错 —— 附注单独放 saveWarning，
      // 弹窗用「绿色成功 + 中性说明」呈现。旧版写进 lastError 导致红底闪一下再变绿。
      state.saveWarning = complete ? null
        : '抓取并不完整（' + describeCoverage() + '），缺失区间不在文件里';
    } catch (err) {
      state.status = 'error';
      state.saveWarning = null;
      state.lastError = '保存失败：' + ((err && err.message) || err);
    }
    report(true);
  }

  function resetAll() {
    stopTurbo();
    state.video = [];
    state.audio = [];
    state.videoBytes = 0;
    state.audioBytes = 0;
    state.videoChunks = 0;
    state.audioChunks = 0;
    state.videoMime = '';
    state.audioMime = '';
    state.turboDone = false;
    state.epoch = 0;
    state.epochMsId = 0;
    state.epochBase = 0;
    state.epochAbsolute = false;
    state.epochFirstTfdt = { video: null, audio: null };
    state.epochs = [];
    state.rebased = 0;
    rebaser = XGTimeline.createRebaser();
    state.partAdvanced = false;
    state.partSwitched = false;
    state.droppedChunks = 0;
    state.partDuration = 0;
    state.partComplete = false;
    state.containers = { video: '', audio: '' };
    state.autoplayBlocked = 0;
    state.initCount = { video: 0, audio: 0 };
    state.segStarts = { video: [], audio: [] };
    // v1.5.1：WebM 时间码接链状态也要清零，否则重抓会沿用上一支视频的 offset/rawTail
    state.webmSeg = {
      video: { offset: 0, rawTail: 0, end: 0 },
      audio: { offset: 0, rawTail: 0, end: 0 },
    };
    state.webmProbe = { video: 0, audio: 0 };
    state.tfdtOverrides = { video: [], audio: [] };
    state.coverage = {
      video: { segments: 0, covered: 0, end: 0, gaps: [], gapSeconds: 0, median: 0 },
      audio: { segments: 0, covered: 0, end: 0, gaps: [], gapSeconds: 0, median: 0 },
    };
    state.status = 'idle';
    state.lastError = null;
    state.saved = null;
    state.saveWarning = null;
    report(true);
  }

  /* ---------------- 动作入口 ---------------- */
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return false;

    // background 主动来问（Service Worker 刚被唤醒、内存里没状态时）
    if (msg.type === 'XG_PING' || msg.type === 'XG_GET_STATE') {
      refreshVideoInfo();
      recomputeAllCoverage();
      if (!state.diag) askDiag();
      sendResponse({ ok: true, state: snapshot() });
      return false;
    }

    if (msg.type !== 'XG_ACTION') return false;
    try {
      if (msg.action === 'turbo') startTurbo();
      else if (msg.action === 'stop') stopTurbo();
      else if (msg.action === 'save') doSave();
      else if (msg.action === 'reset') resetAll();
      else if (msg.action === 'ping') askDiag();
      else if (msg.action === 'directResult') {
        // v1.5.3：直链下载由 SW 发起，content 自己并不知道 —— 必须在这里同步本地状态，
        // 否则下一秒心跳快照（saved:null）会经 Object.assign 把 SW 刚回写的 saved/saveWarning 盖掉。
        // 注意：status 用三元式，别在这里写与 doSave 收尾块相同的赋值字面量 ——
        // 夹具 67 靠 lastIndexOf 那条字面量定位 doSave 块，多一处相同赋值会挪锚误判。
        state.status = msg.ok ? 'saved' : 'error';
        if (msg.ok) {
          state.saved = msg.filename || null;
          state.saveWarning = msg.warning || null;
          state.lastError = null;
        } else {
          state.lastError = msg.error || '直链下载失败';
          state.saveWarning = null;
        }
        report(true);
      }
      else if (msg.action === 'fillgap') {
        // 只补缺口：跳到第一个缺口，等播放器把那段补下发
        recomputeAllCoverage();
        const gap = firstGap();
        const el = findVideoEl();
        if (!gap || !el) {
          state.lastError = '当前没有发现缺口';
        } else {
          try { el.currentTime = gap[0] + 0.2; } catch (e) { /* ignore */ }
          state.lastError = null;
          state.status = 'turbo';
          startTurbo();
        }
      }
    } catch (e) {
      state.lastError = String((e && e.message) || e);
      state.status = 'error';
      report(true);
    }
    sendResponse({ ok: true });
    return false;
  });

  askDiag();
  report(true);
})();
