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
 * The store and the page: this account's statements from before a password reset are
 * checked under the restored identities' signing keys too, and a circle whose key
 * came only through such an identity is re-keyed by an owner or admin. The rules
 * themselves are tested in lib/membershipConfirmation.test.ts and
 * lib/crypto.previousIdentitySigning.test.ts.
 */
describe('restored signing keys reach the roster pass and the refresh sweep', () => {
  const store = readCode(join(__dirname, 'circles.ts'));
  const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));

  it('the roster pass gets them', () => {
    expect(store).toContain('myPreviousSigningKeys: getPreviousSigningPublicKeysHex(),');
  });

  it("a personal key only a restored identity opens is kept to read with, and a new one is minted over it", () => {
    expect(page).toContain('const { hasSelfKeyFromServer, selfKeyServed, selfKeyRetired, lookupOk, authFailed } = await importCircleKeysFromServer();');
    expect(page).toContain(
      'const mayMint = !hasSelfKeyFromServer && !hasSelfKey() && !selfKeyRegenerationAttempted\n' +
        '          && lookupOk && (!selfKeyServed || selfKeyRetired || await personalTrackingIsEmpty());\n' +
        '        if (mayMint && !hasSelfKey() && !selfKeyRegenerationAttempted) {',
    );
    expect(page).toContain('await publishNewSelfKey(getCurrentUserId(), { overPreResetCopy: selfKeyRetired });');
  });

  it('an owner or admin re-keys a circle whose key came only through an identity from before the reset', () => {
    expect(page).toContain("const mayReKey = !!c.isOwner || circlesStore.membershipView(c.id)?.isOwnerOrAdmin === true;");
    expect(page).toContain('const reKeyHere = mayReKey && (activeKeyCameViaPreviousIdentity(c.id) || activeKeyTakenOnTrust(c.id));');
    expect(page).toContain('if (!c.keyRotationNeeded && !reKeyHere && !repair && !owedRemovals && !owedRoles && !transitionOnly) continue;');
  });
});
