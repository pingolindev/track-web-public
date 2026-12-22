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
 * A run of the runner's never writes its store's error, limit or refusal (no one tapped anything, and a
 * dialog open meanwhile shows them: a failure cleared reads as "saved"). Pinned by behaviour, per kind,
 * in pendingKinds.{places,alerts,circles}.test.ts. This holds the guards no run reaches in a test:
 *  - alertGate's second check (the place's own key): a circle place's alert is
 *    for its own circle, so a run that passed the first check holds this one;
 *  - updatePlace's refusals for a place received by a share or not cached: a run's re-check reads the circle's own
 *    place first;
 *  - the place alerts' last create refusal, which only the dialog's save reads (`refusedOn`).
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readCode } from './readCode.fixture';

const read = (rel: string) => readCode(join(__dirname, '..', rel));
/** The text of `const name = async (` up to its closing `  };` at the same indent. */
function fn(file: string, name: string): string {
  const src = read(file);
  const start = src.indexOf(`  const ${name} = async (`);
  expect(start, `${name} in ${file}`).toBeGreaterThan(-1);
  return src.slice(start, src.indexOf('\n  };\n', start));
}

describe('a run never writes its store\'s error, limit or refusal: the guards no run reaches in a test', () => {
  it('alertGate: the place\'s key not here tells a run "behind", and only a tap the store\'s error', () => {
    expect(fn('stores/placeAlerts.ts', 'alertGate')).toContain(
      "      if (run) run.result = { status: 'behind' };\n      else setError(notOpenHere(keyId));\n      return 'refused';",
    );
  });

  it('updatePlace: a place received by a share, or not cached, is refused to a run without the store\'s error', () => {
    const update = fn('stores/places.ts', 'updatePlace');
    expect(update).toContain("      if (!run) setError(appWords('places.onlyEditOwn'));\n      if (run) run.result = { status: 'permanent' };");
    expect(update).toContain("        if (!run) setError(appWords('places.notReadHereUnchanged'));\n        if (run) run.result = { status: 'couldNotRun' };");
  });

  for (const name of ['createAlert', 'createCircleWideAlert']) {
    it(`${name}: a run neither clears nor sets the last create refusal the dialog's save words its reason from`, () => {
      const create = fn('stores/placeAlerts.ts', name);
      expect(create).toContain('    if (!run) setLastCreateRefusal(null);\n');
      expect(create).toContain(
        '        if (!run) {\n          setLimitError(limitFromResponse(response));\n          setLastCreateRefusal({ status: response.status, errorCode: response.errorCode, message: response.error });\n        }\n',
      );
      // Nowhere else in it.
      expect(create.split('setLastCreateRefusal(').length - 1).toBe(2);
    });
  }
});
