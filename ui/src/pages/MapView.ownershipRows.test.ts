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
 * The page's half (stores/notifications.named.test.ts has the bell's): a new
 * takeover row (asked, refused, handed over) reads each of its circles' claims
 * again, once, so OwnershipClaimPanel stops showing a refused request and
 * shows a new one without a circle change or a reload. By itself the panel
 * reads the claim only when its circle changes (OwnershipClaimPanel.tsx
 * `createEffect(() => { const id = props.circleId; if (id) void
 * ownershipClaimsStore.refresh(id); })`).
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const flat = (s: string) => s.replace(/\s+/g, ' ');

describe('a takeover row while the page is open reads the claim again', () => {
  it('wired to the bell, and unwired with the page', () => {
    expect(page).toContain('configureNotifications({ onOwnershipRows: (rows) => readClaimsAgain(rows) });');
    expect(page).toContain('configureNotifications({ onOwnershipRows: undefined });');
  });

  it('each circle once, through the claims store', () => {
    const fn = flat(page.slice(page.indexOf('const readClaimsAgain = '), page.indexOf('const onInvitesVisible = ')));
    expect(fn).toContain('for (const circleId of new Set(rows.map((r) => r.circleId).filter((id): id is string => !!id))) { void ownershipClaimsStore.refresh(circleId); }');
  });
});
