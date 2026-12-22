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
import { circleDialogFate } from './circleDialog';
import { readCode } from './readCode.fixture';

/**
 * The Invite, Privacy and Transfer dialogs act on the circle they were opened
 * for. Keyed on the selected circle instead, a change of selection while one
 * is open would re-mount it for another circle, and an invitation could go to
 * a circle the person didn't choose.
 */
const A = 'c1c1c1c1-0000-4000-8000-000000000001';
const B = 'c2c2c2c2-0000-4000-8000-000000000002';
const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));

describe('circleDialogFate', () => {
  it('the circle still listed and selected: the dialog stays', () => {
    expect(circleDialogFate(A, A, [{ id: A }, { id: B }], true)).toBe('stay');
    expect(circleDialogFate(A, A.toUpperCase(), [{ id: A.replace(/-/g, '') }], true)).toBe('stay');
  });

  it('a notification, bell row or ?sos= link selects another circle: closed, never re-targeted', () => {
    expect(circleDialogFate(A, B, [{ id: A }, { id: B }], true)).toBe('moved');
    expect(circleDialogFate(A, null, [{ id: A }], true)).toBe('moved');
  });

  it('the circle leaves the whole list (deleted, or the person removed): gone', () => {
    expect(circleDialogFate(A, B, [{ id: B }], true)).toBe('gone');
    expect(circleDialogFate(A, null, [], true)).toBe('gone');
  });

  it('a partial or stale list (a further page, a read older than a create or join, a refused read) judges nothing gone', () => {
    expect(circleDialogFate(A, A, [{ id: B }], false)).toBe('stay');
    expect(circleDialogFate(A, A, [], false)).toBe('stay');
    expect(circleDialogFate(A, B, [{ id: B }], false)).toBe('moved');
  });
});

describe('the map page\'s circle dialogs', () => {
  it('each opens for the selected circle as it is then, and is keyed on that, not on the selection', () => {
    expect(page).toContain('const openCircleDialog = (open: (v: boolean) => void) => {\n    setDialogCircle(selectedCircle());\n    open(true);\n  };');
    expect(page).toContain('onClick={() => openCircleDialog(setShowInviteModal)}');
    expect(page).toContain('onClick={() => openCircleDialog(setShowPrivacyModal)}');
    expect(page).toContain('chooseCircleAction(() => openCircleDialog(setShowTransferOwnershipModal))');
    for (const show of ['showInviteModal', 'showPrivacyModal', 'showTransferOwnershipModal']) {
      expect(page).toContain(`<Show when={${show}() && dialogCircle()} keyed>`);
      expect(page).not.toContain(`<Show when={${show}() && selectedCircle()} keyed>`);
      expect(page).not.toContain(`setS${show.slice(1)}(true)`);
    }
  });

  it('when the page changes under an open one, it closes; gone says "This circle isn\'t on this device any more."', () => {
    expect(page).toContain(
      '    const fate = circleDialogFate(openedFor, selectedCircle(), circles(), circleListComplete());\n    if (fate === \'stay\') return;\n' +
        '    setShowInviteModal(false);\n    setShowPrivacyModal(false);\n    setShowTransferOwnershipModal(false);\n    setDialogCircle(null);\n' +
        "    if (fate === 'gone') notificationsStore.showToast(t('circles.notOnThisDevice'), undefined, 'info');",
    );
  });

  it('the two paths that change the selection under a dialog are the ones it covers', () => {
    // A circle leaving the list reopens the first one.
    expect(page).toContain('if (!selectedCircle() && firstCircleId) {\n            console.log(`[MapView] Auto-selecting first circle: ${firstCircleId}`);\n            setSelectedCircle(firstCircleId);');
    // A notification click, bell row or ?sos= link (viewAttentionOnMap).
    expect(page).toContain('if (circle && !sameId(selectedCircle(), circle.id)) setSelectedCircle(circle.id)');
  });
});
