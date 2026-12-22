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
import { join } from 'path';
import { historyTurnedBackOn, withoutHiddenHistories, withoutHiddenTrails, type HistoryMember } from './hiddenHistory';
import { readCode } from './readCode.fixture';

/**
 * A viewer holds no trail of a member who hides their history from the circle,
 * whenever the roster says so; their position stays; and their history is read
 * again when they show it again.
 */

const ME = '0f0f0f0f-1111-4222-8333-444455556666';
const ANA = 'abcdef12-3456-4789-abcd-ef0123456789';
const BEN = '12345678-9abc-4def-8123-456789abcdef';
const OFF = { historyOff: true as const };

const trail = (n: number) => Array.from({ length: n }, (_, i) => ({ lat: i, lng: i, timestamp: new Date(i * 1000) }));

describe('the trails this page holds', () => {
  it('a member who hides their history has none; everyone else, and I, keep theirs', () => {
    const history = new Map([[ME, trail(2)], [ANA, trail(3)], [BEN, trail(4)]]);
    const members: HistoryMember[] = [{ id: ME, sharing: OFF }, { id: ANA, sharing: OFF }, { id: BEN }];
    const out = withoutHiddenHistories(history, members, ME);
    expect([...out.keys()]).toEqual([ME, BEN]);
    // The map it was given is not changed in place.
    expect(history.size).toBe(3);
  });

  it('matches ids in any spelling, and returns the same map when nothing goes', () => {
    const history = new Map([[ANA.toUpperCase(), trail(1)]]);
    expect(withoutHiddenHistories(history, [{ id: ANA, sharing: OFF }], ME).size).toBe(0);
    const kept = new Map([[ANA, trail(1)]]);
    expect(withoutHiddenHistories(kept, [{ id: ANA }], ME)).toBe(kept);
    expect(withoutHiddenHistories(kept, [{ id: BEN, sharing: OFF }], ME)).toBe(kept);
    expect(withoutHiddenHistories(kept, [], ME)).toBe(kept);
  });

  it('the roster\'s own copy goes too, and their position stays', () => {
    const members = [
      { id: ANA, sharing: OFF, lat: 1, lng: 2, locationHistory: trail(3) },
      { id: BEN, lat: 3, lng: 4, locationHistory: trail(1) },
      { id: ME, sharing: OFF, lat: 5, lng: 6, locationHistory: trail(2) },
    ];
    const out = withoutHiddenTrails(members, ME);
    expect(out[0]).toEqual({ id: ANA, sharing: OFF, lat: 1, lng: 2, locationHistory: undefined });
    expect(out[1]).toBe(members[1]);
    expect(out[2]).toBe(members[2]);
    // Nothing held: the same array, so nothing re-renders.
    expect(withoutHiddenTrails(out, ME)).toBe(out);
  });
});

describe('reading it again', () => {
  it('when someone listed with it off is listed with it on', () => {
    expect(historyTurnedBackOn([{ id: ANA, sharing: OFF }], [{ id: ANA.toUpperCase() }])).toBe(true);
    expect(historyTurnedBackOn([{ id: ANA, sharing: OFF }, { id: BEN }], [{ id: ANA, sharing: OFF }, { id: BEN }])).toBe(false);
    expect(historyTurnedBackOn([{ id: ANA }], [{ id: ANA }])).toBe(false);
    // Turning it off is the purge's business, not a read.
    expect(historyTurnedBackOn([{ id: ANA }], [{ id: ANA, sharing: OFF }])).toBe(false);
    // Someone who left, or who is listed for the first time.
    expect(historyTurnedBackOn([{ id: ANA, sharing: OFF }], [])).toBe(false);
    expect(historyTurnedBackOn([], [{ id: ANA }])).toBe(false);
  });
});

describe('the map page (source)', () => {
  const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));

  it('a viewer\'s history comes only from the server\'s history read, purged before it is held', () => {
    // Every write of the held trails: the read, the purge, and the clears.
    const writes = page.match(/setCircleMemberHistory\((?:new Map\(\)|[^()]*)\)/g) ?? [];
    expect(writes.length).toBe(page.split('setCircleMemberHistory(').length - 1);
    expect(writes.filter((w) => w !== 'setCircleMemberHistory(new Map())').sort()).toEqual(['setCircleMemberHistory(shown)', 'setCircleMemberHistory(shown)']);
    const read = page.slice(page.indexOf('const fetchLocationHistory = async'), page.indexOf('const fetchPersonalLocationHistory = async'));
    // A minor's points sealed before their moment go too (lib/historyShownFrom), after the purge.
    expect(read).toContain(
      'const shown = membersCircleId() === circleId\n        ? withoutPointsBeforeTheirMoment(withoutHiddenHistories(historyByUser, members(), me), members(), me)\n        : historyByUser;',
    );
    expect(read).toContain("withoutHiddenTrails(prev.map((member) => ({\n          ...member,\n          locationHistory: shown.get(member.id) || [],\n        })), me)");
  });

  it('the purge runs on every roster change, and a member showing it again is read again', () => {
    const effect = page.slice(page.indexOf('let historyRosterSeen'), page.indexOf('let historyRosterSeen') + 1400);
    expect(effect).toContain('const list = members();\n    const circleId = membersCircleId();');
    expect(effect).toContain('const shown = withoutPointsBeforeTheirMoment(withoutHiddenHistories(held, list, me), list, me);');
    expect(effect).toContain('const trimmed = withoutTrailPointsBeforeTheirMoment(withoutHiddenTrails(list, me), me);');
    expect(effect).toContain('historyTurnedBackOn(before.members, trimmed)');
    expect(effect).toContain('before.circleId === circleId && selectedCircle() === circleId && !timeRange.isLive()');
    expect(effect).toContain('void fetchLocationHistory(circleId, timeRange.startTime(), timeRange.endTime())');
  });
});
