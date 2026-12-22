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
import { readCode } from './readCode.fixture';

/**
 * While a member has paused or turned off location sharing, the server
 * neither claims nor cancels their destination; it stays active. So wherever
 * the web shows it, it says why it isn't moving: their status line ("Location
 * sharing off", "Paused until …"), the same words as their row
 * (lib/memberSharing `sharingRowText`). The web shows no ETA to replace.
 */

const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));

describe('a not-sharing member\'s destination says why it isn\'t moving (source)', () => {
  const dialog = read('components', 'DestinationModal.tsx');
  const page = read('pages', 'MapView.tsx');
  const circles = read('stores', 'circles.ts');

  it('the destinations list: under whose it is, their status; nothing on your own, nothing while they share', () => {
    const fn = dialog.slice(dialog.indexOf('const creatorSharing = (dest: Destination)'), dialog.indexOf('const handleAddressInput'));
    // Ids in any spelling.
    expect(fn).toContain('if (sameId(dest.userId, props.currentUserId)) return null;');
    expect(fn).toContain('const sharing = circleMembers().find(m => sameId(m.id, dest.userId))?.sharing;');
    expect(fn).toContain('return sharingRowText(t, sharing, new Date(), {');
    expect(dialog).toContain('<Show when={creatorSharing(dest)}>\n                            {(line) => <div class="destination-owner-sharing">{line()}</div>}');
    // The names it reads come with each member's status, from the same roster read.
    expect(circles).toContain('sharing: sharingStatusFromRoster(m),');
  });

  it('the map\'s destination marker says it on hover too', () => {
    expect(page).toContain('const creatorSharing = creator && !sameId(creator.id, selfId) ? memberSharingText(creator) : null;');
    expect(page).toContain("${creatorSharing ? `<div style=\"color: #ddd; font-size: 12px;\">${escapeHtml(creatorSharing)}</div>` : ''}");
  });
});
