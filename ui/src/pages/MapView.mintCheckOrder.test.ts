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
 * Whether this page may mint a self key is decided by local facts first, and
 * only then by `personalTrackingIsEmpty()`, which is a round trip (GET
 * …/locations/latest for the personal slot). Its answer matters only when no
 * key opened here, so a load whose self key opened does not ask. What may be
 * minted over is pinned in stores/circles.previousIdentitySigning.test.ts.
 * What can change during the round trip is read again after it.
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const check = page.slice(page.indexOf('const mayMint = '), page.indexOf('if (mayMint && '));

describe('the mint check asks the server last', () => {
  it('every local condition comes before the round trip', () => {
    const read = check.indexOf('await personalTrackingIsEmpty()');
    expect(read).toBeGreaterThan(-1);
    for (const local of ['!hasSelfKeyFromServer', '!hasSelfKey()', '!selfKeyRegenerationAttempted', 'lookupOk', '!selfKeyServed', 'selfKeyRetired']) {
      const at = check.indexOf(local);
      expect(at, local).toBeGreaterThan(-1);
      expect(at, local).toBeLessThan(read);
    }
  });

  it('the conditions are all in the check, and the mint asks nothing else', () => {
    expect(check.match(/&&/g)?.length).toBe(4);
    expect(page.match(/personalTrackingIsEmpty\(\)/g)?.length).toBe(1);
  });

  it('what can change during the round trip is read again after it', () => {
    expect(page).toContain(
      'if (mayMint && !hasSelfKey() && !selfKeyRegenerationAttempted) {\n          selfKeyRegenerationAttempted = true;',
    );
  });
});
