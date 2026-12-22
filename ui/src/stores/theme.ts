/*
 * Copyright (c) 2026 Pingolin LLC
 * This file is part of Pingolin Track.
 *
 * Pingolin Track is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * Pingolin Track is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with Pingolin Track. If not, see <https://www.gnu.org/licenses/>.
 */

import { createSignal, createEffect } from 'solid-js';

export type Theme = 'light' | 'dark' | 'system';

const THEME_KEY = 'pingolin-theme';

// Get the system preference
function getSystemTheme(): 'light' | 'dark' {
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

// Get stored theme or default to system
function getStoredTheme(): Theme {
  if (typeof localStorage !== 'undefined') {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored;
    }
  }
  return 'system';
}

// Apply theme to document using .dark class (matching auth)
function applyTheme(theme: Theme) {
  const effectiveTheme = theme === 'system' ? getSystemTheme() : theme;

  if (effectiveTheme === 'dark') {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }
}

const [theme, setThemeSignal] = createSignal<Theme>(getStoredTheme());

// Track effective theme (resolved from system preference)
const [effectiveTheme, setEffectiveTheme] = createSignal<'light' | 'dark'>(
  theme() === 'system' ? getSystemTheme() : theme() as 'light' | 'dark'
);

// Update effective theme when theme or system preference changes
function updateEffectiveTheme() {
  const current = theme();
  const effective = current === 'system' ? getSystemTheme() : current;
  setEffectiveTheme(effective);
  applyTheme(current);
}

// Apply theme on changes
createEffect(() => {
  theme(); // Track theme signal
  updateEffectiveTheme();
});

// Listen for system preference changes
if (typeof window !== 'undefined' && window.matchMedia) {
  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  mediaQuery.addEventListener('change', () => {
    if (theme() === 'system') {
      updateEffectiveTheme();
    }
  });
}

// Listen for storage changes (cross-tab sync when theme changes in auth)
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY && e.newValue) {
      const newTheme = e.newValue as Theme;
      if (newTheme === 'light' || newTheme === 'dark' || newTheme === 'system') {
        setThemeSignal(newTheme);
      }
    }
  });
}

export const themeStore = {
  theme,
  effectiveTheme,

  isDark: () => effectiveTheme() === 'dark',

  setTheme: (newTheme: Theme) => {
    setThemeSignal(newTheme);
    localStorage.setItem(THEME_KEY, newTheme);
  },
};
