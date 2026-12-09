/*
 * background.js —— Service Worker
 *
 * 职责：
 *   1. 汇总各 frame 上报的状态（哪个页面/哪一帧有视频轨、多少字节、抓取进度）；
 *   2. 把 popup 的动作（加速抓取 / 保存 / 重置 / 注入 / 刷新）转发给目标 tab；
 *   3. 接收 bridge 的保存结果，回传给 popup 显示。
 *
 * 两个必须绕开的坑（都已实测）：
 *   · MV3 的 Service Worker 会被回收，纯内存的 tabStates 会清零 —— 所以状态同时写
 *     chrome.storage.session，内存空了先回读，再不够就主动 ping 内容脚本。
 *   · 扩展「装好时页面已经打开」或 Edge 把网站访问权限设成「点击时」时，内容脚本根本
 *     不会注入。此时 popup 不能只显示「未检测到」，要给出可操作的原因 + 一键补救。
 */

const MEM = new Map();          // tabId -> Map(frameId -> state)
const SKEY = (t) => 'xg_state_' + t;
const BKEY = 'xg_last_bridge';

let lastBridge = null;

function tabMap(tabId) {
  if (!MEM.has(tabId)) MEM.set(tabId, new Map());
  return MEM.get(tabId);
}

function mergeState(oldState, patch) {
  return Object.assign({}, oldState || {}, patch);
}

/* ---------------- 状态持久化（防 SW 回收） ---------------- */
let persistTimers = new Map();

function persistSoon(tabId) {
  if (persistTimers.has(tabId)) clearTimeout(persistTimers.get(tabId));
  persistTimers.set(tabId, setTimeout(() => {
    persistTimers.delete(tabId);
    const m = MEM.get(tabId);
    if (!m || !m.size) return;
    try { chrome.storage.session.set({ [SKEY(tabId)]: Array.from(m.values()) }); } catch (e) { /* ignore */ }
  }, 600));
}

async function restore(tabId) {
  try {
    const o = await chrome.storage.session.get(SKEY(tabId));
    const arr = o && o[SKEY(tabId)];
    if (Array.isArray(arr) && arr.length) {
      const m = tabMap(tabId);
      for (const st of arr) if (st && st.frameId != null) m.set(st.frameId, st);
    }
  } catch (e) { /* ignore */ }
}

async function forget(tabId) {
  MEM.delete(tabId);
  try { await chrome.storage.session.remove(SKEY(tabId)); } catch (e) { /* ignore */ }
}

/* ---------------- 主动问内容脚本要状态 ---------------- */
async function frameIds(tabId) {
  try {
    const f = await chrome.webNavigation.getAllFrames({ tabId });
    if (f && f.length) return f.map((x) => x.frameId);
  } catch (e) { /* ignore */ }
  return [0];
}

function pingFrame(tabId, frameId, timeout) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    setTimeout(() => fin(null), timeout);
    try {
      chrome.tabs.sendMessage(tabId, { type: 'XG_PING' }, { frameId }, (resp) => {
        if (chrome.runtime.lastError) return fin(null);
        if (resp && resp.ok && resp.state) return fin(resp.state);
        fin(null);
      });
    } catch (e) { fin(null); }
  });
}

async function pingTab(tabId) {
  const ids = await frameIds(tabId);
  const replies = await Promise.all(ids.map((fid) => pingFrame(tabId, fid, 900)));
  const out = [];
  const m = tabMap(tabId);
  for (let i = 0; i < ids.length; i++) {
    const st = replies[i];
    if (!st) continue;
    const merged = mergeState(m.get(ids[i]), Object.assign({ frameId: ids[i] }, st));
    m.set(ids[i], merged);
    out.push(merged);
  }
  if (out.length) persistSoon(tabId);
  return out;
}

