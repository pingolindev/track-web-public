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
 * Identities from before a password reset.
 *
 * An email password reset replaces the account's keypair. Every circle key was
 * ECDH-wrapped to the old public key, so after a reset `storeCircleKey` computes
 * a shared secret with the new private key, the unwrap fails, and the circle
 * goes quiet: no places, no locations, no names. The data is still there, but
 * none of it can be read.
 *
 * If the user still had their recovery key they can recover that identity in the
 * account portal, which seals it for us under a value we can derive from the key
 * we already hold:
 *
 *     wrap = BLAKE2b-256(current sharing private key, "pingolin.previous-identity")
 *
 * So the key that opens it is derived here rather than fetched.
 *
 * These keys are only ever used as a fallback, after the current key has failed.
 * Trying them first would keep an account on a superseded identity long after a
 * rotation.
 *
 * v2 seals, under the same key, the identity's signing public key with it: 64
 * bytes, sharing private key ‖ signing public key. It lets this browser
 * recognise what that identity signed (its own copies of circle keys, its own
 * statements); the server cannot name one.
 */

import {
  deriveAppKey,
  decryptWithKey,
  getPreviousIdentities,
  getSharingPrivateKey,
  getSigningPublicKeyHex,
  importEarlierRoots,
  isEd25519PublicKey,
  setPreviousIdentities,
  type PreviousIdentityKeys,
} from './crypto';

export interface PreviousIdentity {
  /** The `user_keys` version this key belonged to, newest first. */
  keyVersion: number;
  /** The pre-reset X25519 sharing private key. */
  privateKey: Uint8Array;
  /** v2: its Ed25519 signing public key, sealed with it. */
  signingPublicKey?: Uint8Array;
}

/** The label that separates this derived key from every other one. */
export const PREVIOUS_IDENTITY_LABEL = 'pingolin.previous-identity';

interface Sealed {
  nonce: string;
  ciphertext: string;
}

