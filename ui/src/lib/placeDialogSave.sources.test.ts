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
 * The place dialog's "Alert circle" has to reach the alert it creates, and a
 * refused alert must not let the dialog close as if everything had been
 * saved. The store's side is tested in stores/pendingKinds.alerts.test.ts;
 * the dialog is Solid with no DOM in these tests, so this pins how it uses
 * the outcomes, as other *.sources tests here do.
 */

const dialog = readCode(join(__dirname, '..', 'components', 'PlaceEditModal.tsx'));
const between = (from: string, to: string) => {
  const start = dialog.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = dialog.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return dialog.slice(start, end);
};
const save = between('const handleSave = async () => {', 'const handleDelete = async () => {');

describe('the place dialog', () => {
  it('passes the circle chosen under "Alert circle" to every save that creates alerts', () => {
    const creating = save.split('placeAlertsStore.saveAlertsForPlace(savedPlaceId, {').slice(1)
      .filter((call) => /create: \[(?!\])/.test(call.slice(0, call.indexOf('});'))));
    expect(creating.length).toBe(3);
    for (const call of creating) expect(call.slice(0, call.indexOf('});'))).toContain('circleId: alertsCircle(),');
    // A circle place's own circle, else the dropdown's.
    expect(dialog).toContain('const alertsCircle = (): string | null => props.editingPlace?.circleId ?? alertCircleId();');
  });

  it('a failed alert save keeps the dialog open and says so; only a save with nothing failed closes it', () => {
    const tail = save.slice(save.indexOf('setIsSaving(false);'));
    const failed = tail.indexOf("if (alertsOutcome === 'behind' || alertsOutcome === 'tooMany' || alertsOutcome === 'failed') {");
    const shares = tail.indexOf('if (sharesNotDone.length > 0) {');
    const close = tail.indexOf('props.onClose();');
    expect(failed).toBeGreaterThan(-1);
    expect(shares).toBeGreaterThan(failed);
    expect(close).toBeGreaterThan(shares);
    expect(tail.slice(failed, shares)).toContain('setAlertsWaiting(alertsOutcome);\n      showFailure();\n      return;');
  });

  it('an existing alert that isn\'t updated is a failed save too', () => {
    expect(save).toContain('if (!updated) alertsOutcome = \'failed\';');
  });

  it('the words: a failed alert, a failed share, or the plan\'s limit', () => {
    const shown = between('<Show when={alertsWaiting()}>', '<Show when={props.editingPlace}>\n                {(place) => (');
    expect(shown).toContain("? t('places.alertNotSaved')");
    expect(shown).toContain("when={w() === 'failed' && placeAlertsStore.limitError()}");
    expect(shown).toContain("t('places.shareNotDone', {");
    expect(en.places.alertNotSaved).toBe("The place is saved, but its alert isn't set up yet. Select Save to try again.");
    expect(en.places.shareNotDone).toBe("The place is saved, but it couldn't be shared with {circle}. Select Save to try again.");
    // shareNotDone: a refusal no retry changes, and a share kept unanswered.
    expect(en.places.shareRefused).toBe("The place is saved, but it couldn't be shared with {circle}.");
    expect(en.places.shareUnanswered).toBe(
      "The place is saved, but it isn't clear yet whether it's shared with {circle}. While Track is open, it checks and tells you if it isn't.",
    );
    expect(en.places.shareUnknown).toBe("The place is saved, but it isn't clear whether it's shared with {circle}.");
    for (const s of [en.places.alertNotSaved, en.places.shareNotDone, en.places.shareRefused, en.places.shareUnanswered, en.places.shareUnknown]) {
      expect(s).not.toMatch(/\bkey\b|encrypt|SOS|circle_id|400/i);
    }
  });

  it('a share of a new place is tried again by itself, kept if still unanswered, and what didn\'t go out is said in its own line (shareNotDone)', () => {
    const shares = between("const sharesNotDone: Array<{ circleId: string; why: 'refused' | 'unanswered' | 'unknown' | 'notDone' }> = [];", 'setSharesFailed(sharesNotDone);');
    // Its tries stop once the dialog is closed, or the circle is taken off the place's list.
    expect(shares).toContain('            () => props.isOpen && pendingShareCircles().some((id) => sameId(id, circleId)),');
    expect(shares).not.toContain('placesStore.shareWithCircle(');
    // Kept unanswered, a second Save leaves it to this browser: never sent again from here.
    expect(shares).toContain("if (shared === true || shared === KEPT || shared === 'unanswered' || shared === 'unknown') setSharesDone((done) => [...done, circleId]);");
    expect(shares).toContain("if (shared === 'refused' || shared === 'unanswered' || shared === 'unknown') sharesNotDone.push({ circleId, why: shared });");
    expect(shares).toContain("else if (shared === 'tooMany' || shared === 'notKept') sharesNotDone.push({ circleId, why: 'notDone' });");
    expect(shares).toContain('if (sharesDone().includes(circleId)) continue;');
    // Each outcome its own line; "Select Save to try again" only where Save is the person's.
    const said = between('<For each={sharesFailed()}>', '</For>');
    expect(said).toContain("failed.why === 'refused'\n                      ? t('places.shareRefused', { circle: circleWords(failed.circleId) })");
    expect(said).toContain("failed.why === 'unanswered'\n                        ? t('places.shareUnanswered', { circle: circleWords(failed.circleId) })");
    expect(said).toContain("failed.why === 'unknown'\n                          ? t('places.shareUnknown', { circle: circleWords(failed.circleId) })");
    expect(said).toContain(": t('places.shareNotDone', { circle: circleWords(failed.circleId) })}");
  });

  it('Save again finishes the place this opening created, never a second one; made alerts aren\'t made twice', () => {
    expect(save).toContain('const placeIdSoFar = props.editingPlace?.id ?? createdPlaceId();');
    expect(save).toContain('success = (await placesStore.updatePlace(placeIdSoFar, changed)) !== false;');
    expect(between('const id = await placesStore.createPlace({ ...params, lat: lat(), lng: lng(), address: address().trim() });', '} else {')).toContain('setCreatedPlaceId(id);');
    expect(save).toContain("if (alertsOutcome === 'done' || alertsOutcome === 'kept') {\n      setAlertsSavedAs({");
    expect(dialog).toContain('const orig = alertsSavedAs() ?? originalAlertData();');
    expect(dialog).toContain('const orig = placeSavedAs() ?? originalPlaceData();');
    // And the button says Save once the place exists, as the messages do.
    expect(dialog).toContain("props.editingPlace || createdPlaceId() ? t('common.save') : t('places.create')");
  });
});

