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
 * A place alert opened in the editor can be paused/resumed and deleted there.
 * `toggleAlertActive` and `deleteAlert` must have a real UI caller: this is
 * the only web surface that pauses an alert (a background run and the place
 * dialog both round-trip `isActive`) and the only one that deletes a single
 * alert (the place dialog removes them all or none).
 *
 * Solid with no DOM in the node run, so this pins the wiring from the source.
 */
const src = join(__dirname, '..');
const modal = readCode(join(src, 'components', 'PlaceAlertModal.tsx'));

const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return text.slice(start, end);
};

describe('the place alert editor manages the alert it opened', () => {
  it('restores real UI callers for toggleAlertActive and deleteAlert', () => {
    expect(modal).toContain('placeAlertsStore.toggleAlertActive(editing.id)');
    expect(modal).toContain('placeAlertsStore.deleteAlert(editing.id)');
  });

  it('the handlers act only on the alert being edited, then close or show the words', () => {
    const toggle = between(modal, 'const handleToggleActive = async () => {', 'const handleDelete');
    expect(toggle).toContain('const editing = props.editingAlert;');
    expect(toggle).toContain('if (!editing || actionBusy()) return;');
    expect(toggle).toContain('props.onSuccess?.();');
    expect(toggle).toContain('handleClose();');
    expect(toggle).toContain("setLocalError(placeAlertsStore.error() || t('placeAlerts.saveFailed'));");

    const del = between(modal, 'const handleDelete = async () => {', 'const toggleCircle');
    expect(del).toContain('if (!editing || actionBusy()) return;');
    expect(del).toContain('placeAlertsStore.deleteAlert(editing.id)');
    expect(del).toContain('handleClose();');
  });

  it('shows pause/resume and delete buttons only while editing, labelled by state', () => {
    const actions = between(modal, '<div class="form-actions">', "{t('common.cancel')}");
    expect(actions).toContain('<Show when={props.editingAlert}>');
    expect(actions).toContain('onClick={handleToggleActive}');
    expect(actions).toContain('onClick={handleDelete}');
    expect(actions).toContain('props.editingAlert!.isActive');
    expect(actions).toContain("t('placeAlerts.disable')");
    expect(actions).toContain("t('placeAlerts.enable')");
    expect(actions).toContain("t('placeAlerts.delete')");
  });

  it('reuses labels that already exist in English', () => {
    expect(en.placeAlerts.disable).toBe('Disable');
    expect(en.placeAlerts.enable).toBe('Enable');
    expect(en.placeAlerts.delete).toBe('Delete');
  });
});
