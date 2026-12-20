// Initialize theme and locale/direction early to avoid flash of wrong background or layout direction
try {
  const savedTheme = localStorage.getItem('airbridge_theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  if (savedTheme === 'light' || (!savedTheme && !prefersDark)) {
    document.documentElement.classList.remove('dark');
    document.documentElement.classList.add('light');
  } else {
    document.documentElement.classList.remove('light');
    document.documentElement.classList.add('dark');
  }
} catch {}

try {
  const SUPPORTED = {
    en: 'en',
    es: 'es',
    fr: 'fr',
    de: 'de',
    'zh-hans': 'zh-Hans',
    ja: 'ja',
    hi: 'hi',
    ar: 'ar',
  };
  const matchTag = (tag) => {
    if (!tag || typeof tag !== 'string') return null;
    const norm = tag.trim().replace(/_/g, '-').toLowerCase();
    if (!norm) return null;
    if (SUPPORTED[norm]) return SUPPORTED[norm];
    if (norm === 'zh' || norm.startsWith('zh-hans') || norm === 'zh-cn' || norm === 'zh-sg') {
      return 'zh-Hans';
    }
    const base = norm.split('-')[0];
    if (base === 'zh') return 'zh-Hans';
    return SUPPORTED[base] || null;
  };

  let pref = 'auto';
  const rawPrefs = localStorage.getItem('airbridge_ui_prefs');
  if (rawPrefs) {
    const parsed = JSON.parse(rawPrefs);
    if (parsed && typeof parsed.language === 'string') {
      pref = parsed.language;
    }
  }

  let resolved = pref !== 'auto' ? matchTag(pref) : null;
  if (!resolved) {
    const langs = Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : (navigator.language ? [navigator.language] : []);
    for (let i = 0; i < langs.length; i++) {
      const m = matchTag(langs[i]);
      if (m) {
        resolved = m;
        break;
      }
    }
  }
  resolved = resolved || 'en';
  document.documentElement.lang = resolved;
  document.documentElement.dir = resolved === 'ar' ? 'rtl' : 'ltr';
} catch {}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
