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
 * The received invitations are read again while the page is open: the only way
 * to accept one is the Received Invites button, shown only while that list has
 * something in it. The rules for when to read them again are
 * lib/receivedInvitesRefresh's (tested there); the store's half (a new
 * invitation row) is in stores/notifications.named.test.ts. The page has no DOM
 * in these tests, so these pin how it uses them.
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const modal = readCode(join(__dirname, '..', 'components', 'ReceivedInvitesModal.tsx'));
const flat = (s: string) => s.replace(/\s+/g, ' ');

describe('an invitation that arrives while the page is open can be accepted without a reload', () => {
  it('a new invitation row in the bell reads them again', () => {
    expect(page).toContain('const invitesRefresh = receivedInvitesRefresher(() => circlesStore.fetchReceivedInvites());');
    expect(page).toContain('configureNotifications({ onInvitationRows: () => invitesRefresh.onInvitationRow() });');
    expect(page).toContain('configureNotifications({ onInvitationRows: undefined });');
  });

  it('so does the window coming back into view, through the gap; the listeners go with the page', () => {
    expect(flat(page)).toContain("const onInvitesVisible = () => { if (document.visibilityState === 'visible') invitesRefresh.onVisible(); };");
    expect(page).toContain("window.addEventListener('focus', onInvitesVisible);");
    expect(page).toContain("document.addEventListener('visibilitychange', onInvitesVisible);");
    expect(page).toContain("window.removeEventListener('focus', onInvitesVisible);");
    expect(page).toContain("document.removeEventListener('visibilitychange', onInvitesVisible);");
  });

  it('the button shows as soon as the list has something in it, as before', () => {
    expect(page).toContain('<Show when={circlesStore.receivedInvites().length > 0}>');
    expect(page).toContain('<button class="received-invites-btn" onClick={() => setShowReceivedInvitesModal(true)}');
  });

  it("an invitation's bell row opens Received Invites, which reads them on open, and selects no circle", () => {
    const nav = flat(page.slice(page.indexOf('onNavigate={(n) => {'), page.indexOf('onNavigate={(n) => {') + 900));
    expect(nav).toContain("if (n.notificationType === 'circle_invite') { setShowReceivedInvitesModal(true); return; }");
    expect(nav.indexOf("n.notificationType === 'circle_invite'")).toBeLessThan(nav.indexOf('if (circleId) setSelectedCircle(circleId);'));
    expect(flat(modal)).toContain('if (props.isOpen) { loadInvites(); }');
    expect(modal).toContain('await circlesStore.fetchReceivedInvites();');
  });
});
