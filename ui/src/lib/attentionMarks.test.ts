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
import { createHash } from 'crypto';
import {
  ATTENTION_MARKS_PREFIX,
  MAX_ALARM_AGE_MS,
  MAX_HASHES,
  emptyMarks,
  payloadHash,
  pruneMarks,
  readMarks,
  removeMarks,
  writeMarks,
} from './attentionMarks';
import { PER_ACCOUNT_PREFIXES } from './localState';

// The "needs attention" marks this browser keeps per account: the payload
// hash the phones use, the stored shape, what a read takes and drops, and
// that the key is one of the account's stores (forget-account erases it).

const ACCOUNT = '11111111-1111-1111-1111-111111111111';
const SOS = 'a0000000-0000-0000-0000-000000000001';
const NOW = Date.UTC(2026, 9, 14, 15, 0, 0);

function memory(): Storage & { dump(): Record<string, string> } {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
    dump: () => Object.fromEntries(m),
  };
}

const throwing: Storage = {
  getItem: () => { throw new Error('denied'); },
  setItem: () => { throw new Error('quota'); },
  removeItem: () => { throw new Error('denied'); },
  clear: () => {},
  key: () => null,
  length: 0,
};

describe('payloadHash: the phones\' payload hash', () => {
  it('is SHA-256 over each field, nonce then ciphertext, each with its UTF-8 length (4 bytes, big-endian), in hex', () => {
    const fields = [
      { nonce: 'n-user', ciphertext: 'c-user' },
      { nonce: 'n-loc', ciphertext: 'c-loc' },
      null,
      { nonce: 'n-dev', ciphertext: 'c-dev' },
    ];
    const expected = createHash('sha256');
    for (const f of fields) {
      for (const part of [f?.nonce ?? '', f?.ciphertext ?? '']) {
        const bytes = Buffer.from(part, 'utf8');
        const length = Buffer.alloc(4);
        length.writeUInt32BE(bytes.length);
        expected.update(length);
        expected.update(bytes);
      }
    }
    expect(payloadHash(fields)).toBe(expected.digest('hex'));
  });

  it('a reseal (new bytes) is a new hash; the same bytes the same one', () => {
    const a = [{ nonce: 'n', ciphertext: 'c1' }];
    expect(payloadHash(a)).toBe(payloadHash([{ nonce: 'n', ciphertext: 'c1' }]));
    expect(payloadHash(a)).not.toBe(payloadHash([{ nonce: 'n', ciphertext: 'c2' }]));
    // The length prefix keeps the field boundaries: "ab"+"c" is not "a"+"bc".
    expect(payloadHash([{ nonce: 'ab', ciphertext: 'c' }])).not.toBe(payloadHash([{ nonce: 'a', ciphertext: 'bc' }]));
  });
});

describe('the stored marks', () => {
  const hash = payloadHash([{ nonce: 'n', ciphertext: 'c' }]);

  it('round-trip per account, under the account\'s own key', () => {
    const storage = memory();
    const marks = emptyMarks();
    marks.seen[SOS] = { hashes: [hash], at: NOW - 1000 };
    marks.ended[SOS] = NOW - 500;
    writeMarks(storage, ACCOUNT, marks);

    expect(Object.keys(storage.dump())).toEqual([`${ATTENTION_MARKS_PREFIX}.${ACCOUNT}`]);
    expect(readMarks(storage, ACCOUNT, NOW)).toEqual(marks);
    expect(readMarks(storage, '22222222-2222-2222-2222-222222222222', NOW), 'another account reads none').toEqual(emptyMarks());

    removeMarks(storage, ACCOUNT);
    expect(storage.dump()).toEqual({});
  });

  it('keep a day after the sealed time, and no longer', () => {
    const marks = emptyMarks();
    marks.seen[SOS] = { hashes: [hash], at: NOW - MAX_ALARM_AGE_MS };
    marks.ended['a0000000-0000-0000-0000-000000000002'] = NOW - MAX_ALARM_AGE_MS - 1;
    marks.rosterEnded['a0000000-0000-0000-0000-000000000003'] = NOW - 10;
    const pruned = pruneMarks(marks, NOW);
    expect(Object.keys(pruned.seen)).toEqual([SOS]);
    expect(pruned.ended).toEqual({});
    expect(Object.keys(pruned.rosterEnded)).toEqual(['a0000000-0000-0000-0000-000000000003']);

    const storage = memory();
    writeMarks(storage, ACCOUNT, marks);
    expect(readMarks(storage, ACCOUNT, NOW)).toEqual(pruned);
  });

  it('a read takes only what is marks: canonical ids, real hashes, real times, at most MAX_HASHES per alert', () => {
    const storage = memory();
    const many = Array.from({ length: MAX_HASHES + 3 }, (_, i) => payloadHash([{ nonce: String(i), ciphertext: 'c' }]));
    storage.setItem(`${ATTENTION_MARKS_PREFIX}.${ACCOUNT}`, JSON.stringify({
      seen: {
        [SOS.toUpperCase()]: { hashes: many, at: NOW },
        'not-an-id': { hashes: [hash], at: NOW },
        'a0000000-0000-0000-0000-000000000002': { hashes: ['zz', 42], at: NOW },
        'a0000000-0000-0000-0000-000000000003': { hashes: [hash], at: 'yesterday' },
      },
      ended: { 'a0000000-0000-0000-0000-000000000004': NOW, nope: NOW, 'a0000000-0000-0000-0000-000000000005': -1 },
      rosterEnded: 'garbage',
    }));

    const read = readMarks(storage, ACCOUNT, NOW);

    expect(Object.keys(read.seen)).toEqual([SOS]);
    expect(read.seen[SOS].hashes).toEqual(many.slice(-MAX_HASHES));
    expect(read.ended).toEqual({ 'a0000000-0000-0000-0000-000000000004': NOW });
    expect(read.rosterEnded).toEqual({});
  });

  it('storage that can\'t be read or written is none, and never throws', () => {
    expect(readMarks(throwing, ACCOUNT, NOW)).toEqual(emptyMarks());
    expect(() => writeMarks(throwing, ACCOUNT, emptyMarks())).not.toThrow();
    expect(() => removeMarks(throwing, ACCOUNT)).not.toThrow();
    expect(readMarks(null, ACCOUNT, NOW)).toEqual(emptyMarks());
    const storage = memory();
    storage.setItem(`${ATTENTION_MARKS_PREFIX}.${ACCOUNT}`, '{not json');
    expect(readMarks(storage, ACCOUNT, NOW)).toEqual(emptyMarks());
  });

  it('are one of the account\'s stores, so forgetting the account erases them', () => {
    expect(PER_ACCOUNT_PREFIXES).toContain(ATTENTION_MARKS_PREFIX);
  });
});
