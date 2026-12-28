// PodHelp Content Script for YouTube
// Listens to YouTube live captions (or microphone speech recognition) and renders
// a side-by-side Shadow DOM pop-up showing heavy terminology and meanings.

(() => {
  if (window.__podhelpInitialized) return;
  window.__podhelpInitialized = true;

  const engine = new window.PodHelpDictionaryEngine();

  const state = {
    settings: {
      enabled: true,
      listenMode: 'captions',
      autoEnableCaptions: true,
      onlineFallback: true
    },
    savedTerms: [],
    detectedTerms: [], // { ...entry, timestampSec, timestampStr, detectedAt }
    termCooldown: new Map(), // term -> lastDetectedMs
    activeTab: 'live', // 'live' | 'saved' | 'dictionary'
    minimized: false,
    currentVideoId: null,
    lastCaptionText: '',
    captionObserver: null,
    captionPollTimer: null,
    captionRetryTimers: [],
    speechRecognition: null,
    listeningStatus: 'idle', // 'idle' | 'listening' | 'no-captions' | 'error'
    onlineInFlight: new Set()
  };

  let hostEl = null;
  let shadow = null;

  // ---------- Helpers ----------
  function getVideoIdFromUrl() {
    try {
      const url = new URL(window.location.href);
      if (url.pathname === '/watch') return url.searchParams.get('v');
      if (url.pathname.startsWith('/live/')) return url.pathname.split('/live/')[1];
      if (url.pathname.startsWith('/shorts/')) return url.pathname.split('/shorts/')[1];
      return null;
    } catch {
      return null;
    }
  }

  function isVideoPage() {
    return Boolean(getVideoIdFromUrl());
  }

  function formatTimestamp(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  function getVideoElement() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ---------- Storage & Settings ----------
  async function loadStateFromStorage() {
    const data = await chrome.storage.local.get(['settings', 'savedTerms']);
    if (data.settings) {
      state.settings = { ...state.settings, ...data.settings };
    }
    if (Array.isArray(data.savedTerms)) {
      state.savedTerms = data.savedTerms;
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.settings) {
      state.settings = { ...state.settings, ...changes.settings.newValue };
      applySettingsChange();
    }
    if (changes.savedTerms) {
      state.savedTerms = Array.isArray(changes.savedTerms.newValue) ? changes.savedTerms.newValue : [];
      renderPanelBody();
    }
    if (changes.customTerms) {
      engine.refreshCustomTerms().then(() => renderPanelBody());
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'PODHELP_GET_STATUS') {
      sendResponse({
        onVideoPage: isVideoPage(),
        listeningStatus: state.listeningStatus,
        detectedCount: state.detectedTerms.length,
        savedCount: state.savedTerms.length,
        dictionaryCount: engine.entries.length
      });
      return true;
    }
    if (msg.type === 'PODHELP_OPEN_PANEL') {
      state.minimized = false;
      ensureUI();
      renderAll();
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === 'PODHELP_CLEAR_SESSION') {
      state.detectedTerms = [];
      state.termCooldown.clear();
      renderAll();
      sendResponse({ ok: true });
      return true;
    }
  });

  // ---------- Term Detection ----------
  async function processSpokenText(text) {
    if (!state.settings.enabled || !text) return;
    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned === state.lastCaptionText) return;
    state.lastCaptionText = cleaned;

    updateTicker(cleaned);

    const matched = engine.extractTerms(cleaned);
    for (const entry of matched) {
      recordDetectedTerm(entry);
    }

    if (state.settings.onlineFallback) {
      const unknownWords = engine.findComplexUnknownWords(cleaned);
      for (const word of unknownWords) {
        if (state.onlineInFlight.has(word)) continue;
        state.onlineInFlight.add(word);
        chrome.runtime.sendMessage({ type: 'LOOKUP_ONLINE_TERM', word }, (resp) => {
          state.onlineInFlight.delete(word);
          if (resp && resp.ok && resp.entry) {
            recordDetectedTerm(resp.entry);
          }
        });
      }
    }
  }

  function recordDetectedTerm(entry) {
    const key = entry.term.toLowerCase();
    const now = Date.now();
    const lastTime = state.termCooldown.get(key) || 0;
    if (now - lastTime < 25000) return; // 25s cooldown per term
    state.termCooldown.set(key, now);

    const video = getVideoElement();
    const timestampSec = video ? Math.floor(video.currentTime) : 0;

    // Remove older duplicate in current session feed so it moves to top cleanly
    state.detectedTerms = state.detectedTerms.filter((t) => t.term.toLowerCase() !== key);
    state.detectedTerms.unshift({
      ...entry,
      timestampSec,
      timestampStr: formatTimestamp(timestampSec),
      detectedAt: now
    });

    if (state.detectedTerms.length > 100) {
      state.detectedTerms.pop();
    }

    renderPanelBody();
    updateHeaderCount();
  }

  // ---------- Listeners (Captions & Mic) ----------
  function startListening() {
    stopListening();
    if (!state.settings.enabled || !isVideoPage()) {
      state.listeningStatus = 'idle';
      updateStatusIndicator();
      return;
    }

    if (state.settings.listenMode === 'microphone') {
      startMicrophoneListener();
    } else {
      startCaptionListener();
    }
  }

  function stopListening() {
    if (state.captionObserver) {
      state.captionObserver.disconnect();
      state.captionObserver = null;
    }
    if (state.captionPollTimer) {
      clearInterval(state.captionPollTimer);
      state.captionPollTimer = null;
    }
    if (state.captionRetryTimers.length) {
      state.captionRetryTimers.forEach((t) => clearTimeout(t));
      state.captionRetryTimers = [];
    }
    if (state.speechRecognition) {
      try {
        state.speechRecognition.onend = null;
        state.speechRecognition.stop();
      } catch {
        // ignore
      }
      state.speechRecognition = null;
    }
  }

  function tryEnableYouTubeCaptions() {
    if (!state.settings.autoEnableCaptions) return;
    const ccBtn = document.querySelector('.ytp-subtitles-button');
    if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'false') {
      ccBtn.click();
    }
  }

  function readCurrentCaptions() {
    const segments = document.querySelectorAll('.ytp-caption-segment');
    if (!segments || segments.length === 0) return;
    const text = Array.from(segments)
      .map((el) => el.textContent)
      .join(' ')
      .trim();
    if (text) {
      state.listeningStatus = 'listening';
      updateStatusIndicator();
      processSpokenText(text);
    }
  }

  function startCaptionListener() {
    const player = document.querySelector('#movie_player') || document.body;
    tryEnableYouTubeCaptions();

    state.listeningStatus = 'listening';
    updateStatusIndicator();

    // Retry enabling captions if player controls mount slightly after navigation
    state.captionRetryTimers.push(
      setTimeout(() => { if (!state.lastCaptionText) tryEnableYouTubeCaptions(); }, 1500),
      setTimeout(() => { if (!state.lastCaptionText) tryEnableYouTubeCaptions(); }, 3500),
      setTimeout(() => {
        if (!state.lastCaptionText) {
          updateTicker('Waiting for captions — click CC on YouTube or switch to Mic mode');
        }
      }, 5000)
    );

    state.captionObserver = new MutationObserver(() => {
      readCurrentCaptions();
    });

    state.captionObserver.observe(player, {
      childList: true,
      subtree: true,
      characterData: true
    });

    // Polling safety net in case player DOM is replaced after initial mount
    state.captionPollTimer = setInterval(readCurrentCaptions, 500);

    readCurrentCaptions();
  }

  function startMicrophoneListener() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      state.listeningStatus = 'error';
      updateStatusIndicator();
      updateTicker('Speech recognition is not supported in this browser.');
      return;
    }

    const recognition = new SpeechRec();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';

    recognition.onstart = () => {
      state.listeningStatus = 'listening';
      updateStatusIndicator();
    };

    recognition.onresult = (event) => {
      let transcript = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript + ' ';
      }
      if (transcript.trim()) {
        processSpokenText(transcript);
      }
    };

    recognition.onerror = () => {
      state.listeningStatus = 'error';
      updateStatusIndicator();
    };

    recognition.onend = () => {
      if (state.settings.enabled && state.settings.listenMode === 'microphone' && isVideoPage()) {
        try {
          recognition.start();
        } catch {
          // ignore restart race
        }
      }
    };

    try {
      recognition.start();
      state.speechRecognition = recognition;
    } catch {
      state.listeningStatus = 'error';
      updateStatusIndicator();
    }
  }

  // ---------- Saved Terms ----------
  function isTermSaved(term) {
    const key = term.toLowerCase();
    return state.savedTerms.some((t) => t.term.toLowerCase() === key);
  }

  async function toggleSaveTerm(entry) {
    const key = entry.term.toLowerCase();
    let next;
    if (isTermSaved(entry.term)) {
      next = state.savedTerms.filter((t) => t.term.toLowerCase() !== key);
    } else {
      next = [
        {
          term: entry.term,
          phonetic: entry.phonetic || '',
          partOfSpeech: entry.partOfSpeech || '',
          category: entry.category || 'Custom',
          meaning: entry.meaning,
          example: entry.example || ''
        },
        ...state.savedTerms
      ];
    }
    state.savedTerms = next;
    await chrome.storage.local.set({ savedTerms: next });
    renderPanelBody();
  }

  async function addCustomDictionaryTerm(term, meaning, category) {
    const cleanTerm = term.trim();
    const cleanMeaning = meaning.trim();
    if (!cleanTerm || !cleanMeaning) return false;

    const { customTerms = [] } = await chrome.storage.local.get('customTerms');
    const newEntry = {
      term: cleanTerm,
      phonetic: '',
      partOfSpeech: 'term',
      category: category.trim() || 'Custom',
      meaning: cleanMeaning,
      example: ''
    };
    const filtered = customTerms.filter((t) => t.term.toLowerCase() !== cleanTerm.toLowerCase());
    await chrome.storage.local.set({ customTerms: [newEntry, ...filtered] });
    await engine.refreshCustomTerms();
    return true;
  }

  // ---------- Shadow DOM UI ----------
  function ensureUI() {
    if (!isVideoPage() || !state.settings.enabled) {
      removeUI();
      return;
    }
    if (hostEl && document.body.contains(hostEl)) return;

    hostEl = document.createElement('div');
    hostEl.id = 'podhelp-host';
    hostEl.style.cssText = 'position:fixed;top:72px;right:18px;z-index:2147483000;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
    shadow = hostEl.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        .panel {
          width: 356px;
          max-height: calc(100vh - 96px);
          display: flex;
          flex-direction: column;
          background: rgba(17, 19, 28, 0.94);
          backdrop-filter: blur(16px);
          -webkit-backdrop-filter: blur(16px);
          color: #f1f5f9;
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 16px;
          box-shadow: 0 20px 45px rgba(0, 0, 0, 0.55);
          overflow: hidden;
          font-size: 13px;
        }
        .panel.hidden { display: none; }
        .pill {
          display: none;
          align-items: center;
          gap: 8px;
          padding: 9px 14px;
          border-radius: 999px;
          background: linear-gradient(135deg, #6366f1, #9333ea);
          color: #fff;
          font-weight: 600;
          font-size: 13px;
          cursor: pointer;
          border: 1px solid rgba(255,255,255,0.2);
          box-shadow: 0 10px 25px rgba(99, 102, 241, 0.45);
        }
        .pill.visible { display: inline-flex; }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 12px 14px;
          background: linear-gradient(135deg, rgba(99, 102, 241, 0.22), rgba(168, 85, 247, 0.16));
          border-bottom: 1px solid rgba(148, 163, 184, 0.16);
          cursor: grab;
          user-select: none;
        }
        .header:active { cursor: grabbing; }
        .brand {
          display: flex;
          align-items: center;
          gap: 8px;
          font-weight: 700;
          font-size: 14px;
          letter-spacing: -0.01em;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #22c55e;
          box-shadow: 0 0 8px #22c55e;
          animation: pulse 1.6s infinite;
        }
        .dot.idle { background: #94a3b8; box-shadow: none; animation: none; }
        .dot.error { background: #ef4444; box-shadow: 0 0 8px #ef4444; animation: none; }
        @keyframes pulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.45; transform: scale(0.85); }
        }
        .mode-badge {
          font-size: 10px;
          font-weight: 600;
          text-transform: uppercase;
          letter-spacing: 0.04em;
          padding: 2px 7px;
          border-radius: 999px;
          background: rgba(99, 102, 241, 0.25);
          color: #c7d2fe;
          border: 1px solid rgba(99, 102, 241, 0.4);
        }
        .header-actions {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .icon-btn {
          background: rgba(255, 255, 255, 0.07);
          border: none;
          color: #cbd5e1;
          width: 26px;
          height: 26px;
          border-radius: 8px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 14px;
          transition: background 0.15s, color 0.15s;
        }
        .icon-btn:hover { background: rgba(255, 255, 255, 0.16); color: #fff; }
        .ticker {
          padding: 7px 14px;
          font-size: 11px;
          color: #94a3b8;
          background: rgba(15, 23, 42, 0.65);
          border-bottom: 1px solid rgba(148, 163, 184, 0.12);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .tabs {
          display: flex;
          padding: 6px 10px 0;
          gap: 4px;
          border-bottom: 1px solid rgba(148, 163, 184, 0.14);
          background: rgba(15, 23, 42, 0.35);
        }
        .tab {
          flex: 1;
          background: transparent;
          border: none;
          color: #94a3b8;
          font-size: 12px;
          font-weight: 600;
          padding: 8px 6px;
          cursor: pointer;
          border-bottom: 2px solid transparent;
          transition: color 0.15s, border-color 0.15s;
        }
        .tab:hover { color: #e2e8f0; }
        .tab.active {
          color: #a5b4fc;
          border-bottom-color: #818cf8;
        }
        .body {
          padding: 10px 12px;
          overflow-y: auto;
          flex: 1;
          display: flex;
          flex-direction: column;
          gap: 9px;
          min-height: 220px;
          max-height: 460px;
        }
        .body::-webkit-scrollbar { width: 5px; }
        .body::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.28); border-radius: 999px; }
        .card {
          background: rgba(30, 41, 59, 0.72);
          border: 1px solid rgba(148, 163, 184, 0.15);
          border-radius: 12px;
          padding: 10px 12px;
          transition: border-color 0.15s, transform 0.15s;
        }
        .card:hover { border-color: rgba(129, 140, 248, 0.45); }
        .card-top {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 8px;
          margin-bottom: 4px;
        }
        .term-title {
          font-size: 14px;
          font-weight: 700;
          color: #f8fafc;
          text-transform: capitalize;
        }
        .meta {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 6px;
          margin-bottom: 6px;
          font-size: 11px;
          color: #94a3b8;
        }
        .cat-badge {
          background: rgba(168, 85, 247, 0.18);
          color: #d8b4fe;
          border: 1px solid rgba(168, 85, 247, 0.35);
          padding: 1px 6px;
          border-radius: 6px;
          font-size: 10px;
          font-weight: 600;
        }
        .time-badge {
          background: rgba(56, 189, 248, 0.15);
          color: #7dd3fc;
          border: 1px solid rgba(56, 189, 248, 0.3);
          padding: 1px 6px;
          border-radius: 6px;
          font-size: 10px;
          font-weight: 600;
          cursor: pointer;
        }
        .time-badge:hover { background: rgba(56, 189, 248, 0.28); }
        .meaning {
          font-size: 12.5px;
          line-height: 1.45;
          color: #e2e8f0;
        }
        .example {
          margin-top: 6px;
          font-size: 11.5px;
          color: #94a3b8;
          font-style: italic;
          border-left: 2px solid rgba(129, 140, 248, 0.5);
          padding-left: 7px;
        }
        .star-btn {
          background: transparent;
          border: none;
          cursor: pointer;
          font-size: 15px;
          color: #64748b;
          padding: 2px;
          line-height: 1;
        }
        .star-btn.saved { color: #fbbf24; }
        .empty {
          text-align: center;
          padding: 28px 16px;
          color: #94a3b8;
          line-height: 1.5;
          font-size: 12.5px;
        }
        .empty strong { color: #e2e8f0; display: block; margin-bottom: 4px; font-size: 13.5px; }
        .search-box {
          width: 100%;
          padding: 8px 10px;
          border-radius: 9px;
          border: 1px solid rgba(148, 163, 184, 0.25);
          background: rgba(15, 23, 42, 0.8);
          color: #f8fafc;
          font-size: 12.5px;
          outline: none;
        }
        .search-box:focus { border-color: #818cf8; }
        .add-form {
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding: 9px;
          background: rgba(15, 23, 42, 0.65);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 10px;
        }
        .add-row { display: flex; gap: 6px; }
        .btn-primary {
          background: linear-gradient(135deg, #6366f1, #9333ea);
          color: #fff;
          border: none;
          border-radius: 8px;
          padding: 7px 12px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
        }
        .btn-primary:hover { opacity: 0.92; }
      </style>

      <button class="pill" id="podhelp-pill">
        <span class="dot"></span>
        <span>PodHelp</span>
        <span id="pill-count">0</span>
      </button>

      <div class="panel" id="podhelp-panel">
        <div class="header" id="podhelp-drag-handle">
          <div class="brand">
            <span class="dot" id="status-dot"></span>
            <span>PodHelp</span>
            <span class="mode-badge" id="mode-badge">Captions</span>
          </div>
          <div class="header-actions">
            <button class="icon-btn" id="btn-clear" title="Clear session terms">↺</button>
            <button class="icon-btn" id="btn-minimize" title="Minimize">─</button>
            <button class="icon-btn" id="btn-close" title="Turn off PodHelp">✕</button>
          </div>
        </div>
        <div class="ticker" id="podhelp-ticker">Listening for podcast terminology...</div>
        <div class="tabs">
          <button class="tab active" data-tab="live">Live (<span id="live-count">0</span>)</button>
          <button class="tab" data-tab="saved">Saved (<span id="saved-count">0</span>)</button>
          <button class="tab" data-tab="dictionary">Dictionary</button>
        </div>
        <div class="body" id="podhelp-body"></div>
      </div>
    `;

    document.body.appendChild(hostEl);
    bindUIEvents();
    makeDraggable();
    renderAll();
  }

  function removeUI() {
    if (hostEl && hostEl.parentNode) {
      hostEl.parentNode.removeChild(hostEl);
    }
    hostEl = null;
    shadow = null;
  }

  function bindUIEvents() {
    shadow.getElementById('btn-minimize').addEventListener('click', () => {
      state.minimized = true;
      syncMinimizedState();
    });
    shadow.getElementById('podhelp-pill').addEventListener('click', () => {
      state.minimized = false;
      syncMinimizedState();
    });
    shadow.getElementById('btn-close').addEventListener('click', async () => {
      state.settings.enabled = false;
      await chrome.storage.local.set({ settings: state.settings });
      stopListening();
      removeUI();
    });
    shadow.getElementById('btn-clear').addEventListener('click', () => {
      state.detectedTerms = [];
      state.termCooldown.clear();
      renderAll();
    });

    shadow.querySelectorAll('.tab').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        state.activeTab = tabBtn.dataset.tab;
        shadow.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === tabBtn));
        renderPanelBody();
      });
    });
  }

  function makeDraggable() {
    const handle = shadow.getElementById('podhelp-drag-handle');
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origRight = 18;
    let origTop = 72;

    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = hostEl.getBoundingClientRect();
      origTop = rect.top;
      origRight = window.innerWidth - rect.right;
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging || !hostEl) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const newTop = Math.max(12, Math.min(window.innerHeight - 80, origTop + dy));
      const newRight = Math.max(12, Math.min(window.innerWidth - 370, origRight - dx));
      hostEl.style.top = `${newTop}px`;
      hostEl.style.right = `${newRight}px`;
    });

    window.addEventListener('mouseup', () => {
      dragging = false;
    });
  }

  function syncMinimizedState() {
    if (!shadow) return;
    shadow.getElementById('podhelp-panel').classList.toggle('hidden', state.minimized);
    shadow.getElementById('podhelp-pill').classList.toggle('visible', state.minimized);
  }

  function updateStatusIndicator() {
    if (!shadow) return;
    const dot = shadow.getElementById('status-dot');
    const badge = shadow.getElementById('mode-badge');
    dot.className = 'dot';
    if (state.listeningStatus === 'idle') dot.classList.add('idle');
    if (state.listeningStatus === 'error') dot.classList.add('error');
    badge.textContent = state.settings.listenMode === 'microphone' ? 'Mic' : 'Captions';
  }

  function updateTicker(text) {
    if (!shadow) return;
    const el = shadow.getElementById('podhelp-ticker');
    if (el) el.textContent = `“${text}”`;
  }

  function updateHeaderCount() {
    if (!shadow) return;
    shadow.getElementById('live-count').textContent = state.detectedTerms.length;
    shadow.getElementById('saved-count').textContent = state.savedTerms.length;
    shadow.getElementById('pill-count').textContent = state.detectedTerms.length;
  }

  function renderAll() {
    if (!shadow) return;
    syncMinimizedState();
    updateStatusIndicator();
    updateHeaderCount();
    renderPanelBody();
  }

  function createCardHTML(item, showTimestamp) {
    const saved = isTermSaved(item.term);
    return `
      <div class="card" data-term="${escapeHtml(item.term)}">
        <div class="card-top">
          <div>
            <div class="term-title">${escapeHtml(item.term)}</div>
          </div>
          <button class="star-btn ${saved ? 'saved' : ''}" data-action="star" title="${saved ? 'Remove from Saved' : 'Save word'}">
            ${saved ? '★' : '☆'}
          </button>
        </div>
        <div class="meta">
          ${item.phonetic ? `<span>${escapeHtml(item.phonetic)}</span>` : ''}
          ${item.partOfSpeech ? `<span>• ${escapeHtml(item.partOfSpeech)}</span>` : ''}
          ${item.category ? `<span class="cat-badge">${escapeHtml(item.category)}</span>` : ''}
          ${showTimestamp && item.timestampStr ? `<span class="time-badge" data-action="seek" data-sec="${item.timestampSec}" title="Jump to this moment">${escapeHtml(item.timestampStr)}</span>` : ''}
        </div>
        <div class="meaning">${escapeHtml(item.meaning)}</div>
        ${item.example ? `<div class="example">“${escapeHtml(item.example)}”</div>` : ''}
      </div>
    `;
  }

  function renderPanelBody() {
    if (!shadow) return;
    updateHeaderCount();
    const body = shadow.getElementById('podhelp-body');

    if (state.activeTab === 'live') {
      if (state.detectedTerms.length === 0) {
        body.innerHTML = `
          <div class="empty">
            <strong>Listening to the podcast...</strong>
            Heavy terminology and meanings will appear here automatically as they are spoken.
            ${state.settings.listenMode === 'captions' ? '<br><br>Tip: Make sure YouTube captions (CC) are turned on.' : ''}
          </div>
        `;
        return;
      }
      body.innerHTML = state.detectedTerms.map((t) => createCardHTML(t, true)).join('');
      attachCardHandlers(body, state.detectedTerms);
      return;
    }

    if (state.activeTab === 'saved') {
      if (state.savedTerms.length === 0) {
        body.innerHTML = `
          <div class="empty">
            <strong>No saved words yet</strong>
            Click ☆ on any term to bookmark it to your personal study list.
          </div>
        `;
        return;
      }
      body.innerHTML = state.savedTerms.map((t) => createCardHTML(t, false)).join('');
      attachCardHandlers(body, state.savedTerms);
      return;
    }

    if (state.activeTab === 'dictionary') {
      body.innerHTML = `
        <input type="text" class="search-box" id="dict-search" placeholder="Search ${engine.entries.length} dictionary terms..." />
        <div class="add-form">
          <div class="add-row">
            <input type="text" class="search-box" id="add-term-input" placeholder="New term (e.g. solipsism)" />
            <input type="text" class="search-box" id="add-cat-input" placeholder="Category" style="max-width:105px;" />
          </div>
          <div class="add-row">
            <input type="text" class="search-box" id="add-meaning-input" placeholder="Meaning..." />
            <button class="btn-primary" id="add-term-btn">Save</button>
          </div>
        </div>
        <div id="dict-results" style="display:flex;flex-direction:column;gap:8px;"></div>
      `;

      const resultsEl = shadow.getElementById('dict-results');
      const renderDictResults = (q) => {
        const list = engine.search(q).slice(0, 30);
        resultsEl.innerHTML = list.length
          ? list.map((t) => createCardHTML(t, false)).join('')
          : '<div class="empty">No matching terms found.</div>';
        attachCardHandlers(resultsEl, list);
      };

      renderDictResults('');
      shadow.getElementById('dict-search').addEventListener('input', (e) => {
        renderDictResults(e.target.value);
      });

      shadow.getElementById('add-term-btn').addEventListener('click', async () => {
        const termVal = shadow.getElementById('add-term-input').value;
        const catVal = shadow.getElementById('add-cat-input').value;
        const meaningVal = shadow.getElementById('add-meaning-input').value;
        const ok = await addCustomDictionaryTerm(termVal, meaningVal, catVal);
        if (ok) {
          shadow.getElementById('add-term-input').value = '';
          shadow.getElementById('add-cat-input').value = '';
          shadow.getElementById('add-meaning-input').value = '';
          renderDictResults(shadow.getElementById('dict-search').value);
        }
      });
    }
  }

  function attachCardHandlers(container, list) {
    container.querySelectorAll('.card').forEach((cardEl) => {
      const termName = cardEl.dataset.term;
      const entry = list.find((e) => e.term === termName);
      const starBtn = cardEl.querySelector('[data-action="star"]');
      if (starBtn && entry) {
        starBtn.addEventListener('click', () => toggleSaveTerm(entry));
      }
      const seekBtn = cardEl.querySelector('[data-action="seek"]');
      if (seekBtn) {
        seekBtn.addEventListener('click', () => {
          const video = getVideoElement();
          const sec = Number(seekBtn.dataset.sec || 0);
          if (video) {
            video.currentTime = sec;
            video.play().catch(() => {});
          }
        });
      }
    });
  }

  function applySettingsChange() {
    if (!state.settings.enabled || !isVideoPage()) {
      stopListening();
      removeUI();
      return;
    }
    ensureUI();
    startListening();
    renderAll();
  }

  // ---------- Navigation & Boot ----------
  function handleNavigation() {
    const newId = getVideoIdFromUrl();
    if (newId !== state.currentVideoId) {
      state.currentVideoId = newId;
      state.detectedTerms = [];
      state.termCooldown.clear();
      state.lastCaptionText = '';
      if (newId && state.settings.enabled) {
        ensureUI();
        startListening();
        renderAll();
      } else {
        stopListening();
        removeUI();
      }
    }
  }

  async function boot() {
    await engine.init();
    await loadStateFromStorage();
    handleNavigation();

    window.addEventListener('yt-navigate-finish', handleNavigation);
    setInterval(handleNavigation, 1500);
  }

  boot();
})();
