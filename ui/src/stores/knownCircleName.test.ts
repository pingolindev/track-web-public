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

import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
// auth first, as the app loads it: pendingChanges alone reaches the stores
// (through auth) before its own body has run, and their registerPendingKind
// calls then fail.
import './auth';
import { __forgetCircleNamesForTests, knownCircleName, noteCircleName } from './pendingChanges';
import { readCode } from '../lib/readCode.fixture';

/**
 * The readable circle names, and the circle list a waiting change is
 * checked against, are keyed by the canonical id. Keyed by
 * `circleId.toLowerCase()`, a spelling without hyphens (the server may
 * serve one: lib/canonicalId) would lose the name, and every sentence
 * reading it would say "this circle".
 */
const CIRCLE = 'c1c1c1c1-0000-4000-8000-000000000001';

describe('circle names and the circle list are keyed by the canonical id', () => {
  afterEach(() => __forgetCircleNamesForTests());

  it('a name noted under one spelling is found under any other', () => {
    noteCircleName(CIRCLE.toUpperCase(), 'Family');
    expect(knownCircleName(CIRCLE)).toBe('Family');
    expect(knownCircleName(CIRCLE.replace(/-/g, ''))).toBe('Family');
    expect(knownCircleName(CIRCLE.replace(/-/g, '').toUpperCase())).toBe('Family');
  });

  it('nothing else matches', () => {
    noteCircleName(CIRCLE, 'Family');
    expect(knownCircleName('c2c2c2c2-0000-4000-8000-000000000002')).toBeUndefined();
  });

  it('a waiting change\'s circle is "gone" only when the list, in any spelling, lacks it', () => {
    const src = readCode(join(__dirname, 'pendingChanges.ts'));
    expect(src).toContain('listedCircles = new Set(ids.map(idKey));');
    expect(src).toContain("listedCircles.has(idKey(circleId)) ? 'member' : 'gone'");
    expect(src).not.toMatch(/circleId\.toLowerCase\(\)/);
  });
});
