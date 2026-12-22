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
import en from './i18n/locales/en.json';
import { readCode } from './readCode.fixture';

/**
 * Matches the server, which lets an admin invite, manage invitations and remove
 * members (`verify_circle_role(…, &["owner", "admin"])` in invite_by_email,
 * list_invites, revoke_invite; eject_and_rotate on can_rotate_keys, never the
 * owner, never yourself); only the owner changes roles, transfers or deletes.
 */

const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
const dialog = readCode(join(__dirname, '..', 'components', 'CircleInvitesModal.tsx'));
const between = (src: string, a: string, b: string) => {
  const i = src.indexOf(a);
  expect(i, a).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf(b, i));
};

describe('what an admin may do on the web', () => {
  it('owner, or an admin by the roster this browser read', () => {
    expect(between(page, 'const mayManageMembersOfSelectedCircle = () => {', '};')).toContain(
      'return isOwnerOfSelectedCircle() || (!!id && circlesStore.membershipView(id)?.isOwnerOrAdmin === true);',
    );
  });

  it('Invite for owners and admins whose invitation counts in the chain; Manage invites on the roster\'s word; Transfer and Delete for the owner alone', () => {
    // The actions are labelled buttons and the "More" menu, gated by role.
    const actions = between(page, '<div class="section-actions">\n                  <Show when={mayManageMembersOfSelectedCircle() && invitesTakeEffectHere()}>', '<div class="member-list">');
    const invite = between(actions, '<Show when={mayManageMembersOfSelectedCircle() && invitesTakeEffectHere()}>', '</Show>');
    // Each opens for the circle selected as it is then (openCircleDialog).
    expect(invite).toContain('openCircleDialog(setShowInviteModal)');
    expect(invite).not.toContain('setShowCircleInvitesModal');
    const managed = between(actions, '<Show when={mayManageMembersOfSelectedCircle()}>', '</Show>');
    expect(managed).toContain('setShowCircleInvitesModal(true)');
    expect(managed).not.toContain('setShowInviteModal');
    expect(managed).not.toContain('setShowTransferOwnershipModal');
    expect(managed).not.toContain('setShowDeleteConfirm');
    const transfer = between(actions, '<Show when={isOwnerOfSelectedCircle()}>', '</Show>');
    expect(transfer).toContain('openCircleDialog(setShowTransferOwnershipModal)');
    expect(transfer).not.toContain('setShowInviteModal');
    // Delete for the owner; everyone else gets Leave in its place.
    const last = between(actions, '<Show\n                          when={isOwnerOfSelectedCircle()}', '</Show>');
    // Each confirm opens for the circle selected as it is then (openCircleDialog).
    expect(between(last, 'fallback={', '>\n                          <button')).toContain('openCircleDialog(setShowLeaveConfirm)');
    expect(last.slice(last.indexOf('>\n                          <button'))).toContain('openCircleDialog(setShowDeleteConfirm)');
    expect(between(page, 'const invitesTakeEffectHere = () => {', '};')).toContain('return !!circleId && circlesStore.invitesTakeEffect(circleId);');
  });

  it('remove: owners and admins, never yourself, never the owner; role changes stay the owner\'s', () => {
    expect(page).toContain("<Show when={rosterIsSelected() && mayManageMembersOfSelectedCircle() && member.id !== getCurrentUserId() && member.role !== 'owner'}>");
    expect(between(page, "<Show when={rosterIsSelected() && mayManageMembersOfSelectedCircle() && member.id !== getCurrentUserId() && member.role !== 'owner'}>", '</Show>'))
      .toContain('openRemoveConfirm(member.id);');
    expect(page).toContain('<Show when={rosterIsSelected() && isOwnerOfSelectedCircle() && member.id !== getCurrentUserId() && roleChangesTakeEffectHere()}>');
  });

  it('Manage invites lists the circles you own or are an admin of, and says so when there are none', () => {
    expect(dialog).toContain('props.circles.filter((c) => c.isOwner === true || circlesStore.membershipView(c.id)?.isOwnerOrAdmin === true);');
    expect(dialog).not.toContain('ownedCircles');
    expect(en.circleInvites.noOwnedCircles).toBe("Only a circle's owner and admins can manage its invitations.");
    for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
      const s = (JSON.parse(readCode(join(__dirname, 'i18n', 'locales', `${lang}.json`))) as { circleInvites: { noOwnedCircles?: string } }).circleInvites.noOwnedCircles;
      expect(s, lang).toBeTruthy();
      expect(s, lang).not.toBe(en.circleInvites.noOwnedCircles);
    }
  });
});
