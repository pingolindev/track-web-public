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
import { translate } from '../lib/i18n/translate';
import { readCode } from '../lib/readCode.fixture';

/**
 * In a circle this page can't read every member reads "Member", so the owner
 * couldn't tell whom they hand the circle to. Transfer waits until the circle
 * can be read, and only someone whose name this page can read can be picked;
 * the rest stay listed, disabled, with the reason.
 */
const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));
const page = read('pages', 'MapView.tsx');
const dialog = read('components', 'TransferOwnershipModal.tsx');
const between = (src: string, a: string, b: string) => {
  const i = src.indexOf(a);
  expect(i, a).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf(b, i + a.length));
};

describe('Transfer waits for a circle this page can read', () => {
  const item = between(page, '<Show when={isOwnerOfSelectedCircle()}>\n                          <button\n                            type="button"\n                            role="menuitem"', '</Show>\n                        </Show>');

  it('the More menu\'s item stays, disabled and focusable, with its reason tied to it', () => {
    expect(item).toContain('role="menuitem"');
    expect(item).toContain("aria-disabled={readableCircleName(selectedCircle()) === undefined ? 'true' : undefined}");
    expect(item).toContain('aria-describedby={readableCircleName(selectedCircle()) === undefined ? transferWaitsId : undefined}');
    expect(item).toContain("<span id={transferWaitsId} role=\"none\" class=\"context-menu-note\">{t('circles.transferWaitsForCircle')}</span>");
    // Never `disabled`: a disabled button can't take focus, and the reason would go unread.
    expect(item).not.toMatch(/\sdisabled=/);
  });

  it('pressing it while the circle can\'t be read opens nothing', () => {
    expect(item).toContain('if (readableCircleName(selectedCircle()) === undefined) return;\n                              chooseCircleAction(() => openCircleDialog(setShowTransferOwnershipModal));');
  });

  it('the dialog is given the circle\'s own name, never the list\'s placeholder', () => {
    expect(page).toContain('circleName={readableCircleName(circleId) ?? \'\'}\n            members=');
  });
});

describe('only someone whose name this page can read can be picked', () => {
  it('a member is pickable only with a name this page opened: never the stand-in, never the server\'s plain name', () => {
    expect(dialog).toContain('const pickable = (m: { nameKnown?: boolean }) => m.nameKnown === true;');
    // The map page knows it only from a name it decrypted, and not an empty one.
    expect(page).toContain('        let nameKnown = false;\n        if (m.encrypted_display_name && hasCircleKey(circleId)) {');
    expect(page).toContain("memberName = decryptDataV2(circleId, m.encrypted_display_name, 'display_name');\n            nameKnown = memberName.trim().length > 0;");
    expect(page).not.toMatch(/nameKnown = !!\(m\.display_name/);
    // The dialog's rows are the map's members, nameKnown with them.
    expect(page).toContain("members={members().map(m => ({ ...m, role: m.role || 'member' as const }))}");
  });

  it('the rows are radio buttons in a named group: the keyboard picks, and a row that can\'t be picked is disabled with its reason', () => {
    expect(dialog).toContain('<div class="member-select-list" role="radiogroup" aria-labelledby={pickLabelId}>');
    expect(dialog).toContain("<label id={pickLabelId}>{t('transferOwnership.selectMember')}</label>");
    const row = between(dialog, '<input\n                          type="radio"', '/>');
    // One name for the group: arrow keys move between its radios, and skip a disabled one.
    expect(row).toContain('name={pickGroup}');
    expect(row).toContain('disabled={!pickable(member)}');
    expect(row).toContain('aria-describedby={pickable(member) ? undefined : noteId}');
    expect(row).toContain('onChange={() => {\n                            if (!pickable(member)) return;\n                            setPickAgain(false);\n                            setSelectedMember(member.id);');
    expect(dialog).toContain("<span id={noteId} class=\"member-select-note\">{t('transferOwnership.nameNotShownYet')}</span>");
    // No row is a bare clickable box.
    expect(dialog).not.toMatch(/<div\s+class=\{`member-select-item/);
  });

  it('a pick that stops standing (their name no longer opens here, or they left) is cleared, said, and never confirmed or sent', () => {
    expect(dialog).toContain(
      '    const id = selectedMember();\n    const m = id ? eligibleMembers().find((x) => sameId(x.id, id)) : undefined;\n    return m && pickable(m) ? m : null;',
    );
    expect(dialog).toContain(
      '    if (selectedMember() && !pickedMember() && !isTransferring()) {\n      setSelectedMember(null);\n      setShowConfirm(false);\n      setPickAgain(true);',
    );
    // Confirm, and the transfer itself, take only a pick that stands.
    expect(dialog).toContain('onClick={() => {\n                    if (pickedMember()) setShowConfirm(true);\n                  }}\n                  disabled={!pickedMember()}');
    expect(dialog).toContain('    const newOwnerId = pickedMember()?.id;\n    if (!newOwnerId) return;');
    expect(dialog).toContain('const selectedMemberName = () => pickedMember()?.name || \'\';');
    expect(dialog).toContain("<p class=\"member-select-again\" role=\"status\">{t('transferOwnership.pickAgain')}</p>");
    // The owner is left out by canonical id.
    expect(dialog).toContain('props.members.filter((m) => !sameId(m.id, props.currentUserId))');
  });

  it('a row\'s role is said in the list\'s own words, never the raw role', () => {
    expect(dialog).toContain("role === 'owner' ? t('circles.owner') : role === 'admin' ? t('circles.admin') : null;");
    expect(dialog).toContain('<Show when={roleLabel(member.role)}>\n                            {(label) => <span class="member-role">{label()}</span>}');
    expect(dialog).not.toContain('{member.role}');
  });

  it('the words', () => {
    expect(translate('en', 'circles.transferWaitsForCircle')).toBe('Available once this circle opens here.');
    expect(translate('en', 'transferOwnership.nameNotShownYet')).toBe('Available once their name shows here.');
    expect(translate('en', 'transferOwnership.pickAgain')).toBe("Your choice was cleared: that person can't be picked now.");
  });
});
