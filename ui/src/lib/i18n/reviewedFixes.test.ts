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
import reviewed from './reviewed.json';
import de from './locales/de.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import ja from './locales/ja.json';
import ko from './locales/ko.json';
import pt from './locales/pt.json';
import zh from './locales/zh.json';

/**
 * Corrected translations stay corrected. reviewed.json lists, for each
 * language, the texts a correction put into a key ("present", still in that
 * key) and the words it replaced everywhere ("absent", never back in that
 * language). A merge from an older copy, or a tool that regenerates a locale,
 * then fails here instead of undoing a correction without anyone noticing. An
 * entry changes only when the English it translates changes, or a later
 * correction replaces it: say why in the commit.
 */

type Entry = { key?: string; text: string; from: string };
type Reviewed = Record<string, { present?: Entry[]; absent?: Entry[] }>;

const LOCALES: Record<string, unknown> = { de, es, fr, ja, ko, pt, zh };
const list = reviewed as unknown as Reviewed & { about?: string };
const LANGUAGES = Object.keys(list).filter((key) => key !== 'about');

function strings(v: unknown, path = ''): Array<[string, string]> {
  if (typeof v === 'string') return [[path, v]];
  if (v && typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => strings(x, path ? `${path}.${k}` : k));
  }
  return [];
}

describe('the reviewed translations stay in', () => {
  for (const lang of LANGUAGES) {
    it(`${lang}: every reviewed fix is still in place`, () => {
      const values = new Map(strings(LOCALES[lang]));
      const all = [...values.values()].join('\n');
      const gone = (list[lang].present ?? [])
        .filter((e) => !(values.get(e.key ?? '') ?? '').includes(e.text))
        .map((e) => `${e.key}: a review's text is gone (${e.from}): ${e.text.slice(0, 80)}`);
      const back = (list[lang].absent ?? [])
        .filter((e) => all.includes(e.text))
        .map((e) => `a word a review replaced is back (${e.from}): ${e.text}`);
      expect([...gone, ...back]).toEqual([]);
    });
  }

  it('covers the reviewed languages, and every entry names its key and its source', () => {
    expect([...LANGUAGES].sort()).toEqual(['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']);
    for (const lang of LANGUAGES) {
      for (const e of list[lang].present ?? []) expect(Boolean(e.key && e.text && e.from), `${lang}: ${JSON.stringify(e)}`).toBe(true);
      for (const e of list[lang].absent ?? []) expect(Boolean(e.text && e.from), `${lang}: ${JSON.stringify(e)}`).toBe(true);
    }
  });
});