describe('a circle place\'s alerts, and a refusal that names a person', () => {
  it('the dropdown is locked to a circle place\'s own circle, and seeded from the alerts it edits', () => {
    const select = between('<select\n                            class="form-input alert-circle-select"', '</select>');
    expect(select).toContain("value={alertsCircle() || ''}");
    expect(select).toContain('disabled={!!props.editingPlace?.circleId}');
    const seed = between('seedOnOpen(() => placeDialogSubject(props), () => {', '  const resetForm = () => {');
    expect(seed).toContain('if (editingPlace.circleId) setAlertCircleId(editingPlace.circleId);');
    expect(seed).toContain('else if (alertsCircles.length === 1) setAlertCircleId(alertsCircles[0]);');
  });

  it('a refusal trying again can\'t change is said as such, with the person\'s name', () => {
    const words = between('const refusalWords = (): string | null => {', '\n  };');
    expect(words).toContain("if (!refusal || refusal.reason === 'other') return null;");
    expect(words).toContain("t('places.alertRefusedOptedOut', { name })");
    // The circle by a name this page could read, else "this circle".
    expect(words).toContain('const circle = circleWords(alertsCircle());');
    expect(words).toContain("t('places.alertRefusedNotInCircle', { name, circle })");
    expect(dialog).toContain("? refusalWords() ?? t('places.alertNotSaved')");
    expect(en.places.alertRefusedOptedOut).toBe("{name} has turned off alerts about them, so these alerts weren't set up. Untick {name} to set up the rest.");
    expect(en.places.alertRefusedNotInCircle).toBe("{name} isn't in {circle}, so these alerts weren't set up. Choose a circle you're both in, or untick {name}.");
    for (const s of [en.places.alertRefusedOptedOut, en.places.alertRefusedNotInCircle, en.places.alertCircleIsPlaces]) {
      expect(s).not.toMatch(/\bkey\b|encrypt|SOS|circle_id|40[03]/i);
    }
  });
});

