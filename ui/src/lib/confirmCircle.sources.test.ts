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
import { translate } from './i18n/translate';
import { readCode } from './readCode.fixture';

/**
 * Leave Circle, Delete Circle and Remove Member act on the circle they were
 * opened for, close when another is selected or that one goes, and name it.
 * Acting on the circle selected when Confirm is pressed could delete the wrong
 * one, with no undo: when the circle a dialog was opened for is deleted on
 * another device, the page opens the first circle in its place. Remove
 * Member's confirm holds the person, who may be in both circles.
 */
const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));
const page = read('pages', 'MapView.tsx');
const destination = read('components', 'DestinationModal.tsx');
const between = (src: string, a: string, b: string) => {
  const i = src.indexOf(a);
  expect(i, a).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf(b, i + a.length));
};

describe('each confirm acts on the circle it was opened for', () => {
  it('opened with the circle as it is then: Leave and Delete the selected one, Remove Member the one its list is from', () => {
    expect(page).toContain('onClick={() => chooseCircleAction(() => openCircleDialog(setShowLeaveConfirm))}>');
    expect(page).toContain('onClick={() => chooseCircleAction(() => openCircleDialog(setShowDeleteConfirm))}>');
    expect(page).toContain('  const openRemoveConfirm = (memberId: string) => {\n    setDialogCircle(membersCircleId());\n    setShowRemoveConfirm(memberId);\n  };');
    expect(page).toContain('openRemoveConfirm(member.id);');
    expect(page).not.toMatch(/setShow(Leave|Delete)Confirm\(true\)/);
    expect(page).not.toContain('setShowRemoveConfirm(member.id)');
  });

  it('Leave, Delete and Remove act on that circle, never the selection at Confirm', () => {
    for (const fn of ['const leaveCircle = async () => {', 'const deleteCircle = async () => {', 'const removeMember = async (userId: string) => {']) {
      expect(page).toContain(`${fn}\n    const circleId = dialogCircle();\n    if (!circleId) return;`);
    }
    // Delete clears the selection only if it is still the deleted circle.
    expect(between(page, 'const deleteCircle = async () => {', '\n  };')).toContain('if (sameId(selectedCircle(), circleId)) setSelectedCircle(null);');
  });

  it('another circle selected, or theirs gone from the whole list, closes them; gone says so', () => {
    const effect = between(page, "    if (!openedFor || !(showLeaveConfirm() || showDeleteConfirm() || showEraseConfirm() || showRemoveConfirm() !== null || askingOwnership())) return;", '\n  });');
    expect(effect).toContain('const fate = circleDialogFate(openedFor, selectedCircle(), circles(), circleListComplete());');
    expect(effect).toContain("if (fate === 'stay') return;");
    for (const close of ['setShowLeaveConfirm(false);', 'setShowDeleteConfirm(false);', 'setShowEraseConfirm(false);', 'setShowRemoveConfirm(null);', 'setDialogCircle(null);']) {
      expect(effect).toContain(close);
    }
    expect(effect).toContain("if (fate === 'gone') notificationsStore.showToast(t('circles.notOnThisDevice'), undefined, 'info');");
  });

  it('each names its circle, readable or "this circle"; Remove names the person only by a name this page opened', () => {
    expect(page).toContain("t('circles.leaveConfirmIn', { circle: readableCircleName(dialogCircle()) ?? t('circles.thisCircle') })");
    expect(page).toContain("t('circles.deleteConfirmIn', { circle: readableCircleName(dialogCircle()) ?? t('circles.thisCircle') })");
    const remove = between(page, "const member = members().find((m) => sameId(m.id, showRemoveConfirm()));", '})()}');
    expect(remove).toContain("const circle = readableCircleName(dialogCircle()) ?? t('circles.thisCircle');");
    expect(remove).toContain("? t('circles.removeConfirmFrom', { name: member.name, circle })\n                  : t('circles.removeConfirmUnnamed', { circle });");
    expect(remove).toContain('return member?.nameKnown');
  });
});

