import { useState, useEffect, useCallback } from 'react';

export type Theme = 'dark' | 'light';
export type ThemeMode = 'dark' | 'light' | 'system';

function resolveSystemTheme(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'dark';
  }
}

function readInitialThemeMode(): ThemeMode {
  try {
    const params = new URLSearchParams(window.location.search);
    const urlTheme = params.get('theme');
    if (urlTheme === 'dark' || urlTheme === 'light') return urlTheme;

    const savedMode = localStorage.getItem('airbridge_theme_mode');
    if (savedMode === 'dark' || savedMode === 'light' || savedMode === 'system') {
      return savedMode;
    }

    const saved = localStorage.getItem('airbridge_theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {}
  return 'dark';
}

export function useTheme() {
  const [themeMode, setThemeModeState] = useState<ThemeMode>(readInitialThemeMode);
  const [systemTheme, setSystemTheme] = useState<Theme>(resolveSystemTheme);

  const theme: Theme = themeMode === 'system' ? systemTheme : themeMode;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => {
      setSystemTheme(e.matches ? 'dark' : 'light');
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handleChange);
      return () => mq.removeEventListener('change', handleChange);
    }
    mq.addListener(handleChange);
    return () => mq.removeListener(handleChange);
  }, []);

  const applyTheme = useCallback((targetTheme: Theme, mode: ThemeMode) => {
    const root = document.documentElement;
    if (targetTheme === 'dark') {
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.classList.remove('dark');
      root.classList.add('light');
    }

    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    if (metaThemeColor) {
      metaThemeColor.setAttribute('content', targetTheme === 'dark' ? '#0A0B0E' : '#F2F4F7');
    }

    try {
      localStorage.setItem('airbridge_theme', targetTheme);
      localStorage.setItem('airbridge_theme_mode', mode);
    } catch {}
  }, []);

  useEffect(() => {
    applyTheme(theme, themeMode);
  }, [theme, themeMode, applyTheme]);

  const toggleTheme = useCallback(() => {
    setThemeModeState((prev) => {
      const current = prev === 'system' ? resolveSystemTheme() : prev;
      return current === 'dark' ? 'light' : 'dark';
    });
  }, []);

  const setTheme = useCallback((newTheme: Theme) => {
    setThemeModeState(newTheme);
  }, []);

  const setThemeMode = useCallback((nextMode: ThemeMode) => {
    setThemeModeState(nextMode);
  }, []);

  return {
    theme,
    themeMode,
    isDark: theme === 'dark',
    toggleTheme,
    setTheme,
    setThemeMode,
  };
}
