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
 * Post-quantum signatures: an account's ML-DSA-65 key (FIPS 204), derived from its post-quantum
 * root as its X-Wing key is, and a hybrid signature: an Ed25519 signature and an ML-DSA-65
 * signature of the same message. The same keys and checks as pingolin-crypto's `pq_sig` module,
 * which the phones get through the SDK.
 *
 * Every message signed this way is a domain-separated digest or statement, as the Ed25519
 * signatures already are. A reader that knows the signer's ML-DSA key requires both halves
 * (`hybridVerify`); one that does not checks the Ed25519 half alone.
 *
 * ML-DSA is @noble/post-quantum's (the library Proton's OpenPGP.js uses): pure ML-DSA-65, empty
 * context, hedged. Ed25519 is the caller's libsodium, passed in as for the X-Wing seal. Nothing
 * calls the signing half yet: the account site signs the account statement and the signature
 * pairs will; readers check the statement when they pin the key.
 */
import { blake3 } from '@noble/hashes/blake3';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

type Sodium = typeof import('libsodium-wrappers-sumo').default;

/** `derive_key` context for an account's ML-DSA-65 seed, under its post-quantum root. */
export const ACCOUNT_MLDSA_SEED_CONTEXT = 'pingolin.account.mldsa_seed.v1';
export const MLDSA_SEED_BYTES = 32;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SIGNATURE_BYTES = 3309;

/** An account's ML-DSA-65 seed, from its post-quantum root: the same on every device, stored nowhere. */
export function deriveMlDsaSeed(pqRoot: Uint8Array): Uint8Array {
  return blake3(pqRoot, { context: ACCOUNT_MLDSA_SEED_CONTEXT, dkLen: 32 });
}

/** The ML-DSA-65 public key (1952 bytes) of the key pair `seed` expands to (FIPS 204 KeyGen_internal). */
export function mlDsaPublicKey(seed: Uint8Array): Uint8Array {
  if (seed.length !== MLDSA_SEED_BYTES) throw new Error('ML-DSA seed must be 32 bytes');
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  secretKey.fill(0);
  return publicKey;
}

/** An ML-DSA-65 signature (3309 bytes) of `message` by the key `seed` expands to: pure, empty context, hedged. */
export function mlDsaSign(seed: Uint8Array, message: Uint8Array): Uint8Array {
  if (seed.length !== MLDSA_SEED_BYTES) throw new Error('ML-DSA seed must be 32 bytes');
  const { secretKey } = ml_dsa65.keygen(seed);
  try {
    return ml_dsa65.sign(message, secretKey);
  } finally {
    secretKey.fill(0);
  }
}

