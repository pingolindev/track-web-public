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

import { describe, it, expect, beforeEach } from 'vitest';
import { clearLedger, memberState, setMemberState } from './placeAlertLedger';
import { MAX_FUTURE_SKEW_MS } from './clockSkew';

/**
 * Canonical ids and clock skew in the alert ledger: the per-(place, member)
 * state is keyed by the member's canonical id, and a watermark beyond the
 * clock skew is read as none, keeping the in/out state, so nothing re-fires as
 * after a reset and no genuine state is held back.
 */

const PLACE = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
const MEMBER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const NOW = Date.UTC(2026, 8, 30, 3, 0, 0);

beforeEach(() => clearLedger());

describe('the alert ledger', () => {
  it('one state per member whatever the spelling', () => {
    setMemberState(PLACE, MEMBER.toUpperCase(), { isInside: true, lastLocationAt: 1000 }, NOW);
    expect(memberState(PLACE, MEMBER, NOW)).toEqual({ isInside: true, lastLocationAt: 1000 });
    expect(memberState(PLACE, MEMBER.replace(/-/g, ''), NOW)).toEqual({ isInside: true, lastLocationAt: 1000 });
  });

  it('a watermark beyond the skew reads as none, the in/out state kept; it holds no genuine state back', () => {
    setMemberState(PLACE, MEMBER, { isInside: true, lastLocationAt: NOW + MAX_FUTURE_SKEW_MS + 1 }, NOW);
    expect(memberState(PLACE, MEMBER, NOW)).toEqual({ isInside: true, lastLocationAt: 0 });
    setMemberState(PLACE, MEMBER, { isInside: false, lastLocationAt: NOW }, NOW);
    expect(memberState(PLACE, MEMBER, NOW)).toEqual({ isInside: false, lastLocationAt: NOW });
    // Within the skew, the watermark still only moves forward.
    setMemberState(PLACE, MEMBER, { isInside: true, lastLocationAt: NOW - 1 }, NOW);
    expect(memberState(PLACE, MEMBER, NOW)).toEqual({ isInside: false, lastLocationAt: NOW });
  });
});
