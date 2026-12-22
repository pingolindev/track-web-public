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
import { lines, renderLine } from '../lib/pending/lines';
import { readCode } from '../lib/readCode.fixture';

/**
 * The circle list names a circle this page can't read "Locked circle" (or
 * "Name unavailable"). A membership question copying that name would read "Let
 * Maya into Locked circle?", so a question takes a circle's name only when
 * this page could read it, and says "this circle" otherwise.
 */
const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));
const store = read('stores', 'circles.ts');
const modal = read('components', 'MembershipQuestionModal.tsx');
const mapView = read('pages', 'MapView.tsx');
const LOCALES = ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
const placeEdit = read('components', 'PlaceEditModal.tsx');
const destination = read('components', 'DestinationModal.tsx');

describe('a question names a circle only by a name this page could read', () => {
  it('that name is the one MapView notes, which is never a placeholder', () => {
    expect(store).toContain("export const questionCircleName = (circleId: string): string => knownCircleName(circleId) ?? '';");
    expect(mapView).toContain("for (const c of mapped) if (!c.locked && c.name !== t('circles.nameUnavailable')) noteCircleName(c.id, c.name);");
  });

  it('every question takes it: renew, let in and reset, the late joiner, promote, and a renewal run later', () => {
    expect(store.match(/circleName: questionCircleName\((?:c\.)?circleId\),/g)).toHaveLength(3);
    expect(store.match(/const circleName = questionCircleName\(circleId\);/g)).toHaveLength(2);
    // Nothing copies the list's name into a question.
    expect(store).not.toMatch(/circleName: circle\.name\b/);
    expect(store).not.toMatch(/circleName: circles\(\)\.find\(/);
    expect(store).not.toContain("const circleName = circles().find((c) => c.id === circleId)?.name ?? '';");
  });

  it('nor does an invitation: its fallback name, which a no-account invitee\'s e-mail would carry', () => {
    expect(store).toContain('const name = circleName || questionCircleName(circleId) || undefined;');
    expect(store).toContain('if (looked.answered && looked.recipient === null && name) body.circle_name = name;');
  });

  it('nor the map page\'s own sentences: the waiting-changes limit, the people kept out, and the invite dialog\'s name', () => {
    expect(mapView).toContain(
      "const readableCircleName = (circleId: string | null | undefined): string | undefined => {\n" +
        '    const c = circleId ? circles().find((x) => x.id === circleId) : undefined;\n' +
        "    return c && !c.locked && c.name !== t('circles.nameUnavailable') ? c.name : undefined;\n" +
        '  };',
    );
    // The role change's own circle, as it was when it was asked.
    expect(mapView).toContain("t('pending.tooMany', { circle: readableCircleName(circleId) ?? t('circles.thisCircle') })");
    expect(mapView).toContain("circle: readableCircleName(selectedCircle()) ?? t('circles.thisCircle'),\n                  })}");
    expect(mapView).toContain('circleName={readableCircleName(circleId)}');
  });

  it('nor the place, destination and alert dialogs\' sentences', () => {
    expect(placeEdit).toContain("(circleId ? knownCircleName(circleId) : undefined) ?? t('circles.thisCircle');");
    expect(placeEdit).toContain('const circle = circleWords(alertsCircle());');
    expect(placeEdit).toContain("t('pending.tooMany', { circle: circleWords(w().circleId) })");
    // shareNotDone: each share line names the circle the same way.
    for (const key of ['shareRefused', 'shareUnanswered', 'shareUnknown', 'shareNotDone']) {
      expect(placeEdit).toContain(`t('places.${key}', { circle: circleWords(failed.circleId) })`);
    }
    expect(placeEdit).toContain("t('pending.tooMany', { circle: circleWords(props.editingPlace?.circleId) })");
    // No sentence there takes the dialog's circle list name.
    expect(placeEdit).not.toMatch(/availableCircles\(\)\.find\([^)]*\)\?\.name (?:\?\?|\|\|) t\('circles\.thisCircle'\)/);
    expect(destination).toContain("t('pending.tooMany', { circle: knownCircleName(circleId) ?? t('circles.thisCircle') })");
  });

  it('the question says "this circle" for every reason, never "Locked circle"', () => {
    expect(modal).toContain("const circle = () => q().circleName || t('circles.thisCircle');");
    expect(modal).not.toContain('circles.lockedName');
    expect(translate('en', 'circles.letInTitle', { name: 'Maya', circle: translate('en', 'circles.thisCircle') })).toBe('Let Maya into this circle?');
    for (const l of LOCALES) {
      const shown = translate(l, 'circles.letInTitle', { name: 'Maya', circle: translate(l, 'circles.thisCircle') });
      expect(shown, l).toContain(translate(l, 'circles.thisCircle'));
      expect(shown, l).not.toContain(translate(l, 'circles.lockedName'));
    }
  });

  it('a waiting change\'s line with no circle name says "this circle", not an empty slot', () => {
    const en = (key: string, params?: Record<string, string | number>) => translate('en', key, params);
    const line = lines.notOwnerOrAdmin({ kind: 'invite', inputs: { labels: { email: 'maya@example.invalid' } } });
    expect(renderLine(en, line)).toMatch(/ of this circle\.$/);
    const named = lines.notOwnerOrAdmin({ kind: 'invite', inputs: { labels: { email: 'maya@example.invalid', circle: 'Family' } } });
    expect(renderLine(en, named)).toMatch(/ of Family\.$/);
  });
});
