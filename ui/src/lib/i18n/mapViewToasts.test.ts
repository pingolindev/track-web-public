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

import { describe, it, expect } from 'vitest';
import { join } from 'path';
import { readCode } from '../readCode.fixture';

/**
 * MapView's toasts in the reader's language. translate() falls back to
 * English and then to the key, never to an empty string, so an English `||
 * '…'` after t() can never show: it is only a second English copy in the
 * code.
 */

const page = readCode(join(__dirname, '..', '..', 'pages', 'MapView.tsx'));
const en = JSON.parse(readCode(join(__dirname, 'locales', 'en.json')));

describe('MapView\'s toasts', () => {
  it('the push failure is its key alone, with no English fallback, and Track then tries again by itself', () => {
    expect(page).toContain(
      "notificationsStore.showToast(\n                            t('push.enableFailed'),\n                            undefined,\n                            'error'\n                          );\n" +
      '                          retryPushSubscriptionLater();\n',
    );
    expect(page).not.toContain('Could not enable notifications');
    // The line asks nothing of the reader, because the page retries.
    expect(en.push.enableFailed).toBe("Couldn't turn on notifications just now. Track will try again by itself.");
    expect(en.push.enableFailed).not.toMatch(/try again\.|please/i);
  });

  it('"Pick on map" says what to do next in the reader\'s language', () => {
    expect(page).toContain("notificationsStore.showToast(t('places.pickOnMapHint'), undefined, 'info');");
    expect(page).not.toContain('Tap any spot on the map');
    // "Choose" fits a click and a tap alike.
    expect(en.places.pickOnMapHint).toBe('Choose a spot on the map to add a place there.');
  });
});

describe('in every language', () => {
  const LANGS = ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
  const locale = (lang: string) => JSON.parse(readCode(join(__dirname, 'locales', `${lang}.json`)));

  it('the push failure says Track tries again by itself, with no ask', () => {
    for (const lang of LANGS) {
      const line = locale(lang).push.enableFailed as string;
      expect(line, lang).toContain('Track');
      expect(line, lang).not.toBe(en.push.enableFailed);
    }
  });

  it('"Pick on map" has its line in each, not English', () => {
    for (const lang of LANGS) {
      const line = locale(lang).places.pickOnMapHint as string;
      expect(line?.length, lang).toBeGreaterThan(0);
      expect(line, lang).not.toBe(en.places.pickOnMapHint);
    }
  });
});

