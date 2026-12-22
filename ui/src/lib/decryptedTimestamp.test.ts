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
import { parseDecryptedTimestamp, encodeTimestampForWire } from './decryptedTimestamp';

describe('parseDecryptedTimestamp', () => {
  /**
   * Both phones seal epoch millis as a decimal string, and raising a circle
   * notification is phone-only. Fed straight to `new Date(...)`, that string
   * gives an Invalid Date, and an emergency alert would show "Invalid Date" as
   * its time.
   */
  it('reads the epoch-millis string both phones write', () => {
    // The literal shape of a sealed timestamp: Date.now() as a decimal string.
    const parsed = parseDecryptedTimestamp('1787458765476');
    expect(parsed).not.toBeNull();
    expect(parsed!.getTime()).toBe(1787458765476);

    // The failure `parseDecryptedTimestamp` prevents, so this test cannot pass
    // if the implementation becomes a bare `new Date(str)`.
    expect(Number.isNaN(new Date('1787458765476').getTime())).toBe(true);
  });

  it('still reads the ISO strings the web app wrote for its own rows', () => {
    const parsed = parseDecryptedTimestamp('2026-08-22T14:19:25.476Z');
    expect(parsed!.getTime()).toBe(Date.parse('2026-08-22T14:19:25.476Z'));
  });

  it('reads the JSON number the SDK location envelope carries', () => {
    expect(parseDecryptedTimestamp(1787458765476)!.getTime()).toBe(1787458765476);
  });

  it('round-trips what encodeTimestampForWire produces', () => {
    const when = new Date('2026-08-22T14:19:25.476Z');
    const onTheWire = encodeTimestampForWire(when);
    expect(onTheWire).toBe('1787408365476');
    expect(parseDecryptedTimestamp(onTheWire)!.getTime()).toBe(when.getTime());
  });

  /**
   * Null, not an Invalid Date: an Invalid Date object is truthy, so a caller's
   * `if (timestamp)` would pass, its day-bucket fallback would never run, and
   * `.toLocaleString()` would render the text "Invalid Date" instead of
   * throwing.
   */
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['not a date at all', 'sometime yesterday'],
    ['out of Date range', '99999999999999999999'],
  ])('returns null for %s so the caller falls back', (_label, input) => {
    expect(parseDecryptedTimestamp(input as string | null | undefined)).toBeNull();
  });

  it('never returns an Invalid Date', () => {
    for (const input of ['', 'nope', 'NaN', '1e999', '99999999999999999999', null]) {
      const parsed = parseDecryptedTimestamp(input as string | null);
      expect(parsed === null || !Number.isNaN(parsed.getTime())).toBe(true);
    }
  });

  it('handles the epoch and pre-epoch times', () => {
    expect(parseDecryptedTimestamp('0')!.getTime()).toBe(0);
    expect(parseDecryptedTimestamp('-86400000')!.getTime()).toBe(-86400000);
  });
});
