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
import { alertsCircleMoved, ticksNotListed } from './placeAlertCircle';

/** Choosing only another "Alert circle" for a place's alerts is a change to them. */
const A = 'c1c1c1c1-0000-4000-8000-000000000001';
const B = 'c2c2c2c2-0000-4000-8000-000000000002';

describe('alertsCircleMoved', () => {
  it('the alerts\' one circle, and another chosen: moved', () => {
    expect(alertsCircleMoved(A, B)).toBe(true);
  });

  it('the same circle, in any spelling: not moved', () => {
    expect(alertsCircleMoved(A, A)).toBe(false);
    expect(alertsCircleMoved(A, A.toUpperCase())).toBe(false);
    expect(alertsCircleMoved(A.toUpperCase(), A)).toBe(false);
  });

  it('no alerts, or alerts in several circles (no one circle to move from): not moved', () => {
    expect(alertsCircleMoved(null, B)).toBe(false);
    expect(alertsCircleMoved(undefined, B)).toBe(false);
  });

  it('nothing chosen, or not an id: not moved', () => {
    expect(alertsCircleMoved(A, null)).toBe(false);
    expect(alertsCircleMoved(A, 'not-a-circle')).toBe(false);
    expect(alertsCircleMoved('not-a-circle', B)).toBe(false);
  });
});

/** A tick the Alert circle's list doesn't show is a visible row, never hidden, never dropped by the page. */
describe('ticksNotListed', () => {
  const X = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const Y = 'bbbbbbbb-0000-4000-8000-00000000000b';
  const Z = 'cccccccc-0000-4000-8000-00000000000c';
  const members = [{ id: X }, { id: Y }];

  it('the ticks for people outside the circle, and only those', () => {
    expect(ticksNotListed(new Set([X, Z]), members)).toEqual([Z]);
    expect(ticksNotListed(new Set([X, Y]), members)).toEqual([]);
    expect(ticksNotListed(new Set(), members)).toEqual([]);
  });

  it('compared as canonical ids: a spelling of a member is that member, on either side', () => {
    expect(ticksNotListed(new Set([X.toUpperCase(), Y]), members)).toEqual([]);
    expect(ticksNotListed(new Set([X, Y]), [{ id: X.toUpperCase() }, { id: Z }])).toEqual([Y]);
  });

  it('while the list isn\'t known, every tick is shown as a row (none hidden)', () => {
    expect(ticksNotListed(new Set([X, Z]), null)).toEqual([X, Z]);
  });

  it('a tick that isn\'t an id is shown too, never silently lost', () => {
    expect(ticksNotListed(new Set(['not-an-id']), members)).toEqual(['not-an-id']);
  });
});