describe('which refusal a save shows', () => {
  it('the alerts part of every save starts by forgetting the last save\'s refusal', () => {
    const part2 = between('let alertsOutcome: Awaited<ReturnType<typeof placeAlertsStore.saveAlertsForPlace>> | null = null;', 'if (success && savedPlaceId && alertDataChanged) {');
    expect(part2).toContain('placeAlertsStore.clearSaveOutcome();');
  });

  it('a refused removal is said as one, before any refusal of a person', () => {
    const words = between('const refusalWords = (): string | null => {', '\n  };');
    expect(words.indexOf("if (removal === 'off') return t('places.alertsNotTurnedOff');")).toBeGreaterThan(-1);
    expect(words.indexOf("if (removal === 'replaced') return t('places.oldAlertsNotRemoved');")).toBeLessThan(words.indexOf('const refusal = placeAlertsStore.saveRefusal();'));
    expect(en.places.alertsNotTurnedOff).toBe("The place is saved, but its alerts couldn't be turned off yet. Select Save to try again.");
    expect(en.places.oldAlertsNotRemoved).toBe("The new alerts are set up, but the earlier ones couldn't be removed yet. Select Save to try again.");
  });
});

/**
 * A refused alert leaves the dialog open, and its message can be out of view,
 * below Place Visibility, while the dialog stays scrolled to its alerts: all
 * the person would see is "Create" turning into "Save". lib/revealFailure
 * scrolls the message into view (tested there); this pins that every save that
 * leaves the dialog open asks for it, and that it finds each of the save's
 * messages.
 */
describe('a save that leaves the dialog open brings its words into view', () => {
  const tail = save.slice(save.indexOf('setIsSaving(false);'));
  const flat = (x: string) => x.replace(/\s+/g, ' ');

  it('each way the dialog stays open asks for it: alerts not done, a share not done, the place not saved', () => {
    expect(flat(tail)).toContain("if (alertsOutcome === 'behind' || alertsOutcome === 'tooMany' || alertsOutcome === 'failed') { setAlertsWaiting(alertsOutcome); showFailure(); return; }");
    expect(flat(tail)).toContain('if (sharesNotDone.length > 0) { showFailure(); return; }');
    expect(flat(tail)).toContain('if (success) { resetForm(); props.onSaved?.(); props.onClose(); } else { showFailure(); }');
  });

  it('it looks in the dialog for the first of the save\'s messages, the least scroll, and leaves focus alone', () => {
    const show = between('const showFailure = () => {', '\n  };');
    expect(show).toContain('requestAnimationFrame(() => revealFirstFailure(dialogEl, SAVE_FAILURE, prefersReducedMotion()));');
    expect(show).not.toContain('focus(');
    expect(dialog).toContain('<Dialog class="modal place-edit-modal" ref={dialogEl}');
    const selector = dialog.match(/const SAVE_FAILURE = '([^']+)';/)?.[1] ?? '';
    // Every message a failed save renders, by its own markup.
    for (const [part, markup] of [
      ['[data-testid="place-alerts-waiting"]', 'data-testid="place-alerts-waiting"'],
      ['[data-testid="place-share-not-done"]', 'data-testid="place-share-not-done"'],
      ['[data-testid="place-not-saved"]', 'data-testid="place-not-saved"'],
    ]) {
      expect(selector).toContain(part);
      expect(dialog).toContain(markup);
    }
    expect(selector).toContain('.limit-prompt');
    expect(readCode(join(__dirname, '..', 'components', 'LimitPrompt.tsx'))).toContain('<div class="limit-prompt" role="alert">');
  });

  it('the place\'s own failure is announced too, like the others', () => {
    expect(dialog).toContain('<div class="error-message" role="alert" data-testid="place-not-saved">');
  });

  it('it stops above the sticky Save row, not under it', () => {
    // 'nearest' alone leaves the message under the 72px row (message 777-833,
    // row from 760); 96px of scroll padding puts it at 681-737. In rem, so it
    // grows with the text as the row does.
    const css = readCode(join(__dirname, '..', 'index.css'));
    const start = css.indexOf('.place-edit-modal .modal-content {');
    const rule = css.slice(start, css.indexOf('\n}', start));
    expect(rule).toContain('overflow-y: auto;');
    expect(rule).toContain('scroll-padding-bottom: 6rem;');
    expect(css).toMatch(/\.modal \.form-actions \{\s*position: sticky;\s*bottom: 0;/);
  });
});

/**
 * Choosing only another "Alert circle" for a place's alerts and pressing Save
 * has to send the change, not close as saved. The store's replace is tested
 * in stores/pendingKinds.alerts.test.ts; the canonical comparison in
 * lib/placeAlertCircle.test.ts.
 */
