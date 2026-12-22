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

import { describe, it, expect, vi } from 'vitest';
import { canonicalId, canonicalIdOrNull, circleIdFromServer, circleRowsFromServer, namesPersonalSlot, sameId } from './canonicalId';

/**
 * One spelling per id: the UUID's bytes, lower case and hyphenated, as
 * bytesToUuid(uuidToBytes(id)) writes it.
 */
describe('canonicalId', () => {
  const ID = 'abcdef12-3456-4789-abcd-ef0123456789';

  it('every spelling of a UUID is the lower-case hyphenated one', () => {
    for (const spelling of [ID, ID.toUpperCase(), ID.replace(/-/g, ''), ID.toUpperCase().replace(/-/g, ''), 'ABCDEF12-3456-4789-abcd-EF0123456789']) {
      expect(canonicalId(spelling), spelling).toBe(ID);
    }
  });

  it('anything that isn\'t a UUID throws (and reads as null)', () => {
    for (const bad of ['', 'bob', 'circle-1', 'temp_0011223344556677', `${ID}0`, ID.slice(0, 35), `{${ID}}`, ` ${ID}`, 'g'.repeat(32)]) {
      expect(() => canonicalId(bad), bad).toThrow();
      expect(canonicalIdOrNull(bad), bad).toBeNull();
    }
    expect(canonicalIdOrNull(undefined)).toBeNull();
    expect(canonicalIdOrNull(null)).toBeNull();
    expect(canonicalIdOrNull(42)).toBeNull();
    expect(canonicalIdOrNull(ID.toUpperCase())).toBe(ID);
  });

  it('sameId: two spellings of one UUID match; nothing that isn\'t a UUID matches anything, itself included', () => {
    expect(sameId(ID, ID.toUpperCase().replace(/-/g, ''))).toBe(true);
    expect(sameId(ID, '0f0f0f0f-1111-4222-8333-444455556666')).toBe(false);
    for (const [a, b] of [['bob', 'bob'], ['', ''], [null, null], [undefined, undefined], [null, undefined], [ID, 'bob'], ['bob', ID], [42, 42]] as const) {
      expect(sameId(a, b), `${String(a)} / ${String(b)}`).toBe(false);
    }
  });
});

/**
 * The personal key lives under the nil id, so the nil id in any spelling is
 * never a circle.
 */
describe('the personal key\'s slot is never a circle', () => {
  const NIL = '00000000-0000-0000-0000-000000000000';
  const ID = 'abcdef12-3456-4789-abcd-ef0123456789';
  const NIL_SPELLINGS = [
    NIL,
    NIL.replace(/-/g, ''),
    `{${NIL}}`,
    `{${NIL.replace(/-/g, '')}}`,
    `urn:uuid:${NIL}`,
    `URN:UUID:${NIL}`,
    ` ${NIL} `,
    '0000-0000-0000-0000-0000-0000-0000-0000',
  ];

  it('namesPersonalSlot: every spelling of the nil id, and nothing else', () => {
    for (const spelling of NIL_SPELLINGS) expect(namesPersonalSlot(spelling), spelling).toBe(true);
    for (const other of [ID, ID.replace(/-/g, ''), '00000000-0000-0000-0000-000000000001', 'self', '', '0', '0'.repeat(31), '0'.repeat(33), 'urn:uuid:', null, undefined, 0, 42]) {
      expect(namesPersonalSlot(other), String(other)).toBe(false);
    }
  });

  it('circleIdFromServer: a circle\'s id canonical; null for the nil id in any spelling and for anything that isn\'t a UUID', () => {
    expect(circleIdFromServer(ID.toUpperCase())).toBe(ID);
    expect(circleIdFromServer(ID.replace(/-/g, ''))).toBe(ID);
    for (const spelling of NIL_SPELLINGS) expect(circleIdFromServer(spelling), spelling).toBeNull();
    for (const bad of ['circle-1', 'self', '', `{${ID}}`, null, undefined, 42]) expect(circleIdFromServer(bad), String(bad)).toBeNull();
  });

  it('circleRowsFromServer: the circles in order, ids canonical; every other row dropped and counted, never named', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const rows = [
        { id: ID.toUpperCase(), n: 1 },
        { id: NIL, n: 2 },
        { id: NIL.replace(/-/g, ''), n: 3 },
        { id: 'circle-1', n: 4 },
        { id: '0f0f0f0f-1111-4222-8333-444455556666', n: 5 },
        { n: 6 },
      ];
      expect(circleRowsFromServer(rows, 'the circle list')).toEqual([
        { id: ID, n: 1 },
        { id: '0f0f0f0f-1111-4222-8333-444455556666', n: 5 },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toBe('[circles] the circle list: dropped 4 row(s) that name no circle');
      warn.mockClear();
      expect(circleRowsFromServer([{ id: ID }], 'the circle list')).toEqual([{ id: ID }]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
