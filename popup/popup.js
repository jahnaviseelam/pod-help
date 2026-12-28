const DEFAULT_SETTINGS = {
  enabled: true,
  listenMode: 'captions',
  autoEnableCaptions: true,
  onlineFallback: true
};

const elEnabled = document.getElementById('toggle-enabled');
const elListenMode = document.getElementById('listen-mode');
const elAutoCaptions = document.getElementById('toggle-autocaptions');
const elOnline = document.getElementById('toggle-online');
const elStatusDot = document.getElementById('status-dot');
const elStatusText = document.getElementById('status-text');
const elStatDetected = document.getElementById('stat-detected');
const elStatSaved = document.getElementById('stat-saved');
const elStatDict = document.getElementById('stat-dict');
const btnOpenPanel = document.getElementById('btn-open-panel');
const btnExport = document.getElementById('btn-export');

let currentSettings = { ...DEFAULT_SETTINGS };

async function loadPopup() {
  const stored = await chrome.storage.local.get(['settings', 'savedTerms', 'customTerms']);
  currentSettings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  const savedTerms = Array.isArray(stored.savedTerms) ? stored.savedTerms : [];
  const customTerms = Array.isArray(stored.customTerms) ? stored.customTerms : [];

  elEnabled.checked = currentSettings.enabled;
  elListenMode.value = currentSettings.listenMode;
  elAutoCaptions.checked = currentSettings.autoEnableCaptions;
  elOnline.checked = currentSettings.onlineFallback;
  elStatSaved.textContent = savedTerms.length;

  chrome.runtime.sendMessage({ type: 'GET_DICTIONARY_COUNT' }, (resp) => {
    const baseCount = resp && typeof resp.count === 'number' ? resp.count : 0;
    elStatDict.textContent = baseCount + customTerms.length;
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id && tab.url && tab.url.includes('youtube.com')) {
    chrome.tabs.sendMessage(tab.id, { type: 'PODHELP_GET_STATUS' }, (resp) => {
      if (chrome.runtime.lastError || !resp) {
        elStatusText.textContent = 'Open a YouTube video to start';
        elStatusDot.classList.remove('active');
        return;
      }
      elStatDetected.textContent = resp.detectedCount || 0;
      if (!currentSettings.enabled) {
        elStatusText.textContent = 'PodHelp is paused';
        elStatusDot.classList.remove('active');
      } else if (resp.onVideoPage) {
        elStatusText.textContent = 'Listening to YouTube podcast';
        elStatusDot.classList.add('active');
      } else {
        elStatusText.textContent = 'Navigate to a YouTube video';
        elStatusDot.classList.remove('active');
      }
    });
  } else {
    elStatusText.textContent = 'Open YouTube to use PodHelp';
    elStatusDot.classList.remove('active');
  }
}

async function saveSettings() {
  await chrome.storage.local.set({ settings: currentSettings });
}

elEnabled.addEventListener('change', async () => {
  currentSettings.enabled = elEnabled.checked;
  await saveSettings();
  loadPopup();
});

elListenMode.addEventListener('change', async () => {
  currentSettings.listenMode = elListenMode.value;
  await saveSettings();
});

elAutoCaptions.addEventListener('change', async () => {
  currentSettings.autoEnableCaptions = elAutoCaptions.checked;
  await saveSettings();
});

elOnline.addEventListener('change', async () => {
  currentSettings.onlineFallback = elOnline.checked;
  await saveSettings();
});

btnOpenPanel.addEventListener('click', async () => {
  if (!currentSettings.enabled) {
    currentSettings.enabled = true;
    elEnabled.checked = true;
    await saveSettings();
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) {
    chrome.tabs.sendMessage(tab.id, { type: 'PODHELP_OPEN_PANEL' }, () => {
      window.close();
    });
  }
});

btnExport.addEventListener('click', async () => {
  const { savedTerms = [] } = await chrome.storage.local.get('savedTerms');
  const blob = new Blob([JSON.stringify(savedTerms, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'podhelp-saved-terms.json';
  a.click();
  URL.revokeObjectURL(url);
});

loadPopup();