function summarize(frames) {
  const has = (fn) => frames.some(fn);
  const agg = {
    frameCount: frames.length,
    injected: frames.length > 0,
    anyVideoEl: has((f) => f.hasVideoEl),
    anyHook: has((f) => f.diag && f.diag.mainInstalled),
    anyMsPatched: has((f) => f.diag && f.diag.msPatched),
    anySbPatched: has((f) => f.diag && f.diag.sbPatched),
    sbCreated: frames.reduce((a, f) => Math.max(a, (f.diag && f.diag.sbCreated) || 0), 0),
    appends: frames.reduce((a, f) => Math.max(a, (f.diag && f.diag.appends) || 0), 0),
    anyInit: has((f) => f.diag && (f.diag.initVideo || f.diag.initAudio)),
    lateHint: has((f) => f.diag && f.diag.lateHint),
    missedInit: has((f) => ((f.videoChunks || 0) + (f.audioChunks || 0) > 0) && !(f.diag && (f.diag.initVideo || f.diag.initAudio))),
    srcKinds: Array.from(new Set(frames.map((f) => f.srcKind).filter((x) => x && x !== 'none'))),
    hasBytes: has((f) => (f.videoBytes || 0) + (f.audioBytes || 0) > 0),
  };
  // v1.5.3：任一帧报出 progressive 直链就透出（popup 直链 UI 与保存路由都靠它）
  for (const f of frames) {
    if (f.srcKind === 'url' && /^https?:/i.test(f.directUrl || '')) {
      agg.directUrl = f.directUrl;
      agg.directTitle = f.pageTitle || '';
      break;
    }
  }
  return agg;
}

async function collect(tabId) {
  let m = MEM.get(tabId);
  if (!m || !m.size) { await restore(tabId); m = MEM.get(tabId); }
  let frames = (m && m.size) ? Array.from(m.values()) : [];
  let pinged = false;
  if (!frames.length) { frames = await pingTab(tabId); pinged = frames.length > 0; }
  if (!lastBridge) {
    try { const o = await chrome.storage.session.get(BKEY); if (o && o[BKEY]) lastBridge = o[BKEY]; } catch (e) { /* ignore */ }
  }
  return { ok: true, frames, agg: summarize(frames), lastBridge, pinged };
}

/* ---------------- 手动注入（页面早于扩展打开时的补救） ---------------- */
async function inject(tabId) {
  const res = { main: false, isolated: false, error: null };
  const target = { tabId, allFrames: true };
  try {
    await chrome.scripting.executeScript(Object.assign({ world: 'MAIN', files: ['capture-main.js'] }, { target }));
    res.main = true;
  } catch (e) { res.error = 'MAIN 注入失败：' + ((e && e.message) || e); }
  try {
    await chrome.scripting.executeScript(Object.assign({ world: 'ISOLATED', files: ['merge.js', 'xg-timeline.js', 'webm.js', 'content.js'] }, { target }));
    res.isolated = true;
  } catch (e) { res.error = ((res.error || '') + ' ISOLATED 注入失败：' + ((e && e.message) || e)).trim(); }
  return res;
}

