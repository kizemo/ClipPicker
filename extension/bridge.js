/*
 * bridge.js —— 扩展域内负责落地文件
 * 收到 content script 转移过来的 ArrayBuffer 后：
 *   Blob -> objectURL -> chrome.downloads.download（扩展域 URL，下载可用）
 *
 * askSavePath=true 时弹「另存为」对话框；默认 false，直接落到浏览器下载目录
 * （对话框在无头/自动化环境里会永远悬着，所以默认不弹）。
 */
(async () => {
  function notify(msg) {
    try { chrome.runtime.sendMessage(msg); } catch (e) { /* ignore */ }
  }

  async function askSavePath() {
    try {
      const s = await chrome.storage.local.get({ askSavePath: false });
      return s.askSavePath === true;
    } catch (e) { return false; }
  }

  window.addEventListener('message', async (e) => {
    const d = e.data;
    if (!d || d.type !== 'XG_DOWNLOAD') return;

    let url = '';
    try {
      const blob = new Blob([d.buf], { type: 'video/mp4' });
      url = URL.createObjectURL(blob);
      const saveAs = await askSavePath();
      const downloadId = await chrome.downloads.download({
        url,
        filename: d.filename || 'video.mp4',
        saveAs,
      });
      notify({ type: 'XG_SAVED', filename: d.filename, downloadId, bytes: d.buf.byteLength, saveAs });
      // 回传给页面里的 content script（弹窗要靠它更新状态）
      try { window.parent.postMessage({ __xg: '__XG_MSE__', event: 'bridge_reply', ok: true, filename: d.filename, downloadId }, '*'); } catch (e) { /* ignore */ }
    } catch (err) {
      const msg = String((err && err.message) || err);
      notify({ type: 'XG_SAVE_ERROR', message: msg, filename: d.filename });
      try { window.parent.postMessage({ __xg: '__XG_MSE__', event: 'bridge_reply', ok: false, message: msg }, '*'); } catch (e) { /* ignore */ }
    } finally {
      if (url) setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
    }
  });

  notify({ type: 'XG_BRIDGE_READY' });
})();
