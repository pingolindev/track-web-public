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
 * The first circle list is asked for before the key import and only shown
 * after it. Every act on the list stays with the read after the import,
 * whose token is taken as it is issued. The order is lib/circleListLoad's
 * (tested there).
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const between = (from: string, to: string) => {
  const start = page.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  return page.slice(start, page.indexOf(to, start));
};
const early = between('const showCirclesEarly = async', 'let firstListAsked');
const fetchCircles = between('const fetchCircles = async () => {', 'const fetchMembers = async');

describe('the first circle list is only shown', () => {
  it('shows the circles and opens the first one, nothing else', () => {
    expect(early).toContain('const mapped = mapCircleRows(circleItems as CircleApiResponse[], wasReset);');
    expect(early).toContain('setCircles(mapped);');
    expect(early).toContain('circlesStore.replaceCircles(mapped.map((c) => ({ ...c, canRotateKeys: c.isOwner })));');
    expect(early).toContain('if (!selectedCircle()) setSelectedCircle(mapped[0].id);');
  });

  it('acts on nothing: no floor, delivery, request, sweep, pending list, close, re-read or name note', () => {
    for (const act of [
      'noteCircleKeyVersion(',
      'syncMembership(',
      'requestAccess(',
      'runRotationSweep(',
      'noteCircleList(',
      'noteCircleName(',
      'mayClose(',
      'openCircleAfterList(',
      'fetchMembers(',
      'nameAgain(',
      'listReads.',
      'setCircleListKnown(',
      'setCircleListComplete(',
    ]) {
      expect(early, act).not.toContain(act);
    }
  });

  it('only the read that acts makes the list known, so a failed one leaves the poll reading it in full', () => {
    const acting = fetchCircles.slice(fetchCircles.indexOf('const data = await readCircleList();'));
    expect(acting).toContain('if (data.success) setCircleListKnown(true);');
    expect(page.match(/setCircleListKnown\(true\)/g)?.length).toBe(1);
    expect(page).toContain('if (!circleListKnown()) {\n        await fetchCircles();\n        return;\n      }');
  });

  it('writes nothing to the browser', () => {
    for (const store of ['localStorage', 'sessionStorage', 'indexedDB', 'idb', 'caches.']) {
      expect(early, store).not.toContain(store);
    }
  });

  it('is asked for before the key import and shown after it, before the read that acts is asked for', () => {
    const asked = fetchCircles.indexOf('const early = earlyCircleList(!firstListAsked, readCircleList);');
    const keys = fetchCircles.indexOf('await fetchCircleKeys();');
    const shown = fetchCircles.indexOf('await early.show(showCirclesEarly);');
    const token = fetchCircles.indexOf('const read = listReads.ask();');
    const read = fetchCircles.indexOf('const data = await readCircleList();');
    expect(asked).toBeGreaterThan(-1);
    expect(asked).toBeLessThan(keys);
    expect(keys).toBeLessThan(shown);
    expect(shown).toBeLessThan(token);
    expect(token).toBeLessThan(read);
    expect(fetchCircles.match(/earlyCircleList\(/g)?.length).toBe(1);
  });

  it('every act stays with the read after the import', () => {
    const acting = fetchCircles.slice(fetchCircles.indexOf('const data = await readCircleList();'));
    for (const act of [
      'noteCircleKeyVersion(c.id, c.key_version);',
      'void circlesStore.syncMembership(',
      'void circlesStore.requestAccess(c.id);',
      'runRotationSweep(mapped);',
      'noteCircleList(mapped.map((c) => c.id));',
      'if (listReads.mayClose(read)) {',
    ]) {
      expect(acting, act).toContain(act);
    }
  });
});
