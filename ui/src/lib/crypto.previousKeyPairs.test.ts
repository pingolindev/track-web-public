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

import { describe, it, expect, beforeAll } from 'vitest';
import sodiumInit from 'libsodium-wrappers-sumo';
import { getPreviousKeyPairs, initCrypto, setPreviousIdentities } from './crypto';

/**
 * The key pairs the records engine matches this account's own entries against:
 * only the identities restored together with their signing key, as public
 * keys.
 */

await sodiumInit.ready;
const sodium = sodiumInit;
beforeAll(async () => {
  await initCrypto();
});

describe('getPreviousKeyPairs', () => {
  it('an identity restored with its signing key gives its (sharing, signing) public pair; one restored with its sharing key alone gives none', () => {
    const v2Private = sodium.randombytes_buf(32);
    const v2Signing = sodium.crypto_sign_keypair().publicKey;
    const v1Private = sodium.randombytes_buf(32);
    const sharing = sodium.crypto_scalarmult_base(v2Private);
    setPreviousIdentities([{ privateKey: v2Private.slice(), signingPublicKey: v2Signing.slice() }, { privateKey: v1Private.slice() }]);
    expect(getPreviousKeyPairs().map((p) => [sodium.to_hex(p.sharing), sodium.to_hex(p.signing)])).toEqual([[sodium.to_hex(sharing), sodium.to_hex(v2Signing)]]);
    setPreviousIdentities([]);
    expect(getPreviousKeyPairs()).toEqual([]);
  });
});
