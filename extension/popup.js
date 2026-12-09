/*
 * popup.js —— 弹窗界面
 * 状态由 background 汇总各 frame 的上报（内存 -> session 存储 -> 主动 ping 内容脚本三级兜底）。
 * 弹窗除了展示 + 下发动作，还要在「什么都没抓到」时给出原因和一键补救。
 */
const $ = (id) => document.getElementById(id);

let tabId = null;
let tabUrl = null;
let timer = null;
let lastAgg = null;

function fmtSize(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(1)) + ' ' + u[i];
}

function fmtTime(s) {
  if (!s || !isFinite(s)) return '—';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function pickMain(frames) {
  if (!frames || !frames.length) return null;
  let best = frames[0];
  for (const f of frames) {
    const s = (f.videoBytes || 0) + (f.audioBytes || 0);
    const bs = (best.videoBytes || 0) + (best.audioBytes || 0);
    if (s > bs) best = f;
  }
  return best;
}

function setStatus(text, cls) {
  const el = $('status');
  el.textContent = text;
  el.className = 'status' + (cls ? ' ' + cls : '');
}

function mark(label, ok) {
  return `<span class="${ok ? 'badge-ok' : 'badge-bad'}">${label}${ok ? '✓' : '✗'}</span>`;
}

function showFix(reason, steps) {
  $('fixPanel').classList.remove('hidden');
  $('fixReason').textContent = reason;
  $('fixSteps').innerHTML = (steps || []).map((s) => `<li>${s}</li>`).join('');
}

function hideFix() {
  $('fixPanel').classList.add('hidden');
  $('fixSteps').innerHTML = '';
}

async function refresh() {
  if (tabId == null) { setStatus('没拿到当前标签页', 'err'); return; }
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ type: 'XG_GET_TAB_STATE', tabId });
  } catch (e) {
    setStatus('后台通信失败：' + e, 'err');
    return;
  }
  const frames = (res && res.frames) || [];
  const agg = (res && res.agg) || {};
  lastAgg = agg;
  const f = pickMain(frames);

  $('pageTitle').textContent = (f && f.pageTitle) || (tabUrl || '未知页面');

  // 诊断行：注入 / MAIN 钩子 / video 元素 / MSE 分片
  const d = (f && f.diag) || null;
  const parts = [
    mark('注入', agg.injected),
    mark('钩子', !!agg.anyHook),
    mark('video', !!agg.anyVideoEl),
    mark('MSE', !!agg.hasBytes || agg.appends > 0),
  ];
  if (d) parts.push(`建轨${d.sbCreated || 0}/append${d.appends || 0}`);
  if (agg.srcKinds && agg.srcKinds.length) parts.push('src:' + agg.srcKinds.join(','));
  $('diag').innerHTML = parts.join(' · ');

  if (!f) {
    $('vInfo').textContent = '未检测到';
    $('aInfo').textContent = '未检测到';
    $('metaInfo').textContent = '—';
    $('posInfo').textContent = '—';
    $('covInfo').textContent = '—';
    $('btnSave').disabled = true;
    $('btnTurbo').disabled = true;
    $('btnFill').disabled = true;

    // 分情况给出原因，而不是一句「等待播放」
    if (!agg.injected) {
      setStatus('内容脚本没有注入到这个页面（扩展装好时页面已经打开）', 'err');
      showFix('页面比扩展先打开，或 Edge 没给本站运行权限', [
        '先点 <strong>注入当前页</strong>（立刻生效，但可能错过初始化段）',
        '再点 <strong>刷新本页</strong>，让钩子在文档开头就位 —— <strong>这是最可靠的做法</strong>',
        '若仍无效，点 <strong>授权本站</strong>；或在 <code>edge://extensions</code> → 本扩展 → 详细信息 → <strong>网站访问权限 = 在所有网站上</strong>',
      ]);
    } else if (!agg.anyVideoEl) {
      setStatus('已注入，但页面里还没有 &lt;video&gt; —— 请先点播放', 'err');
      showFix('页面没有视频元素（可能在另一个 frame，或还没渲染出来）', [
        '在视频区域点一次播放，再打开本弹窗',
        '不确定就点 <strong>刷新本页</strong>，从头播放',
      ]);
    } else if (!agg.anyHook) {
      setStatus('已注入，但 MAIN world 钩子没生效', 'err');
      showFix('capture-main.js 没能进到页面上下文', [
        '点 <strong>注入当前页</strong> 重试一次',
        '再点 <strong>刷新本页</strong>',
        '若该视频是直接 URL（src:' + (agg.srcKinds || []).join(',') + '）而非 MSE，本插件不适用',
      ]);
    } else {
      setStatus('钩子已就位，等待播放器 append 分片…（点播放后稍等几秒）', '');
      showFix('钩子装好了，但播放器还没往 MediaSource 里塞数据', [
        '点一次播放，让它缓冲几秒',
        '若这一课是「直接 URL / 非 MSE」播放，插件抓不到（诊断里 src 不是 mse）',
        '试 <strong>刷新本页</strong> 后立刻播放',
      ]);
    }
    return;
  }

  // v1.5.3：progressive 直链 MP4 —— 没有 MSE 字节但有直链时，整文件直接另存
  if (agg.directUrl && !agg.hasBytes) {
    $('vInfo').textContent = '直链 MP4（整文件另存）';
    $('vInfo').className = 'val ok';
    $('aInfo').textContent = '已含音轨（单文件）';
    $('aInfo').className = 'val ok';
    $('metaInfo').textContent = (f.width && f.height)
      ? (f.width + '×' + f.height) : '直链文件';
    $('posInfo').textContent = fmtTime(f.currentTime) + ' / ' + fmtTime(f.duration);
    $('covInfo').textContent = '整文件下载';
    $('covInfo').className = 'val ok';
    $('diag').textContent = 'progressive 直链，非 MSE';
    hideFix();
    $('btnTurbo').disabled = true;
    $('btnStop').disabled = true;
    $('btnFill').disabled = true;
    $('btnReset').disabled = true;
    $('btnSave').disabled = false;
    if (f.lastError) {
      setStatus('⚠ ' + f.lastError, 'err');
    } else {
      if (f.saved) {
        setStatus('✓ 已交给浏览器下载：' + f.saved + '（进度见下载栏）', 'ok');
      } else {
        setStatus('检测到直链 MP4，点「保存 MP4」整文件另存；勾选下方「另存为」可自选位置。', 'ok');
      }
    }
    return;
  }

  const hasV = (f.videoBytes || 0) > 0;
  const hasA = (f.audioBytes || 0) > 0;
  const contName = { mp4: 'fMP4', webm: 'WebM', unknown: '未知封装' };
  const cont = f.containers || {};
  const vCont = hasV && cont.video ? ` · ${contName[cont.video] || cont.video}` : '';
  const aCont = hasA && cont.audio ? ` · ${contName[cont.audio] || cont.audio}` : '';
  $('vInfo').textContent = hasV ? `${fmtSize(f.videoBytes)} / ${f.videoChunks} 段${vCont}` : '未检测到';
  // v1.5.0：WebM 音频轨不再阻断保存，保存时会被重封装成 MP4/Opus，界面上注明
  const aConv = (hasA && cont.audio === 'webm') ? ' · 保存时转 MP4/Opus' : '';
  $('aInfo').textContent = hasA ? `${fmtSize(f.audioBytes)} / ${f.audioChunks} 段${aCont}${aConv}` : '未检测到';
  $('metaInfo').textContent = (f.duration ? fmtTime(f.duration) : '—') + ' · ' + (f.width ? `${f.width}x${f.height}` : '—');
  $('posInfo').textContent = `${fmtTime(f.currentTime)} / 已缓冲到 ${fmtTime(f.bufferedEnd)}`;

  // v1.2.0：覆盖 / 缺口 / 分代（界面不再谎报「已完成」）
  const cov = f.coverage || null;
  const gapCount = cov ? ((cov.video && cov.video.gaps || []).length + (cov.audio && cov.audio.gaps || []).length) : 0;
  const gapSec = cov ? ((cov.video && cov.video.gapSeconds || 0) + (cov.audio && cov.audio.gapSeconds || 0)) : 0;
  const epochTxt = (f.epoch || 0) > 0 ? ` · 第 ${(f.epoch || 0) + 1} 代` : '';
  const rbTxt = (f.rebased || 0) > 0 ? ` · 重定基 ${f.rebased} 片` : '';
  const initTxt = (f.initCount && (f.initCount.video || f.initCount.audio)) ? ` · init ${f.initCount.video || 0}/${f.initCount.audio || 0}` : '';
  const apTxt = (f.autoplayBlocked || 0) > 0 ? ` · 已拦自动连播 ${f.autoplayBlocked} 次` : '';
  $('covInfo').textContent = (f.coverageText || '—') + epochTxt + rbTxt + initTxt
    + (gapCount ? ` · 缺 ${gapSec.toFixed(1)} 秒` : '') + apTxt;
  $('covInfo').className = 'mono' + (gapCount ? ' badge-bad' : '');

  $('btnSave').disabled = !hasV && !hasA;
  $('btnTurbo').disabled = !hasV && !hasA;
  $('btnFill').disabled = !(hasV || hasA) || gapCount === 0;
  $('btnStop').disabled = !f.turbo;

  // v1.5.0：只有「视频轨是 WebM」才拦 —— 把 WebM 视频写进 MP4 需要 vp09/av01 sample entry，本轮不做。
  // 音频轨 WebM/Opus 已可在保存时由 webm.js 重封装成 MP4/Opus 再合轨，不再禁用保存
  // （YouTube 实测就是「视频 MP4/AV1 + 音频 WebM/Opus」的混合封装）。
  // unknown 未定论不拦（与 merge.js badContainerTracks 同口径），保存时兜底。
  if (hasV && cont.video === 'webm' && !f.saved) {
    $('btnSave').disabled = true;
    setStatus('该站视频轨是 WebM/Matroska，无法合轨保存', 'err');
    showFix('本插件能合轨的是「视频 fMP4（H.264/AV1）+ 音频 fMP4 或 WebM/Opus」', [
      '这条视频的视频轨本身就是 WebM（VP8/VP9/AV1-in-Matroska），写进 MP4 需要 vp09/av01 sample entry',
      '刷新重抓无法解决（容器格式由站点决定，不是抓取时机问题）',
      '「视频 MP4 + 音频 WebM/Opus」的站点不受影响（YouTube 就属于这一类，音频轨保存时会转 MP4/Opus）',
    ]);
    return;
  }

  if (f.partAdvanced) {
    setStatus(f.lastError || '本 P 已抓完整；播放器已进入下一 P，后续分片已忽略。', 'ok');
    hideFix();
  }
  else if (f.lastError) { setStatus(f.lastError, 'err'); showFix('保存/抓取报错', [f.lastError]); }
  // v1.5.2：合轨期间说清楚在干什么，别退回到「需要点加速抓全片」那种误导文案
  else if (f.status === 'saving') { setStatus('正在合轨并生成 MP4…（几秒到几十秒）', ''); hideFix(); }
  else if (f.saved) {
    // v1.5.2：「已保存」是成功；抓取不完整是附注，不是报错。
    // 旧版把它塞进 lastError，这一行先按红色渲染，等 bridge 的 XG_SAVED 清空 lastError 才变绿 →
    // 用户看到的就是「保存为 MP4 时信息栏闪一下浅红」。
    const note = f.saveWarning ? '　·　注：' + f.saveWarning : '';
    setStatus('已保存：' + f.saved + note, 'ok');
    hideFix();
  }
  else if (agg.missedInit) {
    setStatus('只抓到媒体分片、缺初始化段（moov）—— 需要刷新本页重抓', 'err');
    showFix('内容脚本注入晚于播放器创建，错过了 init 段', [
      '点 <strong>刷新本页</strong>（唯一可靠解）',
      '刷新后等视频开始播放、诊断里 append 计数在涨，再点「加速抓全片」',
    ]);
  }
  else if (gapCount) {
    setStatus(`抓取不完整：缺 ${gapCount} 处（约 ${gapSec.toFixed(1)} 秒）。点「补抓缺口」补，或继续「加速抓全片」。`, 'err');
    showFix('时间轴有缺口，成品会缺几分钟', [
      '点 <strong>补抓缺口</strong>：播放器会跳到第一个缺口，等它把那段重新下发',
      '补完看「覆盖 / 缺口」一行是否变成「无缺口」',
      '若补不到，点 <strong>刷新本页</strong> 从头再抓一次',
    ]);
  }
  else if (f.coverageComplete) { setStatus('全片已覆盖完整，点「保存为 MP4」落地文件。', 'ok'); hideFix(); }
  else if (f.turboDone) { setStatus('抓取阶段结束，覆盖看起来完整，点「保存为 MP4」落地文件。', 'ok'); hideFix(); }
  else if (f.turbo) { setStatus('正在 16 倍速抓取…（已缓冲到 ' + fmtTime(f.bufferedEnd) + '）', ''); hideFix(); }
  else if (hasV) { setStatus('已捕获 ' + fmtSize(f.videoBytes + f.audioBytes) + '，需要完整视频请点「加速抓全片」。', ''); hideFix(); }
  else { setStatus('已注入，等待页面开始播放…', ''); hideFix(); }
}

