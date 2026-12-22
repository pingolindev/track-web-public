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
 * A circle deleted by its owner, or one this person was removed from, leaves
 * the server's list. The open circle has to close with it: left open, its
 * members, buttons and markers stay, and its members and positions are read
 * every 30 s, 404 each time, until a reload. The rule is lib/openCircle's
 * (tested there); the page has no DOM in these tests, so these pin how it uses
 * it.
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const flat = (s: string) => s.replace(/\s+/g, ' ');
const start = page.indexOf('const fetchCircles = async () => {');
const fetchCircles = flat(page.slice(start, page.indexOf('const fetchMembers = async', start)));

describe('a circle that left the list is no longer open', () => {
  it('a complete list without the open circle closes it, before the first circle is opened', () => {
    const keep = 'setSelectedCircle(openCircleAfterList(selectedCircle(), mapped.map((c) => c.id), !data.data?.has_more));';
    expect(fetchCircles).toContain(keep);
    // Before the sign-in rule that opens the first circle when none is open, so
    // the page moves to a circle it still has rather than to none.
    expect(fetchCircles.indexOf(keep)).toBeLessThan(fetchCircles.indexOf('if (!selectedCircle() && firstCircleId) {'));
  });

  it('a successful empty list leaves none open', () => {
    expect(fetchCircles).toContain(
      '} else { batch(() => { setCircleListComplete(!!data.success && listReads.mayClose(read)); setCircles([]); }); ' +
        'if (data.success) { noteCircleList([]); if (listReads.mayClose(read)) setSelectedCircle(openCircleAfterList(selectedCircle(), [], !data.data?.has_more)); } }',
    );
  });

  it("only the newest read asked for after the latest create or join may close", () => {
    // The number is taken as the read is asked for, not when it answers.
    expect(fetchCircles).toContain('const read = listReads.ask(); const data = await readCircleList();');
    expect(fetchCircles).toContain('if (listReads.mayClose(read)) { setSelectedCircle(openCircleAfterList(selectedCircle(), mapped.map((c) => c.id), !data.data?.has_more)); }');
    expect(fetchCircles.match(/setSelectedCircle\(openCircleAfterList\(/g)).toHaveLength(2);
    expect(fetchCircles.match(/if \(listReads\.mayClose\(read\)\) /g)).toHaveLength(2);
    // A create and a join mark the reads already asked for, before the page reads the list again.
    expect(flat(page)).toContain('onSuccess={(circleId) => { listReads.joined(); fetchCircles(); setSelectedCircle(circleId); }}');
    expect(flat(page)).toContain('onAccepted={() => { listReads.joined(); return fetchCircles(); }}');
    expect(page).toContain('const listReads = circleListReads();');
  });

  it('the circle poll reads the list again when a circle left it, which is what applies the rule', () => {
    expect(page).toContain('const listChanged = items.length !== known.length || known.some((c) => !ids.has(c.id));');
    expect(flat(page)).toContain('if (listChanged || opened || versionMoved || withheldMoved) { await fetchCircles();');
  });

  it('with none open, the members and positions of the old circle stop', () => {
    expect(flat(page)).toContain('if (circleId) { fetchMembers(circleId); } else { setMembers([]); setMembersCircleId(null); }');
    expect(flat(page)).toContain('if (circleId) { locationsStore.startPolling(circleId); } else { locationsStore.stopPolling(); }');
  });

  it('what this browser trusts about the circle is not touched by the list: only a Leave or Delete forgets it', () => {
    // Forgetting pins or key memory because the server's list dropped a circle
    // would let the server reset what the browser trusts.
    expect(fetchCircles).not.toContain('forgetCircle(');
    expect(fetchCircles).not.toContain('deleteCircleKey(');
    expect(fetchCircles).not.toContain('forgetDeliveryApprovals(');
  });
});

describe('a bell row opens only a circle that is still in the list', () => {
  const at = page.indexOf('onNavigate={(n) => {');
  const nav = flat(page.slice(at, page.indexOf('/>', at)));

  it('the row asks the list, and a circle not in it opens nothing', () => {
    expect(nav).toContain('const circleId = listedCircle(n.circleId, circles().map((c) => c.id)); if (n.circleId && !circleId) return; if (circleId) setSelectedCircle(circleId);');
    expect(nav).not.toContain('setSelectedCircle(n.circleId)');
  });

  it('before anything else the row does for its circle ("needs attention", a destination)', () => {
    const guard = nav.indexOf('if (n.circleId && !circleId) return;');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(nav.indexOf('needsAttentionStore.requestFocus(sosId)'));
    expect(guard).toBeLessThan(nav.indexOf('destinationsStore.fetchCircleDestinations('));
  });
});
