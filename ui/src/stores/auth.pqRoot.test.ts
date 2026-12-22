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

// Post-quantum: the account root reaches Track web in the client-key blob. Both sign-in
// paths must hand installSigningKeyIfPossible the server's answer with the root's fields in
// it, and take the root even when the signing key is already in the tab. The auth store has
// no seam to drive those paths, so these pin their shape in the source.

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readCode } from '../lib/readCode.fixture';

const src = readCode(join(__dirname, 'auth.ts'));

describe('the post-quantum root in the sign-in paths', () => {
  it('every blob handed to installSigningKeyIfPossible is the whole server answer', () => {
    const calls = [...src.matchAll(/installSigningKeyIfPossible\(\{([^}]*)\}\)/g)];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [, body] of calls) {
      expect(body).toMatch(/^\s*\.\.\./);
      expect(body).not.toMatch(/encrypted_signing_private_key\s*:/);
    }
  });

  it('the root is taken outside the branch for a new signing key', () => {
    const start = src.indexOf('const installSigningKeyIfPossible');
    const body = src.slice(start, src.indexOf('loadPinnedKeysFromStorage(user()?.id)', start));
    const branch = body.indexOf('if (hasUserKeys() && !hasSigningKey())');
    const root = body.indexOf('if (hasUserKeys() && !hasPqRoot() && clientKeyData?.client_key)');
    expect(branch).toBeGreaterThan(-1);
    expect(root).toBeGreaterThan(branch);
    // The signing branch closes before the root is taken: no root call inside it.
    expect(body.slice(branch, root).match(/installPqRoot\(/g)).toBeNull();
    expect(body.slice(root)).toMatch(/installPqRoot\(clientKeyData\.client_key, clientKeyData\.encrypted_pq_root, clientKeyData\.encrypted_pq_root_nonce\)/);
  });
});
