// PodHelp Background Service Worker (Manifest V3)

const DEFAULT_SETTINGS = {
  enabled: true,
  listenMode: 'captions', // 'captions' | 'microphone'
  autoEnableCaptions: true,
  onlineFallback: true
};

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(['settings', 'savedTerms', 'customTerms', 'onlineCache']);
  if (!existing.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
  if (!existing.savedTerms) {
    await chrome.storage.local.set({ savedTerms: [] });
  }
  if (!existing.customTerms) {
    await chrome.storage.local.set({ customTerms: [] });
  }
  if (!existing.onlineCache) {
    await chrome.storage.local.set({ onlineCache: {} });
  }
});

// Relay messages and perform online dictionary lookups cleanly outside YouTube CSP
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'LOOKUP_ONLINE_TERM') {
    lookupWordOnline(message.word)
      .then((result) => sendResponse({ ok: true, entry: result }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true; // keep channel open for async response
  }

  if (message.type === 'GET_DICTIONARY_COUNT') {
    fetch(chrome.runtime.getURL('data/dictionary.json'))
      .then((res) => res.json())
      .then((data) => sendResponse({ count: Array.isArray(data) ? data.length : 0 }))
      .catch(() => sendResponse({ count: 0 }));
    return true;
  }
});

async function lookupWordOnline(rawWord) {
  const word = String(rawWord || '').trim().toLowerCase();
  if (!word || !/^[a-z-]{3,}$/.test(word)) return null;

  const { onlineCache = {} } = await chrome.storage.local.get('onlineCache');
  if (onlineCache[word]) {
    return onlineCache[word];
  }

  const response = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`);
  if (!response.ok) return null;

  const payload = await response.json();
  if (!Array.isArray(payload) || payload.length === 0) return null;

  const first = payload[0];
  const meaningObj = first.meanings && first.meanings[0];
  const defObj = meaningObj && meaningObj.definitions && meaningObj.definitions[0];
  if (!defObj || !defObj.definition) return null;

  const entry = {
    term: first.word || word,
    phonetic: first.phonetic || (first.phonetics && first.phonetics.find((p) => p.text)?.text) || '',
    partOfSpeech: meaningObj.partOfSpeech || 'term',
    category: 'Online Lookup',
    meaning: defObj.definition,
    example: defObj.example || ''
  };

  onlineCache[word] = entry;
  await chrome.storage.local.set({ onlineCache });
  return entry;
}
