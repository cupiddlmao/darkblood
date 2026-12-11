const out = document.getElementById('out');
try {
  // The popup sets its own action badge, so the UI test can check the badge
  // without a browser-side test hook.
  chrome.action.setBadgeText({ text: '3' });
} catch {}
try {
  const id = chrome.runtime.id;
  chrome.storage.local.set({ probe: 'ok' }, () => {
    chrome.storage.local.get('probe', (stored) => {
      chrome.runtime.sendMessage({ ping: true }, (reply) => {
        const error = chrome.runtime.lastError;
        out.textContent = [
          `id=${id}`,
          `read=${stored && stored.probe}`,
          `msg=${error ? 'error:' + error.message : (reply && reply.pong ? 'pong' : 'none')}`
        ].join('\n');
      });
    });
  });
} catch (error) {
  out.textContent = `error=${error.message}`;
}
