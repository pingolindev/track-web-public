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
import { errorLine } from './errorLine';

const thrownBy = (fn: () => unknown): unknown => {
  try { fn(); } catch (e) { return e; }
  throw new Error('nothing was thrown');
};

describe('errorLine', () => {
  it('never repeats the text a parser quotes in its error', () => {
    const e = thrownBy(() => JSON.parse('Meet at 5 Elm Street'));
    expect(String(e)).toContain('Meet at');
    expect(errorLine(e)).toBe('SyntaxError');
  });

  it('nor a value a TypeError quotes', () => {
    const e = thrownBy(() => 'lat' in ('5 Elm Street' as unknown as object));
    expect(String(e)).toContain('5 Elm Street');
    expect(errorLine(e)).toBe('TypeError');
  });

  it('gives the message of the app\'s own errors and of a fetch with no answer', () => {
    expect(errorLine(new Error('HTTP 503'))).toBe('Error: HTTP 503');
    expect(errorLine(new TypeError('Failed to fetch'))).toBe('TypeError: Failed to fetch');
  });

  it('says only the kind of anything else that was thrown', () => {
    expect(errorLine('5 Elm Street')).toBe('string');
    expect(errorLine({ lat: 1 })).toBe('object');
    expect(errorLine(undefined)).toBe('undefined');
  });
});
