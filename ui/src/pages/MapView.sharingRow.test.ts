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
 * Why a member's location is not updating (lib/memberSharing), on the sidebar
 * row. The sentence ("{name} paused location sharing until 5:00 PM.") is about
 * somebody else. On your own row it would be about you in the third person,
 * and the click that opens it would take the place of flying to your marker,
 * which, unlike an absent member's, stays on the map. The page lives in one
 * component, so these pin it.
 */
describe('the sharing sentence is never about yourself', () => {
  const page = readCode(join(__dirname, 'MapView.tsx'));
  const between = (from: string, to: string) => {
    const start = page.indexOf(from);
    expect(start, from).toBeGreaterThan(-1);
    const end = page.indexOf(to, start + from.length);
    expect(end, to).toBeGreaterThan(start);
    return page.slice(start, end);
  };

  it('memberSharingDetail has nothing to say about your own row', () => {
    const fn = between('const memberSharingDetail = (m: Member): string | null => {', '\n  };');
    expect(fn).toContain('if (sameId(m.id, getCurrentUserId())) return null;');
  });

  it("the row's tooltip, its click and the sentence under it all ask memberSharingDetail", () => {
    expect(page).toContain('title={memberSharingDetail(member) ?? undefined}');
    expect(page).toContain('<Show when={sharingNoteFor() === member.id ? memberSharingDetail(member) : null}>');
    // Only the sentence branch returns early; every other row, yours included,
    // goes on to fly to the marker.
    const click = between('if (memberSharingDetail(member) !== null) {', 'map.flyTo({ center: [member.lng, member.lat], zoom: 16 });');
    expect(click).toContain('setSharingNoteFor((id) => (id === member.id ? null : member.id));');
    expect(click).toContain('if (member.lat && member.lng && map) {');
    expect(page).not.toContain('if (memberSharingText(member) !== null) {');
  });

  it("the location panel's label skips you the same way", () => {
    expect(page).toContain(
      'const notSharing = member && !sameId(member.id, getCurrentUserId()) ? memberSharingText(member) : null;',
    );
  });
});
