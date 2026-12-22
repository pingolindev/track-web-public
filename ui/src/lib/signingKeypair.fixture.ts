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

import _sodium from 'libsodium-wrappers-sumo';
import { importSigningPrivateKey } from './crypto';

/** A new Ed25519 signing key, loaded as this account's own: its seed and its public key (base64). After `initCrypto`. */
export function generateSigningKeypair(): { secretSeedBase64: string; verifyingKeyBase64: string } {
  const b64 = _sodium.base64_variants.ORIGINAL;
  const seed = _sodium.randombytes_buf(32);
  const secretSeedBase64 = _sodium.to_base64(seed, b64);
  importSigningPrivateKey(secretSeedBase64);
  return { secretSeedBase64, verifyingKeyBase64: _sodium.to_base64(_sodium.crypto_sign_seed_keypair(seed).publicKey, b64) };
}
