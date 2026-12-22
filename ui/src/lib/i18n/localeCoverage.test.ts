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
import en from './locales/en.json';
import de from './locales/de.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import ja from './locales/ja.json';
import ko from './locales/ko.json';
import pt from './locales/pt.json';
import zh from './locales/zh.json';
import translatedKeys from './translatedKeys.json';

/**
 * A key that a locale lacks falls back to English one string at a time, so a
 * German screen could mix both. `translatedKeys.json` lists every key that
 * all seven other locales translate, and none may drop back to English.
 *
 * A snapshot, not "every locale has every en.json key": a strict test would
 * fail as soon as anyone added an English string. A new key fails nothing
 * here: `node scripts/i18n-missing.mjs` lists it as missing until it has its
 * seven translations, and `--snapshot` then adds it to this list.
 *
 * A key en.json no longer has is skipped, so deleting or renaming a string
 * doesn't need this file touched first.
 */

const LOCALES: Record<string, unknown> = { de, es, fr, ja, ko, pt, zh };
const PLACEHOLDER = /\{\{\w+\}\}|\{\w+\}/g;
const MARKUP = /<\/?[a-z]+>/g;

function lookup(dict: unknown, key: string): unknown {
  let cur: unknown = dict;
  for (const part of key.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(part in (cur as Record<string, unknown>))) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const live = (translatedKeys as string[]).filter((key) => typeof lookup(en, key) === 'string');

describe('locale coverage', () => {
  // A floor: an empty or unreadable snapshot would let every check below pass on nothing.
  it('the snapshot is read and still names most of en.json', () => {
    expect(live.length).toBeGreaterThan(800);
  });

  for (const [locale, dict] of Object.entries(LOCALES)) {
    it(`${locale}: every key in the snapshot is still translated`, () => {
      const missing = live.filter((key) => {
        const value = lookup(dict, key);
        return typeof value !== 'string' || value.trim() === '';
      });
      expect(missing, `${locale} would show these in English`).toEqual([]);
    });

    it(`${locale}: no translation carries a placeholder its English lacks`, () => {
      // translate() fills only the names its caller passes, which are en.json's:
      // anything else reaches the screen as the literal "{count}".
      const raw = live.flatMap((key) => {
        const value = lookup(dict, key);
        if (typeof value !== 'string') return [];
        const known = new Set(String(lookup(en, key)).match(PLACEHOLDER) ?? []);
        return (value.match(PLACEHOLDER) ?? []).filter((p) => !known.has(p)).map((p) => `${key}: ${p}`);
      });
      expect(raw).toEqual([]);
    });

    it(`${locale}: no translation drops a placeholder its English has`, () => {
      // A dropped {count} or {name} is a sentence that silently says less than
      // the English: the value is passed in, and nothing shows it.
      const lost = live.flatMap((key) => {
        const value = lookup(dict, key);
        if (typeof value !== 'string') return [];
        const has = new Set(value.match(PLACEHOLDER) ?? []);
        return [...new Set(String(lookup(en, key)).match(PLACEHOLDER) ?? [])]
          .filter((p) => !has.has(p))
          .map((p) => `${key}: ${p}`);
      });
      expect(lost).toEqual([]);
    });

    it(`${locale}: inline markup is its English's, tag for tag`, () => {
      // A component splits a string on its <em>…</em> and renders the part as an
      // element (MyKeysModal, securityDetails.myCheckTechnical); a lost or extra
      // tag would show raw on screen, or lose the emphasis.
      const tags = (s: string) => (s.match(MARKUP) ?? []).join(' ');
      const wrong = live.flatMap((key) => {
        const value = lookup(dict, key);
        if (typeof value !== 'string') return [];
        return tags(value) === tags(String(lookup(en, key))) ? [] : [`${key}: ${tags(value) || '(none)'}`];
      });
      expect(wrong).toEqual([]);
    });
  }

  it('placeholders filled by a single .replace() appear exactly once', () => {
    // These four are not filled by translate() but by String.replace with a
    // string pattern, which replaces the first copy only (HistoryExpiryBanner,
    // PlaceAlertModal `places.alertsForCircle`, MapView `destinations.ignoreConfirm`):
    // a second copy would show raw, and a missing one drops the value.
    const firstOnly = ['history.expiryWarning', 'history.expiryInDays', 'places.alertsForCircle', 'destinations.ignoreConfirm'];
    const wrong = Object.entries(LOCALES).flatMap(([locale, dict]) =>
      firstOnly.flatMap((key) => {
        const value = lookup(dict, key);
        if (typeof value !== 'string') return [];
        return (String(lookup(en, key)).match(PLACEHOLDER) ?? [])
          .filter((p) => value.split(p).length - 1 !== 1)
          .map((p) => `${locale} ${key}: ${p}`);
      }),
    );
    expect(wrong).toEqual([]);
  });
});