describe('a place\'s alerts moved to another circle', () => {
  const flat = (x: string) => x.replace(/\s+/g, ' ');

  it('the one circle the alerts are for is part of what the dialog opened with, and of what a save made', () => {
    const seed = between('setOriginalAlertData({', '});');
    expect(seed).toContain('alertCircleId: alertsCircles.length === 1 ? alertsCircles[0] : null,');
    expect(dialog).toContain('const alertsCircles = [...new Set(existingAlerts.map((a) => a.circleId).filter((c): c is string => !!c))];');
    expect(between('setAlertsSavedAs({', '});')).toContain('alertCircleId: alertsCircle(),');
  });

  it('another circle chosen is a change to the alerts, compared on canonical ids; nothing changed is still nothing sent', () => {
    const dirty = between('const isAlertDataDirty = (): boolean => {', '\n  };');
    expect(dirty).toContain('alertsCircleMoved(orig.alertCircleId, alertsCircle())');
    expect(dialog).toMatch(/import \{[^}]*\balertsCircleMoved\b[^}]*\} from '\.\.\/lib\/placeAlertCircle';/);
    expect(save).toContain('if (success && savedPlaceId && alertDataChanged) {');
  });

  it('a move goes through the replace path for every kind of alert: never an update in place, which keeps their circle', () => {
    expect(flat(save)).toContain('const circleMoved = alertsCircleMoved((alertsSavedAs() ?? originalAlertData())?.alertCircleId, alertsCircle());');
    expect(save).toContain('if (hasPerUserAlerts || circleMoved) {');
    // Member alerts always replace, with the chosen circle.
    const members = between('if (hasSpecificMembers) {', '});');
    expect(members).toContain('remove: removeAll,');
    expect(members).toContain('circleId: alertsCircle(),');
  });
});

/**
 * Unticking "Alert me when members enter or leave" and saving turns this
 * person's alerts for the place off, also when no enter, exit or member field
 * changed. The box is `addBoundary`. It opens on whether this person has alerts
 * for the place (the store's hasAlertsForPlace: made, paused, or kept to go
 * out), never on the place's `alerts_enabled`, which is anyone's active alert:
 * another member's alert would tick it, so unticking would remove nothing, and
 * a paused alert of yours would untick it. The rule itself is tested on the
 * store (stores/pendingKinds.alerts.test.ts).
 */
describe('unticking the alert box turns the place\'s alerts off, and keeps its size', () => {
  it('unticking the box alone is a change to the alerts, against what the dialog opened with or last saved', () => {
    const dirty = between('const isAlertDataDirty = (): boolean => {', 'const setsEqual');
    expect(dirty).toContain('addBoundary() !== orig.addBoundary ||');
    expect(dialog).toContain('const hasAlerts = placeAlertsStore.hasAlertsForPlace(editingPlace.id);');
    expect(dialog).toContain('setAddBoundary(hasAlerts);');
    expect(dialog).toContain('addBoundary: hasAlerts,');
    // Not the place's own flag, which only says that a move takes the alerts on the place, anyone's, along.
    expect(dialog.match(/alertsEnabled/g)).toHaveLength(1);
    expect(dialog).toContain('<Show when={props.editingPlace?.alertsEnabled}>\n                    <div class="form-helper" data-testid="place-alerts-move">');
    const saved = save.slice(save.indexOf('setAlertsSavedAs({'));
    expect(saved.slice(0, saved.indexOf('});'))).toContain('addBoundary: addBoundary(),');
  });

  it('and that change, with the box unticked, removes the place\'s alerts', () => {
    const alerts = save.slice(save.indexOf('if (success && savedPlaceId && alertDataChanged) {'));
    // Also when the only alerts are kept to go out: the store's turn-off cancels those too.
    const turnOff = (indent: string) =>
      `${indent}} else if (placeAlertsStore.hasAlertsForPlace(savedPlaceId)) {\n`
      + `${indent}  alertsOutcome = await placeAlertsStore.saveAlertsForPlace(savedPlaceId, { remove: removeAll, create: [] });\n${indent}}`;
    // Enter and exit both off, under the ticked box.
    expect(alerts).toContain(turnOff('        '));
    // The other side of `if (addBoundary()) {`, so the unticked box.
    expect(alerts.split(`\n${turnOff('      ')}`).length - 1).toBe(1);
    expect(alerts.indexOf('\n      if (addBoundary()) {')).toBeGreaterThan(-1);
    expect(alerts.indexOf('\n      if (addBoundary()) {')).toBeLessThan(alerts.indexOf(`\n${turnOff('      ')}`));
  });

  it('the place keeps its own radius whatever the box says', () => {
    expect(save).toContain('radiusMeters: boundaryRadius(),');
    expect(dialog).not.toContain('addBoundary() ? boundaryRadius() : 150');
    expect(between('const isPlaceDataDirty = (): boolean => {', 'const isAlertDataDirty')).toContain('boundaryRadius() !== orig.boundaryRadius ||');
  });
});
