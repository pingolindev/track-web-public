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
 * "For specific members ▾" is a disclosure, not the mode: the ticks alone say
 * who, and the disclosure only shows or hides them. If the save or the dirty
 * check counted the disclosure, closing it and saving a place with per-member
 * alerts would replace them with one alert about everyone: wider (whose
 * arrivals and departures) and dearer (more e-mail and SMS), with nothing on
 * screen saying so.
 */
const modal = readCode(join(__dirname, 'PlaceEditModal.tsx'));
const between = (src: string, a: string, b: string) => {
  const i = src.indexOf(a);
  expect(i, a).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf(b, i + a.length));
};
const save = between(modal, 'if (success && savedPlaceId && alertDataChanged) {', '    setIsSaving(false);');

describe('who a place\'s alerts are about', () => {
  it('the ticks alone: closed or open, ticked people get per-member alerts', () => {
    expect(save).toContain('const hasSpecificMembers = selected.size > 0;');
    expect(save).not.toContain('showMemberTargeting');
    // Everyone only when nobody is ticked: the circle-wide branch is the
    // other side of that one test.
    expect(save).toContain('if (hasSpecificMembers) {\n            alertsOutcome = await placeAlertsStore.saveAlertsForPlace(savedPlaceId, {\n              remove: removeAll,');
    expect(save).toContain('} else if (existingAlerts.length > 0) {\n            const hasPerUserAlerts = existingAlerts.some(');
  });

  it('opening or closing the list is no change to save', () => {
    const dirty = between(modal, 'const isAlertDataDirty = (): boolean => {', '\n  };');
    expect(dirty).not.toContain('showMemberTargeting');
    expect(dirty).toContain('!setsEqual(selectedMemberIds(), orig.selectedMemberIds) ||');
    // Nor is it kept as part of what was saved or what the dialog opened with.
    expect(modal).not.toMatch(/showMemberTargeting:/);
  });

  it('the button is a disclosure: it shows or hides the ticks, says which, and touches nothing else', () => {
    const button = between(modal, '<button\n                          class="member-targeting-toggle"', '</button>');
    expect(button).toContain('aria-expanded={memberListOpen()}');
    expect(button).toContain('onClick={() => {\n                            if (!memberListHeldOpen()) setShowMemberTargeting(!showMemberTargeting());\n                          }}');
    expect(button).toContain("aria-hidden=\"true\">&#9662;</span>");
    expect(button).not.toContain('setSelectedMemberIds');
    // The list it shows or hides; the ticks are drawn from the same state either way.
    expect(modal).toContain('<Show when={memberListOpen()}>\n                          <div class="member-targeting-list">');
  });

  it('it stays open while it would hide a "Not in {circle}" row, and says why it can\'t close', () => {
    expect(modal).toContain('const memberListHeldOpen = (): boolean => ticksOutside().length > 0;');
    expect(modal).toContain('const memberListOpen = (): boolean => showMemberTargeting() || memberListHeldOpen();');
    const button = between(modal, '<button\n                          class="member-targeting-toggle"', '</button>');
    expect(button).toContain("aria-disabled={memberListHeldOpen() ? 'true' : undefined}");
    expect(button).toContain('aria-describedby={memberListHeldOpen() && alertMembers() ? firstOutsideNoteId : undefined}');
    expect(modal).toContain('<span id={i() === 0 ? firstOutsideNoteId : undefined} class="member-targeting-note">');
  });
});
