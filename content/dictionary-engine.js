// PodHelp Dictionary Engine
// Loads the local project dictionary (data/dictionary.json) + user custom terms,
// and detects heavy terminology in real-time spoken text.

class PodHelpDictionaryEngine {
  constructor() {
    this.entries = [];
    this.singleWordMap = new Map();
    this.multiWordEntries = [];
    this.onlineCache = {};
    this.loaded = false;

    // Common everyday long words to skip if online fallback is enabled
    this.commonStopWords = new Set([
      'something', 'everything', 'anything', 'nothing', 'everyone', 'someone',
      'important', 'different', 'understand', 'understanding', 'actually',
      'basically', 'probably', 'definitely', 'obviously', 'seriously',
      'interesting', 'interested', 'beginning', 'following', 'question',
      'questions', 'because', 'through', 'between', 'without', 'another',
      'remember', 'together', 'whatever', 'whenever', 'wherever', 'listening',
      'watching', 'speaking', 'talking', 'thinking', 'happening', 'sometimes',
      'yesterday', 'tomorrow', 'wonderful', 'beautiful', 'completely',
      'especially', 'absolutely', 'literally', 'generally', 'certainly',
      'situation', 'community', 'government', 'experience', 'technology',
      'education', 'information', 'president', 'interview', 'subscribe',
      'podcasting', 'youtube', 'morning', 'evening', 'tonight', 'actually',
      'usually', 'friends', 'minutes', 'seconds', 'hundred', 'thousand',
      'million', 'billion', 'percent', 'company', 'country', 'problem',
      'process', 'program', 'project', 'example', 'history', 'science',
      'english', 'channel', 'episode', 'welcome', 'comment', 'support',
      'started', 'believe', 'nothing', 'against', 'already', 'working',
      'getting', 'looking', 'feeling', 'playing', 'running', 'however',
      'whether', 'perhaps', 'someone', 'anyone', 'several', 'certain',
      'special', 'general', 'natural', 'popular', 'awesome', 'amazing',
      'perfect', 'helpful', 'telling', 'calling', 'showing', 'putting'
    ]);
  }

  async init() {
    if (this.loaded) return;
    const url = chrome.runtime.getURL('data/dictionary.json');
    const res = await fetch(url);
    const baseEntries = await res.json();

    const stored = await chrome.storage.local.get(['customTerms', 'onlineCache']);
    const customTerms = Array.isArray(stored.customTerms) ? stored.customTerms : [];
    this.onlineCache = stored.onlineCache || {};

    this.rebuildIndexes([...baseEntries, ...customTerms]);
    this.loaded = true;
  }

  rebuildIndexes(allEntries) {
    this.entries = allEntries;
    this.singleWordMap.clear();
    this.multiWordEntries = [];

    for (const entry of allEntries) {
      const normalized = entry.term.trim().toLowerCase();
      if (normalized.includes(' ') || normalized.includes('-')) {
        this.multiWordEntries.push({ normalized, entry });
        // Also index hyphenated single-like tokens if helpful
        if (!normalized.includes(' ')) {
          this.singleWordMap.set(normalized, entry);
        }
      } else {
        this.singleWordMap.set(normalized, entry);
      }
    }

    // Match longest multi-word phrases first
    this.multiWordEntries.sort((a, b) => b.normalized.length - a.normalized.length);
  }

  async refreshCustomTerms() {
    const url = chrome.runtime.getURL('data/dictionary.json');
    const res = await fetch(url);
    const baseEntries = await res.json();
    const { customTerms = [] } = await chrome.storage.local.get('customTerms');
    this.rebuildIndexes([...baseEntries, ...(Array.isArray(customTerms) ? customTerms : [])]);
  }

  normalizeCandidate(word) {
    const w = word.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
    if (!w) return [];
    const candidates = [w];
    if (w.endsWith('s') && w.length > 4) candidates.push(w.slice(0, -1));
    if (w.endsWith('es') && w.length > 5) candidates.push(w.slice(0, -2));
    if (w.endsWith('ies') && w.length > 5) candidates.push(w.slice(0, -3) + 'y');
    if (w.endsWith('ied') && w.length > 5) candidates.push(w.slice(0, -3) + 'y');
    if (w.endsWith('ally') && w.length > 6) candidates.push(w.slice(0, -4));
    if (w.endsWith('ly') && w.length > 5) {
      candidates.push(w.slice(0, -2));
      candidates.push(w.slice(0, -2) + 'e');
    }
    if (w.endsWith('ed') && w.length > 5) {
      candidates.push(w.slice(0, -2));
      candidates.push(w.slice(0, -1));
    }
    if (w.endsWith('ing') && w.length > 6) {
      candidates.push(w.slice(0, -3));
      candidates.push(w.slice(0, -3) + 'e');
    }
    return candidates;
  }

  extractTerms(rawText) {
    if (!rawText || !this.loaded) return [];
    const lower = rawText.toLowerCase();
    const matched = [];
    const seen = new Set();

    // 1. Multi-word terminology
    for (const item of this.multiWordEntries) {
      const escaped = item.normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`\\b${escaped}\\b`, 'i');
      if (regex.test(lower)) {
        const key = item.entry.term.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          matched.push(item.entry);
        }
      }
    }

    // 2. Single-word terminology
    const tokens = lower.split(/[^a-z-]+/).filter(Boolean);
    for (const token of tokens) {
      const candidates = this.normalizeCandidate(token);
      for (const cand of candidates) {
        const entry = this.singleWordMap.get(cand);
        if (entry) {
          const key = entry.term.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            matched.push(entry);
          }
          break;
        }
      }
    }

    return matched;
  }

  findComplexUnknownWords(rawText) {
    if (!rawText) return [];
    const tokens = rawText.toLowerCase().split(/[^a-z]+/).filter(Boolean);
    const candidates = [];
    for (const token of tokens) {
      if (token.length < 7) continue;
      if (this.commonStopWords.has(token)) continue;
      if (this.singleWordMap.has(token)) continue;
      if (!candidates.includes(token)) {
        candidates.push(token);
      }
    }
    return candidates.slice(0, 2); // limit rate per caption chunk
  }

  search(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return this.entries;
    return this.entries.filter(
      (e) =>
        e.term.toLowerCase().includes(q) ||
        e.meaning.toLowerCase().includes(q) ||
        (e.category && e.category.toLowerCase().includes(q))
    );
  }
}

window.PodHelpDictionaryEngine = PodHelpDictionaryEngine;
