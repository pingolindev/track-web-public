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
import { readCode } from '../lib/readCode.fixture';

/**
 * When the key of a joined circle arrives after the join, the circle opens and
 * its members are read again, so its owner does not stay "Member" until a
 * switch away and back. The rule is lib/openCircle's circleOpenedAcross (tested
 * there). It is applied where the list is read, fetchCircles, so every path
 * that reads it (the circle poll, a create or join, an invitation's re-read,
 * the first load) re-reads the members of an open circle that opened; the poll
 * then leaves them alone.
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const flat = (s: string) => s.replace(/\s+/g, ' ');
const fcStart = page.indexOf('const fetchCircles = async () => {');
const fetchCircles = flat(page.slice(fcStart, page.indexOf('const fetchMembers = async', fcStart)));
const tickStart = page.indexOf('const membershipTick = async () => {');
const tick = flat(page.slice(tickStart, page.indexOf('const updated = known.map(', tickStart)));

describe('an open circle that opens across a read of the list gets its names', () => {
  it('fetchCircles decides against the list the page had, before replacing it, and reads the members once', () => {
    const decided = fetchCircles.indexOf('const openedHere = !!open && circleOpenedAcross( circles().find((c) => sameId(c.id, open)), mapped.find((c) => sameId(c.id, open)), );');
    expect(decided).toBeGreaterThan(-1);
    expect(fetchCircles.indexOf('const open = selectedCircle();')).toBeLessThan(decided);
    const replaced = fetchCircles.indexOf('setCircles(mapped);');
    expect(decided).toBeLessThan(replaced);
    // Set with whether the list is whole, in one batch.
    expect(fetchCircles).toContain('setCircles(mapped); }); if (openedHere && open) void fetchMembers(open);');
  });

  it('the circle poll reads them only for a roster change, and not again when the circle opened across its read', () => {
    expect(tick).toContain('if (listChanged || opened || versionMoved || withheldMoved) { await fetchCircles();');
    const after = tick.indexOf('await fetchCircles();');
    const across = tick.indexOf('const openedAcross = !!sel && circleOpenedAcross(selKnown, circles().find((c) => sameId(c.id, sel)));');
    expect(across).toBeGreaterThan(after);
    expect(tick).toContain('if (rosterMoved && sel && !openedAcross) void fetchMembers(sel); return; }');
    // The roster rule and the quiet path stay as they are.
    expect(tick).toContain('const rosterMoved = !!sel && !!selItem && !!selKnown && ( (selItem.member_count ?? selKnown.memberCount) !== selKnown.memberCount || (selItem.delivery_needed === true) !== !!selKnown.deliveryNeeded || (selItem.key_version || 1) !== (selKnown.keyVersion ?? 1) );');
    expect(flat(page)).toContain('setCircles(updated); if (rosterMoved && sel) void fetchMembers(sel);');
  });
});
