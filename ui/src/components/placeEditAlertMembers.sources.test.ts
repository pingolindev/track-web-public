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
 * The place dialog draws its per-member ticks from the Alert circle's members,
 * not the map circle's: a tick for someone in the Alert circle alone would
 * otherwise be hidden, sent again on every save, and impossible to untick. A
 * tick the list doesn't show is a visible, checked row "Not in {circle}" that
 * the person can untick. The page never hides, drops or clears a tick (no
 * ticks reads as "everyone"), and never re-picks a circle that left.
 */
const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));
const modal = read('components', 'PlaceEditModal.tsx');
const store = read('stores', 'circles.ts');
const page = read('pages', 'MapView.tsx');
const between = (src: string, a: string, b: string) => {
  const i = src.indexOf(a);
  expect(i, a).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf(b, i + a.length));
};

describe('the people a place alert can be about', () => {
  it('are the Alert circle\'s members: the map\'s list for the map\'s circle, another circle\'s read for it, null while unknown', () => {
    expect(modal).toContain(
      "      const c = alertsCircle();\n      return props.isOpen && c && !sameId(c, props.selectedCircleId) ? c : false;\n    },\n    (circleId) => circlesStore.readMemberNames(circleId),",
    );
    const members = between(modal, 'const alertMembers = (): { id: string; displayName: string; nameKnown?: boolean }[] | null => {', '\n  };');
    expect(members).toContain('if (sameId(c, props.selectedCircleId)) return props.members ?? null;');
    expect(members).toContain('return otherCircleMembers.loading ? null : (otherCircleMembers() ?? null);');
  });

  it('the list, the names an alert is saved with, and a refusal\'s name all come from them; the map\'s members nowhere else', () => {
    expect(modal).toContain('<For each={alertMembers() ?? []}>');
    expect(modal).toContain('targetName: alertMembers()?.find((m) => m.id === memberId)?.displayName,');
    expect(modal).toContain(
      "const listed = alertMembers()?.find((m) => sameId(m.id, refusal.targetUserId));\n" +
        "    const name = (listed?.nameKnown ? listed.displayName : null)\n" +
        "      ?? (refusal.targetUserId ? circlesStore.memberNameAnywhere(refusal.targetUserId) : null);",
    );
    expect(modal.match(/props\.members/g)).toHaveLength(1);
  });

  it('a tick the list doesn\'t show is a visible, checked row, "Not in {circle}", that the person can untick', () => {
    expect(modal).toContain('const ticksOutside = (): string[] => ticksNotListed(selectedMemberIds(), alertMembers());');
    const rows = between(modal, '<For each={ticksOutside()}>', '</For>');
    expect(rows).toContain('type="checkbox"\n                                    checked');
    expect(rows).toContain('if (e.currentTarget.checked) return;\n                                      const updated = new Set(selectedMemberIds());\n                                      updated.delete(id);');
    expect(rows).toContain("{circlesStore.memberNameAnywhere(id) ?? t('circles.member')}");
    expect(rows).toContain("t('places.notInCircle', { circle: circleWords(alertsCircle()) })");
    // "Not in" only once the list is known: while it loads, or can't be read, it would be a guess.
    expect(rows).toContain('<Show when={alertMembers()}>\n                                      <span id={i() === 0 ? firstOutsideNoteId : undefined} class="member-targeting-note">');
    // The section shows while anyone is ticked, even when the list isn't known.
    expect(modal).toContain('<Show when={(alertMembers()?.length ?? 0) > 0 || selectedMemberIds().size > 0}>');
  });

  it('a tick still checked at save is sent, outside the list or not: the server\'s refusal names them', () => {
    // No ticks reads as "everyone" (the circle-wide alert); the ticks alone say who.
    expect(modal).toContain('const hasSpecificMembers = selected.size > 0;');
    const save = between(modal, 'if (hasSpecificMembers) {', '} else if (existingAlerts.length > 0) {');
    expect(save).toContain('create: [...selected].map((memberId) => ({');
    expect(save).not.toMatch(/ticksOutside|ticksNotListed|\.filter\(/);
    // The rows, and holding the list open while there are any; never the save.
    expect(modal.match(/ticksOutside\(\)/g)).toHaveLength(2);
  });

  it('nothing but the person empties the selection: the ticks are set only by the seed, a reset, and the two checkboxes', () => {
    expect(modal.match(/setSelectedMemberIds\(/g)).toHaveLength(7);
    // No effect writes them.
    for (const effect of modal.split('createEffect(').slice(1)) {
      expect(effect.slice(0, effect.indexOf('\n  });'))).not.toContain('setSelectedMemberIds(');
    }
  });

  it('an Alert circle that leaves the open dialog is never re-picked silently; the ticks stay; nothing is saved until one is chosen', () => {
    const effect = between(modal, '  createEffect(() => {\n    const circles = availableCircles();', '\n  });');
    // An alert's circle id comes as the server spells it, the list's canonical:
    // a spelling never reads as a circle that left.
    expect(effect).toContain('if (currentId && circles.some((c) => sameId(c.id, currentId))) return;');
    expect(effect).toContain(
      'if (props.isOpen && (currentId || alertCircleGone())) {\n' +
        '      if (!props.circlesComplete) return;\n' +
        '      setAlertCircleGone(true);\n      setAlertCircleId(null);\n      return;\n    }',
    );
    expect(effect).not.toContain('setSelectedMemberIds');
    expect(modal).toContain("{t('circles.notOnThisDevice')}");
    expect(modal).toContain('disabled={!name().trim() || isSaving() || (alertCircleGone() && addBoundary() && (alertOnEnter() || alertOnExit()))}');
    expect(modal).toContain('onChange={(e) => {\n                              setAlertCircleGone(false);\n                              setAlertCircleId(e.currentTarget.value || null);');
    // Cleared by choosing a circle, and at each opening and reset; set only by the effect.
    expect(between(modal, '  seedOnOpen(() => placeDialogSubject(props), () => {', '  const resetForm = () => {')).toContain('setAlertCircleGone(false);');
    expect(between(modal, '  const resetForm = () => {', '\n  };')).toContain('setAlertCircleGone(false);');
    expect(modal.match(/setAlertCircleGone\(/g)).toHaveLength(4);
  });

  it('while no Alert circle is chosen, the select says "Choose a circle", greyed, and it can\'t be chosen', () => {
    const select = between(modal, '<select\n                            class="form-input alert-circle-select"', '</select>');
    expect(select).toContain("classList={{ 'alert-circle-unchosen': !alertsCircle() }}");
    expect(select).toContain("<Show when={!alertsCircle()}>\n                              <option value=\"\" disabled>{t('places.chooseCircle')}</option>");
  });

  it('a circle place whose circle goes while the dialog is open: it closes, says so, and saves nothing', () => {
    const effect = between(modal, '  createEffect(() => {\n    const own = props.editingPlace?.circleId;', '\n  });');
    expect(effect).toContain('if (!props.isOpen || !own || !props.circlesComplete) return;');
    expect(effect).toContain('if (availableCircles().some((c) => sameId(c.id, own))) return;');
    expect(effect).toContain("notificationsStore.showToast(t('circles.notOnThisDevice'), undefined, 'info');\n    handleClose();");
    // Closing is all it does: no save, no place or alert write.
    expect(effect).not.toMatch(/handleSave|placesStore\.|placeAlertsStore\.|pendingChangesStore\./);
    expect(between(modal, '  const handleClose = () => {', '\n  };')).toBe('  const handleClose = () => {\n    resetForm();\n    props.onClose();');
  });

  it('nothing is judged gone but by the whole list from the newest read: the map\'s flag', () => {
    const effect = between(modal, '  createEffect(() => {\n    const circles = availableCircles();', '\n  });');
    expect(effect).toContain('if (!props.circlesComplete) return;\n      setAlertCircleGone(true);');
    expect(page).toContain('setCircleListComplete(!data.data?.has_more && listReads.mayClose(read));\n            setCircles(mapped);');
    expect(page).toContain('setCircleListComplete(!!data.success && listReads.mayClose(read));\n            setCircles([]);');
    expect(page.match(/setCircleListComplete\(/g)).toHaveLength(2);
    expect(page).toContain('circlesComplete={circleListComplete()}');
  });

  it('a new place\'s Alert circle, and an edited one\'s with no alerts yet, is the map\'s circle as the dialog opens, not whichever it last held', () => {
    expect(modal).toContain(
      '  const defaultAlertCircle = (): string | null => {\n    const circles = availableCircles();\n' +
        '    if (props.selectedCircleId && circles.some((c) => sameId(c.id, props.selectedCircleId))) return props.selectedCircleId;\n' +
        '    return circles[0]?.id ?? null;\n  };',
    );
    const seed = between(modal, '  seedOnOpen(() => placeDialogSubject(props), () => {', '  const resetForm = () => {');
    const newPlace = between(seed, '} else if (initialLocation) {', '\n    }\n');
    expect(newPlace).toContain('setAlertCircleId(defaultAlertCircle());');
    // An edited place with no alerts yet starts there too; one whose alerts use a circle keeps it.
    expect(seed).toContain(
      '      else if (alertsCircles.length === 1) setAlertCircleId(alertsCircles[0]);\n' +
        '      else if (alertsCircles.length === 0) setAlertCircleId(defaultAlertCircle());',
    );
    expect(between(modal, '  const resetForm = () => {', '\n  };')).toContain('setAlertCircleId(defaultAlertCircle());');
  });

  it('another circle\'s members are read with no side effects, and null when they can\'t be, or before its view exists', () => {
    const fn = between(store, 'const readMemberNames = async (circleId: string)', '\n  };');
    expect(fn).toContain('const rows = await fetchFullRoster(circleId);\n      if (!rows) return null;');
    expect(fn).toContain('if (!view) return null;');
    expect(fn).toContain('.filter((m) => m.id && view.shown.has(m.id));');
    // A row's name as the map's list words it, its stand-in translated.
    expect(fn).toContain('const opened = openedMemberName(circleId, m);');
    expect(fn).toContain("displayName: opened ?? (m.display_name || m.name || appWords('circles.member'))");
    expect(fn).not.toContain('memberDisplayName(');
    expect(fn).toContain('return null;');
    expect(fn).not.toMatch(/setMembers|setCircles|confirmRoster|actOnPass/);
  });
});

describe('the words, in every language', () => {
  const LOCALES = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
  const locale = (l: string) => JSON.parse(read('lib', 'i18n', 'locales', `${l}.json`)) as Record<string, Record<string, string>>;

  it('"Not in {circle}" and "This circle isn\'t on this device any more." in every language', () => {
    expect(locale('en').places.notInCircle).toBe('Not in {circle}');
    expect(locale('en').circles.notOnThisDevice).toBe("This circle isn't on this device any more.");
    expect(locale('en').places.chooseCircle).toBe('Choose a circle');
    for (const l of LOCALES) {
      expect(locale(l).places.notInCircle, l).toContain('{circle}');
      expect(locale(l).circles.notOnThisDevice, l).toBeTruthy();
      expect(locale(l).circles.notOnThisDevice, l).not.toMatch(/\{\w+\}/);
    }
  });
});
