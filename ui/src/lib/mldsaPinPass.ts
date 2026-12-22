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
 * The pass that pins a circle's confirmed members' ML-DSA keys (post-quantum signatures), after
 * the roster pass pinned their classical keys.
 *
 * It asks for the members' account statements only when someone just pinned has no ML-DSA key
 * pinned yet, and at most once an hour per circle on a page (a member who never published one
 * would otherwise be asked about on every pass): `member-public-keys?include_mldsa=1` is about
 * 10 KB of hex a member. Each key goes through `pinMemberMldsaKey`, which takes it only beside a
 * matching classical pin and only when the statement verifies with the pinned signing key.
 * Nothing here fails the roster pass: a refusal or a failure waits for the next one.
 *
 * The same pass keeps members' post-quantum-only statements. The roster says, cheaply, which
 * members have made one (`pq_only`); for one of them whose statement this browser has not kept,
 * the same list is asked for, under the same hourly limit, and the statement goes through
 * `keepMemberPqOnly`, which keeps it only when it verifies under the keys pinned for the member,
 * the ML-DSA key just pinned included. The roster's word is only the reason to ask: a member it
 * does not name loses nothing that was kept, and nothing acts on a kept statement yet.
 */
import type { MlDsaPinState } from './crypto';
import { errorLine } from './errorLine';

/** A member as `member-public-keys?include_mldsa=1` lists them (the fields this pass reads). */
export interface ListedMlDsaKey {
  user_id: string;
  sharing_public_key?: string;
  signing_public_key?: string;
  kem_public_key?: string;
  mldsa_public_key?: string;
  pq_keys_signature?: string;
  pq_keys_mldsa_signature?: string;
  /** The member's post-quantum-only statement for Track: its Ed25519 and ML-DSA signatures (hex). */
  pq_only_signature?: string;
  pq_only_mldsa_signature?: string;
}

export interface MlDsaPinPassDeps {
  /** The circle's members with their account statements; throws when it can't be had. */
  fetchListed: (circleId: string) => Promise<ListedMlDsaKey[]>;
  /** The ML-DSA key pinned for a member, or null (crypto getPinnedMldsaKey). */
  pinnedKey: (circleId: string, userId: string) => string | null;
  /** crypto pinMemberMldsaKey. */
  pin: (circleId: string, userId: string, served: {
    sharingPubkeyHex: string; signingPubkeyHex: string; kemPubkeyHex: string;
    mldsaPubkeyHex: string; pqKeysSignatureHex: string; pqKeysMldsaSignatureHex: string;
  }) => Promise<MlDsaPinState>;
  /** The canonical form of an id, or null when it isn't one. */
  canonical: (id: string) => string | null;
  now: () => number;
  /** When each circle was last asked about, on this page. */
  asked: Map<string, number>;
  /**
   * What this browser has kept about a member as pinned in the circle (crypto memberPqOnly):
   * `none` is the only state in which a statement is asked for and kept.
   */
  kept?: (circleId: string, userId: string) => 'kept' | 'none' | 'unreadable';
  /** crypto keepMemberPqOnly: what came of verifying and keeping a served statement. */
  keep?: (circleId: string, userId: string, served: { signatureHex: string; mldsaSignatureHex: string }) => Promise<string>;
}

export const MLDSA_ASK_INTERVAL_MS = 60 * 60 * 1000;

export interface MlDsaPinPassResult {
  asked: boolean;
  pinned: string[];
  matched: string[];
  /** Another key than the one pinned: refused, the pinned key stays. */
  changed: string[];
  /** Listed with a statement that was not taken (an error from the pin). */
  refused: string[];
  /** Members whose post-quantum-only statement was verified and kept on this pass. */
  keptOnly: string[];
  /** Members listed with such a statement that was not kept, with what came of it. */
  notKept: Array<{ userId: string; outcome: string }>;
}

/**
 * Pins the ML-DSA keys of `members` (canonical ids, this account left out) of `circleId`, and keeps
 * the post-quantum-only statements of those among them the roster named (`saidPqOnly`, canonical
 * ids) that are not kept yet.
 */
