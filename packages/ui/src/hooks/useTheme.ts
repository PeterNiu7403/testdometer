import { useCallback, useEffect, useRef, useState } from 'react';

export type ThemeMode = 'dark' | 'light';

const STORAGE_KEY = 'testdometer:theme';

function readInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') {
    return 'dark';
  }
  const stored = window.localStorage.getItem(STORAGE_KEY);
  if (stored === 'light' || stored === 'dark') {
    return stored;
  }
  return 'dark';
}

export function useTheme() {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const mountedRef = useRef(false);

  useEffect(() => {
    const root = document.documentElement;
    const isSwitch = mountedRef.current;
    mountedRef.current = true;

    let raf1 = 0;
    let raf2 = 0;

    if (isSwitch) {
      root.classList.add('td-no-transitions');
    }

    if (theme === 'dark') {
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.classList.remove('dark');
      root.classList.add('light');
    }

    if (isSwitch) {
      // Force synchronous style/layout flush so custom-property values commit immediately
      void root.offsetHeight;
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          root.classList.remove('td-no-transitions');
        });
      });
    }

    try {
      window.localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // Ignore storage failures in private webviews
    }

    return () => {
      if (raf1) window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      root.classList.remove('td-no-transitions');
    };
  }, [theme]);

  // Live cross-window sync between main window (/) and menu bar popover (#/popover)
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY && (e.newValue === 'dark' || e.newValue === 'light')) {
        setTheme(e.newValue);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  return { theme, setTheme, toggleTheme };
}
