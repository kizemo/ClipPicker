/*
 * capture-main.js —— 运行在 MAIN world（与页面同一 JS 上下文）
 *
 * 职责：钩住 MediaSource / SourceBuffer 的 appendBuffer，拿到**浏览器已经解密后的明文分片**，
 *       通过 window.postMessage 转发给 ISOLATED world 的 content.js。
 *
 * 说明：
 *   · 页面用的是火山引擎 VOD 的 DASH(fMP4) 私有加密流，裸抓 m3u8/分片必然花屏；
 *     但 MSE appendBuffer 收到的是 CDM 解密之后的明文，所以这里不做任何 DRM 逆向。
 *   · patch 的是 SourceBuffer.prototype.appendBuffer，所以无论 MediaSource 何时创建都能覆盖；
 *     但**初始化段（ftyp+moov）只在播放开始时 append 一次**，若注入太晚会错过它，
 *     此时必须刷新页面重来（diag.lateHint / diag.missedInit 就是给这个判断用的）。
 *   · postMessage 的结构化克隆是同步完成的，页面随后复用该 ArrayBuffer 也不会影响我们。
 *
 * v1.2.0 新增（B 站「画面冻结 / 缺几分钟」的根因所需）：
 *   · msId —— MediaSource 实例编号。播放器**会在播放中途重建 MediaSource**（B 站实测：
 *     endOfStream 之后又 addSourceBuffer 一对新视频/音频轨），重建后的分片属于**新的一代时间线**。
 *     content.js 靠 msId 分代，再按播放位置把新一代的时间轴接回旧一代，否则合出来的 MP4
 *     时间轴会倒退（表现为画面冻结在某一帧、音频继续）。
 *   · tfdt / timescale —— 每个分片的绝对解码时间与该轨的时间刻度，content.js 据此算覆盖与缺口。
 *   · codec —— init 段里的 sample entry（avc1 / av01 / mp4a …），用来发现「中途换编码」。
 *   · mime —— 改用 addSourceBuffer 时记下的 type。Edge 上 sb.mimeType 不可靠（常常是空串）。
 */