export async function pinListedMldsaKeys(
  circleId: string, members: string[], deps: MlDsaPinPassDeps, saidPqOnly: string[] = [],
): Promise<MlDsaPinPassResult> {
  const result: MlDsaPinPassResult = { asked: false, pinned: [], matched: [], changed: [], refused: [], keptOnly: [], notKept: [] };
  const missing = new Set(members.filter((uid) => deps.pinnedKey(circleId, uid) === null));
  // Only a member pinned here, named by the roster, with nothing kept yet: `unreadable` is left
  // alone (nothing is written over it), `kept` is done.
  const keeps = deps.kept && deps.keep ? { kept: deps.kept, keep: deps.keep } : null;
  const unkept = new Set(keeps ? saidPqOnly.filter((uid) => members.includes(uid) && keeps.kept(circleId, uid) === 'none') : []);
  if (missing.size === 0 && unkept.size === 0) return result;
  const last = deps.asked.get(circleId);
  if (last !== undefined && deps.now() - last < MLDSA_ASK_INTERVAL_MS) return result;
  deps.asked.set(circleId, deps.now());
  result.asked = true;
  let listed: ListedMlDsaKey[];
  try {
    listed = await deps.fetchListed(circleId);
  } catch (e) {
    console.warn("[mldsa] members' ML-DSA keys not read:", errorLine(e));
    return result;
  }
  for (const m of listed) {
    const uid = deps.canonical(m.user_id);
    if (!uid) continue;
    if (missing.has(uid)) await pinOne(circleId, uid, m, deps, result);
    // After the pin: a statement is verified under the ML-DSA key pinned for the member, so one
    // pinned a line above counts. Kept for any listed member of this pass who has made one and
    // has none kept here, whether or not the roster named them.
    const { pq_only_signature: signature, pq_only_mldsa_signature: mldsaSignature } = m;
    if (!keeps || !signature || !mldsaSignature || !members.includes(uid)) continue;
    if (keeps.kept(circleId, uid) !== 'none') continue;
    try {
      const outcome = await keeps.keep(circleId, uid, { signatureHex: signature, mldsaSignatureHex: mldsaSignature });
      if (outcome === 'kept' || outcome === 'already') result.keptOnly.push(uid);
      else {
        result.notKept.push({ userId: uid, outcome });
        console.warn(`[pq-only] ${uid}'s statement not kept: ${outcome}`);
      }
    } catch (e) {
      result.notKept.push({ userId: uid, outcome: 'error' });
      console.warn(`[pq-only] ${uid}'s statement not kept:`, errorLine(e));
    }
  }
  return result;
}

/** One listed member's ML-DSA key through `pinMemberMldsaKey`, recorded in `result`. */
async function pinOne(circleId: string, uid: string, m: ListedMlDsaKey, deps: MlDsaPinPassDeps, result: MlDsaPinPassResult): Promise<void> {
  const { sharing_public_key: sharing, signing_public_key: signing, kem_public_key: kem } = m;
  const { mldsa_public_key: mldsa, pq_keys_signature: ed25519, pq_keys_mldsa_signature: mldsaSignature } = m;
  if (!sharing || !signing || !kem || !mldsa || !ed25519 || !mldsaSignature) return;
  try {
    const state = await deps.pin(circleId, uid, {
      sharingPubkeyHex: sharing, signingPubkeyHex: signing, kemPubkeyHex: kem,
      mldsaPubkeyHex: mldsa, pqKeysSignatureHex: ed25519, pqKeysMldsaSignatureHex: mldsaSignature,
    });
    if (state === 'NewPinning') result.pinned.push(uid);
    else if (state === 'Matched') result.matched.push(uid);
    else {
      result.changed.push(uid);
      console.warn(`[mldsa] ${uid}'s ML-DSA key differs from the one pinned here; the pinned one stays`);
    }
  } catch (e) {
    result.refused.push(uid);
    console.warn(`[mldsa] ${uid}'s ML-DSA key not pinned:`, errorLine(e));
  }
}
