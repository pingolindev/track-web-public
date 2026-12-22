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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The start-up page reads the preferences alongside the session check and
 * reads them again only when that first read got no answer (App.tsx). So the
 * read says whether the server answered, and a read that didn't changes
 * nothing.
 */

vi.mock('./theme', () => ({ themeStore: { setTheme: vi.fn() } }));

import { preferencesStore } from './preferences';
import { themeStore } from './theme';

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

beforeEach(() => {
  preferencesStore.setLocale('en');
  preferencesStore.setTimeFormat('12h');
  vi.mocked(themeStore.setTheme).mockClear();
});

afterEach(() => vi.unstubAllGlobals());

describe('the preferences read', () => {
  it('answered: true, and what it says is in use', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, { success: true, data: { language: 'de', time_format: '24h', theme: 'dark' } })));
    expect(await preferencesStore.fetchPreferences()).toBe(true);
    expect(preferencesStore.locale()).toBe('de');
    expect(preferencesStore.timeFormat()).toBe('24h');
    expect(themeStore.setTheme).toHaveBeenCalledWith('dark');
  });

  it('refused (no session yet): false, and nothing changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(401, { success: false })));
    expect(await preferencesStore.fetchPreferences()).toBe(false);
    expect(preferencesStore.locale()).toBe('en');
    expect(themeStore.setTheme).not.toHaveBeenCalled();
  });

  it('no answer at all: false', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    expect(await preferencesStore.fetchPreferences()).toBe(false);
  });
});
