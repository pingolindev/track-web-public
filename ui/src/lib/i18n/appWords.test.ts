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

import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { appWords, setAppWords } from './appWords';
import { translate, type Translate } from './translate';
import { readCode } from '../readCode.fixture';

const german: Translate = (key, params) => translate('de', key, params);
const SRC = join(__dirname, '..', '..');

/**
 * The failures libs and stores word themselves: apiClient's own fallbacks,
 * accountBinding's refusals, and the places and privacy stores' lines.
 * English until App.tsx installs the app's words; from then on, each failure
 * is worded in the app's language when it happens.
 */
describe('appWords', () => {
  afterEach(() => setAppWords(null));

  it('is English until the app installs its words', () => {
    expect(appWords('common.networkError')).toBe('Network error');
    expect(appWords('common.requestFailedStatus', { status: 503 })).toBe('Request failed with status 503');
  });

  it('follows the words installed, and goes back to English', () => {
    setAppWords(german);
    expect(appWords('common.networkError')).toBe(translate('de', 'common.networkError'));
    expect(appWords('common.networkError')).not.toBe('Network error');
    setAppWords(null);
    expect(appWords('common.networkError')).toBe('Network error');
  });

  it('is installed by App.tsx at module scope, with translateNow', () => {
    const app = readCode(join(SRC, 'App.tsx'));
    expect(app).toContain("import { setAppWords } from './lib/i18n/appWords';");
    expect(app).toMatch(/^setAppWords\(translateNow\);$/m);
  });
});

describe('the failures worded through appWords', () => {
  const SENTENCES = [
    'Signed out',
    'Request failed',
    'Request timed out',
    'Network error',
    'An unexpected error occurred',
    'Another account is signed in on this browser',
    'The account signed in could not be confirmed',
    'You can only edit places you own',
    "This place couldn't be read in this browser, so it wasn't changed.",
    'Could not read the current settings',
  ];

  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === 'locales' || name === 'node_modules' ? [] : sources(path);
      return /\.tsx?$/.test(name) && !/\.(test|spec)\./.test(name) ? [path] : [];
    });

  it('are spelled in en.json only, never left in the code to show in English', () => {
    const left = sources(SRC).flatMap((path) => {
      const text = readCode(path);
      const quoted = SENTENCES.flatMap((s) => ["'", '"', '`'].map((q) => `${q}${s}${q}`)).filter((lit) => text.includes(lit));
      if (text.includes('Request failed with status ${')) quoted.push('`Request failed with status ${…}`');
      return quoted.map((lit) => `${path.slice(SRC.length + 1)}: ${lit}`);
    });
    expect(left).toEqual([]);
  });

  it('each has its English in en.json, word for word', () => {
    const en: Record<string, string> = {
      'common.signedOut': 'Signed out',
      'common.requestFailed': 'Request failed',
      'common.requestTimedOut': 'Request timed out',
      'common.networkError': 'Network error',
      'common.unexpectedError': 'An unexpected error occurred',
      'auth.otherAccountHere': 'Another account is signed in on this browser',
      'auth.accountNotConfirmed': 'The account signed in could not be confirmed',
      'places.onlyEditOwn': 'You can only edit places you own',
      'places.notReadHereUnchanged': "This place couldn't be read in this browser, so it wasn't changed.",
      'circles.privacySettingsUnread': 'Could not read the current settings',
    };
    for (const [key, value] of Object.entries(en)) expect(translate('en', key), key).toBe(value);
    expect(Object.values(en).sort()).toEqual([...SENTENCES].sort());
  });
});
