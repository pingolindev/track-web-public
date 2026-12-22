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
 * MapView's rotation sweep: who runs a due repair, and who an owed removal. A
 * repair is any member's on a circle the server flagged, and an owner's or
 * admin's at any time: a plain member's browser never repairs an unflagged
 * circle (the server would refuse its rotation too, but this browser's rule
 * decides first). An owed removal is an owner's or admin's. The sweep lives
 * in the page; these pin its rule.
 */
describe('the rotation sweep: repairs and owed removals', () => {
  const page = readCode(join(__dirname, 'MapView.tsx'));

  it('a due repair runs only on a flagged circle, or from an owner\'s or admin\'s browser', () => {
    expect(page).toContain("const mayReKey = !!c.isOwner || circlesStore.membershipView(c.id)?.isOwnerOrAdmin === true;");
    expect(page).toContain('const repair = circlesStore.repairDue(c.id) && (!!c.keyRotationNeeded || mayReKey);');
  });

  it('an owed removal only from an owner\'s or admin\'s browser', () => {
    expect(page).toContain('const owedRemovals = !repair && mayReKey && circlesStore.removalsOwed(c.id);');
    // What only this page keeps goes into the ledger at every sweep, before its circles are planned.
    expect(page).toContain('circlesStore.keepPageLedger();\n    for (const c of mapped) {');
    // This browser's hand-over is finished from the sweep, before anything else re-keys the circle.
    expect(page).toContain('for (const c of mapped) {\n      if (circlesStore.handOverKept(c.id)) {');
    expect(page).toContain('void circlesStore.finishHandOver(c.id)');
  });

  it('the roles this person gave as the chain\'s owner go into the next record at once: swept, and swept right after the change', () => {
    expect(page).toContain('const owedRoles = !repair && !owedRemovals && mayReKey && circlesStore.roleChangesDue(c.id);');
    expect(page).toContain('if (!c.keyRotationNeeded && !reKeyHere && !repair && !owedRemovals && !owedRoles && !transitionOnly) continue;');
    expect(page).toContain('const result = await circlesStore.updateMemberRole(circleId, userId, role);\n    if (result.success) runRotationSweep(circles());');
  });

  it('the role control only where a role given here can reach the records: never on a browser that isn\'t the chain\'s owner (the claims ruling\'s UX)', () => {
    expect(page).toContain('<Show when={rosterIsSelected() && isOwnerOfSelectedCircle() && member.id !== getCurrentUserId() && roleChangesTakeEffectHere()}>');
    expect(page).toContain('return !!circleId && circlesStore.roleChangesTakeEffect(circleId);');
  });

  it('the page\'s own circle list reads its owner by canonical id', () => {
    expect(page).toContain('isOwner: sameId(c.owner_id, currentUserId),');
    expect(page).not.toContain('isOwner: c.owner_id === currentUserId');
  });
});
