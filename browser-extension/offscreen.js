// 保持 MV3 Service Worker 常驻唤醒，确保随时响应本地 ShowWorker 投递而不新开标签页
function pingBackground() {
  try {
    chrome.runtime.sendMessage({ type: 'SW_OFFSCREEN_HEARTBEAT' }, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // ignore
  }
}

pingBackground();
setInterval(pingBackground, 18000);