interface PreviousIdentityResponse {
  identities?: Array<{
    key_version: number;
    app_sealed_private_key?: Sealed;
    /** v2: the same key and cipher; sharing private key ‖ signing public key. */
    app_sealed_private_key_v2?: Sealed;
    /**
     * The identity's post-quantum root, sealed under a key from this account's root: it opens the
     * X-Wing seals made for that identity before the reset.
     */
    app_sealed_pq_root?: Sealed;
  }>;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** One recovered identity: v2 when it opens to 64 bytes, else v1's 32. */
function openRow(row: { app_sealed_private_key?: Sealed; app_sealed_private_key_v2?: Sealed }, wrap: Uint8Array): Omit<PreviousIdentity, 'keyVersion'> | null {
  if (row.app_sealed_private_key_v2) {
    try {
      const plain = decryptWithKey(row.app_sealed_private_key_v2, wrap);
      if (plain.length === 64) {
        const out = { privateKey: plain.slice(0, 32), signingPublicKey: plain.slice(32) };
        plain.fill(0);
        return out;
      }
      plain.fill(0);
    } catch {
      // Not openable here: v1 still gives the sharing key.
    }
  }
  if (!row.app_sealed_private_key) return null; // recovered before we could read it
  try {
    const privateKey = decryptWithKey(row.app_sealed_private_key, wrap);
    if (privateKey.length === 32) return { privateKey };
    privateKey.fill(0);
  } catch {
    // Sealed under a key we no longer hold (a second reset since). Skipped: it
    // opens nothing, and reporting it would be noise.
  }
  return null;
}

/**
 * An identity's signing key is recognised only when it is a usable Ed25519
 * key, not the key in use now, and no other identity here names it.
 * Otherwise the identity keeps its sharing key (what was sealed to it still
 * opens), and nothing it signed counts.
 */
function withSigningTrust<T extends PreviousIdentityKeys>(ids: T[]): T[] {
  let current = '';
  try {
    current = getSigningPublicKeyHex().toLowerCase();
  } catch {
    current = '';
  }
  const named = new Map<string, number>();
  for (const id of ids) {
    if (id.signingPublicKey) named.set(hexOf(id.signingPublicKey), (named.get(hexOf(id.signingPublicKey)) ?? 0) + 1);
  }
  for (const id of ids) {
    if (!id.signingPublicKey) continue;
    const h = hexOf(id.signingPublicKey);
    if (h === current || (named.get(h) ?? 0) > 1 || !isEd25519PublicKey(id.signingPublicKey)) {
      console.warn('[crypto] a recovered identity came with a signing key that cannot count; what it signed is not recognised');
      delete id.signingPublicKey;
    }
  }
  return ids;
}

/**
 * Fetch and open whatever the account has recovered.
 *
 * Returns an empty list for the common case: no reset, nothing recovered, or
 * a recovery done before the portal sealed a copy for us. Never throws: a
 * failure here must not stop an otherwise working session; older data just
 * stays unreadable.
 */
export async function loadPreviousIdentities(apiUrl = ''): Promise<PreviousIdentity[]> {
  return (await readPreviousIdentities(apiUrl)).found;
}

/** The identities opened, and the answer's sealed roots, opened (and only added) where they are stored. */
async function readPreviousIdentities(apiUrl: string): Promise<{ found: PreviousIdentity[]; roots: Sealed[] }> {
  const none = { found: [], roots: [] };
  const current = getSharingPrivateKey();
  if (!current) return none;

  let body: { data?: PreviousIdentityResponse } | null = null;
  try {
    const response = await fetch(`${apiUrl}/auth/previous-identities`, { credentials: 'include' });
    if (!response.ok) return none;
    body = await response.json();
  } catch {
    return none;
  }

  const rows = body?.data?.identities ?? [];
  if (rows.length === 0) return none;
  const roots = rows.flatMap((row) => (row.app_sealed_pq_root ? [row.app_sealed_pq_root] : []));

  const wrap = deriveAppKey(current, PREVIOUS_IDENTITY_LABEL);
  const out: PreviousIdentity[] = [];
  for (const row of rows) {
    const opened = openRow(row, wrap);
    if (!opened) continue;
    if (sameBytes(opened.privateKey, current)) {
      // The key in use is no earlier identity.
      opened.privateKey.fill(0);
      continue;
    }
    out.push({ keyVersion: row.key_version, ...opened });
  }
  return { found: withSigningTrust(out), roots };
}

/**
 * Bumped by every reset (sign-out, an account switch). A look that started
 * before one must store nothing: otherwise the previous account's recovered
 * keys come back into memory after the reset cleared them.
 */
let generation = 0;

/**
 * Whether the session a look started in is still this page's: no reset since,
 * and the same sharing key. Asked right before storing, with no await in
 * between, so nothing can end the session after the answer and before it.
 */
function sessionOfThisLook(): () => boolean {
  const started = generation;
  const key = getSharingPrivateKey();
  return () => started === generation && key === getSharingPrivateKey();
}

/** Wipe an answer that is not stored. */
function discard(found: PreviousIdentity[]): void {
  for (const f of found) f.privateKey.fill(0);
}

/**
 * Load once per session, at the point of need.
 *
 * Called before circle keys are imported rather than at login: it is one extra
 * request that returns nothing for almost every account, and doing it here
 * means no key-restore path can forget it; there are four of them, and a
 * missed one would leave data from before a reset unreadable.
 */
let pending: Promise<PreviousIdentity[]> | null = null;

export async function ensurePreviousIdentities(apiUrl = ''): Promise<PreviousIdentity[]> {
  if (!pending) {
    const stillCurrent = sessionOfThisLook();
    const load: Promise<PreviousIdentity[]> = readPreviousIdentities(apiUrl).then(({ found, roots }) => {
      if (!stillCurrent()) {
        // The session it started in has ended: nothing is stored, and the
        // next session loads its own.
        discard(found);
        if (pending === load) pending = null;
        return [];
      }
      if (found.length > 0) {
        setPreviousIdentities(found.map((f) => ({ privateKey: f.privateKey, signingPublicKey: f.signingPublicKey })));
        console.info(`[crypto] ${found.length} recovered pre-reset identity(ies) available`);
      }
      importEarlierRoots(roots);
      return found;
    });
    pending = load;
  }
  return pending;
}

/**
 * Look again, with the page running: a restore done in the account page
 * since this page loaded. The ordinary signed-in GET and the same opening
 * as above: nothing the server sends can plant an identity, because each
 * one opens only under a key derived from this browser's own.
 *
 * It only adds: the answer is merged with what this page already holds, since
 * handing the crypto module the answer alone would replace the set, and an
 * empty or false answer must change nothing here. Returns how many identities
 * are new; 0 means nothing needs re-opening.
 */
export async function recheckPreviousIdentities(apiUrl = ''): Promise<number> {
  const stillCurrent = sessionOfThisLook();
  const { found, roots } = await readPreviousIdentities(apiUrl);
  if (!stillCurrent()) {
    discard(found); // the session it started in has ended: nothing is stored
    return 0;
  }
  // Roots are only added, as the identities are: a root new to this page counts as new.
  const rootsBefore = importEarlierRoots([]);
  const rootsNew = importEarlierRoots(roots) - rootsBefore;
  const held = getPreviousIdentities();
  const heldAs = (f: PreviousIdentity) => held.find((h) => sameBytes(h.privateKey, f.privateKey));
  // New: an identity not held, or the signing key of one held without it
  // (v2 after v1): either can open a circle that stayed shut.
  const fresh = found.filter((f) => {
    const h = heldAs(f);
    return !h || (!!f.signingPublicKey && !h.signingPublicKey);
  });
  if (fresh.length === 0) {
    for (const f of found) f.privateKey.fill(0);
    return rootsNew;
  }
  // The answer first (newest first, as the server lists them), then whatever
  // this page held that the answer left out. Copies of the held keys: the
  // setter wipes the ones it replaces. A signing key held here stays when the
  // answer leaves it out; two different ones for one identity count as none.
  const merged: PreviousIdentityKeys[] = found.map((f) => {
    const was = heldAs(f)?.signingPublicKey;
    const signingPublicKey = !f.signingPublicKey ? was?.slice()
      : !was || sameBytes(was, f.signingPublicKey) ? f.signingPublicKey
      : undefined;
    return { privateKey: f.privateKey, ...(signingPublicKey ? { signingPublicKey } : {}) };
  });
  const kept = held
    .filter((h) => !found.some((f) => sameBytes(h.privateKey, f.privateKey)))
    .map((h) => ({ privateKey: h.privateKey.slice(), ...(h.signingPublicKey ? { signingPublicKey: h.signingPublicKey.slice() } : {}) }));
  setPreviousIdentities(withSigningTrust([...merged, ...kept]));
  console.info(`[crypto] ${fresh.length} more recovered pre-reset identity(ies) available`);
  return fresh.length + rootsNew;
}

/** Forget them on logout, and let the next session load its own. */
export function resetPreviousIdentities(): void {
  generation++;
  pending = null;
  setPreviousIdentities([]);
}
