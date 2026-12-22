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
import es from './locales/es.json';
import pt from './locales/pt.json';

// A label capitalises its first word and names only: "Create circle", es "Crear
// círculo", pt "Criar círculo", never the Title Case "Create Circle". A label
// is a value of 60 characters or fewer; a capital after a sentence's end, a
// colon, an opening quote, a "·" or a link's start is the next sentence's. Kept
// as they are: names and acronyms, the Places tab, the documents' titles, and
// the example lists in placeholders ("Home, Work, Gym").

const NAMES = new Set(['Pingolin', 'Track', 'Premium', 'ID', 'ETA', 'OK', 'ZIP', 'X25519', 'Ed25519', 'I', "I'm", "I'll", "I've", "I'd"]);
const KEPT: Record<string, string> = {
  'places.addToPlaces': 'the Places tab',
  'places.title': 'the Places tab',
  'map.featurePlaces': 'the Places tab',
  'sidebar.privacyPolicy': "the document's title",
  'sidebar.terms': "the document's title",
};

type Tree = { [key: string]: string | Tree };
const flat = (tree: Tree, pre = ''): [string, string][] =>
  Object.entries(tree).flatMap(([k, v]) => (typeof v === 'string' ? [[pre + k, v] as [string, string]] : flat(v, `${pre}${k}.`)));

/** The first word after a label's first that is capitalised without being a name, or null. */
function titleCaseWord(value: string): string | null {
  const text = value
    .replace(/\{\{?[^}]+\}?\}/g, 'x')
    .replace(/<a>/g, '. ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s[·—–]\s/g, '. ');
  for (const m of text.matchAll(/\p{L}[\p{L}\p{N}'’-]*/gu)) {
    const word = m[0];
    if (m.index === 0 || word[0] === word[0].toLowerCase() || NAMES.has(word) || (word.length > 1 && word === word.toUpperCase())) continue;
    const before = text.slice(0, m.index);
    if (!before.trim() || /[.!?:¿¡«“"(]\s*$/u.test(before)) continue;
    return word;
  }
  return null;
}

describe('labels in sentence case', () => {
  for (const [lang, file] of [['en', en], ['es', es], ['pt', pt]] as const) {
    it(`${lang} capitalises a label's first word and names only`, () => {
      const wrong = flat(file as Tree)
        .filter(([key, value]) => value.length <= 60 && !(key in KEPT) && !key.endsWith('Placeholder'))
        .map(([key, value]) => [key, value, titleCaseWord(value)] as const)
        .filter(([, , word]) => word !== null)
        .map(([key, value, word]) => `${key}: ${value} (${word})`);
      expect(wrong).toEqual([]);
    });
  }

  it('a capital after a sentence, a colon, a "·" or a link start is not a label word', () => {
    expect(titleCaseWord('Create Circle')).toBe('Circle');
    expect(titleCaseWord('Create circle')).toBeNull();
    expect(titleCaseWord('{name} · Joining…')).toBeNull();
    expect(titleCaseWord('Need help? <a>Contact support</a>')).toBeNull();
    expect(titleCaseWord('Free plan: History limited')).toBeNull();
    expect(titleCaseWord('Upgrade to Premium')).toBeNull();
  });
});