/* ---------------- 消息路由 ---------------- */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  // --- content script 上报状态 ---
  if (msg.type === 'XG_FRAME_STATE') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return false;
    const frameId = sender.frameId != null ? sender.frameId : 0;
    const m = tabMap(tabId);
    m.set(frameId, mergeState(m.get(frameId), Object.assign({ frameId }, msg.state)));
    persistSoon(tabId);
    sendResponse({ ok: true });
    return false;
  }

  // --- bridge 上报保存结果 ---
  if (msg.type === 'XG_SAVED' || msg.type === 'XG_SAVE_ERROR') {
    lastBridge = { type: msg.type, filename: msg.filename, message: msg.message, saveAs: msg.saveAs, bytes: msg.bytes };
    try { chrome.storage.session.set({ [BKEY]: lastBridge }); } catch (e) { /* ignore */ }
    const tabId = msg.tabId;
    if (tabId != null && MEM.has(tabId)) {
      const m = tabMap(tabId);
      for (const [frameId, st] of m) {
        const patch = {
          saved: msg.type === 'XG_SAVED' ? msg.filename : null,
          lastError: msg.type === 'XG_SAVE_ERROR' ? msg.message : null,
        };
        // 保存成功只说明「下载已发起」，不该顺手抹掉「抓取不完整」这条附注 ——
        // 旧版只有 lastError 一个字段，附注被清空就等于把不完整的告警吞掉。
        // 保存失败时才清附注（它说的是一个并不存在的文件）。
        if (msg.type === 'XG_SAVE_ERROR') patch.saveWarning = null;
        m.set(frameId, mergeState(st, patch));
      }
      persistSoon(tabId);
    }
    return false;
  }

  // --- popup 查询某个 tab 的状态 ---
  if (msg.type === 'XG_GET_TAB_STATE') {
    collect(msg.tabId).then((r) => sendResponse(r), () => sendResponse({ ok: false, frames: [], agg: summarize([]) }));
    return true;
  }

  // --- popup：一键注入 ---
  if (msg.type === 'XG_INJECT') {
    (async () => {
      const r = await inject(msg.tabId);
      await new Promise((res) => setTimeout(res, 350));
      const frames = await pingTab(msg.tabId);
      sendResponse(Object.assign({ ok: true, frames: frames.length }, r));
    })();
    return true;
  }

  // --- popup：刷新本页（让钩子在 document_start 就位） ---
  if (msg.type === 'XG_RELOAD') {
    (async () => {
      await forget(msg.tabId);
      try { await chrome.tabs.reload(msg.tabId); sendResponse({ ok: true }); }
      catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
    })();
    return true;
  }

  // --- popup 下发动作 ---
  if (msg.type === 'XG_ACTION') {
    const tabId = msg.tabId;
    (async () => {
      let m = MEM.get(tabId);
      if (!m || !m.size) { await collect(tabId); m = MEM.get(tabId); }
      if (!m || !m.size) { sendResponse({ ok: false, error: '该标签页还没有注入内容脚本 —— 请先点「注入当前页」或「刷新本页」' }); return; }

      const action = msg.action;
      const targets = [];
      if (action === 'save') {
        // 保存只交给数据最多的那一帧，避免重复下载
        let best = null;
        for (const st of m.values()) {
          const score = (st.videoBytes || 0) + (st.audioBytes || 0);
          if (!best || score > best.score) best = { frameId: st.frameId, score };
        }
        if (best && best.score > 0) {
          targets.push(best.frameId);
        } else {
          // v1.5.3：没有 MSE 字节但存在 progressive 直链 ⇒ 走浏览器下载整文件另存。
          // 下载走浏览器网络栈（自动带 cookie），尊重 popup 的「另存为」开关。
          let direct = null;
          for (const st of m.values()) {
            if (st.srcKind === 'url' && /^https?:/i.test(st.directUrl || '')) { direct = st; break; }
          }
          if (!direct) { sendResponse({ ok: false, error: '没有可保存的数据，也没有检测到直链视频' }); return; }
          const stored = await chrome.storage.local.get(['askSavePath']);
          const title = (direct.pageTitle || 'video').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').slice(0, 80).trim() || 'video';
          const res = (direct.width && direct.height) ? (direct.width + 'x' + direct.height + '_') : '';
          const filename = title + '_' + res + Date.now() + '.mp4';
          // 与 XG_SAVED 同语义：发起成功即标 saved（进度看浏览器下载栏），附注说明非 MSE 抓流。
          const writeAll = (patch) => { for (const [fid, st] of m) m.set(fid, mergeState(st, patch)); persistSoon(tabId); };
          // 结果必须同步回 content：它每秒心跳快照都带 saved/saveWarning/lastError，
          // content 不知道直链结果的话，下一秒 Object.assign 就用 null 盖掉 SW 刚回写的字段。
          const notify = (ok, extra) => {
            for (const fid of m.keys()) {
              chrome.tabs.sendMessage(tabId, Object.assign({ type: 'XG_ACTION', action: 'directResult', ok }, extra), { frameId: fid }, () => {
                if (chrome.runtime.lastError) { /* frame 可能已卸载，忽略 */ }
              });
            }
          };
          try {
            await chrome.downloads.download({
              url: direct.directUrl,
              filename: filename,
              saveAs: !!stored.askSavePath,
              conflictAction: 'uniquify',
            });
            const warning = '直链整文件已交给浏览器下载（非 MSE 抓流）；进度与完成情况请看浏览器下载栏。';
            writeAll({ saved: filename, saveWarning: warning });
            notify(true, { filename, warning });
            sendResponse({ ok: true, sent: 1, direct: true });
          } catch (e) {
            const err = '直链下载失败：' + String((e && e.message) || e);
            writeAll({ lastError: err, saveWarning: null });
            notify(false, { error: err });
            sendResponse({ ok: false, error: err });
          }
          return;
        }
      } else {
        for (const st of m.values()) targets.push(st.frameId);
      }

      let sent = 0;
      for (const frameId of targets) {
        chrome.tabs.sendMessage(tabId, { type: 'XG_ACTION', action }, { frameId }, () => {
          if (chrome.runtime.lastError) { /* frame 可能已卸载，忽略 */ }
        });
        sent++;
      }
      sendResponse({ ok: true, sent });
    })();
    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => { forget(tabId); });
chrome.webNavigation.onCommitted && chrome.webNavigation.onCommitted.addListener((d) => {
  // 顶层导航到新文档 -> 旧状态作废（frameId===0 才算换页）
  if (d.frameId === 0) forget(d.tabId);
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    // 页面重新导航 -> 旧状态作废
    forget(tabId);
  }
});
