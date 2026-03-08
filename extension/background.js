chrome.runtime.onInstalled.addListener(() => {
  console.log('MyZen installed. Using OpenAI Vision for posture and emotion.');
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'LOG') {
    console.log('Content script:', message.payload);
    sendResponse();
    return;
  }
  if (message.type === 'CAPTURE_SCREENSHOT') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!tab || !tab.id) {
        sendResponse(null);
        return;
      }
      chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 80 }, (dataUrl) => {
        sendResponse(dataUrl || null);
      });
    });
    return true;
  }
  sendResponse();
});
