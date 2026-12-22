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
import { PENDING_LINE_KEYS } from './pending/lines';
import { readCode } from './readCode.fixture';

/**
 * Lines with no name this page can read each have their own wording. A
 * stand-in in the name slot would read "Member was removed from this
 * circle." or "…or untick This member.".
 */
const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));
const mapView = read('pages', 'MapView.tsx');
const placeEdit = read('components', 'PlaceEditModal.tsx');
const circlesSource = read('stores', 'circles.ts');
const LOCALES = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
const locale = (l: string) => JSON.parse(read('lib', 'i18n', 'locales', `${l}.json`)) as Record<string, Record<string, string>>;

describe('a line with no name this page can read', () => {
  it('the map page knows when a member\'s name is one it opened, not the "Member" stand-in nor the server\'s plain name', () => {
    expect(mapView).toContain("let memberName = m.display_name || m.name || t('circles.member');");
    expect(mapView).toContain('        let nameKnown = false;\n        if (m.encrypted_display_name && hasCircleKey(circleId)) {');
    expect(mapView).toContain("memberName = decryptDataV2(circleId, m.encrypted_display_name, 'display_name');\n            nameKnown = memberName.trim().length > 0;");
    expect(mapView).not.toMatch(/nameKnown = !!\(m\.display_name/);
    expect(mapView.match(/nameKnown = /g)).toHaveLength(2);
  });

  it('so does another circle\'s list, read for the place dialog', () => {
    expect(circlesSource).toContain('const opened = openedMemberName(circleId, m);');
    expect(circlesSource).toContain("displayName: opened ?? (m.display_name || m.name || appWords('circles.member')), nameKnown: opened !== null };");
  });

  it('a removal says "The member was removed" when the name is the stand-in', () => {
    expect(mapView).toContain(
      "        ? removed?.nameKnown\n          ? t('pending.removed', { name: removed.name, circle: removedCircle })\n          : t('pending.removedUnnamed', { circle: removedCircle })",
    );
    expect(mapView).not.toContain("name: members().find((m) => m.id === userId)?.name || t('circles.member'),");
    // Beside pending.removed in the lines every locale is checked for.
    expect(PENDING_LINE_KEYS).toContain('pending.removedUnnamed');
  });

  it('a refused place alert names someone only by a name this page opened; with none, "This member"', () => {
    expect(placeEdit).toContain(
      '    const listed = alertMembers()?.find((m) => sameId(m.id, refusal.targetUserId));\n' +
        '    const name = (listed?.nameKnown ? listed.displayName : null)\n' +
        '      ?? (refusal.targetUserId ? circlesStore.memberNameAnywhere(refusal.targetUserId) : null);',
    );
    // The map's list goes to the dialog with that knowledge.
    expect(mapView).toContain('          displayName: m.name,\n          nameKnown: m.nameKnown,\n        }))}\n        circles={circles().map(c => ({ id: c.id, name: c.name }))}');
    expect(placeEdit).toContain("return name ? t('places.alertRefusedOptedOut', { name }) : t('places.alertRefusedOptedOutUnnamed');");
    expect(placeEdit).toContain("return name ? t('places.alertRefusedNotInCircle', { name, circle }) : t('places.alertRefusedNotInCircleUnnamed', { circle });");
    expect(placeEdit).not.toContain('places.thisMember');
  });

  it('the words: English, every language, the same placeholders; the stand-in key gone', () => {
    expect(translate('en', 'pending.removedUnnamed', { circle: 'Family' })).toBe('The member was removed from Family.');
    expect(translate('en', 'places.alertRefusedOptedOutUnnamed')).toBe(
      "This member has turned off alerts about them, so these alerts weren't set up. Untick them to set up the rest.",
    );
    expect(translate('en', 'places.alertRefusedNotInCircleUnnamed', { circle: 'Family' })).toBe(
      "This member isn't in Family, so these alerts weren't set up. Choose a circle you're both in, or untick them.",
    );
    for (const l of LOCALES) {
      const d = locale(l);
      expect(d.pending.removedUnnamed, l).toContain('{circle}');
      expect(d.places.alertRefusedNotInCircleUnnamed, l).toContain('{circle}');
      expect(d.places.alertRefusedOptedOutUnnamed, l).not.toMatch(/\{\w+\}/);
      expect(d.places.thisMember, l).toBeUndefined();
    }
  });
});

describe('the member lines with a name slot on the map', () => {
  it('a member who turned sharing off: on their frozen marker\'s label and in their place\'s panel, "This member" when the name is the stand-in', () => {
    expect(mapView).toContain(
      "          label: member.frozen\n            ? member.nameKnown\n              ? t('sharingStatus.detailOff', { name: member.name })\n              : t('sharingStatus.detailOffUnnamed')",
    );
    expect(mapView).toContain(
      "{member.nameKnown ? t('sharingStatus.detailOff', { name: member.name }) : t('sharingStatus.detailOffUnnamed')}",
    );
    // No line says it with whatever name the member has.
    expect(mapView.match(/t\('sharingStatus\.detailOff', \{ name: member\.name \}\)/g)).toHaveLength(2);
    expect(mapView).not.toMatch(/\{t\('sharingStatus\.detailOff', \{ name: member\.name \}\)\}/);
  });

  it('their history hidden from this circle: the note under the filter says "This member" when the name is the stand-in', () => {
    expect(mapView).toContain(
      "    return m.nameKnown\n      ? t('sharingStatus.detailHistoryOff', { name: m.name })\n      : t('sharingStatus.detailHistoryOffUnnamed');",
    );
    expect(mapView).not.toContain("return t('sharingStatus.detailHistoryOff', { name: m.name });");
  });

  it('the history filter\'s chip finds the member by the canonical id, and says "Only this member\'s history" when the name is the stand-in (it read "Only \'s history")', () => {
    expect(mapView).toContain(
      "                    const member = members().find((m) => sameId(m.id, historyFilterMemberId()));\n" +
        "                    return member?.nameKnown\n" +
        "                      ? t('circles.viewingMemberHistory', { name: member.name })\n" +
        "                      : t('circles.viewingMemberHistoryUnnamed');",
    );
    expect(mapView).not.toContain('m.id === historyFilterMemberId()');
    expect(mapView).not.toMatch(/viewingMemberHistory', \{\s*name: [^}]*\|\| ''/);
  });

  it('the words: English, and in every language with no name slot', () => {
    expect(translate('en', 'sharingStatus.detailOffUnnamed')).toBe('This member turned off location sharing in this circle.');
    expect(translate('en', 'sharingStatus.detailHistoryOffUnnamed')).toBe("This member doesn't share their location history in this circle.");
    expect(translate('en', 'circles.viewingMemberHistoryUnnamed')).toBe("Only this member's history");
    for (const l of LOCALES) {
      const d = locale(l);
      for (const [group, key] of [['sharingStatus', 'detailOffUnnamed'], ['sharingStatus', 'detailHistoryOffUnnamed'], ['circles', 'viewingMemberHistoryUnnamed']] as const) {
        expect(d[group][key], `${l} ${group}.${key}`).toBeTruthy();
        expect(d[group][key], `${l} ${group}.${key}`).not.toMatch(/\{\w+\}/);
      }
    }
  });
});
