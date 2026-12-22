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
import { watchedMembers, watchedCheckIns, mergeHistory, type OpenedCheckIn, type EventEntry } from './checkInHistory';

const ME = '11111111-1111-1111-1111-111111111111';
const SAM = '22222222-2222-2222-2222-222222222222';
const ANA = '33333333-3333-3333-3333-333333333333';
const BEN = '44444444-4444-4444-4444-444444444444';
const FAMILY = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const WORK = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const at = (h: number) => new Date(Date.UTC(2026, 10, 23, h));
const checkIn = (id: string, circleId: string, userId: string | null, time: Date | null, type = 'general'): OpenedCheckIn =>
  ({ id, circleId, userId, timestamp: time, checkInType: type });

describe('whose check-ins the history lists', () => {
  it('the member each of your rules watches, you for a rule about yourself, and whoever asked your circle', () => {
    const watched = watchedMembers(
      [
        { circleId: FAMILY, targetUserId: SAM, isSelfAlert: false },
        { circleId: WORK, targetUserId: null, isSelfAlert: true },
        { circleId: WORK, targetUserId: null, isSelfAlert: false }, // a target that didn't open: nobody
      ],
      [{ circleId: FAMILY, userId: ANA }],
      ME,
    );
    expect([...watched.keys()].sort()).toEqual([FAMILY, WORK].sort());
    expect([...watched.get(FAMILY)!].sort()).toEqual([SAM, ANA].sort());
    expect([...watched.get(WORK)!]).toEqual([ME]);
  });

  it('compares ids in their one form', () => {
    const watched = watchedMembers([{ circleId: FAMILY, targetUserId: SAM.toUpperCase(), isSelfAlert: false }], [], ME);
    const rows = watchedCheckIns([checkIn('c1', FAMILY, SAM, at(9))], FAMILY, watched, at(0));
    expect(rows).toHaveLength(1);
  });
});

describe('the check-ins kept from a circle\'s read', () => {
  const watched = watchedMembers([{ circleId: FAMILY, targetUserId: SAM, isSelfAlert: false }], [], ME);

  it('only the watched people\'s, in that circle, since the window', () => {
    const rows = watchedCheckIns(
      [
        checkIn('sam-1', FAMILY, SAM, at(9), 'safe_arrival'),
        checkIn('ben-1', FAMILY, BEN, at(10)),
        checkIn('sam-old', FAMILY, SAM, new Date(Date.UTC(2026, 9, 1))),
        checkIn('sam-unread', FAMILY, null, at(11)),
        checkIn('sam-no-time', FAMILY, SAM, null),
      ],
      FAMILY,
      watched,
      new Date(Date.UTC(2026, 9, 24)),
    );
    expect(rows.map((r) => r.id)).toEqual(['sam-1']);
    expect(rows[0]).toMatchObject({ kind: 'check_in', circleId: FAMILY, userId: SAM, checkInType: 'safe_arrival' });
  });

  it('a circle no alert of yours is about gives nothing', () => {
    expect(watchedCheckIns([checkIn('sam-1', WORK, SAM, at(9))], WORK, watched, at(0))).toEqual([]);
  });
});

describe('alerts and check-ins in one list', () => {
  it('newest first, and an alert with no time last, in its order', () => {
    const events: EventEntry<string>[] = [
      { kind: 'event', at: at(12), event: 'missed at 12' },
      { kind: 'event', at: null, event: 'undated' },
      { kind: 'event', at: at(8), event: 'battery at 8' },
    ];
    const watched = watchedMembers([{ circleId: FAMILY, targetUserId: SAM, isSelfAlert: false }], [], ME);
    const checkIns = watchedCheckIns([checkIn('c10', FAMILY, SAM, at(10)), checkIn('c14', FAMILY, SAM, at(14))], FAMILY, watched, at(0));
    const merged = mergeHistory(events, checkIns).map((e) => (e.kind === 'event' ? e.event : e.id));
    expect(merged).toEqual(['c14', 'missed at 12', 'c10', 'battery at 8', 'undated']);
  });
});
