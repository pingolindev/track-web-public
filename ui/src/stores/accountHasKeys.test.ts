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
import { accountHasKeys } from './authHelpers';
import { readCode } from '../lib/readCode.fixture';

/**
 * Whether this web restores keys at all is decided by the account's public
 * key on /auth/me, never by the presence of /me's password-wrapped master
 * key. auth may stop sending that key; a gate on it would then skip every
 * rung of the key restore, and circles would read "Circle" with nothing
 * saying why.
 */
describe('the key-restore gate', () => {
  const PUB = 'q'.repeat(43) + '=';

  it('opens on the public key, where /me carries it today or at the top level', () => {
    expect(accountHasKeys({ encrypted_keys: { sharing_public_key: PUB } })).toBe(true);
    expect(accountHasKeys({ sharing_public_key: PUB })).toBe(true);
  });

  it("does not open on the wrapped key: without a public key there is nothing to restore", () => {
    const wrapped = { nonce: 'n', ciphertext: 'c' };
    expect(accountHasKeys({
      encrypted_keys: { master_key: wrapped, sharing_private_key: wrapped },
      kdf_params: { salt: 's', memory_kib: 65536, iterations: 3, parallelism: 4 },
    })).toBe(false);
  });

  it('keeps working once /me stops carrying the wrapped key', () => {
    expect(accountHasKeys({ id: 'u', email: 'e', sharing_public_key: PUB })).toBe(true);
    expect(accountHasKeys({ id: 'u', email: 'e' })).toBe(false);
  });

  it('a malformed or missing reply is no account with keys', () => {
    for (const bad of [null, undefined, 'x', {}, { encrypted_keys: null }, { sharing_public_key: 'short' }, { sharing_public_key: 42 }]) {
      expect(accountHasKeys(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('the auth store asks it, and nothing there keys on the wrapped key any more', () => {
    const auth = readCode(join(__dirname, 'auth.ts'));
    expect(auth).toContain('if (accountHasKeys(userData.data)) {');
    expect(auth).not.toMatch(/encrypted_keys\s*&&/);
    expect(auth).not.toContain('kdf_params');
  });
});
