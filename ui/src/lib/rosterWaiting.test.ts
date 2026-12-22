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
import { rosterWaiting } from './rosterWaiting';
import { readCode } from './readCode.fixture';

/**
 * After "Join and share my location" a circle can read "2 members" over an
 * empty members list until another member's app confirms the newcomer, so the
 * list says why. And a member with no position never reads "active" (the
 * membership's state, raw and untranslated) beside a grey "No recent location"
 * dot.
 */

const circles = [{ id: 'c1' }, { id: 'c2', locked: true }];

describe('an empty roster says why', () => {
  it('when the open circle\'s roster was read and shows nobody', () => {
    expect(rosterWaiting('c1', 'c1', 0, circles)).toBe(true);
  });
  it('not while it is still being read, or the read is another circle\'s', () => {
    expect(rosterWaiting('c1', null, 0, circles)).toBe(false);
    expect(rosterWaiting('c1', 'c9', 0, circles)).toBe(false);
  });
  it('not when anyone is shown, not for a locked circle (its own words), not with no circle open', () => {
    expect(rosterWaiting('c1', 'c1', 1, circles)).toBe(false);
    expect(rosterWaiting('c2', 'c2', 0, circles)).toBe(false);
    expect(rosterWaiting(null, null, 0, circles)).toBe(false);
    expect(rosterWaiting('c3', 'c3', 0, circles)).toBe(false);
  });
});

describe('the map page (source)', () => {
  const map = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));

  it('the member list shows the almost-ready line while the roster is waiting', () => {
    expect(map).toContain('const memberListWaiting = (): boolean => rosterWaiting(selectedCircle(), membersCircleId(), members().length, circles());');
    expect(map).toMatch(/<Show when=\{memberListWaiting\(\)\}>\s*<p class="hint member-list-waiting" role="status">\{t\('circles\.almostReadyBody'\)\}<\/p>/);
  });

  it('no membership state as a location line; no position reads "No recent location"', () => {
    expect(map).not.toMatch(/m\.status \|\| 'Active'/);
    expect(map).toContain("lastSeen: '',");
    expect(map).toContain("const when = m.locationTimestamp ? formatRelativeTime(m.locationTimestamp) : m.lastSeen || t('circles.statusNoRecentLocation');");
    expect(map).toContain("const timeDisplay = member.locationTimestamp ? formatRelativeTime(member.locationTimestamp) : member.lastSeen || t('circles.statusNoRecentLocation');");
  });
});