(() => {
  const TAG = '__XG_MSE__';

  function send(msg) {
    try {
      window.postMessage(Object.assign({ __xg: TAG }, msg), '*');
    } catch (e) { /* 忽略：极端情况下页面可能覆盖了 postMessage */ }
  }

  // 诊断信息：ISOLATED world 读不到这里的变量，只能靠 postMessage 回传
  const diag = {
    mainInstalled: true,
    installedAt: Date.now(),
    readyStateAtInstall: document.readyState,
    mediaSourceSupported: typeof window.MediaSource === 'function',
    managedMediaSource: typeof window.ManagedMediaSource === 'function',
    msPatched: false,
    sbPatched: false,
    msCreated: 0,      // 我们看到的 MediaSource 实例数（通过 addSourceBuffer 间接统计）
    sbCreated: 0,
    appends: 0,
    videoAppends: 0,
    audioAppends: 0,
    initVideo: false,  // 是否抓到过含 moov 的视频 init 段
    initAudio: false,
    initVideoCount: 0, // 视频 init 段出现次数（>1 说明中途换过清晰度/编码）
    initAudioCount: 0,
    lateHint: false,   // 注入时机可能太晚（文档已非 loading 状态）
    hadVideoAtInstall: false,
    ua: navigator.userAgent,
  };
  window.__xgDiag = diag;

  function sendDiag() { send({ event: 'diag', diag }); }

  function classify(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.indexOf('audio/') === 0) return 'audio';
    if (m.indexOf('video/') === 0) return 'video';
    return 'other';
  }

  /* ---------------- MP4 盒子解析（只取需要的几个字段） ---------------- */
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const type4 = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  /** 遍历 [start,end) 里的同级盒子，cb(type, boxStart, payloadStart, boxEnd) */
  function walk(b, start, end, cb) {
    let off = start;
    while (off + 8 <= end) {
      let size = u32(b, off);
      const type = type4(b, off + 4);
      let hdr = 8;
      if (size === 1) {
        if (off + 16 > end) break;
        const hi = u32(b, off + 8), lo = u32(b, off + 12);
        size = hi * 4294967296 + lo;
        hdr = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < hdr || off + size > end) break;
      cb(type, off, off + hdr, off + size);
      off += size;
    }
  }

  /** 在 moov 里找 mdhd 的 timescale 与 stsd 的 sample entry（编码名） */
  function parseMoov(b, s, e) {
    const res = { timescale: 0, codec: null };
    walk(b, s, e, (t, bs, ps, be) => {
      if (t !== 'trak') return;
      walk(b, ps, be, (t2, bs2, ps2, be2) => {
        if (t2 !== 'mdia') return;
        walk(b, ps2, be2, (t3, bs3, ps3, be3) => {
          if (t3 === 'mdhd') {
            const p = ps3;                 // mdhd 的 payload 起点（version/flags 在这里）
            const ver = b[p];
            const tsOff = ver === 1 ? p + 4 + 8 + 8 : p + 4 + 4 + 4;
            if (tsOff + 4 <= be3) res.timescale = u32(b, tsOff);
          } else if (t3 === 'minf') {
            walk(b, ps3, be3, (t4, bs4, ps4, be4) => {
              if (t4 !== 'stbl') return;
              walk(b, ps4, be4, (t5, bs5, ps5, be5) => {
                if (t5 !== 'stsd') return;
                // stsd: version/flags(4) + entry_count(4)，之后是 sample entry
                let o = ps5 + 8;
                while (o + 8 <= be5) {
                  const size = u32(b, o);
                  if (size < 8 || o + size > be5) break;
                  res.codec = type4(b, o + 4);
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

  /** 在 moof 里找 traf/tfdt 的 baseMediaDecodeTime */
  function parseTfdt(b, s, e) {
    let out = null;
    walk(b, s, e, (t, bs, ps, be) => {
      if (t !== 'traf' || out !== null) return;
      walk(b, ps, be, (t2, bs2, ps2, be2) => {
        if (t2 !== 'tfdt' || out !== null) return;
        const p = ps2;                  // tfdt 的 payload 起点：version/flags 在这里
        const ver = b[p];
        if (ver === 1) {
          if (p + 12 > be2) return;
          const hi = u32(b, p + 4), lo = u32(b, p + 8);
          out = hi * 4294967296 + lo;
        } else {
          if (p + 8 > be2) return;
          out = u32(b, p + 4);
        }
      });
    });
    return out;
  }

  /**
   * 解析一个 append 的 buffer：init 段 / tfdt / timescale / codec
   * 只做顶层 + 两层盒子的扫描，开销可控。
   */
  function parseChunk(bytes) {
    const out = { isInit: false, tfdt: null, timescale: 0, codec: null };
    walk(bytes, 0, bytes.length, (t, bs, ps, be) => {
      if (t === 'moov') {
        out.isInit = true;
        const m = parseMoov(bytes, ps, be);
        if (m.timescale) out.timescale = m.timescale;
        if (m.codec) out.codec = m.codec;
      } else if (t === 'moof') {
        const tf = parseTfdt(bytes, ps, be);
        if (tf !== null) out.tfdt = tf;
      }
    });
    return out;
  }

  // 前 8KB 里找 'moov'：init 段都在这之前，媒体分片只有 moof/mdat
  function looksLikeInit(bytes) {
    const n = Math.min(bytes.length, 8192);
    for (let o = 0; o + 4 <= n; o++) {
      if (bytes[o] === 0x6D && bytes[o + 1] === 0x6F && bytes[o + 2] === 0x6F && bytes[o + 3] === 0x76) return true;
    }
    return false;
  }

  // 每个 MediaSource 实例一个编号，方便判断分片属于哪个播放器
  let msSeq = 0;
  const msIds = new WeakMap();

  function patchMediaSource(Ctor) {
    if (!Ctor || !Ctor.prototype || Ctor.prototype.__xgPatched) return;
    const orig = Ctor.prototype.addSourceBuffer;
    if (typeof orig !== 'function') return;
    Ctor.prototype.addSourceBuffer = function (type) {
      const sb = orig.apply(this, arguments);
      try {
        if (!msIds.has(this)) msIds.set(this, ++msSeq);
        const msId = msIds.get(this);
        diag.msCreated = msSeq;
        diag.sbCreated++;
        const mime = String(type);
        sb.__xgTrack = classify(mime);
        sb.__xgMime = mime;          // Edge 上 sb.mimeType 不可靠，这里存下真实 type
        sb.__xgMsId = msId;
        sb.__xgSbId = diag.sbCreated;
        send({
          event: 'sourcebuffer',
          msId,
          sbId: sb.__xgSbId,
          mime,
          track: sb.__xgTrack,
        });
      } catch (e) { /* ignore */ }
      return sb;
    };
    Ctor.prototype.__xgPatched = true;
    diag.msPatched = true;
  }

  function patchSourceBuffer() {
    const SB = window.SourceBuffer;
    if (!SB || !SB.prototype || SB.prototype.__xgPatched) return;
    const origAppend = SB.prototype.appendBuffer;
    if (typeof origAppend !== 'function') return;
    SB.prototype.appendBuffer = function (buf) {
      try { capture(this, buf); } catch (e) { /* ignore */ }
      return origAppend.apply(this, arguments);
    };
    SB.prototype.__xgPatched = true;
    diag.sbPatched = true;
  }

  // 每轨缓存最近一次的 timescale（init 段里给出）
  const timescales = { video: 0, audio: 0 };
  const codecs = { video: '', audio: '' };

  function capture(sb, buf) {
    if (!buf || !buf.byteLength) return;
    const track = sb.__xgTrack || classify(sb.mimeType);
    if (track !== 'video' && track !== 'audio') return;
    diag.appends++;
    if (track === 'video') { diag.videoAppends++; } else { diag.audioAppends++; }
    let view;
    try { view = new Uint8Array(buf.buffer ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : buf); }
    catch (e) { view = null; }
    let info = { isInit: false, tfdt: null, timescale: 0, codec: null };
    if (view) {
      try { info = parseChunk(view); } catch (e) { info = { isInit: looksLikeInit(view), tfdt: null, timescale: 0, codec: null }; }
      if (info.isInit) {
        if (track === 'video') { diag.initVideo = true; diag.initVideoCount++; }
        else { diag.initAudio = true; diag.initAudioCount++; }
        if (info.timescale) timescales[track] = info.timescale;
        if (info.codec) codecs[track] = info.codec;
      }
    }
    send({
      event: 'chunk',
      track,
      mime: String(sb.__xgMime || sb.mimeType || ''),
      msId: sb.__xgMsId || 0,
      sbId: sb.__xgSbId || 0,
      bytes: buf.byteLength,
      isInit: info.isInit,
      tfdt: info.tfdt,
      timescale: info.timescale || timescales[track] || 0,
      codec: info.codec || codecs[track] || '',
      buf,
    });
  }

  function install() {
    // 注入时机判断：文档已经不是 loading，说明播放器可能早就建好 MediaSource 了
    if (document.readyState !== 'loading') diag.lateHint = true;
    try { if (document.querySelector('video')) diag.hadVideoAtInstall = true; } catch (e) { /* ignore */ }

    patchMediaSource(window.MediaSource);
    if (window.ManagedMediaSource) patchMediaSource(window.ManagedMediaSource);
    patchSourceBuffer();

    // 页面若在我们之后又替换了 MediaSource（少见），document_start 再补一次钩子
    send({ event: 'ready', ua: navigator.userAgent, diag });
  }

  // ISOLATED world 可以主动来要诊断
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__xg !== TAG) return;
    if (d.cmd === 'diag') sendDiag();
  });

  if (window.__xgMainInstalled) {
    // 重复注入（例如手动「注入当前页」）：只补钩子 + 回诊断，不重置计数
    patchMediaSource(window.MediaSource);
    if (window.ManagedMediaSource) patchMediaSource(window.ManagedMediaSource);
    patchSourceBuffer();
    sendDiag();
    return;
  }
  window.__xgMainInstalled = true;
  install();
})();