async function act(action) {
  if (tabId == null) return;
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ type: 'XG_ACTION', tabId, action });
  } catch (e) {
    setStatus('动作下发失败：' + e, 'err');
    return;
  }
  if (res && res.ok === false) setStatus(res.error || '动作失败', 'err');
  setTimeout(refresh, 300);
}

async function doInject() {
  setStatus('正在注入内容脚本…', '');
  let res = null;
  try { res = await chrome.runtime.sendMessage({ type: 'XG_INJECT', tabId }); }
  catch (e) { setStatus('注入失败：' + e, 'err'); return; }
  if (res && res.error) setStatus(res.error + '（注入的帧数：' + (res.frames || 0) + '）', 'err');
  else setStatus('注入完成；若诊断里仍缺初始化段，请点「刷新本页」', res && res.frames ? '' : 'err');
  setTimeout(refresh, 400);
}

async function doReload() {
  try { await chrome.runtime.sendMessage({ type: 'XG_RELOAD', tabId }); }
  catch (e) { setStatus('刷新失败：' + e, 'err'); }
}

async function doGrant() {
  const origins = tabUrl ? [tabUrl.replace(/^([^:]+\/\/[^/]+\/).*$/, '$1*')] : ['<all_urls>'];
  try {
    const granted = await chrome.permissions.request({ origins });
    setStatus(granted ? '已授权本站，点「注入当前页」或「刷新本页」生效' : '未获得权限', granted ? 'ok' : 'err');
  } catch (e) {
    setStatus('请在 edge://extensions → 本扩展 → 详细信息 → 网站访问权限，改为「在所有网站上」', 'err');
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const t = tabs && tabs[0];
  tabId = t ? t.id : null;
  tabUrl = t ? t.url : null;
  $('btnTurbo').addEventListener('click', () => act('turbo'));
  $('btnStop').addEventListener('click', () => act('stop'));
  $('btnSave').addEventListener('click', () => act('save'));
  $('btnReset').addEventListener('click', () => act('reset'));
  $('btnFill').addEventListener('click', () => act('fillgap'));
  $('btnInject').addEventListener('click', doInject);
  $('btnReload').addEventListener('click', doReload);
  $('btnGrant').addEventListener('click', doGrant);

  try {
    const s = await chrome.storage.local.get({ askSavePath: false });
    $('askSavePath').checked = s.askSavePath === true;
    $('askSavePath').addEventListener('change', (e) => {
      chrome.storage.local.set({ askSavePath: e.target.checked });
    });
  } catch (e) { /* ignore */ }

  refresh();
  timer = setInterval(refresh, 800);
});

window.addEventListener('unload', () => { if (timer) clearInterval(timer); });
