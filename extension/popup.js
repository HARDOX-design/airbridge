const DISABLED_KEY = 'airbridge_server_enabled';
const toggleButton = document.getElementById('toggle');
const openButton = document.getElementById('open-dashboard');
const statusTitle = document.getElementById('status-title');
const statusDetail = document.getElementById('status-detail');
const statusDot = document.getElementById('status-dot');
const switchState = document.getElementById('switch-state');
const message = document.getElementById('message');

let running = false;
let busy = false;

function setRunning(value) {
  running = value;
  statusTitle.textContent = value ? 'AirBridge is on' : 'AirBridge is off';
  statusDetail.textContent = value ? 'Available to devices on your local network' : 'Files are not being shared right now';
  statusDot.className = `dot ${value ? 'online' : 'offline'}`;
  switchState.textContent = value ? 'ON' : 'OFF';
  switchState.classList.toggle('is-on', value);
  toggleButton.setAttribute('aria-checked', String(value));
  toggleButton.classList.toggle('is-on', value);
  toggleButton.disabled = busy;
  openButton.hidden = !value;
}

function sendNativeMessage(action) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendNativeMessage('com.airbridge.host', { action }, response => {
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError) {
          reject(new Error('AirBridge host setup is missing. Run install-host-macos.command from the extension folder.'));
          return;
        }
        if (!response || response.ok !== true) {
          reject(new Error(response?.error || 'AirBridge could not complete that action.'));
          return;
        }
        resolve(response);
      });
    } catch {
      reject(new Error('AirBridge host setup is missing. Run install-host-macos.command from the extension folder.'));
    }
  });
}

function setExtensionEnabled(value) {
  try { localStorage.setItem(DISABLED_KEY, value ? 'true' : 'false'); } catch {}
}

async function refreshStatus() {
  try {
    const status = await sendNativeMessage('getStatus');
    setRunning(Boolean(status.running));
  } catch (error) {
    statusTitle.textContent = 'AirBridge status unavailable';
    statusDetail.textContent = 'Check the one-time extension host setup';
    statusDot.className = 'dot offline';
    switchState.textContent = 'CHECK SETUP';
    switchState.classList.remove('is-on');
    toggleButton.setAttribute('aria-checked', 'false');
    toggleButton.classList.remove('is-on');
    toggleButton.disabled = false;
    openButton.hidden = true;
    message.textContent = error.message;
  }
}

toggleButton.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  toggleButton.disabled = true;
  switchState.textContent = running ? 'TURNING OFF' : 'STARTING';
  message.textContent = '';

  try {
    if (running) {
      await sendNativeMessage('stopServer');
      setExtensionEnabled(false);
      setRunning(false);
    } else {
      await sendNativeMessage('ensureServer');
      setExtensionEnabled(true);
      setRunning(true);
      await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
    }
  } catch (error) {
    message.textContent = error.message;
  } finally {
    busy = false;
    toggleButton.disabled = false;
  }
});

openButton.addEventListener('click', async () => {
  await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
});

refreshStatus();