describe('the member rows act only on the circle their list is from, while it is the one open', () => {
  it('a late roster answer, for a circle no longer open, is dropped before it becomes the list', () => {
    expect(page).toContain(
      '      if (!sameId(circleId, selectedCircle())) return;\n      setMembers(updatedMembers);\n      setMembersCircleId(circleId);',
    );
  });

  it('the rows\' actions show only while the list is the selected circle\'s', () => {
    expect(page).toContain('const rosterIsSelected = (): boolean => !!membersCircleId() && sameId(membersCircleId(), selectedCircle());');
    expect(page).toContain("<Show when={rosterIsSelected() && mayManageMembersOfSelectedCircle() && member.id !== getCurrentUserId() && member.role !== 'owner'}>");
    expect(page).toContain('<Show when={rosterIsSelected() && isOwnerOfSelectedCircle() && member.id !== getCurrentUserId() && roleChangesTakeEffectHere()}>');
    expect(page).toContain("<Show when={\n                        rosterIsSelected()\n                        && member.role === 'owner'");
  });

  it('a role change acts on the row\'s circle, and only while it is the one open', () => {
    const fn = between(page, 'const changeMemberRole = async (userId: string, role: \'admin\' | \'member\') => {', '\n  };');
    expect(fn).toContain('    const circleId = membersCircleId();\n    if (!circleId || !rosterIsSelected()) return;');
    expect(fn).not.toContain('= selectedCircle()');
  });

  it('"Ask to take over" is held to its row\'s circle: sent there, and closed when another is selected or it goes', () => {
    expect(page).toContain('  const openOwnershipAsk = () => {\n    setDialogCircle(membersCircleId());\n    setAskingOwnership(true);\n  };');
    expect(page).toContain('openOwnershipAsk();');
    expect(page.match(/setAskingOwnership\(true\)/g)).toHaveLength(1);
    expect(page).toContain('circleId={askingOwnership() && dialogCircle() ? dialogCircle()! : selectedCircle()!}');
    expect(page).toContain('showRemoveConfirm() !== null || askingOwnership())) return;');
    expect(page).toContain('    setRemoveError(null);\n    setAskingOwnership(false);\n    setDialogCircle(null);');
  });

  it('leaving clears the selection only if it is still the circle left', () => {
    expect(between(page, 'const forgetLeftCircle = async (circleId: string) => {', '\n  };')).toContain('if (sameId(selectedCircle(), circleId)) setSelectedCircle(null);');
  });
});

describe('the sweep: no other action reads the live circle after it was asked', () => {
  it('a role change names its own circle in its refusal', () => {
    const fn = between(page, 'const changeMemberRole = async (userId: string, role: \'admin\' | \'member\') => {', '\n  };');
    expect(fn).toContain("t('pending.tooMany', { circle: readableCircleName(circleId) ?? t('circles.thisCircle') })");
    expect(fn).not.toContain('readableCircleName(selectedCircle())');
  });

  it('a destination is sent to, re-read for and named by the circle chosen as Send was pressed', () => {
    const fn = between(destination, 'const handleSubmit = async () => {', '\n  };');
    expect(fn).toContain('    const circleId = selectedCircle();\n    if (!circleId) {');
    expect(fn).toContain('        circleId,\n');
    expect(fn).toContain('await loadActiveDestinations(circleId);');
    expect(fn).toContain('setError(refusalText(circleId));');
    expect(fn.match(/selectedCircle\(\)/g)).toHaveLength(1);
  });
});

describe('the words', () => {
  it('each names {circle}; Remove names {name} only in its named line', () => {
    expect(translate('en', 'circles.leaveConfirmIn', { circle: 'Family' })).toBe('Are you sure you want to leave Family?');
    expect(translate('en', 'circles.deleteConfirmIn', { circle: 'Family' })).toBe(
      'Are you sure you want to delete Family? This action cannot be undone and all members will be removed.',
    );
    expect(translate('en', 'circles.removeConfirmFrom', { name: 'Maya', circle: 'Family' })).toBe('Are you sure you want to remove Maya from Family?');
    expect(translate('en', 'circles.removeConfirmUnnamed', { circle: 'Family' })).toBe('Are you sure you want to remove this member from Family?');
  });
});
