// Keep the data channel in a real tab so dismissing the toolbar doesn't end a transfer.
let opening;
async function openAirBridge() {
  const url = chrome.runtime.getURL('index.html');
  const [dashboard] = await chrome.runtime.getContexts({
    contextTypes: ['TAB'], documentUrls: [url],
  });
  if (dashboard) {
    try {
      await chrome.tabs.update(dashboard.tabId, { active: true });
      await chrome.windows.update(dashboard.windowId, { focused: true });
      return;
    } catch { /* The window closed while the click was being handled. */ }
  }
  await chrome.tabs.create({ url });
}

chrome.action.onClicked.addListener(() => {
  opening ??= openAirBridge().finally(() => { opening = undefined; });
});
