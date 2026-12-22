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
import pt from './locales/pt.json';
import ja from './locales/ja.json';
import zh from './locales/zh.json';
import ko from './locales/ko.json';

/**
 * An example address keeps a domain reserved for examples (RFC 2606: example.com, example.net,
 * example.org, or a name under .test, .example, .invalid or .localhost). A translated one
 * (beispiel.com, ejemplo.com, exemple.com, exemplo.com) is a real domain someone may own, and a
 * hint copied as typed writes to it. The name before the @ may be translated. Pingolin's own
 * addresses are the only others.
 */

const LOCALES: Record<string, unknown> = { en, de, es, fr, pt, ja, zh, ko };

function strings(v: unknown, path = ''): Array<[string, string]> {
  if (typeof v === 'string') return [[path, v]];
  if (v && typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => strings(x, path ? `${path}.${k}` : k));
  }
  return [];
}

const domains = (s: string): string[] => [...s.matchAll(/@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g)].map((m) => m[1].toLowerCase());
const reserved = (d: string) => /(?:^|\.)example\.(?:com|net|org)$/.test(d) || /\.(?:test|example|invalid|localhost)$/.test(d);
const ours = (d: string) => /(?:^|\.)pingolin(?:dev)?\.com$/.test(d);

describe('example addresses', () => {
  for (const [lang, file] of Object.entries(LOCALES)) {
    it(`${lang}: every address is an example one or ours`, () => {
      const found = strings(file).flatMap(([key, s]) => domains(s).filter((d) => !reserved(d) && !ours(d)).map((d) => `${key}: ${d}`));
      expect(found).toEqual([]);
    });
  }

  it('sees the hints it is about', () => {
    for (const [lang, file] of Object.entries(LOCALES)) {
      const all = strings(file).flatMap(([, s]) => domains(s));
      expect(all, lang).toContain('example.com');
    }
  });
});
