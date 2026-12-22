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

/**
 * Which kinds' re-checks see a request of their own that landed.
 *
 * At its age limit, an unsigned change that may have gone out is looked at through its re-check, never told
 * "wasn't done" without it, but only for a kind that declares `seesOwnLanding`: its re-check finds its own landed
 * request ('alreadyDone'), so its 'run' means none did. The engine and each kind's behaviour are pinned in
 * engine.test.ts and pendingKinds.*.test.ts; this holds the list.
 *
 * destination does not: its re-check can't see its own landing. The circle's destination list holds
 * the active ones only, and one that landed and was then arrived at or cancelled has left it. Nor
 * does renew. At its age limit, one of those that may have gone out reads "may have gone out"
 * (`lines.tooOldMayHaveGone`), never "wasn't done".
 *
 * The cards that say "doesn't know yet" past the limit (`pending.waiting.maybeSent`) are the kinds
 * kept for a look: these, but the place share, whose card says it already.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readCode } from '../readCode.fixture';

const read = (rel: string) => readCode(join(__dirname, '..', '..', rel));
/** The text of one `registerPendingKind('kind', { … })` call, up to the next one or the file's end. */
function registration(file: string, kind: string): string {
  const src = read(file);
  const start = src.indexOf(`registerPendingKind('${kind}', {`);
  expect(start, `${kind} in ${file}`).toBeGreaterThan(-1);
  const next = src.indexOf('registerPendingKind(', start + 1);
  return src.slice(start, next === -1 ? undefined : next);
}

const SEES: Array<[string, string]> = [
  ['stores/places.ts', 'sharePlace'],
  ['stores/places.ts', 'editPlace'],
  ['stores/placeAlerts.ts', 'placeAlert'],
  ['stores/placeAlerts.ts', 'circlePlaceAlert'],
  ['stores/alerts.ts', 'batteryAlert'],
  ['stores/alerts.ts', 'alertChange'],
  ['stores/alerts.ts', 'inactivityAlert'],
  ['stores/destinations.ts', 'arrived'],
];

describe('kinds that see their own landing', () => {
  for (const [file, kind] of SEES) {
    it(`${kind} declares it`, () => {
      expect(registration(file, kind)).toContain('seesOwnLanding: true,');
    });
  }

  it('destination does not: its list holds the active ones only', () => {
    expect(registration('stores/destinations.ts', 'destination')).not.toContain('seesOwnLanding');
  });

  it('renew does not: its re-check never finds its own renewal', () => {
    expect(registration('stores/circles.ts', 'renew')).not.toContain('seesOwnLanding');
  });

  it('the cards that say "doesn\'t know yet" past the limit are exactly these kinds but the place share', () => {
    const src = read('lib/pending/lines.ts');
    const m = src.match(/const KEPT_FOR_A_LOOK: ReadonlySet<PendingKind> = new Set\(\[([^\]]*)\]\);/);
    expect(m, 'KEPT_FOR_A_LOOK in lines.ts').not.toBeNull();
    const kept = [...m![1].matchAll(/'([a-zA-Z]+)'/g)].map((x) => x[1]).sort();
    expect(kept).toEqual(SEES.map(([, kind]) => kind).filter((k) => k !== 'sharePlace').sort());
  });

  it('editPlace sees its own edit: one already what the edit makes it is done, not "changed meanwhile"', () => {
    const edit = registration('stores/places.ts', 'editPlace');
    expect(edit).toMatch(/const wanted = \{ \.\.\.seen, \.\.\.\(\(c\.inputs\.fields \?\? \{\}\) as Partial<PlaceFields>\) \};\s*if \(keys\.every\(\(k\) => now\[k\] === wanted\[k\]\)\) return \{ status: 'alreadyDone' \};/);
  });
});