/** Whether `signature` is `publicKey`'s ML-DSA-65 signature of `message` (pure, empty context). */
export function mlDsaVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== MLDSA65_PUBLIC_KEY_BYTES || signature.length !== MLDSA65_SIGNATURE_BYTES) return false;
  try {
    return ml_dsa65.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

/** A hybrid signature: an Ed25519 signature (64 bytes) and an ML-DSA-65 signature (3309) of the same message. */
export interface HybridSignature {
  ed25519: Uint8Array;
  mldsa: Uint8Array;
}

/** Signs `message` with both keys: libsodium's 64-byte Ed25519 secret key and the ML-DSA seed. */
export function hybridSign(sodium: Sodium, ed25519SecretKey: Uint8Array, mldsaSeed: Uint8Array, message: Uint8Array): HybridSignature {
  return { ed25519: sodium.crypto_sign_detached(message, ed25519SecretKey), mldsa: mlDsaSign(mldsaSeed, message) };
}

/**
 * Whether both halves verify: the Ed25519 one under `ed25519PublicKey`, the ML-DSA-65 one under
 * `mldsaPublicKey`. Never one alone: a reader without the signer's ML-DSA key checks the Ed25519
 * half on its own, outside this function.
 */
export function hybridVerify(
  sodium: Sodium, ed25519PublicKey: Uint8Array, mldsaPublicKey: Uint8Array, message: Uint8Array, signature: HybridSignature,
): boolean {
  let ed25519Ok = false;
  try {
    ed25519Ok = signature.ed25519.length === 64 && ed25519PublicKey.length === 32
      && sodium.crypto_sign_verify_detached(signature.ed25519, message, ed25519PublicKey);
  } catch {
    ed25519Ok = false;
  }
  return ed25519Ok && mlDsaVerify(mldsaPublicKey, message, signature.mldsa);
}

/** Domain of the account statement over the account's post-quantum public keys. */
export const ACCOUNT_PQ_KEYS_DOMAIN = 'pingolin.sig.v1.account_pq_keys\0';

/**
 * The account statement (pingolin-crypto `account_pq_keys_statement`): what an account signs with
 * its Ed25519 signing key and its ML-DSA-65 key to publish the ML-DSA key: the domain, the user id
 * (16 bytes), the sharing key, the X-Wing key and the ML-DSA key.
 */
export function accountPqKeysStatement(
  userId: string, sharingPublicKey: Uint8Array, kemPublicKey: Uint8Array, mldsaPublicKey: Uint8Array,
): Uint8Array {
  return accountStatement(ACCOUNT_PQ_KEYS_DOMAIN, userId, sharingPublicKey, kemPublicKey, mldsaPublicKey);
}

/** `domain || user id (16) || sharing key (32) || X-Wing key (1216) || ML-DSA key (1952)`. */
function accountStatement(
  domainText: string, userId: string, sharingPublicKey: Uint8Array, kemPublicKey: Uint8Array, mldsaPublicKey: Uint8Array,
): Uint8Array {
  const hex = userId.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('not a UUID');
  if (sharingPublicKey.length !== 32 || kemPublicKey.length !== 1216 || mldsaPublicKey.length !== MLDSA65_PUBLIC_KEY_BYTES) {
    throw new Error('a key of the wrong length');
  }
  const id = Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
  const domain = new TextEncoder().encode(domainText);
  const out = new Uint8Array(domain.length + 16 + 32 + kemPublicKey.length + mldsaPublicKey.length);
  let at = 0;
  for (const part of [domain, id, sharingPublicKey, kemPublicKey, mldsaPublicKey]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Whether an account statement vouches for `mldsaPublicKey`: both signatures verify, the Ed25519
 * one under `signingPublicKey` (the key the reader pinned) and the ML-DSA one under the key the
 * statement names.
 */
export function accountPqKeysVerify(
  sodium: Sodium, userId: string, sharingPublicKey: Uint8Array, kemPublicKey: Uint8Array, mldsaPublicKey: Uint8Array,
  signingPublicKey: Uint8Array, signature: HybridSignature,
): boolean {
  let statement: Uint8Array;
  try {
    statement = accountPqKeysStatement(userId, sharingPublicKey, kemPublicKey, mldsaPublicKey);
  } catch {
    return false;
  }
  return hybridVerify(sodium, signingPublicKey, mldsaPublicKey, statement, signature);
}

/** The products a post-quantum-only statement speaks for (pingolin-crypto `PqOnlyProduct`). */
export type PqOnlyProduct = 'track' | 'note';

/** The domain each product's post-quantum-only statement is signed under. */
export const ACCOUNT_PQ_ONLY_DOMAINS: Readonly<Record<PqOnlyProduct, string>> = {
  track: 'pingolin.sig.v1.account_pq_only.track\0',
  note: 'pingolin.sig.v1.account_pq_only.note\0',
};

/**
 * The post-quantum-only statement (pingolin-crypto `account_pq_only_statement`): what an account
 * signs with its Ed25519 signing key AND its ML-DSA-65 key to say, for one product and for good,
 * that keys for it travel only as seals that stand alone and that its signatures count only as
 * pairs. The product's domain, then the account statement's fields: the user id (16 bytes), the
 * sharing key, the X-Wing key and the ML-DSA key. It names the keys, so it speaks for one
 * identity.
 */
export function accountPqOnlyStatement(
  product: PqOnlyProduct, userId: string, sharingPublicKey: Uint8Array, kemPublicKey: Uint8Array, mldsaPublicKey: Uint8Array,
): Uint8Array {
  if (!Object.prototype.hasOwnProperty.call(ACCOUNT_PQ_ONLY_DOMAINS, product)) throw new Error('not a product');
  return accountStatement(ACCOUNT_PQ_ONLY_DOMAINS[product], userId, sharingPublicKey, kemPublicKey, mldsaPublicKey);
}

/**
 * Whether `signature` is the account's post-quantum-only statement for `product`: both halves
 * verify over `accountPqOnlyStatement`, the Ed25519 one under `signingPublicKey` and the ML-DSA
 * one under `mldsaPublicKey`. A reader passes the keys it pinned for the account, all four of
 * them, so the statement counts only for the identity it already trusts.
 */
export function accountPqOnlyVerify(
  sodium: Sodium, product: PqOnlyProduct, userId: string, sharingPublicKey: Uint8Array, kemPublicKey: Uint8Array,
  mldsaPublicKey: Uint8Array, signingPublicKey: Uint8Array, signature: HybridSignature,
): boolean {
  let statement: Uint8Array;
  try {
    statement = accountPqOnlyStatement(product, userId, sharingPublicKey, kemPublicKey, mldsaPublicKey);
  } catch {
    return false;
  }
  return hybridVerify(sodium, signingPublicKey, mldsaPublicKey, statement, signature);
}
