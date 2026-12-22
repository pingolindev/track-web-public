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

/**
 * The address hints the web, Android and iOS read out of a query, and which text is long enough
 * to search before Enter: one rule, answered alike by the three (address-hints-vector.json; the
 * phones hold copies and pin the same SHA-256).
 *
 * It holds the countries the rule knows (COUNTRY_NAMES) too, which the phones' lists are.
 *
 * To change the rule, change buildSmartCandidates or isLongEnough here first, add any new query to
 * the vector, run `WRITE_ADDRESS_HINTS=1 npx vitest run addressHintsVector`, copy the file to
 * track-android app/src/test/resources and track-ios Tests/TrackTests/Fixtures, and put its new
 * SHA-256 in this test, AddressHintsVectorTest.kt and AddressHintsVectorTests.swift. Then make the
 * phones answer it.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isLongEnough } from './searchScheduler';
import { buildSmartCandidates, COUNTRY_NAMES, type AddressHint } from './smartSearch';

const FILE = fileURLToPath(new URL('./address-hints-vector.json', import.meta.url));
const SHA256 = 'b4c44d58de8e6093b487d7c6f8682e1978553b972a23f9314583fa0cfaebdba2';

type Hint = [string, string, AddressHint['kind']];
interface Vector {
  about: string;
  hints: [string, Hint[]][];
  longEnough: [string, boolean][];
  countries: string[];
}

const answered = (vector: Vector): Vector => ({
  about: vector.about,
  hints: vector.hints.map(([q]) => [q, buildSmartCandidates(q).map((c): Hint => [c.hint, c.address, c.kind])]),
  longEnough: vector.longEnough.map(([text]) => [text, isLongEnough(text)]),
  countries: [...COUNTRY_NAMES],
});

/** One entry a line, and the spaces that don't show written out. */
const written = (vector: Vector): string => {
  const line = (entry: unknown) =>
    JSON.stringify(entry).replace(
      /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
    );
  return [
    '{',
    `  "about": ${line(vector.about)},`,
    '  "hints": [',
    vector.hints.map((e) => `    ${line(e)}`).join(',\n'),
    '  ],',
    '  "longEnough": [',
    vector.longEnough.map((e) => `    ${line(e)}`).join(',\n'),
    '  ],',
    '  "countries": [',
    vector.countries.map((e) => `    ${line(e)}`).join(',\n'),
    '  ]',
    '}',
    '',
  ].join('\n');
};

describe('address hints: one rule for the web, Android and iOS', () => {
  if (process.env.WRITE_ADDRESS_HINTS) {
    it('writes the vector', () => {
      writeFileSync(FILE, written(answered(JSON.parse(readFileSync(FILE, 'utf8')))));
    });
    return;
  }

  const text = readFileSync(FILE, 'utf8');
  const vector: Vector = JSON.parse(text);

  it('is the copy the phones pin', () => {
    expect(createHash('sha256').update(text).digest('hex')).toBe(SHA256);
    expect(text).toBe(written(vector));
  });

  it('reads every query as the vector says', () => {
    const now = answered(vector);
    vector.hints.forEach((entry, i) => expect(now.hints[i]).toEqual(entry));
  });

  it('holds the countries the rule knows', () => {
    expect(vector.countries).toEqual([...COUNTRY_NAMES]);
  });

  it('says what the vector says of each text being long enough', () => {
    expect(answered(vector).longEnough).toEqual(vector.longEnough);
  });

  it('holds the cases this rule was made for', () => {
    const towns = (q: string) => vector.hints.find(([query]) => query === q)?.[1] ?? [];
    // An address without a comma: the town after the road type, the rest before it.
    expect(towns('1010 10th st modesto')[0]).toEqual(['modesto', '1010 10th st', 'marked']);
    // A comma typed by a Chinese or Japanese keyboard, and the space it types.
    expect(towns('東京タワー、東京')).toEqual([['東京', '東京タワー', 'marked']]);
    expect(towns('東京タワー\u3000東京')).toEqual([['東京', '東京タワー', 'plain']]);
    // The last of two words is only placed: "pink salon" searched Salon in India. The first is a town
    // written first, which townsMeant asks more of.
    expect(towns('pink salon')).toEqual([['salon', 'pink', 'plain'], ['pink', 'salon', 'leading']]);
    expect(towns('sacramento capitol')).toEqual([['capitol', 'sacramento', 'plain'], ['sacramento', 'capitol', 'leading']]);
    expect(towns('the beach')).toEqual([['beach', 'the', 'plain']]);
    expect(towns('starbucks 95354')).toEqual([['95354', 'starbucks', 'plain']]);
    // After a street and its house number, whatever the street's words, past a postcode.
    expect(towns('unter den linden 77 berln')[0]).toEqual(['berln', 'unter den linden 77', 'numbered']);
    expect(towns('Kurfürstendamm 231 10719 Berlin')[0]).toEqual(['Berlin', 'Kurfürstendamm 231', 'numbered']);
    expect(towns('Rue de Rivoli 99 75001 Paris')[0]).toEqual(['Paris', 'Rue de Rivoli 99', 'numbered']);
    expect(towns('studio 54 bar')[0]).toEqual(['bar', 'studio 54', 'numbered']);
    // A street's word is no town, and a street's first word is not tried for one.
    expect(towns('main ct')).toEqual([]);
    expect(towns('12 n main st').filter(([, , kind]) => kind !== 'guess').map(([town]) => town)).toEqual(['main st']);
    expect(towns('Oak Street Austin').map(([town]) => town)).not.toContain('Oak');
    // The guesses the phones question.
    expect(towns('pinks hot dogs').filter(([, , kind]) => kind === 'guess').map(([town]) => town)).toEqual(['pinks', 'hot', 'dogs']);
  });
});
