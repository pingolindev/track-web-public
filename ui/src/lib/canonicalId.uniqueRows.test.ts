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
import { resolve } from 'path';
import { rowsWithUniqueIds } from './canonicalId';
import { readCode } from './readCode.fixture';

/**
 * A place id served more than once names no place. Its id isn't bound in the
 * AAD, so a replayed or shared row with my place's id ahead of mine would
 * steer every first-match lookup; every row with it goes (fail closed),
 * counted, never named.
 */

const MINE = '11111111-aaaa-4aaa-8aaa-111111111111';
const OTHER = '22222222-bbbb-4bbb-8bbb-222222222222';

describe('a place id served twice drops every row with it', () => {
  it('both rows go, in any spelling; the rest stay in order', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rows = [{ id: MINE.toUpperCase(), n: 1 }, { id: OTHER, n: 2 }, { id: MINE, n: 3 }];
    expect(rowsWithUniqueIds(rows, 'the place list')).toEqual([{ id: OTHER, n: 2 }]);
    expect(warn).toHaveBeenCalledWith('[places] the place list: 2 row(s) share an id: none of them is used');
    warn.mockRestore();
  });

  it('nothing shared: every row stays, nothing logged', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rows = [{ id: MINE }, { id: OTHER }];
    expect(rowsWithUniqueIds(rows, 'x')).toEqual(rows);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('the place list goes through it, on every read of the list', () => {
    const src = readCode(resolve(__dirname, '../stores/places.ts'));
    expect(src).toContain("for (const place of rowsWithUniqueIds(rows, 'the place list')) {");
    // Every read sets the list through setListRead, which opens it so:
    // fetchPlaces, and the read a notification asks for (rereadPlaces).
    expect(src).toContain('const list = keepUnchanged(openedPlaces(rows));');
    expect(src).toContain('return setListRead(read, response.data) ?? places();');
    expect(src).toContain('if (isApiSuccess(response)) setListRead(read, response.data);');
  });
});
