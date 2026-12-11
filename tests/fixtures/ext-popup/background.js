// Answers the popup's message, so the check also covers runtime messaging.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.ping) {
    sendResponse({ pong: true });
    return true;
  }
});
