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
import { join } from 'node:path';
import { readCode } from '../lib/readCode.fixture';

/**
 * The two places this browser reads a circle's pending invitations drop the
 * records of ours the list no longer shows (the rule itself is tested in
 * lib/membershipConfirmation.test.ts).
 */
describe('the pending list settles our invitee records', () => {
  const store = readCode(join(__dirname, 'circles.ts'));

  it('both readers of the list hand it over, and a possibly truncated list is not used', () => {
    expect(store).toContain('    if (!isApiSuccess(listed)) return 0;\n    settleAbsentInvitees(circleId, listed.data);');
    expect(store).toContain('      setPendingInvites(invites);\n      settleAbsentInvitees(circleId, response.data);');
    expect(store).toContain('if (!me || listed.length >= INVITES_LIST_LIMIT) return;');
    expect(store).toContain('const recentFloor = Date.now() + (INVITATION_LIFETIME_SECS - JUST_SENT_SECS) * 1000;');
  });
});
