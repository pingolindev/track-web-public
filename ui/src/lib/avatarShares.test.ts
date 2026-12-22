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
import { attemptKey, sharesToMake, type ShareCheck } from './avatarShares';

/**
 * The share check's decision: given the circles, the versions in use here and
 * what the server holds, which circles the account's picture is wrapped for
 * again. Never from behind, each circle and version once a session.
 */

const PIC = 'e9f8d7c6-b5a4-4938-a271-605f4e3d2c1b';
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

const check = (over: {
  circles?: Array<[string, number]>;
  inUse?: Record<string, number | null>;
  shared?: Record<string, number>;
  tried?: string[];
}): ShareCheck => ({
  avatarId: PIC,
  circles: (over.circles ?? []).map(([id, keyVersion]) => ({ id, keyVersion })),
  versionInUse: (id) => over.inUse?.[id] ?? null,
  shared: new Map(Object.entries(over.shared ?? {})),
  tried: new Set(over.tried ?? []),
});

describe('which circles the picture is wrapped for', () => {
  it('a circle the server holds no wrap for, under the version in use', () => {
    expect(sharesToMake(check({ circles: [[A, 3]], inUse: { [A]: 3 } }))).toEqual([{ circleId: A, version: 3 }]);
  });

  it('one wrapped under an older version, after a rotation; not one already under this version or a newer', () => {
    expect(sharesToMake(check({ circles: [[A, 4], [B, 2], [C, 5]], inUse: { [A]: 4, [B]: 2, [C]: 5 }, shared: { [A]: 3, [B]: 2, [C]: 6 } })))
      .toEqual([{ circleId: A, version: 4 }]);
  });

  it('behind, nothing: no key in use, or one older than the circle\'s', () => {
    expect(sharesToMake(check({ circles: [[A, 4], [B, 2]], inUse: { [A]: 3, [B]: null } }))).toEqual([]);
    // Behind even where an older wrap stands, and where none does.
    expect(sharesToMake(check({ circles: [[A, 4]], inUse: { [A]: 3 }, shared: { [A]: 2 } }))).toEqual([]);
  });

  it('ahead of the list (this browser\'s own rotation, not read back yet): the version in use', () => {
    expect(sharesToMake(check({ circles: [[A, 3]], inUse: { [A]: 4 }, shared: { [A]: 3 } }))).toEqual([{ circleId: A, version: 4 }]);
  });

  it('each circle and version once a session; the next version again, another picture too', () => {
    const tried = [attemptKey(PIC, A, 3)];
    expect(sharesToMake(check({ circles: [[A, 3]], inUse: { [A]: 3 }, tried }))).toEqual([]);
    expect(sharesToMake(check({ circles: [[A, 4]], inUse: { [A]: 4 }, tried }))).toEqual([{ circleId: A, version: 4 }]);
    expect(sharesToMake(check({ circles: [[B, 3]], inUse: { [B]: 3 }, tried }))).toEqual([{ circleId: B, version: 3 }]);
    expect(sharesToMake({ ...check({ circles: [[A, 3]], inUse: { [A]: 3 }, tried }), avatarId: 'another' })).toEqual([{ circleId: A, version: 3 }]);
  });

  it('only circles that are listed, by circle id whichever order the list has them in (the list stays as it was); none, none', () => {
    expect(sharesToMake(check({ circles: [], inUse: { [A]: 1 } }))).toEqual([]);
    const given = check({ circles: [[C, 1], [A, 1], [B, 1]], inUse: { [A]: 1, [B]: 1, [C]: 1 } });
    expect(sharesToMake(given).map((s) => s.circleId)).toEqual([A, B, C]);
    expect(given.circles.map((c) => c.id)).toEqual([C, A, B]);
  });

  it('a version below 1 is no circle\'s', () => {
    expect(sharesToMake(check({ circles: [[A, 0]], inUse: { [A]: 0 } }))).toEqual([]);
  });
});
