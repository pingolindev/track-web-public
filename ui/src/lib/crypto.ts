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
 * Client-side cryptography for the end-to-end encrypted data of an
 * account and its circles.
 *
 * - X25519 and X-Wing (ML-KEM-768 + X25519) hand keys to members
 * - XChaCha20-Poly1305 encrypts data and wraps keys
 * - Ed25519 and ML-DSA-65 (./pqSign) sign keys and records
 * - BLAKE3 derives keys and pseudonyms
 */

import _sodium from 'libsodium-wrappers-sumo';
import { blake3 } from '@noble/hashes/blake3';
import { createSignal } from 'solid-js';
import { encodeLocation, isPackedLocation, packedLocationToJson, type LocationInput } from './locationCodec';
import { seedPreRound2Approvals } from './deliveryApprovals';
import type { LinkRule } from './refreshImport';
import type { RecordMaterial } from './refreshBuild';
import { circleSecret as recordCircleSecret, headDigest as recordHeadDigest, keyTag as recordKeyTag } from './refreshRecord';
import { canonicalId, canonicalIdOrNull, circleIdFromServer, namesPersonalSlot, sameId } from './canonicalId';
import { adoptSpellings, type SpellingSource, type SpellingStore } from './accountSpellings';
import { keepPqOnly, keptPqOnly, type Kept, type KeepResult } from './pqOnlyKept';
import {
  accountKemKeyStatement,
  circleKeyWrapAad,
  deriveXWingSeed,
  openFromXWing,
  sealToXWing,
  xwingPublicKey,
  xwingWrapSignatureDigest,
  CIRCLE_KEY_WRAP_XWING_CONTEXT,
  DOMAIN_CIRCLE_MEMBER_WRAP_XWING,
  DOMAIN_ROTATION_MEMBER_WRAP_XWING,
  PERSONAL_KEY_COPY_XWING_CONTEXT,
  XWING_PUBLIC_KEY_BYTES,
} from './pqSeal';
import { errorLine } from './errorLine';

// Types
export interface EncryptedData {
  nonce: string;  // hex-encoded
  ciphertext: string;  // hex-encoded
}

// Parameters describing the wrap context for the pingolin.sig.v1.* signature scheme.
// Mirrors `SignWrapParams` in mobile-sdk/src/types.rs. UUID-bearing fields are 36-char
// hyphenated UUIDs; `recipientUserId`, `circleId`, `placeId`, and `ephemeralPubkeyHex`
// may be empty strings when not applicable to a domain. `keyVersion` is 0 when N/A.
export interface SignWrapParams {
  domain: string;
  senderUserId: string;
  recipientUserId: string;
  circleId: string;
  placeId: string;
  keyVersion: number;
  ephemeralPubkeyHex: string;
  wrapNonceHex: string;
  wrapCiphertextHex: string;
}

// Pin record: a snapshot, taken on first use, of a remote member's
// identity for a circle.
export interface PinRecord {
  sharingPubkeyHex: string;
  signingPubkeyHex: string;
  firstPinnedAt: number;        // unix seconds
  lastVerifiedAt: number;
  userApprovedChangeAt?: number;
  /**
   * Two spellings of this account kept other keys for this person (the
   * adoption in loadPinnedKeysFromStorage): the pin vouches for no keys until
   * the person approves one (`approveMemberKeyChange` writes a pin without
   * it). Every compare reads it as changed, never as a match and never as
   * first contact.
   */
  conflict?: true;
  /**
   * The member's ML-DSA-65 public key (hex, 1952 bytes), pinned beside the two
   * classical keys once their account statement verified under the pinned
   * signing key. Absent until then, and again after an approved classical key
   * change.
   */
  mldsaPubkeyHex?: string;
  /**
   * The X-Wing public key (hex, 1216 bytes) the same account statement named, which both its
   * halves vouch for: pinned and cleared with `mldsaPubkeyHex`. A seal goes only to this key
   * once it is pinned; the member's KEM statement (Ed25519 alone) vouches for a key only while
   * none is.
   */
  kemPubkeyHex?: string;
}

export type PinState = 'NewPinning' | 'Matched' | 'ChangedSharing' | 'ChangedSigning' | 'ChangedBoth';

/**
 * What `pinMemberMldsaKey` did: pinned a first key, matched the pinned one, or
 * refused another (`Changed`: the pinned key stays; no legitimate change keeps
 * the classical keys, and nothing approves one).
 */
export type MlDsaPinState = 'NewPinning' | 'Matched' | 'Changed';

export interface PinResult {
  state: PinState;
  previousPinnedAt: number;
}

// Domain strings: must match the `pingolin.sig.v1.*` constants in mobile-sdk.
export const DOMAIN_CIRCLE_MEMBER_WRAP = 'pingolin.sig.v1.circle_member_wrap';
export const DOMAIN_ROTATION_MEMBER_WRAP = 'pingolin.sig.v1.rotation_member_wrap';

export interface CircleCreationData {
  encryptedCircleKey: EncryptedData;
  ephemeralPublicKey: string;  // hex-encoded
  tempCircleId: string;
}

// State
let sodium: typeof _sodium | null = null;
let userPrivateKey: Uint8Array | null = null;
let userPublicKey: Uint8Array | null = null;
// Ed25519 signing keypair. publicKey is 32 bytes; secretKey is libsodium's
// 64-byte signing secret (seed || verifying-key) produced by crypto_sign_seed_keypair.
let signingKey: { publicKey: Uint8Array; secretKey: Uint8Array } | null = null;
/**
 * Where the loaded signing key came from. Only a `'real'` key (the account's
 * own Ed25519 seed, unsealed from the portal's blob or minted and published by
 * this browser) is the key every other device verifies our signatures with.
 *
 * `'shortcut'` is `installSigningKeyFromSharingKey`'s stand-in (an Ed25519 key
 * derived from the X25519 private key). Its signatures verify against nothing
 * anyone else holds, so it must never sign a wrap another device will check (a
 * rotation signed with it would lock every pinned member out), and a signature
 * it cannot verify says nothing about the wrap.
 */
type SigningKeySource = 'real' | 'shortcut';
let signingKeySource: SigningKeySource | null = null;
const circleKeys = new Map<string, Uint8Array>(); // Active key per circle: what every writer seals under
const circleKeyChains = new Map<string, Uint8Array[]>(); // Every held version per circle, newest first: what readers try
/**
 * Every held key version per real circle id: the source of truth that
 * `circleKeys` / `circleKeyChains` are views of (see `rebuildKeyViews`).
 *
 * Versioned because the server labels each wrap with the version it carries,
 * and nothing else stops a replayed old version from becoming the key this
 * browser seals new data under: the key a removed member still holds. Temp
 * ids (`temp_…`, a rotation or creation in flight) are not versioned; they
 * live in `circleKeys` alone until finalized.
 */
const circleKeyVersions = new Map<string, Map<number, Uint8Array>>();
/**
 * The version each circle has moved to, as the server last said (`key_version`
 * on GET /circles). In memory only: it is a server claim, never persisted, so a
 * wrong one cannot outlive the page. A key older than this is not the circle's
 * key any more: a rotation left this member out (pending), and sealing new data
 * under the old key would hand it to whoever the rotation cut off.
 */
const circleServerVersions = new Map<string, number>();
/** The version of the key in `circleKeys` per circle (set with it by `rebuildKeyViews`). */
const activeVersions = new Map<string, number>();

/**
 * What a circle's refresh records say about its keys (lib/refreshRecords
 * wires it to the records engine; unset, every circle keeps the rules for
 * circles without records). Only real circles are gated: never the
 * personal (self) key, nor a temp id in flight.
 */
export interface RecordGate {
  /**
   * The version new data is sealed under: `unknown` (nothing kept for the
   * circle and no import yet in this load: nothing), `legacy` (the import
   * found no records: the active key), or a recorded circle's accepted
   * version (null: nothing).
   */
  sealing(circleId: string): { kind: 'unknown' } | { kind: 'legacy' } | { kind: 'recorded'; version: number | null };
  /**
   * The version from which a seal of the circle's key needs its ML-DSA half (the circle's
   * records show a signer who writes pairs there), or null.
   */
  pairsFrom?(circleId: string): number | null;
  /** This browser holds the record for (circle, version) and `key` fails its tag. */
  contradicts(circleId: string, version: number, key: Uint8Array): boolean;
  /** A key was stored for (circle, version): a version taken as the reference may now be accepted. */
  keyArrived(circleId: string, version: number): void;
  /** What `importKeyChain` may do with a link. */
  linkRule(circleId: string, from: number, to: number): LinkRule;
  /** This user is no longer in the circle. */
  forget(circleId: string): void;
  /** Whether the account's kept record state can be read now (a new circle is installed only then). */
  keptReadable(): boolean;
  /** Every key is cleared (sign-out). */
  clear(): void;
}
let recordGate: RecordGate | null = null;

const gated = (circleId: string) => recordGate !== null && circleId !== SELF_CIRCLE_ID && !circleId.startsWith('temp_');

/** Wire (or unwire) the records' gate, and take its word for every circle held. */
export function configureRecordGate(gate: RecordGate | null): void {
  recordGate = gate;
  refreshKeyViews();
}

/** The records' decisions changed (an import, another page): point the views at them again. */
export function refreshKeyViews(circleIds?: string[]): void {
  for (const id of circleIds ?? Array.from(circleKeyVersions.keys())) {
    if (circleKeyVersions.has(id)) rebuildKeyViews(id);
  }
}
// Cache for peer session keys.
//
// The wire and the API name a session key differently, and this cache is the one
// place that reconciles them. A location row names the key that sealed it in
// wire format, "s:{uuid}" (written by the SDK, mobile-sdk crypto.rs
// `format!("s:{}", state.session_key_id)`), but GET
// /api/v1/circles/{id}/session-keys/{id} takes and returns the bare uuid: the
// `session_keys.session_key_id` Postgres column has no prefix. A caller
// naturally caches under the API's bare id and looks up under the row's prefixed
// one. Without this it would never find the key it just imported, and the
// member's rows would be dropped from the map.
//
// Every access below therefore goes through normalizeSessionKeyId, so the two
// forms resolve to the same entry and no caller has to remember which one it is
// holding. Call sites still strip the prefix when building the API URL, because
// the API takes the bare uuid.
//
// A key is bound to the circle whose key opened it: it is held under (namespace,
// bare id), the namespace being the circle in its canonical spelling, or the nil
// id for the personal slot in any spelling. So a row opens only with a key its
// own circle holds under that id (a personal row never with a co-member's key, a
// personal key never a circle's row), and the same id in two circles is two
// keys, neither evicting the other. A held key is only upgraded: the same bytes
// again change nothing, other bytes replace it only when opened under a higher
// circle-key version (a key squatted under an old version never keeps the
// current one out), and are refused at the same or a lower one. Each key keeps
// the version it was opened under, which is the version its rows count as.
interface HeldSessionKey {
  key: Uint8Array;
  keyVersion: number;
}
const sessionKeyCache = new Map<string, HeldSessionKey>();

/**
 * Canonical cache key for a peer session key: the bare uuid, with the wire
 * format's "s:" prefix removed if present. See sessionKeyCache above.
 */
function normalizeSessionKeyId(sessionKeyId: string): string {
  return sessionKeyId.startsWith('s:') ? sessionKeyId.slice(2) : sessionKeyId;
}

/** The cache's namespace for a circle: the nil id for the personal slot in any spelling, else the canonical id (null: no circle). */
function sessionKeyNamespace(circleId: string): string | null {
  if (namesPersonalSlot(circleId)) return SELF_CIRCLE_ID;
  return canonicalIdOrNull(circleId);
}

/** Where (circle, id) is held; null when `circleId` names no circle. */
function sessionCacheKey(circleId: string, sessionKeyId: string): string | null {
  const namespace = sessionKeyNamespace(circleId);
  return namespace === null ? null : `${namespace}|${normalizeSessionKeyId(sessionKeyId)}`;
}

// TOFU pin records keyed by `${circleId}:${userId}` (circle pins) and
// `*:${userId}` (identity pins, IDENTITY_PIN_PREFIX), both ids canonical
// (lib/canonicalId): every pin function takes its ids through canonicalId
// itself, so a caller's spelling can't miss a pin.
const pinnedKeys = new Map<string, PinRecord>();
let pinsLoaded = false;
// Per-circle key memory for the same user namespace as the pins (see
// CircleKeyMemory), by canonical circle id (`memoryOf` and friends). Loaded and
// switched together with the pin blob.
const keyMemory = new Map<string, CircleKeyMemory>();
// The commitments as they stood when this page load read them from storage,
// never updated afterwards. "A key this browser held before this load" is what
// may be vouched for with our signature; one first accepted during this load
// came off the server on trust (see `heldBeforeThisLoad`).
const keyMemoryBaseline = new Map<string, Record<string, string>>();
// The current user's id, canonical, used to namespace the persisted pin blob's
// localStorage key so a shared browser keeps each account's pins separate. Set
// by loadPinnedKeysFromStorage(userId). Without one nothing is read or written:
// an account never uses the un-namespaced key.
let pinStorageUserId: string | null = null;

// Reactive signal for self key availability (SolidJS needs this to re-render)
const [selfKeyLoaded, setSelfKeyLoaded] = createSignal(false);

// sessionStorage keys for key persistence (tab-scoped; cleared on tab close).
// SECURITY: the encrypted key blob AND the wrapping key that decrypts it are stored
// together, so keeping them in sessionStorage (not localStorage) scopes them to the
// tab lifetime and shrinks the XSS persistence window. No persistence across
// tab-close is required: a cross-tab / post-close restore re-federates the key from
// the account portal (iframe/redirect handoff in stores/auth.ts). This also matches
// the decrypted key, which already lives only in sessionStorage (SESSION_KEY).
const STORAGE_KEY_BLOB = 'pingolin_encrypted_keys';
const STORAGE_KEY_NONCE = 'pingolin_keys_nonce';
// The wrapping key ("client key") is persisted client-side (sessionStorage,
// see above) alongside the ciphertext and read via getLocalClientKey(). The
// server MUST never store it: holding the wrapping key next to the ciphertext
// it decrypts would be an escrow the server could exploit, which would defeat
// end-to-end encryption.
const STORAGE_KEY_CLIENTKEY = 'pingolin_keys_client_key';

// sessionStorage key for instant page refresh (survives refresh, clears on tab close)
const SESSION_KEY = 'pingolin_session_key';
// Persist the installed Ed25519 signing key too, so a page refresh keeps the
// same key (notably the real seed) instead of re-deriving the X25519 shortcut
// and producing wrap signatures that no longer verify.
const SESSION_SIGNING_SECRET = 'pingolin_session_signing_secret';
const SESSION_SIGNING_PUBLIC = 'pingolin_session_signing_public';
// …and whether it is the real key or the shortcut (see `signingKeySource`).
const SESSION_SIGNING_SOURCE = 'pingolin_session_signing_source';
/** The account's post-quantum root, kept with the keys for a reload. */
const SESSION_PQ_ROOT = 'pingolin_session_pq_root';

// The account's post-quantum root, which the account site seals into this
// browser's client-key blob. The account's X-Wing and ML-DSA keys are derived
// from it.
let pqRoot: Uint8Array | null = null;

/** Whether this tab holds the account's post-quantum root. */
export function hasPqRoot(): boolean {
  return pqRoot !== null;
}

/**
 * The ML-DSA code (./pqSign), loaded on demand: it stays out of the first chunk. Every caller
 * that hands `storeCircleKey` or the personal-copy checks a copy carrying an ML-DSA half awaits
 * `ensureMlDsa` first; a half that reaches them without it is refused, never skipped. Writers
 * load it before they seal, so their seals' signatures go as pairs. Without it a seal for
 * another member goes with its Ed25519 half alone, and this account's own copy is not sealed at
 * all, because an own-copy seal never goes without its ML-DSA half.
 */
let pqSignModule: typeof import('./pqSign') | null = null;

export async function ensureMlDsa(): Promise<void> {
  if (!pqSignModule) pqSignModule = await import('./pqSign');
}

/** A key sealed to an X-Wing key, this account's signature over the seal, and that signature's ML-DSA half. */
export interface SealedCopy {
  pqWrapHex: string;
  pqWrapSignatureHex: string;
  pqWrapSignatureMldsaHex?: string;
}

/**
 * The ML-DSA half of a signature over `digest`, by this account's ML-DSA key from `root`, hex;
 * undefined when the ML-DSA code is not loaded or signing fails: the Ed25519 half then goes
 * alone.
 */
function mldsaHalfHex(root: Uint8Array, digest: Uint8Array): string | undefined {
  if (!pqSignModule || !sodium) return undefined;
  const seed = pqSignModule.deriveMlDsaSeed(root);
  try {
    return sodium.to_hex(pqSignModule.mlDsaSign(seed, digest));
  } catch (e) {
    console.warn('ML-DSA half not made:', errorLine(e));
    return undefined;
  } finally {
    secureErase(seed);
  }
}

/**
 * The ML-DSA key a seal signature's ML-DSA half must verify under: for this account's own copy,
 * its own, from `root` (the root the copy opens with); for another member's, the one pinned for
 * them in this circle (`getPinnedMldsaKey`), never a served one. `null` when none is known: the
 * half is then not checked, and the seal stands on its Ed25519 half as one without a half does.
 * Needs the reader.
 */
function sealSignerMldsaKey(
  root: Uint8Array, senderUserId: string, recipientUserId: string, circleId: string, signerHex: string,
): Uint8Array | null {
  if (!pqSignModule || !sodium) return null;
  try {
    if (sameId(senderUserId, recipientUserId)) {
      const seed = pqSignModule.deriveMlDsaSeed(root);
      try {
        return pqSignModule.mlDsaPublicKey(seed);
      } finally {
        secureErase(seed);
      }
    }
    const pinned = getPinnedMldsaKeyFor(circleId, senderUserId, signerHex);
    return pinned ? sodium.from_hex(pinned) : null;
  } catch {
    return null;
  }
}

/**
 * What a seal's signer is held to by a post-quantum-only statement this browser has kept for
 * them, as pinned in the circle now. Held: the seal's ML-DSA half is required, and it is checked
 * under the ML-DSA key kept with the statement, whatever is pinned or served since. When the kept
 * entry does not read the half is required all the same, under the key pinned for them (none
 * pinned: no seal of theirs stands). Never for this account's own copy, which `own` in
 * `halfMissingWhereRequired` holds to pairs already.
 */
function heldSigner(circleId: string, senderUserId: string, recipientUserId: string): { held: boolean; mldsaKey: Uint8Array | null } {
  if (!sodium || !senderUserId || sameId(senderUserId, recipientUserId)) return { held: false, mldsaKey: null };
  const kept = memberPqOnly(circleId, senderUserId);
  if (kept.state === 'none') return { held: false, mldsaKey: null };
  try {
    if (kept.state === 'kept') return { held: true, mldsaKey: sodium.from_hex(kept.identity.mldsaPubkeyHex) };
    const signer = getPinnedKeys(circleId, senderUserId)?.signingPubkeyHex;
    const pinned = signer ? getPinnedMldsaKeyFor(circleId, senderUserId, signer) : null;
    return { held: true, mldsaKey: pinned ? sodium.from_hex(pinned) : null };
  } catch {
    return { held: true, mldsaKey: null };
  }
}

/**
 * Whether a seal signature's ML-DSA half stands beside an Ed25519 half that verified over
 * `digest`: no half, or no ML-DSA key known for the signer, leaves the Ed25519 half alone
 * deciding; a half under a known key must verify over the same digest. With `required` (this
 * account's own copy) the half must be there, its key known, and it must verify.
 */
function sealMldsaHalfStands(digest: Uint8Array, mldsaHex: string | undefined, key: Uint8Array | null, required = false): boolean {
  if (!mldsaHex || !key) return !required;
  if (!pqSignModule || !sodium) return false;
  try {
    return pqSignModule.mlDsaVerify(key, digest, sodium.from_hex(mldsaHex));
  } catch {
    return false;
  }
}

/**
 * The circle key an X-Wing seal holds, if this tab holds the account root, the
 * seal's signature verifies under `signerHex` (rotation or member domain) over
 * the digest that covers this account's X-Wing key, with its ML-DSA half under
 * the signer's ML-DSA key when one is known (`sealSignerMldsaKey`), and it
 * opens for this circle, version and recipient.
 */
/**
 * A seal with no ML-DSA half where one is required, refused as a seal whose signature fails.
 *
 * - This account's own copy (`own`: sender and recipient are one account), in a circle
 *   or the personal key's slot. An own-copy seal is only ever written by a device that holds the
 *   account's root, which signs both halves, and the reader always knows the ML-DSA key it must
 *   verify under (its own root's, or the restored root's that opens the seal). So nobody who can
 *   only forge the Ed25519 half can hand this account a key in its own name as a seal.
 * - A seal of a circle's key at `keyVersion` where
 *   the circle's records show a signer who writes pairs at or below that version (the gate's
 *   `pairsFrom`).
 */
function halfMissingWhereRequired(mldsaHex: string | undefined, circleId: string, keyVersion: number, own: boolean): boolean {
  if (mldsaHex) return false;
  if (own) return true;
  if (!gated(circleId)) return false;
  const from = recordGate?.pairsFrom?.(circleId) ?? null;
  return from !== null && keyVersion >= from;
}

function openXWingWrap(
  sealHex: string,
  signatureHex: string,
  mldsaHex: string | undefined,
  signerHex: string | null,
  senderUserId: string,
  recipientUserId: string,
  circleId: string,
  keyVersion: number,
): Uint8Array | null {
  if (!sodium || !pqRoot || !signerHex) return null;
  const own = sameId(senderUserId, recipientUserId);
  // A signer whose post-quantum-only statement is kept here signs seals only as pairs.
  const heldTo = heldSigner(circleId, senderUserId, recipientUserId);
  if (halfMissingWhereRequired(mldsaHex, circleId, keyVersion, own || heldTo.held)) return null;
  // A half that reached here without the reader loaded is refused, never skipped.
  if (mldsaHex && !pqSignModule) return null;
  let seed: Uint8Array | null = null;
  try {
    const seal = sodium.from_hex(sealHex);
    const signature = sodium.from_hex(signatureHex);
    const signer = sodium.from_hex(signerHex);
    if (signature.length !== 64 || signer.length !== 32) return null;
    const sender = uuidToBytes(senderUserId);
    const recipient = uuidToBytes(recipientUserId);
    const circle = uuidToBytes(circleId);
    seed = deriveXWingSeed(pqRoot);
    const kem = xwingPublicKey(sodium, seed);
    const s = sodium;
    const mldsaKey = heldTo.held
      ? heldTo.mldsaKey
      : (mldsaHex ? sealSignerMldsaKey(pqRoot, senderUserId, recipientUserId, circleId, signerHex) : null);
    const verified = [DOMAIN_ROTATION_MEMBER_WRAP_XWING, DOMAIN_CIRCLE_MEMBER_WRAP_XWING].some((domain) => {
      const digest = xwingWrapSignatureDigest(domain, sender, recipient, circle, null, keyVersion, seal, kem);
      return s.crypto_sign_verify_detached(signature, digest, signer) && sealMldsaHalfStands(digest, mldsaHex, mldsaKey, own || heldTo.held);
    });
    if (!verified) return null;
    // The account's own copy of its personal key is sealed under its own context.
    const context = circleId === SELF_CIRCLE_ID ? PERSONAL_KEY_COPY_XWING_CONTEXT : CIRCLE_KEY_WRAP_XWING_CONTEXT;
    const opened = openFromXWing(sodium, seed, seal, context, circleKeyWrapAad(circle, keyVersion, recipient));
    if (opened && opened.length !== 32) {
      secureErase(opened);
      return null;
    }
    return opened;
  } catch {
    return null;
  } finally {
    if (seed) secureErase(seed);
  }
}

/**
 * The circle key held under `heldUnder` (a rotation's temp id, or the circle) sealed to a
 * member's X-Wing key, and this account's signature over the seal, to send beside the
 * classical wrap of the same key.
 *
 * Only to a key the member published: their account statement over it must verify under the
 * signing key this browser confirmed for them, and name the sharing key it confirmed. A key the
 * server alone vouches for is never sealed to (a server that could swap it would open the
 * seal). This account's own copy is sealed to the key its root gives, and only as a pair: with
 * no ML-DSA half (the code did not load, or signing failed) there is no seal, because a reader
 * takes an own-copy seal only with its half. Null when anything is missing or does not verify:
 * the classical wrap then goes alone, as before.
 */
export function sealCircleKeyForMember(params: {
  heldUnder: string;
  circleId: string;
  senderUserId: string;
  recipientUserId: string;
  keyVersion: number;
  /** The classical wrap's domain: the seal is signed under the same one with `.xwing`. */
  domain: string;
  /** This account's own copy: sealed to its own X-Wing key, from the root. */
  self: boolean;
  /** For anyone else: the keys this browser confirmed, and what the server lists. */
  recipientSharingHex?: string | null;
  recipientSigningHex?: string | null;
  recipientKemHex?: string | null;
  kemStatementSignatureHex?: string | null;
}): SealedCopy | null {
  if (!sodium || !signingKey || !hasAuthoritativeSigningKey()) return null;
  const circleKey = circleKeys.get(params.heldUnder);
  if (!circleKey || circleKey.length !== 32) return null;
  const xwingDomain =
    params.domain === DOMAIN_ROTATION_MEMBER_WRAP ? DOMAIN_ROTATION_MEMBER_WRAP_XWING
      : params.domain === DOMAIN_CIRCLE_MEMBER_WRAP ? DOMAIN_CIRCLE_MEMBER_WRAP_XWING
        : null;
  if (!xwingDomain) return null;
  let seed: Uint8Array | null = null;
  try {
    let kem: Uint8Array;
    if (params.self) {
      if (!pqRoot) return null;
      seed = deriveXWingSeed(pqRoot);
      kem = xwingPublicKey(sodium, seed);
    } else {
      if (!params.recipientKemHex || !params.kemStatementSignatureHex
        || !params.recipientSharingHex || !params.recipientSigningHex) return null;
      kem = sodium.from_hex(params.recipientKemHex);
      const signature = sodium.from_hex(params.kemStatementSignatureHex);
      const signer = sodium.from_hex(params.recipientSigningHex);
      const sharing = sodium.from_hex(params.recipientSharingHex);
      if (kem.length !== XWING_PUBLIC_KEY_BYTES || signature.length !== 64 || signer.length !== 32 || sharing.length !== 32) {
        return null;
      }
      // Once the member's account statement, signed by both halves, named their X-Wing key here,
      // only that key; the KEM statement below is Ed25519 alone. Once their post-quantum-only
      // statement is kept here, the X-Wing key it named is the only one this browser seals to for
      // that identity, whatever is pinned or served since. An entry that does not read gets no
      // seal.
      const keptOnly = memberPqOnly(params.circleId, params.recipientUserId);
      if (keptOnly.state === 'unreadable'
        || (keptOnly.state === 'kept' && keptOnly.identity.kemPubkeyHex !== params.recipientKemHex.toLowerCase())) {
        return null;
      }
      const pinnedKem = getPinnedKemKeyFor(params.circleId, params.recipientUserId, params.recipientSigningHex);
      if (pinnedKem && pinnedKem.toLowerCase() !== params.recipientKemHex.toLowerCase()) {
        console.warn(`sealCircleKeyForMember: ${params.recipientUserId}'s X-Wing key is not the one their account statement named; no seal`);
        return null;
      }
      const statement = accountKemKeyStatement(canonicalId(params.recipientUserId), sharing, kem);
      if (!sodium.crypto_sign_verify_detached(signature, statement, signer)) {
        console.warn(`sealCircleKeyForMember: ${params.recipientUserId}'s X-Wing key is not signed by the key confirmed for them; no seal`);
        return null;
      }
    }
    const circle = uuidToBytes(params.circleId);
    const recipient = uuidToBytes(params.recipientUserId);
    const seal = sealToXWing(sodium, kem, circleKey, CIRCLE_KEY_WRAP_XWING_CONTEXT, circleKeyWrapAad(circle, params.keyVersion, recipient));
    const digest = xwingWrapSignatureDigest(
      xwingDomain, uuidToBytes(params.senderUserId), recipient, circle, null, params.keyVersion, seal, kem,
    );
    const signature = sodium.crypto_sign_detached(digest, signingKey.secretKey);
    const half = pqRoot ? mldsaHalfHex(pqRoot, digest) : undefined;
    if (params.self && !half) {
      console.warn('sealCircleKeyForMember: no ML-DSA half for our own copy; no seal');
      return null;
    }
    return { pqWrapHex: sodium.to_hex(seal), pqWrapSignatureHex: sodium.to_hex(signature), ...(half ? { pqWrapSignatureMldsaHex: half } : {}) };
  } catch (e) {
    console.warn('sealCircleKeyForMember: no seal:', errorLine(e));
    return null;
  } finally {
    if (seed) secureErase(seed);
  }
}

/**
 * The personal key `key` sealed to this account's own X-Wing key (from the root) under the
 * personal-copy context for the nil UUID, with this account's signature over the seal under the
 * member wrap domain with `.xwing`, as the classical copy is signed under the member wrap domain.
 * Always a pair: null without the root, the real signing key or the ML-DSA half, and the copy
 * then goes unsealed.
 */
function sealPersonalKeyCopy(key: Uint8Array, ownerUserId: string, keyVersion = SELF_KEY_VERSION): SealedCopy | null {
  if (!sodium || !pqRoot || !signingKey || !hasAuthoritativeSigningKey() || key.length !== 32) return null;
  let seed: Uint8Array | null = null;
  try {
    seed = deriveXWingSeed(pqRoot);
    const kem = xwingPublicKey(sodium, seed);
    const me = uuidToBytes(ownerUserId);
    const slot = uuidToBytes(SELF_CIRCLE_ID);
    const seal = sealToXWing(sodium, kem, key, PERSONAL_KEY_COPY_XWING_CONTEXT, circleKeyWrapAad(slot, keyVersion, me));
    const digest = xwingWrapSignatureDigest(DOMAIN_CIRCLE_MEMBER_WRAP_XWING, me, me, slot, null, keyVersion, seal, kem);
    const signature = sodium.crypto_sign_detached(digest, signingKey.secretKey);
    const half = mldsaHalfHex(pqRoot, digest);
    if (!half) {
      console.warn('sealPersonalKeyCopy: no ML-DSA half; no seal');
      return null;
    }
    return { pqWrapHex: sodium.to_hex(seal), pqWrapSignatureHex: sodium.to_hex(signature), pqWrapSignatureMldsaHex: half };
  } catch (e) {
    console.warn('sealPersonalKeyCopy: no seal:', errorLine(e));
    return null;
  } finally {
    if (seed) secureErase(seed);
  }
}

/**
 * What to send so that `copy`, one of this account's own personal copies,
 * loses its classical wrap, or null when it must keep it.
 *  - `drop`: the copy's seal opens to the key its wrap opens to and carries this account's own
 *    signature; the seal stays and nothing is sent with the request.
 *  - `seal`: the copy has no seal, and its wrap carries this account's own signature (a key this
 *    account never vouched for is not sealed and signed now); the key is sealed here to this
 *    account's X-Wing key, opened again to check, and sent.
 * Null for a copy that is a seal alone already, one whose wrap does not open with this account's
 * current identity, or without the root or the real signing key.
 */
export type PersonalCopySealAlonePlan =
  | { kind: 'drop' }
  | { kind: 'seal'; pqWrapHex: string; pqWrapSignatureHex: string; pqWrapSignatureMldsaHex?: string };
export function personalCopySealAlonePlan(userId: string, copy: PublishedPersonalCopy): PersonalCopySealAlonePlan | null {
  if (!copy.encryptedKey?.ciphertext || !userId || !pqRoot || !hasAuthoritativeSigningKey()) return null;
  const classical: PublishedPersonalCopy = { ...copy, pqWrapHex: undefined, pqWrapSignatureHex: undefined, pqWrapSignatureMldsaHex: undefined };
  const key = openPersonalCopy(classical, false, userId);
  if (!key) return null;
  const opensToKey = (sealHex: string): boolean => {
    const opened = openXWingSealOnTrust(sealHex, userId, SELF_CIRCLE_ID, copy.keyVersion);
    const same = !!opened && keyCommitment(opened) === keyCommitment(key);
    if (opened) secureErase(opened);
    return same;
  };
  try {
    if (copy.pqWrapHex || copy.pqWrapSignatureHex) {
      if (!copy.pqWrapHex || !copy.pqWrapSignatureHex || !opensToKey(copy.pqWrapHex)) return null;
      const own = ownSealSignatureVerifies(
        copy.pqWrapHex, copy.pqWrapSignatureHex, copy.pqWrapSignatureMldsaHex, userId, SELF_CIRCLE_ID, copy.keyVersion,
      );
      return own ? { kind: 'drop' } : null;
    }
    if (!ownSignatureVerifies(classical, userId)) return null;
    const fresh = sealPersonalKeyCopy(key, userId, copy.keyVersion);
    if (!fresh || !opensToKey(fresh.pqWrapHex)) return null;
    if (!ownSealSignatureVerifies(fresh.pqWrapHex, fresh.pqWrapSignatureHex, fresh.pqWrapSignatureMldsaHex, userId, SELF_CIRCLE_ID, copy.keyVersion)) {
      return null;
    }
    return { kind: 'seal', ...fresh };
  } finally {
    secureErase(key);
  }
}

/** The personal key held here, sealed for re-publishing (sealPersonalKeyCopy); null when none is held. */
export function sealHeldPersonalCopy(ownerUserId: string): SealedCopy | null {
  const key = circleKeys.get(SELF_CIRCLE_ID);
  return key ? sealPersonalKeyCopy(key, ownerUserId) : null;
}

/** Takes the root sealed under `clientKeyB64` in the client-key blob, when the
 *  blob carries one and it opens to 32 bytes. */
export function installPqRoot(clientKeyB64: string, encB64?: string | null, nonceB64?: string | null): boolean {
  if (!sodium || !encB64 || !nonceB64) return false;
  let clientKey: Uint8Array | null = null;
  let root: Uint8Array | null = null;
  try {
    clientKey = sodium.from_base64(clientKeyB64, sodium.base64_variants.ORIGINAL);
    root = sodium.crypto_secretbox_open_easy(
      sodium.from_base64(encB64, sodium.base64_variants.ORIGINAL),
      sodium.from_base64(nonceB64, sodium.base64_variants.ORIGINAL),
      clientKey,
    );
    if (!root || root.length !== 32) return false;
    if (pqRoot) secureErase(pqRoot);
    pqRoot = root;
    root = null;
    return true;
  } catch {
    return false;
  } finally {
    if (clientKey) secureErase(clientKey);
    if (root) secureErase(root);
  }
}

/** Keeps the root only if it is the account's: its X-Wing key must be the one /auth/me says
 * is published. With none published yet there is nothing to compare, and
 * the root is kept. */
export function keepPqRootIfTheAccounts(publishedKemB64: unknown): boolean {
  if (!pqRoot || !sodium) return false;
  if (typeof publishedKemB64 !== 'string' || !publishedKemB64) return true;
  let published: Uint8Array;
  try {
    published = sodium.from_base64(publishedKemB64, sodium.base64_variants.ORIGINAL);
  } catch {
    return true;
  }
  const seed = deriveXWingSeed(pqRoot);
  const kem = xwingPublicKey(sodium, seed);
  secureErase(seed);
  const same = kem.length === published.length && sodium.memcmp(kem, published);
  if (!same) {
    secureErase(pqRoot);
    pqRoot = null;
    try { sessionStorage.removeItem(SESSION_PQ_ROOT); } catch { /* unavailable */ }
    console.warn('[crypto] the post-quantum root is not the account\'s; not used');
  }
  return same;
}

/**
 * Every sessionStorage key this module keeps for a tab: the decrypted sharing
 * key, the signing pair and its source, and the sealed copy with its wrapping
 * key. stores/auth binds them to the tab's account.
 */
export const TAB_KEY_STORAGE: readonly string[] = [
  SESSION_KEY,
  SESSION_SIGNING_SECRET,
  SESSION_SIGNING_PUBLIC,
  SESSION_SIGNING_SOURCE,
  STORAGE_KEY_BLOB,
  STORAGE_KEY_NONCE,
  STORAGE_KEY_CLIENTKEY,
];

// Persisted pin store: a durable plaintext JSON blob in localStorage,
// namespaced by the current user's id (see pinBlobStorageKey). Pin records hold
// only public keys, so encryption at rest would gain nothing and could lose the
// pins: wrapped under a random per-tab sessionStorage key, every new tab would
// start without them and take on trust whatever keys the server lists, which
// weakens the share-wrap check. Plaintext in localStorage lets a fresh tab (or
// a refresh) read the earlier pins. Deliberately not synced through the server:
// a new device starts with no pins.
const PIN_STORAGE_BLOB_KEY = 'pingolin.pinned_keys';
// Legacy keys from the per-tab-encrypted scheme before this one, swept on
// clearAllKeys.
const PIN_STORAGE_LEGACY_NONCE_KEY = 'pingolin.pinned_keys.nonce';
const PIN_STORAGE_LEGACY_CLIENT_KEY = 'pingolin.pinned_keys.client_key'; // was sessionStorage
// Identity pins share the pin map under this reserved prefix (`*:{user_id}`),
// the same shape the mobile SDK persists them in. `*` is never a circle id, so
// `circleHasAnyPin`'s `${circleId}:` prefix cannot match one.
const IDENTITY_PIN_PREFIX = '*:';

/**
 * What this browser remembers about each circle's keys across page loads, per
 * user (localStorage, namespaced like the pin blob, kept across logout).
 *
 * The web holds circle keys only in memory and re-imports every one from the
 * server on each load, so without this no key would count as "already held",
 * which the fail-closed rules below are about, and every load would be first
 * contact again. Kept per circle:
 *
 *  - `commits[version]`: a one-way commitment to the key bytes accepted for
 *    that version (`keyCommitment`). A later wrap for the same version must
 *    open to the same bytes; a different key is refused, never swapped in.
 *  - `floor`: the highest version ever accepted. A lower version is history,
 *    never again the key new data is sealed under.
 *
 * Neither is secret: the key can't be recovered from its commitment, and the
 * circle ids are the same ones the pin blob already holds.
 */
interface CircleKeyMemory {
  floor: number;
  commits: Record<string, string>;
  /**
   * Versions this browser first held through an identity from before a
   * password reset. That identity knows the key; set once, never cleared for
   * the version (`activeKeyCameViaPreviousIdentity`).
   */
  prev?: number[];
  /**
   * Versions taken on trust: installed at first contact with nothing here to
   * authenticate them. Never signed as ours and never handed to anyone from
   * here; cleared only when a copy of the same key arrives signed by this
   * account (the key in use, or a restored identity's), never by a member's
   * signature, whose pin is itself the server's word after a first contact.
   */
  trust?: number[];
}
const KEY_MEMORY_STORAGE_KEY = 'pingolin.circle_key_memory';
/** Versions remembered per circle; the lowest are dropped past this. */
const KEY_MEMORY_MAX_VERSIONS = 64;
/** The version bound the SDK enforces (`store_circle_key`); mirrored here. */
const MAX_KEY_VERSION = 1_000_000;

// Initialize libsodium
export async function initCrypto(): Promise<void> {
  await _sodium.ready;
  sodium = _sodium;
}

// Check if user has keys loaded
export function hasUserKeys(): boolean {
  return userPrivateKey !== null && userPublicKey !== null;
}

/**
 * Load the account's sharing key from its private half (base64). The app
 * itself restores it from a sealed copy; the tests load it here.
 */
export function importPrivateKey(privateKeyBase64: string): void {
  if (!sodium) throw new Error('Crypto not initialized');

  const privateKeyBytes = sodium.from_base64(privateKeyBase64, sodium.base64_variants.ORIGINAL);
  if (privateKeyBytes.length !== 32) {
    throw new Error('Invalid private key length');
  }

  // Securely erase any existing keys before storing new ones
  if (userPrivateKey) {
    sodium.memzero(userPrivateKey);
  }
  if (userPublicKey) {
    sodium.memzero(userPublicKey);
  }

  userPrivateKey = privateKeyBytes;
  userPublicKey = sodium.crypto_scalarmult_base(userPrivateKey);
}

/**
 * Export the client's own X25519 sharing public key as hex.
 *
 * It is in the lowercase-hex wire format the server returns for other members'
 * `sharing_public_key` (and that `wrapCircleKeyForMember` expects). Callers
 * that wrap the circle key to a recipient's hex key use this for the self
 * slot, so a rotation never wraps our own copy of the new key to a
 * server-supplied "self" key (which the rotation gate can't pin, since our own
 * identity is never pinned). A compromised server that substitutes only the
 * requester's own key would otherwise learn the new key.
 *
 * Throws (fail-closed) when no keypair is loaded, so a rotation that needs the
 * self wrap aborts rather than silently falling back to the server-supplied key.
 */
export function getMyPublicKeyHex(): string {
  if (!sodium || !userPublicKey) throw new Error('No keypair available');
  return sodium.to_hex(userPublicKey);
}

/**
 * BLAKE3 key derivation (used for wrapping keys from ECDH shared secret).
 * Uses BLAKE3's derive_key mode with context for domain separation.
 * This matches the mobile SDK's implementation: blake3::derive_key(context, key_material)
 */
function deriveWrappingKey(sharedSecret: Uint8Array, context: string): Uint8Array {
  // BLAKE3 derive_key mode: context string provides domain separation
  // Output is 32 bytes (256 bits) for use as XChaCha20-Poly1305 key
  return blake3(sharedSecret, { context, dkLen: 32 });
}

/**
 * BLAKE3 derive_key mode wrapper: matches Rust `blake3::derive_key(context, key_material)`.
 * Returns 32 bytes.
 */
function blake3DeriveKey(context: string, keyMaterial: Uint8Array): Uint8Array {
  return blake3(keyMaterial, { context, dkLen: 32 });
}

/**
 * BLAKE3 keyed_hash mode wrapper: matches Rust `blake3::keyed_hash(key, msg)`.
 * `key` MUST be exactly 32 bytes. Returns 32 bytes.
 */
function blake3KeyedHash(key: Uint8Array, msg: Uint8Array): Uint8Array {
  if (key.length !== 32) {
    throw new Error(`blake3KeyedHash: key must be 32 bytes (got ${key.length})`);
  }
  return blake3(msg, { key, dkLen: 32 });
}

/**
 * Parse a UUID string (any canonical hex form: with or without hyphens) to its
 * 16-byte big-endian representation, as required by the sig_input layout.
 * Mirrors Rust's `uuid_to_16_bytes`.
 */
function uuidToBytes(uuidStr: string): Uint8Array {
  // Strip hyphens and braces, lowercase.
  const hex = uuidStr.trim().replace(/[{}-]/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error(`Invalid UUID '${uuidStr}'`);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Hex string -> Uint8Array. Lowercases and validates length is even.
 */
function hexToBytes(hex: string): Uint8Array {
  if (!sodium) throw new Error('Crypto not initialized');
  return sodium.from_hex(hex);
}

/**
 * Uint8Array -> lowercase hex string.
 */
function bytesToHex(bytes: Uint8Array): string {
  if (!sodium) throw new Error('Crypto not initialized');
  return sodium.to_hex(bytes);
}

/**
 * Compute the locked sig_input for the pingolin.sig.v1.* wrap-signature scheme.
 *
 * Wire layout (matches mobile-sdk `compute_sig_input`):
 *
 *   u8(LEN(sender_user_id))    || sender_user_id_bytes      // 16
 *   u8(LEN(recipient_user_id)) || recipient_user_id_bytes   // 16 or 0
 *   u8(LEN(circle_id))         || circle_id_bytes           // 16 or 0
 *   u8(LEN(place_id))          || place_id_bytes            // 16 or 0
 *   u32_le(key_version)                                     // 4 (always)
 *   u8(LEN(ephemeral_pubkey))  || ephemeral_pubkey_bytes    // 32 or 0
 *   u8(LEN(wrap_nonce))        || wrap_nonce_bytes          // 24
 *   u8(LEN(wrap_ciphertext))   || wrap_ciphertext_bytes     // 48
 *
 * Returns the 32-byte BLAKE3 keyed-hash digest used as Ed25519 input.
 */
function computeSigInput(params: SignWrapParams): Uint8Array {
  // Per-domain context key, derived from the locked domain string.
  const contextKey = blake3DeriveKey(
    'pingolin.sig.v1.context_key',
    new TextEncoder().encode(params.domain),
  );

  // Required: sender_user_id is always present.
  const senderBytes = uuidToBytes(params.senderUserId);

  // Optional UUID fields: empty string => length 0, no bytes.
  const recipientBytes: Uint8Array | null = params.recipientUserId.length > 0
    ? uuidToBytes(params.recipientUserId) : null;
  const circleBytes: Uint8Array | null = params.circleId.length > 0
    ? uuidToBytes(params.circleId) : null;
  const placeBytes: Uint8Array | null = params.placeId.length > 0
    ? uuidToBytes(params.placeId) : null;

  let ephemeralBytes: Uint8Array | null = null;
  if (params.ephemeralPubkeyHex.length > 0) {
    ephemeralBytes = hexToBytes(params.ephemeralPubkeyHex);
    if (ephemeralBytes.length !== 32) {
      throw new Error(`ephemeral_pubkey must be 32 bytes (got ${ephemeralBytes.length})`);
    }
  }

  const wrapNonceBytes = hexToBytes(params.wrapNonceHex);
  if (wrapNonceBytes.length !== 24) {
    throw new Error(`wrap_nonce must be 24 bytes (got ${wrapNonceBytes.length})`);
  }
  const wrapCtBytes = hexToBytes(params.wrapCiphertextHex);
  if (wrapCtBytes.length !== 48) {
    throw new Error(`wrap_ciphertext must be 48 bytes (got ${wrapCtBytes.length})`);
  }

  // Helper: append u8(len) then bytes (or just u8(0) if null).
  const pushLp = (chunks: Uint8Array[], bytes: Uint8Array | null) => {
    if (bytes) {
      if (bytes.length > 255) throw new Error('all sig fields must fit in u8 length prefix');
      chunks.push(new Uint8Array([bytes.length]));
      chunks.push(bytes);
    } else {
      chunks.push(new Uint8Array([0]));
    }
  };

  const chunks: Uint8Array[] = [];
  pushLp(chunks, senderBytes);
  pushLp(chunks, recipientBytes);
  pushLp(chunks, circleBytes);
  pushLp(chunks, placeBytes);

  // u32 little-endian key_version.
  const ver = new Uint8Array(4);
  const view = new DataView(ver.buffer);
  view.setUint32(0, params.keyVersion >>> 0, true);
  chunks.push(ver);

  pushLp(chunks, ephemeralBytes);
  pushLp(chunks, wrapNonceBytes);
  pushLp(chunks, wrapCtBytes);

  // Concatenate all chunks.
  let total = 0;
  for (const c of chunks) total += c.length;
  const msg = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    msg.set(c, off);
    off += c.length;
  }

  return blake3KeyedHash(contextKey, msg);
}

/**
 * Load the account's Ed25519 signing key from its 32-byte seed (base64).
 *
 * Every account has a signing key of its own, made at registration apart from
 * its sharing key. This page gets the seed from the account site, sealed in
 * the copy of the keys made for this browser (`installRealSigningKey`). When
 * that copy has no seed, or it doesn't open, `installSigningKeyFromSharingKey`
 * loads a stand-in instead.
 */
export function importSigningPrivateKey(secretSeedBase64: string): void {
  if (!sodium) throw new Error('Crypto not initialized');

  const seedBytes = sodium.from_base64(secretSeedBase64, sodium.base64_variants.ORIGINAL);
  if (seedBytes.length !== 32) {
    throw new Error(`Invalid signing seed length: ${seedBytes.length} (expected 32)`);
  }

  const keypair = sodium.crypto_sign_seed_keypair(seedBytes);
  // Securely erase any previously loaded key.
  if (signingKey) {
    try { sodium.memzero(signingKey.secretKey); } catch { /* fallback */ signingKey.secretKey.fill(0); }
  }
  signingKey = {
    publicKey: keypair.publicKey,
    secretKey: keypair.privateKey, // libsodium calls this `privateKey`: it's the 64-byte signing secret.
  };
  // A seed handed in from outside is the account's own unless the caller says
  // otherwise (installSigningKeyFromSharingKey re-marks it as the shortcut).
  signingKeySource = 'real';
  // Wipe the temp seed.
  try { sodium.memzero(seedBytes); } catch { seedBytes.fill(0); }
}

/**
 * Load a stand-in signing key, made from the sharing key, for a tab whose copy
 * of the account's keys has no signing seed. It belongs to this tab and is
 * never the account's key: other members' apps refuse its signatures, so what
 * they must verify is only signed with the real one
 * (`hasAuthoritativeSigningKey`). It lasts until the tab gets a copy with the
 * seed, which every sign-in or unlock on the account site makes. The console
 * says when it is loaded.
 */
export function installSigningKeyFromSharingKey(): void {
  if (!sodium || !userPrivateKey) {
    throw new Error('No sharing private key loaded');
  }
  console.warn(
    'This tab uses a stand-in signing key until the next sign-in or unlock on the account site'
  );
  const seedBase64 = sodium.to_base64(userPrivateKey, sodium.base64_variants.ORIGINAL);
  importSigningPrivateKey(seedBase64);
  signingKeySource = 'shortcut';
}

/**
 * True when the loaded signing key is the account's real one: the key every
 * other device verifies our signatures against. The shortcut key is not: a
 * wrap it signs is refused by every device that pinned us, so nothing signs a
 * wrap with it, and a signature it fails to verify says nothing about the
 * wrap.
 */
export function hasAuthoritativeSigningKey(): boolean {
  return signingKey !== null && signingKeySource === 'real';
}

/**
 * Install the user's real Ed25519 signing seed, which the account portal sealed
 * under this browser's `client_key` (auth's client-key endpoint returns the
 * sealed seed as `encrypted_signing_private_key`). Loading it makes our
 * share/key-wrap signatures verify against the directory's `signing_public_key`,
 * so recipients do not drop our wraps. Returns true on success; callers fall
 * back to `installSigningKeyFromSharingKey()` (a stand-in made from the X25519
 * key) when it returns false, e.g. for accounts with no sealed signing seed
 * because they have not signed in again on the account portal.
 */
export function installRealSigningKey(
  clientKeyBase64: string,
  encSigningBase64: string,
  encSigningNonceBase64: string
): boolean {
  if (!sodium) throw new Error('Crypto not initialized');
  let clientKey: Uint8Array | null = null;
  let seed: Uint8Array | null = null;
  try {
    clientKey = sodium.from_base64(clientKeyBase64, sodium.base64_variants.ORIGINAL);
    const cipher = sodium.from_base64(encSigningBase64, sodium.base64_variants.ORIGINAL);
    const nonce = sodium.from_base64(encSigningNonceBase64, sodium.base64_variants.ORIGINAL);
    seed = sodium.crypto_secretbox_open_easy(cipher, nonce, clientKey);
    // The portal seals the 32-byte seed, but older blobs in the wild hold the
    // full 64-byte libsodium signing secret (seed||verifying-key). Both
    // lengths are accepted; the seed is the first half (a subarray view, so
    // the finally-wipe of `seed` covers it).
    if (!seed || (seed.length !== 32 && seed.length !== 64)) return false;
    const seedHalf = seed.length === 64 ? seed.subarray(0, 32) : seed;
    importSigningPrivateKey(sodium.to_base64(seedHalf, sodium.base64_variants.ORIGINAL));
    return true;
  } catch (e) {
    console.warn('[crypto] this copy\'s signing key does not open; using a stand-in', errorLine(e));
    return false;
  } finally {
    if (seed) { try { sodium.memzero(seed); } catch { seed.fill(0); } }
    if (clientKey) { try { sodium.memzero(clientKey); } catch { clientKey.fill(0); } }
  }
}

/**
 * The public key (hex) of the signing seed sealed under `clientKeyBase64`, as
 * `installRealSigningKey` would install it; null when it doesn't open. Read
 * first, so a copy that isn't the account's current key is never taken.
 */
export function sealedSigningPublicKeyHex(clientKeyBase64: string, encSigningBase64: string, encSigningNonceBase64: string): string | null {
  if (!sodium) throw new Error('Crypto not initialized');
  let clientKey: Uint8Array | null = null;
  let seed: Uint8Array | null = null;
  let pair: { privateKey: Uint8Array; publicKey: Uint8Array } | null = null;
  try {
    clientKey = sodium.from_base64(clientKeyBase64, sodium.base64_variants.ORIGINAL);
    const cipher = sodium.from_base64(encSigningBase64, sodium.base64_variants.ORIGINAL);
    const nonce = sodium.from_base64(encSigningNonceBase64, sodium.base64_variants.ORIGINAL);
    seed = sodium.crypto_secretbox_open_easy(cipher, nonce, clientKey);
    if (!seed || (seed.length !== 32 && seed.length !== 64)) return null;
    pair = sodium.crypto_sign_seed_keypair(seed.length === 64 ? seed.subarray(0, 32) : seed);
    return bytesToHex(pair.publicKey);
  } catch {
    return null;
  } finally {
    if (seed) { try { sodium.memzero(seed); } catch { seed.fill(0); } }
    if (clientKey) { try { sodium.memzero(clientKey); } catch { clientKey.fill(0); } }
    if (pair) { try { sodium.memzero(pair.privateKey); } catch { pair.privateKey.fill(0); } }
  }
}

/**
 * Return our Ed25519 verifying-key (public) as a 64-char lowercase hex string.
 */
export function getSigningPublicKeyHex(): string {
  if (!signingKey) throw new Error('No signing keypair loaded');
  return bytesToHex(signingKey.publicKey);
}

/**
 * Return true if a signing keypair is loaded.
 */
export function hasSigningKey(): boolean {
  return signingKey !== null;
}

/**
 * Sign a wrap context with our Ed25519 signing key, returning the 64-byte
 * signature as a 128-char lowercase hex string.
 *
 * Throws if no signing key is loaded; callers that can go without a signature
 * catch it.
 */
export function signWrap(params: SignWrapParams): string {
  if (!sodium) throw new Error('Crypto not initialized');
  if (!signingKey) throw new Error('No signing keypair loaded');
  const sigInput = computeSigInput(params);
  const sig = sodium.crypto_sign_detached(sigInput, signingKey.secretKey);
  return bytesToHex(sig);
}

/** Domain separator of signed membership statements. */
export const MEMBERSHIP_STATEMENT_DOMAIN = 'pingolin.sig.v1.circle_membership_statement';

/**
 * The 32 bytes a membership statement's signer signs: BLAKE3-keyed over the
 * canonical statement bytes, with a context key of the statement domain's
 * own. The wrap signatures are built the same way with other domains, so a
 * statement signature never verifies as a wrap signature or back.
 */
export function membershipStatementDigest(statement: Uint8Array): Uint8Array {
  const contextKey = blake3DeriveKey(
    'pingolin.sig.v1.context_key',
    new TextEncoder().encode(MEMBERSHIP_STATEMENT_DOMAIN),
  );
  return blake3KeyedHash(contextKey, statement);
}

/**
 * Sign canonical membership-statement bytes with this account's real signing
 * key (hex signature). The stand-in key is refused: every other member's app
 * verifies statements against the account's published key, and a statement
 * the stand-in signed would be refused everywhere.
 */
export function signMembershipStatement(statement: Uint8Array): string {
  if (!sodium) throw new Error('Crypto not initialized');
  if (!signingKey || signingKeySource !== 'real') {
    throw new Error('This browser has no signing key that other members can check');
  }
  return bytesToHex(sodium.crypto_sign_detached(membershipStatementDigest(statement), signingKey.secretKey));
}

/**
 * The ML-DSA half of this account's signature over `statement` (hex), by its ML-DSA key from
 * the root, once the ML-DSA code is loaded; undefined otherwise, and the Ed25519 signature goes
 * alone.
 */
export function signMembershipStatementMldsa(statement: Uint8Array): string | undefined {
  return pqRoot ? mldsaHalfHex(pqRoot, membershipStatementDigest(statement)) : undefined;
}

/**
 * Whether a membership statement's ML-DSA half stands beside an Ed25519 signature that verified
 * under `signerPubkeyHex`: checked under this account's own ML-DSA key for its own statement
 * (from the root), else under the key pinned for `signerUserId` in `circleId`
 * (`getPinnedMldsaKey`). No half, or no ML-DSA key known, leaves the Ed25519 signature deciding;
 * a key known while the ML-DSA code is not loaded refuses (never skips) the half. From a signer
 * held to pairs only a half that verifies under the key kept with their statement stands.
 */
export function membershipStatementMldsaHalfStands(
  statement: Uint8Array, circleId: string, signerUserId: string, signerPubkeyHex: string, mldsaHex?: string | null,
): boolean {
  if (!sodium) return true;
  const own = !!signingKey && signingKeySource === 'real' && bytesToHex(signingKey.publicKey) === signerPubkeyHex.toLowerCase();
  // A signer held to pairs (this account by its own kept statement, another member by theirs)
  // signs a statement only as a pair, checked under the ML-DSA key kept with their statement.
  let held = false;
  let key: Uint8Array | null = null;
  if (own) {
    held = thisAccountHeldToPairs();
    if (!mldsaHex || !pqRoot) return !held;
    if (!pqSignModule) return false;
    const seed = pqSignModule.deriveMlDsaSeed(pqRoot);
    try {
      key = pqSignModule.mlDsaPublicKey(seed);
    } finally {
      secureErase(seed);
    }
  } else {
    const kept = heldMemberKey(circleId, signerUserId, sodium.from_hex(signerPubkeyHex));
    if (kept) {
      held = true;
      key = kept.key;
    } else {
      if (!mldsaHex) return true;
      const pinned = getPinnedMldsaKeyFor(circleId, signerUserId, signerPubkeyHex);
      key = pinned ? sodium.from_hex(pinned) : null;
    }
  }
  return sealMldsaHalfStands(membershipStatementDigest(statement), mldsaHex ?? undefined, key, held);
}

/**
 * Does `signatureHex` over `statement` verify under `signerPubkeyHex`? Pass
 * the signer's pinned key, never one the server supplied beside the
 * statement. Malformed inputs are simply `false`.
 */
export function verifyMembershipStatementSignature(
  statement: Uint8Array,
  signatureHex: string,
  signerPubkeyHex: string,
): boolean {
  if (!sodium) throw new Error('Crypto not initialized');
  try {
    const pk = hexToBytes(signerPubkeyHex);
    const sig = hexToBytes(signatureHex);
    if (pk.length !== 32 || sig.length !== 64) return false;
    return sodium.crypto_sign_verify_detached(sig, membershipStatementDigest(statement), pk);
  } catch {
    return false;
  }
}

/**
 * Ed25519 over a 32-byte digest (a refresh record's signed digest or an account
 * head's) under `publicKey`. Malformed inputs are simply `false`.
 */
export function verifyEd25519Digest(signature: Uint8Array, digest: Uint8Array, publicKey: Uint8Array): boolean {
  if (!sodium) throw new Error('Crypto not initialized');
  if (signature.length !== 64 || digest.length !== 32 || publicKey.length !== 32) return false;
  try {
    return sodium.crypto_sign_verify_detached(signature, digest, publicKey);
  } catch {
    return false;
  }
}

/**
 * Open one key-chain link, the older key sealed under the newer one
 * (XChaCha20-Poly1305), with `fromKey`. Null unless it opens to 32 bytes. What
 * the key it yields may be stored as is the caller's rule.
 */
export function openKeyChainLink(fromKey: Uint8Array, link: { nonce: string; encrypted_key: string }): Uint8Array | null {
  if (!sodium) throw new Error('Crypto not initialized');
  try {
    const nonce = hexToBytes(link.nonce);
    if (nonce.length !== 24 || fromKey.length !== 32) return null;
    const opened = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, hexToBytes(link.encrypted_key), null, nonce, fromKey);
    return opened.length === 32 ? opened : null;
  } catch {
    return null;
  }
}

/**
 * Verify a wrap-context signature against an Ed25519 public key. Returns
 * `true` for a valid signature, `false` for a structurally-well-formed but
 * mathematically-invalid signature, and throws when inputs can't be parsed
 * (invalid hex, wrong lengths).
 */
export function verifyWrap(
  signingPubkeyHex: string,
  signatureHex: string,
  params: SignWrapParams,
): boolean {
  if (!sodium) throw new Error('Crypto not initialized');
  const pkBytes = hexToBytes(signingPubkeyHex);
  if (pkBytes.length !== 32) {
    throw new Error(`Invalid signing pubkey length: ${pkBytes.length} (expected 32)`);
  }
  const sigBytes = hexToBytes(signatureHex);
  if (sigBytes.length !== 64) {
    throw new Error(`Invalid signature length: ${sigBytes.length} (expected 64)`);
  }
  const sigInput = computeSigInput(params);
  try {
    return sodium.crypto_sign_verify_detached(sigBytes, sigInput, pkBytes);
  } catch {
    // libsodium throws on structurally-invalid keys; treat as invalid signature.
    return false;
  }
}

// =============================================================================
// TOFU pinning of member keys
//
// On first observation of a (sharing, signing) pair for a member of a circle,
// record both keys. On subsequent observations, compare and surface
// `Changed*` outcomes to the UI so the user can verify out-of-band before
// accepting the new pair. The pin map persists as a durable plaintext JSON blob
// in localStorage, namespaced by user id (pin records are public keys, so
// encryption at rest would gain nothing): kept across tabs and refreshes, it
// saves each new tab from taking the keys on trust again.
// =============================================================================

// localStorage key for this user's pin blob. Namespaced by the canonical user
// id so a shared browser keeps accounts' pins separate. None before an account
// is known: nothing is read or written then, so an account never takes (or
// leaves) pins under the shared base key.
function pinBlobStorageKey(): string | null {
  return pinStorageUserId ? `${PIN_STORAGE_BLOB_KEY}.${pinStorageUserId}` : null;
}

function keyMemoryStorageKey(): string | null {
  return pinStorageUserId ? `${KEY_MEMORY_STORAGE_KEY}.${pinStorageUserId}` : null;
}

function persistPinnedKeys(): void {
  // Nothing is written without a user namespace (see persistKeyMemory).
  const key = pinBlobStorageKey();
  if (!key) return;
  try {
    const obj: Record<string, PinRecord> = {};
    for (const [k, v] of pinnedKeys.entries()) obj[k] = v;
    // Durable plaintext: pin records are public keys, and every tab for this
    // user must observe the same pin set (no per-tab wrapping key to lose).
    localStorage.setItem(key, JSON.stringify(obj));
  } catch (e) {
    console.warn('[crypto] failed to persist pinned keys:', errorLine(e));
  }
}

function persistKeyMemory(): void {
  // Nothing is written without a user namespace: a pre-login write would land
  // in the shared base key and be read as another account's memory later.
  const key = keyMemoryStorageKey();
  if (!key) return;
  try {
    const obj: Record<string, CircleKeyMemory> = {};
    for (const [k, v] of keyMemory.entries()) obj[k] = v;
    localStorage.setItem(key, JSON.stringify(obj));
  } catch (e) {
    console.warn('[crypto] failed to persist circle key memory:', errorLine(e));
  }
}

// -----------------------------------------------------------------------------
// Other spellings of the account: the pin blob, the key memory and the
// personal-copy state kept under another spelling of this account's id are
// adopted into the canonical one the restrictive way, with nothing dropped
// (lib/accountSpellings).
// -----------------------------------------------------------------------------

const isPinRecord = (r: unknown): r is PinRecord =>
  !!r && typeof (r as PinRecord).sharingPubkeyHex === 'string' && typeof (r as PinRecord).signingPubkeyHex === 'string';

const isKeyMemoryEntry = (m: unknown): m is CircleKeyMemory =>
  !!m && typeof (m as CircleKeyMemory).floor === 'number' && !!(m as CircleKeyMemory).commits && typeof (m as CircleKeyMemory).commits === 'object';

/** A stored pin key with its ids canonical; one that doesn't read as ids stays as it is (it is never looked up). */
function canonicalPinKey(k: string): string {
  if (k.startsWith(IDENTITY_PIN_PREFIX)) {
    const user = canonicalIdOrNull(k.slice(IDENTITY_PIN_PREFIX.length));
    return user ? `${IDENTITY_PIN_PREFIX}${user}` : k;
  }
  const sep = k.lastIndexOf(':');
  if (sep < 0) return k;
  const circle = canonicalIdOrNull(k.slice(0, sep));
  const user = canonicalIdOrNull(k.slice(sep + 1));
  return circle && user ? `${circle}:${user}` : k;
}

const parseObject = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** When a record was first pinned, for "the earlier first contact": one without a time counts as the later. */
const firstPinned = (r: PinRecord): number => (Number.isFinite(r.firstPinnedAt) ? r.firstPinnedAt : Number.POSITIVE_INFINITY);

/**
 * Pins from every spelling, by canonical key. The same keys for a person merge
 * (the earliest first pin, the latest check and approval); other keys for one
 * person make a pin marked `conflict`, which vouches for no keys until the
 * person approves one: never a match, never first contact. It keeps the
 * earlier record's keys and times, and every source's text is kept in its
 * .premerge copy.
 */
function foldPinBlobs(sources: Array<SpellingSource<Record<string, unknown>>>): { value: Record<string, unknown>; lost: Set<string> } {
  const out: Record<string, unknown> = {};
  const from: Record<string, string> = {};
  const lost = new Set<string>();
  for (const { key, value } of sources) {
    for (const [k, rec] of Object.entries(value)) {
      const ck = canonicalPinKey(k);
      const held = out[ck];
      if (held === undefined) {
        out[ck] = rec;
        from[ck] = key;
      } else if (!isPinRecord(held) || !isPinRecord(rec)) {
        // Something that isn't a pin record: the first one read stays.
        lost.add(from[ck]);
        lost.add(key);
      } else {
        const same = keysMatch(held, rec.sharingPubkeyHex, rec.signingPubkeyHex);
        if (!same) {
          // Both spellings held a record in conflict: neither is removed.
          lost.add(from[ck]);
          lost.add(key);
        }
        const earlier = firstPinned(rec) < firstPinned(held) ? rec : held;
        const first = Math.min(firstPinned(held), firstPinned(rec));
        const approved = Math.max(held.userApprovedChangeAt ?? 0, rec.userApprovedChangeAt ?? 0);
        const merged: PinRecord = {
          ...earlier,
          firstPinnedAt: Number.isFinite(first) ? first : earlier.firstPinnedAt,
          lastVerifiedAt: Math.max(held.lastVerifiedAt ?? 0, rec.lastVerifiedAt ?? 0),
          ...(approved > 0 ? { userApprovedChangeAt: approved } : {}),
          ...(!same || held.conflict || rec.conflict ? { conflict: true } : {}),
        };
        // One ML-DSA key from the two, or none when they disagree: it is pinned
        // again from the member's statement, which only their signing key signs.
        const a = held.mldsaPubkeyHex?.toLowerCase();
        const b = rec.mldsaPubkeyHex?.toLowerCase();
        const mldsa = a && b && a !== b ? undefined : (a ?? b);
        if (mldsa) merged.mldsaPubkeyHex = mldsa;
        else delete merged.mldsaPubkeyHex;
        // The X-Wing key named beside it goes with it: none without it, none when the two disagree.
        const ka = held.kemPubkeyHex?.toLowerCase();
        const kb = rec.kemPubkeyHex?.toLowerCase();
        const kem = !mldsa || (ka && kb && ka !== kb) ? undefined : (ka ?? kb);
        if (kem) merged.kemPubkeyHex = kem;
        else delete merged.kemPubkeyHex;
        out[ck] = merged;
        if (earlier === rec) from[ck] = key;
      }
    }
  }
  return { value: out, lost };
}

const keysMatch = (r: PinRecord, sharingHex: string, signingHex: string): boolean =>
  r.sharingPubkeyHex.toLowerCase() === sharingHex.toLowerCase() && r.signingPubkeyHex.toLowerCase() === signingHex.toLowerCase();

const unionDesc = (a: unknown, b: unknown): number[] =>
  Array.from(new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])].filter((v) => Number.isInteger(v)))).sort((x, y) => y - x);

/**
 * The commitment kept for a version that two spellings of this account
 * remembered with different keys: no key's commitment ever equals it, so the
 * version refuses every key.
 */
const CONFLICTED_COMMITMENT = 'conflict';

/**
 * Key memory from every spelling, by canonical circle id: the highest floor,
 * every version's commitment (another commitment at one version makes it
 * CONFLICTED_COMMITMENT), and the union of `prev` and `trust`.
 */
function foldKeyMemories(sources: Array<SpellingSource<Record<string, unknown>>>): { value: Record<string, unknown>; lost: Set<string> } {
  const out: Record<string, unknown> = {};
  const from: Record<string, Set<string>> = {};
  const lost = new Set<string>();
  for (const { key, value } of sources) {
    for (const [id, m] of Object.entries(value)) {
      const cid = canonicalIdOrNull(id) ?? id;
      const held = out[cid];
      if (held === undefined) {
        out[cid] = m;
        from[cid] = new Set([key]);
        continue;
      }
      const conflict = () => {
        for (const k of from[cid]) lost.add(k);
        lost.add(key);
      };
      from[cid].add(key);
      if (!isKeyMemoryEntry(held) || !isKeyMemoryEntry(m)) {
        conflict();
        continue;
      }
      const commits: Record<string, string> = { ...held.commits };
      for (const [v, c] of Object.entries(m.commits)) {
        if (commits[v] === undefined) {
          commits[v] = c;
        } else if (commits[v] !== c) {
          commits[v] = CONFLICTED_COMMITMENT;
          conflict();
        }
      }
      const prev = unionDesc(held.prev, m.prev);
      const trust = unionDesc(held.trust, m.trust);
      out[cid] = {
        floor: Math.max(held.floor, m.floor),
        commits,
        ...(prev.length ? { prev } : {}),
        ...(trust.length ? { trust } : {}),
      };
    }
  }
  return { value: out, lost };
}

/**
 * The personal-copy state from every spelling: the union of the retired keys
 * and pseudonyms, the latest adoption, and every self key on trust in any of
 * them (the first read in `onTrust`, the others in `onTrustAlso`): each stays
 * on trust.
 */
function foldPersonalCopyStates(sources: Array<SpellingSource<Record<string, unknown>>>): { value: Record<string, unknown>; lost: Set<string> } {
  // Nothing is discarded: every value is kept (on trust, retired, the latest time).
  const lost = new Set<string>();
  const onTrust: string[] = [];
  const retired: string[] = [];
  const retiredPseudonyms: string[] = [];
  let adoptedAt: number | undefined;
  const addAll = (into: string[], from: unknown) => {
    for (const x of Array.isArray(from) ? from : []) if (typeof x === 'string' && !into.includes(x)) into.push(x);
  };
  for (const { value } of sources) {
    if (typeof value.onTrust === 'string') addAll(onTrust, [value.onTrust]);
    addAll(onTrust, value.onTrustAlso);
    addAll(retired, value.retired);
    addAll(retiredPseudonyms, value.retiredPseudonyms);
    if (typeof value.adoptedAt === 'number') adoptedAt = Math.max(adoptedAt ?? 0, value.adoptedAt);
  }
  return {
    value: {
      ...(onTrust.length ? { onTrust: onTrust[0] } : {}),
      ...(onTrust.length > 1 ? { onTrustAlso: onTrust.slice(1) } : {}),
      retired,
      retiredPseudonyms,
      ...(adoptedAt !== undefined ? { adoptedAt } : {}),
    },
    lost,
  };
}

const PIN_SPELLINGS: SpellingStore<Record<string, unknown>> = {
  prefix: PIN_STORAGE_BLOB_KEY,
  parse: parseObject,
  text: (value) => JSON.stringify(value),
  fold: foldPinBlobs,
  settled: (value) => Object.keys(value).every((k) => canonicalPinKey(k) === k),
};

const KEY_MEMORY_SPELLINGS: SpellingStore<Record<string, unknown>> = {
  prefix: KEY_MEMORY_STORAGE_KEY,
  parse: parseObject,
  text: (value) => JSON.stringify(value),
  fold: foldKeyMemories,
  settled: (value) => Object.keys(value).every((id) => (canonicalIdOrNull(id) ?? id) === id),
};

/**
 * Identity pins for users that only have circle pins, as every pin written
 * before identity pins existed. Without this a peer pinned in circle A would be
 * first contact again the moment they appear in a new circle. Where a user's
 * circle pins disagree (a change approved in one circle, not yet in another),
 * the most recently approved-or-verified record wins.
 */
function deriveMissingIdentityPins(): boolean {
  const best = new Map<string, PinRecord>();
  for (const [k, rec] of pinnedKeys.entries()) {
    if (k.startsWith(IDENTITY_PIN_PREFIX)) continue;
    const sep = k.lastIndexOf(':');
    if (sep < 0) continue;
    const userId = k.slice(sep + 1);
    if (pinnedKeys.has(`${IDENTITY_PIN_PREFIX}${userId}`)) continue;
    const when = (r: PinRecord) => Math.max(r.userApprovedChangeAt ?? 0, r.lastVerifiedAt ?? 0);
    const prev = best.get(userId);
    if (!prev || when(rec) > when(prev)) best.set(userId, rec);
  }
  for (const [userId, rec] of best.entries()) {
    pinnedKeys.set(`${IDENTITY_PIN_PREFIX}${userId}`, { ...rec });
  }
  return best.size > 0;
}

/**
 * Load this user's pinned-keys blob and circle key memory from localStorage.
 * Pass the current user's id to namespace (and, if it differs from a prior
 * call, switch to) the right blobs. The namespace is the canonical id: another
 * spelling of the same account reads the same blobs, and blobs kept under
 * another spelling are adopted. An id that isn't a UUID binds no namespace and
 * throws. Best-effort: a missing or corrupt blob simply starts empty.
 * Idempotent for a given user.
 */
export function loadPinnedKeysFromStorage(userId?: string): void {
  // Adopt/switch the user namespace before the idempotency guard so a login
  // that arrives after an anonymous pre-login load still binds the right blob.
  if (userId !== undefined) {
    const account = canonicalIdOrNull(userId);
    if (account !== pinStorageUserId) {
      pinStorageUserId = account;
      pinsLoaded = false;
      pinnedKeys.clear();
      keyMemory.clear();
      keyMemoryBaseline.clear();
    }
    if (!account) throw new Error('loadPinnedKeysFromStorage: the account id is not a UUID');
  }
  if (pinsLoaded) return;
  pinsLoaded = true; // best-effort marker, set before the work so a transient failure doesn't loop
  // No account yet: nothing is read (or written) until one is known.
  if (!pinStorageUserId) return;
  let loadedPinKeys: string[] | null = null;
  try {
    const obj = adoptSpellings(localStorage, PIN_SPELLINGS, pinStorageUserId);
    if (obj) {
      pinnedKeys.clear();
      for (const k of Object.keys(obj)) {
        const r = obj[k];
        if (isPinRecord(r)) pinnedKeys.set(k, r);
      }
      if (deriveMissingIdentityPins()) persistPinnedKeys();
    }
    loadedPinKeys = Array.from(pinnedKeys.keys());
  } catch (e) {
    console.warn('[crypto] failed to load pinned keys (continuing with empty pin set):', errorLine(e));
  }
  // This user's pins exactly as stored before anything in this page load could
  // add one (every path that pins loads them first). The one-time seed from
  // pins older than confirmations takes them; from the second load on it is a
  // no-op.
  if (loadedPinKeys) seedPreRound2Approvals(pinStorageUserId, loadedPinKeys);
  try {
    adoptSpellings(localStorage, PERSONAL_COPY_SPELLINGS, pinStorageUserId);
  } catch (e) {
    console.warn('[crypto] failed to adopt the personal-copy state kept under another spelling:', errorLine(e));
  }
  try {
    const obj = adoptSpellings(localStorage, KEY_MEMORY_SPELLINGS, pinStorageUserId);
    if (!obj) return;
    keyMemory.clear();
    keyMemoryBaseline.clear();
    for (const circleId of Object.keys(obj)) {
      const m = obj[circleId];
      if (isKeyMemoryEntry(m)) {
        const prev = Array.isArray(m.prev) ? m.prev.filter((v) => Number.isInteger(v)) : [];
        const trust = Array.isArray(m.trust) ? m.trust.filter((v) => Number.isInteger(v)) : [];
        keyMemory.set(circleId, {
          floor: m.floor,
          commits: { ...m.commits },
          ...(prev.length ? { prev } : {}),
          ...(trust.length ? { trust } : {}),
        });
        keyMemoryBaseline.set(circleId, { ...m.commits });
      }
    }
  } catch (e) {
    console.warn('[crypto] failed to load circle key memory (continuing without):', errorLine(e));
  }
}

function nowUnixSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function assertPubkeyHex(hex: string, what: string): void {
  if (hex.length !== 64 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(`Invalid ${what} pubkey hex (got ${hex.length} chars)`);
  }
}

/**
 * The pin map's keys for a member: the circle pin's and the identity pin's,
 * both ids canonical, whatever spelling the caller has. An id that isn't a
 * UUID throws: no pin is read or written for it.
 */
function pinKeysFor(circleId: string, userId: string): { circle: string; identity: string } {
  const user = canonicalId(userId);
  return { circle: `${circleKeyOf(circleId)}:${user}`, identity: `${IDENTITY_PIN_PREFIX}${user}` };
}

/**
 * The id a circle's pins and key memory are kept by: its canonical id, or a
 * local `temp_…` id (a creation or rotation in flight, never a server's) as it
 * is. Anything else that isn't a UUID throws.
 */
function circleKeyOf(circleId: string): string {
  return circleId.startsWith('temp_') ? circleId : canonicalId(circleId);
}

function comparePins(pin: PinRecord, sharingLower: string, signingLower: string): PinState {
  if (pin.conflict) return 'ChangedBoth';
  const sharingMatch = pin.sharingPubkeyHex.toLowerCase() === sharingLower;
  const signingMatch = pin.signingPubkeyHex.toLowerCase() === signingLower;
  if (sharingMatch && signingMatch) return 'Matched';
  if (!sharingMatch && signingMatch) return 'ChangedSharing';
  if (sharingMatch && !signingMatch) return 'ChangedSigning';
  return 'ChangedBoth';
}

/**
 * What `pinMemberKeys` would answer, without recording anything.
 *
 * The rotation gate needs this for a member this browser has never seen: the
 * answer is NewPinning, and pinning them is exactly the decision the user has
 * to make ("Give <name> access?"), so it must not happen as a side effect of
 * asking.
 */
export function checkMemberKeys(
  circleId: string,
  userId: string,
  sharingPubkeyHex: string,
  signingPubkeyHex: string,
): PinResult {
  assertPubkeyHex(sharingPubkeyHex, 'sharing');
  assertPubkeyHex(signingPubkeyHex, 'signing');
  const keys = pinKeysFor(circleId, userId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const sharingLower = sharingPubkeyHex.toLowerCase();
  const signingLower = signingPubkeyHex.toLowerCase();
  const circlePin = pinnedKeys.get(keys.circle);
  if (circlePin) {
    return { state: comparePins(circlePin, sharingLower, signingLower), previousPinnedAt: circlePin.firstPinnedAt };
  }
  const identity = pinnedKeys.get(keys.identity);
  if (identity) {
    return { state: comparePins(identity, sharingLower, signingLower), previousPinnedAt: identity.firstPinnedAt };
  }
  return { state: 'NewPinning', previousPinnedAt: 0 };
}

/**
 * Record (or compare) a member's sharing+signing public keys for a circle.
 *
 * Pins are identity-level as well as per circle, mirroring the mobile SDK: a
 * peer trusted in one circle is not first contact again in the next one.
 *
 * - Circle pin exists: exact match → `Matched` (bumps `lastVerifiedAt`);
 *   mismatch → `Changed*`, pin untouched.
 * - No circle pin, but the user's identity pin exists: match → `Matched` and
 *   the circle pin is recorded; mismatch → `Changed*`, nothing recorded, even
 *   in a brand-new circle.
 * - Never seen anywhere: records circle + identity pin → `NewPinning`.
 *
 * The caller surfaces `Changed*` and calls `approveMemberKeyChange` only after
 * the user has confirmed via SAS.
 */
export function pinMemberKeys(
  circleId: string,
  userId: string,
  sharingPubkeyHex: string,
  signingPubkeyHex: string,
): PinResult {
  if (!sodium) throw new Error('Crypto not initialized');
  const result = checkMemberKeys(circleId, userId, sharingPubkeyHex, signingPubkeyHex);
  const { circle: key, identity: idKey } = pinKeysFor(circleId, userId);
  const now = nowUnixSecs();
  const sharingLower = sharingPubkeyHex.toLowerCase();
  const signingLower = signingPubkeyHex.toLowerCase();

  if (result.state === 'NewPinning') {
    const rec: PinRecord = {
      sharingPubkeyHex: sharingLower,
      signingPubkeyHex: signingLower,
      firstPinnedAt: now,
      lastVerifiedAt: now,
    };
    pinnedKeys.set(key, rec);
    pinnedKeys.set(idKey, { ...rec });
    persistPinnedKeys();
  } else if (result.state === 'Matched') {
    const existing = pinnedKeys.get(key);
    // A known person in a new circle brings the ML-DSA key pinned for them on
    // these same keys.
    const person = pinnedKeys.get(idKey);
    const personOnKeys = person && !person.conflict && keysMatch(person, sharingLower, signingLower) ? person : undefined;
    const personMldsa = personOnKeys?.mldsaPubkeyHex;
    const personKem = personMldsa ? personOnKeys?.kemPubkeyHex : undefined;
    pinnedKeys.set(key, existing
      ? { ...existing, lastVerifiedAt: now }
      : {
          sharingPubkeyHex: sharingLower, signingPubkeyHex: signingLower, firstPinnedAt: now, lastVerifiedAt: now,
          ...(personMldsa ? { mldsaPubkeyHex: personMldsa } : {}),
          ...(personKem ? { kemPubkeyHex: personKem } : {}),
        });
    if (!pinnedKeys.has(idKey)) {
      pinnedKeys.set(idKey, { sharingPubkeyHex: sharingLower, signingPubkeyHex: signingLower, firstPinnedAt: now, lastVerifiedAt: now });
    }
    persistPinnedKeys();
  }
  // For Changed* we deliberately leave every pin untouched: the caller decides
  // next.
  return result;
}

/**
 * A member's ML-DSA key, pinned beside their classical keys, from the account
 * statement the server passed through (`include_mldsa=1`). The same rule as the
 * SDK's `pin_member_mldsa_key`:
 *
 * - Taken only beside this circle's pin for the member, holding exactly the
 *   keys served (pin those first; a change waiting for approval, or a
 *   conflicted pin, takes nothing), and only when the statement verifies with
 *   that pinned signing key and with the ML-DSA key it names. Otherwise it throws.
 * - No ML-DSA key pinned for the member (here, or for the person on the same
 *   classical keys): `NewPinning`. The one pinned: `Matched`. Another: `Changed`,
 *   refused, and the pinned key stays.
 */
export async function pinMemberMldsaKey(
  circleId: string,
  userId: string,
  served: {
    sharingPubkeyHex: string;
    signingPubkeyHex: string;
    kemPubkeyHex: string;
    mldsaPubkeyHex: string;
    pqKeysSignatureHex: string;
    pqKeysMldsaSignatureHex: string;
  },
): Promise<MlDsaPinState> {
  if (!sodium) throw new Error('Crypto not initialized');
  assertPubkeyHex(served.sharingPubkeyHex, 'sharing');
  assertPubkeyHex(served.signingPubkeyHex, 'signing');
  const keys = pinKeysFor(circleId, userId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const sharingLower = served.sharingPubkeyHex.toLowerCase();
  const signingLower = served.signingPubkeyHex.toLowerCase();
  const restsOn = (pin: PinRecord | undefined): pin is PinRecord =>
    !!pin && !pin.conflict && comparePins(pin, sharingLower, signingLower) === 'Matched';
  const pin = pinnedKeys.get(keys.circle);
  if (!restsOn(pin)) throw new Error('the member is not pinned in this circle with the keys served: nothing is pinned beside them');
  // Loaded only here: the ML-DSA code stays out of the pages that never pin.
  const { accountPqKeysVerify } = await import('./pqSign');
  const na = sodium;
  if (!na) throw new Error('Crypto not initialized');
  const bytes = (hex: string) => na.from_hex(hex);
  const verified = accountPqKeysVerify(
    na, canonicalId(userId), bytes(sharingLower), bytes(served.kemPubkeyHex), bytes(served.mldsaPubkeyHex),
    bytes(pin.signingPubkeyHex), { ed25519: bytes(served.pqKeysSignatureHex), mldsa: bytes(served.pqKeysMldsaSignatureHex) },
  );
  if (!verified) throw new Error('the account statement does not verify for the pinned keys');
  // The pins as they are after the wait for the import.
  const current = pinnedKeys.get(keys.circle);
  if (!restsOn(current)) throw new Error('the pin changed meanwhile: nothing is pinned beside it');
  const mldsaLower = served.mldsaPubkeyHex.toLowerCase();
  const kemLower = served.kemPubkeyHex.toLowerCase();
  const person = pinnedKeys.get(keys.identity);
  const personOnSameKeys = person && !person.conflict && keysMatch(person, current.sharingPubkeyHex, current.signingPubkeyHex) ? person : undefined;
  const pinned = current.mldsaPubkeyHex ?? personOnSameKeys?.mldsaPubkeyHex;
  // The X-Wing key the statement names is pinned with the ML-DSA key; both come from the
  // account's root, so another beside the same ML-DSA key is refused like another ML-DSA key.
  const pinnedKem = current.kemPubkeyHex ?? personOnSameKeys?.kemPubkeyHex;
  const state: MlDsaPinState = pinned !== undefined && pinned.toLowerCase() !== mldsaLower ? 'Changed'
    : pinnedKem !== undefined && pinnedKem.toLowerCase() !== kemLower ? 'Changed'
      : pinned === undefined ? 'NewPinning' : 'Matched';
  if (state !== 'Changed') {
    let wrote = false;
    if (!current.mldsaPubkeyHex || !current.kemPubkeyHex) {
      pinnedKeys.set(keys.circle, { ...current, mldsaPubkeyHex: current.mldsaPubkeyHex ?? mldsaLower, kemPubkeyHex: current.kemPubkeyHex ?? kemLower });
      wrote = true;
    }
    if (personOnSameKeys && (!personOnSameKeys.mldsaPubkeyHex || !personOnSameKeys.kemPubkeyHex)) {
      pinnedKeys.set(keys.identity, {
        ...personOnSameKeys,
        mldsaPubkeyHex: personOnSameKeys.mldsaPubkeyHex ?? mldsaLower,
        kemPubkeyHex: personOnSameKeys.kemPubkeyHex ?? kemLower,
      });
      wrote = true;
    }
    if (wrote) persistPinnedKeys();
  }
  return state;
}

/**
 * The ML-DSA key (hex) pinned for a member: the circle pin's, else the person's
 * identity pin's when it holds the same classical keys; `null` when none is.
 * Readers verify a member's ML-DSA signatures under this key only.
 */
export function getPinnedMldsaKey(circleId: string, userId: string): string | null {
  const keys = pinKeysFor(circleId, userId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const pin = pinnedKeys.get(keys.circle);
  if (!pin || pin.conflict) return null;
  if (pin.mldsaPubkeyHex) return pin.mldsaPubkeyHex;
  const person = pinnedKeys.get(keys.identity);
  return person && !person.conflict && keysMatch(person, pin.sharingPubkeyHex, pin.signingPubkeyHex)
    ? person.mldsaPubkeyHex ?? null
    : null;
}

/**
 * The X-Wing key (hex) the member's account statement named when their ML-DSA key was pinned in
 * `circleId` (the circle pin's, else the person's identity pin's on the same classical keys), only
 * while that pin's signing key is `signingKeyHex`. A seal goes only to this key once it is pinned.
 */
export function getPinnedKemKeyFor(circleId: string, userId: string, signingKeyHex: string): string | null {
  const keys = pinKeysFor(circleId, userId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const pin = pinnedKeys.get(keys.circle);
  if (!pin || pin.conflict || pin.signingPubkeyHex.toLowerCase() !== signingKeyHex.toLowerCase()) return null;
  if (pin.kemPubkeyHex) return pin.kemPubkeyHex;
  const person = pinnedKeys.get(keys.identity);
  return person && !person.conflict && keysMatch(person, pin.sharingPubkeyHex, pin.signingPubkeyHex)
    ? person.kemPubkeyHex ?? null
    : null;
}

/**
 * The ML-DSA key pinned for `userId` in `circleId` (`getPinnedMldsaKey`), only while that pin's
 * signing key is `signingKeyHex`: the ML-DSA key belongs to the identity of the Ed25519 key a
 * signature verified under. A signature that verified under another key (an earlier identity's)
 * has no ML-DSA key known here, and its Ed25519 half decides.
 */
export function getPinnedMldsaKeyFor(circleId: string, userId: string, signingKeyHex: string): string | null {
  const keys = pinKeysFor(circleId, userId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const pin = pinnedKeys.get(keys.circle);
  if (!pin || pin.conflict || pin.signingPubkeyHex.toLowerCase() !== signingKeyHex.toLowerCase()) return null;
  return getPinnedMldsaKey(circleId, userId);
}

/**
 * Why a served post-quantum-only statement was not kept: the account is not pinned here with an
 * X-Wing and an ML-DSA key (pin those first), or the statement does not verify under the keys
 * that are.
 */
export type PqOnlyRefusal = 'not-pinned' | 'not-verified';

/** The four keys this browser pinned for a member in a circle, lower-case hex, or null without all four. */
function pinnedIdentity(circleId: string, userId: string): { sharing: string; signing: string; kem: string; mldsa: string } | null {
  const pin = pinnedKeys.get(pinKeysFor(circleId, userId).circle);
  if (!pin || pin.conflict) return null;
  const mldsa = getPinnedMldsaKey(circleId, userId);
  const kem = getPinnedKemKeyFor(circleId, userId, pin.signingPubkeyHex);
  if (!mldsa || !kem) return null;
  return {
    sharing: pin.sharingPubkeyHex.toLowerCase(), signing: pin.signingPubkeyHex.toLowerCase(),
    kem: kem.toLowerCase(), mldsa: mldsa.toLowerCase(),
  };
}

/**
 * A member's post-quantum-only statement for Track, verified and kept for good.
 *
 * Verified only with the keys this browser pinned for the member in this circle, all four of
 * them: the Ed25519 half under the pinned signing key, the ML-DSA half under the pinned ML-DSA
 * key, over the bytes that name the pinned sharing and X-Wing keys. A statement that would verify
 * only under keys the server serves is nothing. What is kept is that identity (`lib/pqOnlyKept`),
 * apart from the pins, and nothing a server says later removes it.
 *
 * This only keeps it: the writers' rule (lib/pqWriters) acts on it.
 */
export async function keepMemberPqOnly(
  circleId: string, userId: string, served: { signatureHex: string; mldsaSignatureHex: string },
): Promise<KeepResult | PqOnlyRefusal> {
  if (!sodium) throw new Error('Crypto not initialized');
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const account = pinStorageUserId;
  const user = canonicalIdOrNull(userId);
  const before = pinnedIdentity(circleId, userId);
  if (!account || !user || !before) return 'not-pinned';
  // Loaded only here: the ML-DSA code stays out of the pages that never keep one.
  const { accountPqOnlyVerify } = await import('./pqSign');
  const na = sodium;
  let verified = false;
  try {
    verified = accountPqOnlyVerify(
      na, 'track', user, na.from_hex(before.sharing), na.from_hex(before.kem), na.from_hex(before.mldsa),
      na.from_hex(before.signing), { ed25519: na.from_hex(served.signatureHex), mldsa: na.from_hex(served.mldsaSignatureHex) },
    );
  } catch {
    verified = false;
  }
  if (!verified) return 'not-verified';
  // The pin as it is now, after the await: the statement was verified for the keys read before it.
  const after = pinnedIdentity(circleId, userId);
  if (!after || after.sharing !== before.sharing || after.signing !== before.signing
    || after.kem !== before.kem || after.mldsa !== before.mldsa) return 'not-pinned';
  return keepPqOnly(
    account, user, before.signing, { sharingPubkeyHex: before.sharing, kemPubkeyHex: before.kem, mldsaPubkeyHex: before.mldsa },
    Math.floor(Date.now() / 1000),
  );
}

/**
 * What this browser has kept about the member as they are pinned in this circle. `kept` only for
 * the identity pinned now: after an approved key change the entry names the keys before it, and
 * the new identity has made no statement. An entry for the pinned signing key that names another
 * sharing key cannot be told either way, so it is `unreadable`, never `none`.
 */
export function memberPqOnly(circleId: string, userId: string): Kept {
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const account = pinStorageUserId;
  const user = canonicalIdOrNull(userId);
  const pin = pinnedKeys.get(pinKeysFor(circleId, userId).circle);
  if (!account || !user || !pin || pin.conflict) return { state: 'none' };
  const kept = keptPqOnly(account, user, pin.signingPubkeyHex.toLowerCase());
  if (kept.state === 'kept' && kept.identity.sharingPubkeyHex !== pin.sharingPubkeyHex.toLowerCase()) return { state: 'unreadable' };
  return kept;
}

/** This account's own four public keys, lower-case hex: null without the real signing key, the sharing key or the root. */
function ownIdentity(): { sharing: string; signing: string; kem: string; mldsa: string } | null {
  if (!sodium || !pqRoot || !userPublicKey || !signingKey || signingKeySource !== 'real' || !pqSignModule) return null;
  let kemSeed: Uint8Array | null = null;
  let mldsaSeed: Uint8Array | null = null;
  try {
    kemSeed = deriveXWingSeed(pqRoot);
    mldsaSeed = pqSignModule.deriveMlDsaSeed(pqRoot);
    return {
      sharing: bytesToHex(userPublicKey), signing: bytesToHex(signingKey.publicKey),
      kem: sodium.to_hex(xwingPublicKey(sodium, kemSeed)), mldsa: sodium.to_hex(pqSignModule.mlDsaPublicKey(mldsaSeed)),
    };
  } catch {
    return null;
  } finally {
    if (kemSeed) secureErase(kemSeed);
    if (mldsaSeed) secureErase(mldsaSeed);
  }
}

/**
 * This account's own post-quantum-only statement for Track, as `/auth/me` serves it (base64),
 * verified under the keys this browser holds itself (its signing and sharing keys, and the X-Wing
 * and ML-DSA keys its root gives) and kept like a member's. `not-pinned` until those keys are all
 * here. Once kept, `ownHeldToPairs` holds this account to it.
 */
export async function keepOwnPqOnly(
  userId: string, served: { signatureB64: string; mldsaSignatureB64: string },
): Promise<KeepResult | PqOnlyRefusal> {
  if (!sodium) throw new Error('Crypto not initialized');
  const me = canonicalIdOrNull(userId);
  if (!me) return 'not-pinned';
  await ensureMlDsa();
  const own = ownIdentity();
  if (!own) return 'not-pinned';
  const na = sodium;
  let verified = false;
  try {
    const b64 = na.base64_variants.ORIGINAL;
    verified = pqSignModule!.accountPqOnlyVerify(
      na, 'track', me, na.from_hex(own.sharing), na.from_hex(own.kem), na.from_hex(own.mldsa), na.from_hex(own.signing),
      { ed25519: na.from_base64(served.signatureB64, b64), mldsa: na.from_base64(served.mldsaSignatureB64, b64) },
    );
  } catch {
    verified = false;
  }
  if (!verified) return 'not-verified';
  return keepPqOnly(me, me, own.signing, { sharingPubkeyHex: own.sharing, kemPubkeyHex: own.kem, mldsaPubkeyHex: own.mldsa }, Math.floor(Date.now() / 1000));
}

/**
 * The ML-DSA half this account adds to a membership statement it signed with the Ed25519 half
 * alone (hex), or null. Only for a statement whose signature verifies under the signing key
 * this browser holds, the real one: what another identity of this account signed before a
 * password reset, and what anyone else signed, gains nothing here. Null too without the root
 * or the ML-DSA code. The caller checks that the statement names this account as its signer;
 * it runs only before the account's statement exists and never after.
 */
export function ownStatementHalf(statementHex: string, signatureHex: string): string | null {
  if (!sodium) throw new Error('Crypto not initialized');
  if (!signingKey || signingKeySource !== 'real' || !pqRoot) return null;
  try {
    const bytes = hexToBytes(statementHex);
    if (!verifyMembershipStatementSignature(bytes, signatureHex, bytesToHex(signingKey.publicKey))) return null;
    return signMembershipStatementMldsa(bytes) ?? null;
  } catch {
    return null;
  }
}

/**
 * This account's post-quantum-only statement for Track, signed with both of its keys, for the
 * device that publishes it (base64, as auth's route takes it). It names the account, its
 * sharing key and the X-Wing and ML-DSA keys its root gives. Null without the root, the real
 * signing key or the sharing key: a tab with only a stand-in signing key publishes nothing.
 * What it signs is checked here under the same keys before it is handed out, so nothing that
 * would not verify ever goes to the server.
 */
export async function signOwnPqOnlyStatement(userId: string): Promise<{ signatureB64: string; mldsaSignatureB64: string } | null> {
  if (!sodium) throw new Error('Crypto not initialized');
  const me = canonicalIdOrNull(userId);
  if (!me) return null;
  await ensureMlDsa();
  const own = ownIdentity();
  if (!own || !pqRoot || !signingKey || signingKeySource !== 'real' || !pqSignModule) return null;
  const na = sodium;
  const seed = pqSignModule.deriveMlDsaSeed(pqRoot);
  try {
    const [sharing, kem, mldsa] = [na.from_hex(own.sharing), na.from_hex(own.kem), na.from_hex(own.mldsa)];
    const pair = pqSignModule.hybridSign(na, signingKey.secretKey, seed, pqSignModule.accountPqOnlyStatement('track', me, sharing, kem, mldsa));
    if (!pqSignModule.accountPqOnlyVerify(na, 'track', me, sharing, kem, mldsa, na.from_hex(own.signing), pair)) return null;
    const b64 = na.base64_variants.ORIGINAL;
    return { signatureB64: na.to_base64(pair.ed25519, b64), mldsaSignatureB64: na.to_base64(pair.mldsa, b64) };
  } catch {
    return null;
  } finally {
    secureErase(seed);
  }
}

/**
 * What this browser has kept about its own account, for the signing key it holds. `unreadable`
 * while the real signing key is not loaded: "cannot say" is not "has made none".
 */
export function ownPqOnly(userId: string): Kept {
  const me = canonicalIdOrNull(userId);
  if (!me || !signingKey || signingKeySource !== 'real') return { state: 'unreadable' };
  return keptPqOnly(me, me, bytesToHex(signingKey.publicKey));
}

/**
 * Whether the member, as pinned in the circle now, is held to seals by what this browser has
 * kept. A kept statement holds; so does an entry that does not read, because "kept, but I
 * cannot say what" must never write a classical copy. Nothing kept, or nobody pinned, does
 * not.
 */
export function memberHeldToSeals(circleId: string, userId: string): boolean {
  return memberPqOnly(circleId, userId).state !== 'none';
}

/**
 * Whether this account is held to pairs by its own statement, kept in this browser. Asked with
 * the real signing key loaded: without it nothing was verified this session and no signed copy
 * can be written anyway, so the answer is no. An entry that does not read holds, as for a
 * member.
 */
export function ownHeldToPairs(userId: string): boolean {
  const me = canonicalIdOrNull(userId);
  if (!me || !signingKey || signingKeySource !== 'real') return false;
  return keptPqOnly(me, me, bytesToHex(signingKey.publicKey)).state !== 'none';
}

/**
 * `ownHeldToPairs` for the account whose pins are loaded here, the signed-in one: asked where a
 * signature is made and no account id is at hand. False before any account's pins are loaded.
 */
export function thisAccountHeldToPairs(): boolean {
  return !!pinStorageUserId && ownHeldToPairs(pinStorageUserId);
}

/** What a signature of an account held to pairs is refused with when its ML-DSA half could not be made. */
export const PAIR_NOT_MADE = 'This account signs only with both halves, and the second could not be made';

/**
 * Overwrite a TOFU pin after the user has confirmed via the safety-number SAS
 * UI. Stamps `userApprovedChangeAt = now()` so audit logs can distinguish a
 * fresh pin from a rotation. Updates the identity pin too, and may be called
 * for a circle the user is not pinned in yet. The ML-DSA key pinned for the
 * member goes with the old keys: the new identity's is pinned from its own
 * statement (`pinMemberMldsaKey`).
 */
export function approveMemberKeyChange(
  circleId: string,
  userId: string,
  newSharingPubkeyHex: string,
  newSigningPubkeyHex: string,
): void {
  if (!sodium) throw new Error('Crypto not initialized');
  assertPubkeyHex(newSharingPubkeyHex, 'sharing');
  assertPubkeyHex(newSigningPubkeyHex, 'signing');
  const keys = pinKeysFor(circleId, userId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();

  const now = nowUnixSecs();
  for (const key of [keys.circle, keys.identity]) {
    const existing = pinnedKeys.get(key);
    pinnedKeys.set(key, {
      sharingPubkeyHex: newSharingPubkeyHex.toLowerCase(),
      signingPubkeyHex: newSigningPubkeyHex.toLowerCase(),
      firstPinnedAt: existing?.firstPinnedAt ?? now,
      lastVerifiedAt: now,
      userApprovedChangeAt: now,
    });
  }
  persistPinnedKeys();
}

/**
 * The circle pin for a member, or `null`. This is what wrap verification
 * trusts (`storeCircleKey`): a signer is vouched for per circle, never by an
 * identity pin alone.
 */
export function getPinnedKeys(circleId: string, userId: string): PinRecord | null {
  const keys = pinKeysFor(circleId, userId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  return vouching(pinnedKeys.get(keys.circle));
}

/**
 * A pin as a caller compares it: a conflicted one (`PinRecord.conflict`)
 * vouches for no keys, so its keys read as none and every compare fails
 * closed: a question, a refused wrap, never a match.
 */
function vouching(rec: PinRecord | undefined): PinRecord | null {
  if (!rec) return null;
  return rec.conflict ? { ...rec, sharingPubkeyHex: '', signingPubkeyHex: '' } : rec;
}

/**
 * The user's identity pin alone, or `null`: a key lookup, never trust by
 * itself. It counts as an anchor only when backed by a confirmation in another
 * circle.
 */
export function getIdentityPin(userId: string): PinRecord | null {
  const key = `${IDENTITY_PIN_PREFIX}${canonicalId(userId)}`;
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  return vouching(pinnedKeys.get(key));
}

/**
 * Whether this browser holds, or remembers holding, any version of a circle's
 * key. False means the next key for it is its first.
 */
export function holdsOrRemembersCircleKey(circleId: string): boolean {
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  return circleHoldsAnyVersion(circleId);
}

/**
 * The circle pin, falling back to the user's identity pin: what the send side
 * compares a looked-up key against (invites, rotation), so a known user's
 * substituted key is caught even in a circle they were never pinned in.
 */
export function getPinnedKeysOrIdentity(circleId: string, userId: string): PinRecord | null {
  const keys = pinKeysFor(circleId, userId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  return vouching(pinnedKeys.get(keys.circle) ?? pinnedKeys.get(keys.identity));
}

// True if we have pinned any member of this circle, i.e. the circle is
// "established" (its roster was synced at least once). Used to fail closed on a
// wrap from an unpinned signer while still allowing genuine first contact.
function circleHasAnyPin(circleId: string): boolean {
  const prefix = `${circleKeyOf(circleId)}:`;
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  for (const k of pinnedKeys.keys()) {
    if (k.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Retire the circle pins of everyone no longer in the circle's roster. A
 * removed member's pin otherwise stays trusted, so their own genuinely
 * signed "rotation" wrap would still be accepted and could replace the key
 * the remaining members moved to. Identity pins are kept, so a returning
 * user is Matched or Changed, never first contact.
 *
 * Call only with a complete, successfully fetched roster. Returns how many
 * circle pins were retired; an empty roster retires nothing. A listed id that
 * isn't a UUID keeps no pin (none is ever kept under it).
 */
export function retainMemberPins(circleId: string, memberUserIds: string[]): number {
  if (memberUserIds.length === 0) return 0;
  const prefix = `${circleKeyOf(circleId)}:`;
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const keep = new Set(memberUserIds.map(canonicalIdOrNull).filter((id): id is string => id !== null));
  let retired = 0;
  for (const k of Array.from(pinnedKeys.keys())) {
    if (!k.startsWith(prefix)) continue;
    if (keep.has(k.slice(prefix.length))) continue;
    pinnedKeys.delete(k);
    retired++;
  }
  if (retired > 0) persistPinnedKeys();
  return retired;
}

/**
 * Forget everything this browser trusted about one circle (its circle pins
 * and its key memory) after the user left it.
 *
 * Kept, a stale pin refuses the next invite into the same circle, and
 * stale key memory refuses its key as an unsigned new version of a circle
 * already held. Leaving and re-joining is first contact again. Identity
 * pins are kept.
 */
export function forgetCircle(circleId: string): void {
  // Leaving a nil "circle" never forgets the personal key's memory: without
  // it, the next load would take a served self key as first contact again.
  if (namesPersonalSlot(circleId)) return;
  forgetKeptFor(circleId);
}

/** Tests only: forget the personal key's pins and memory here, as forgetCircle did before it refused the slot. */
export function __forgetPersonalSlotForTests(): void {
  forgetKeptFor(SELF_CIRCLE_ID);
}

function forgetKeptFor(circleId: string): void {
  const id = circleKeyOf(circleId);
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const prefix = `${id}:`;
  let changed = false;
  for (const k of Array.from(pinnedKeys.keys())) {
    if (k.startsWith(prefix)) {
      pinnedKeys.delete(k);
      changed = true;
    }
  }
  if (changed) persistPinnedKeys();
  if (keyMemory.delete(id)) persistKeyMemory();
  if (gated(circleId)) recordGate!.forget(circleId);
}

// =============================================================================
// Circle key memory (see CircleKeyMemory)
// =============================================================================

/**
 * The key memory of a circle, by its canonical id (`circleKeyOf`): another
 * spelling of the circle reads the same memory, never an empty one. An id that
 * isn't a UUID (or a local `temp_…` one) throws: nothing is remembered or
 * taken for it.
 */
function memoryOf(circleId: string): CircleKeyMemory | undefined {
  return keyMemory.get(circleKeyOf(circleId));
}

function keepMemory(circleId: string, mem: CircleKeyMemory): void {
  keyMemory.set(circleKeyOf(circleId), mem);
}

/**
 * One-way commitment to key bytes: 16 bytes of a domain-separated BLAKE3
 * derivation, hex. Enough to tell "the same key again" from "a different key",
 * and useless for recovering the key.
 */
function keyCommitment(key: Uint8Array): string {
  return bytesToHex(blake3DeriveKey('pingolin.track-web.circle_key_commitment.v1', key).slice(0, 16));
}

/** The commitment for (circle, version): remembered, else from a key held now. */
function heldCommitment(circleId: string, version: number): string | null {
  const remembered = memoryOf(circleId)?.commits[String(version)];
  if (remembered) return remembered;
  const held = circleKeyVersions.get(circleId)?.get(version);
  return held ? keyCommitment(held) : null;
}

/**
 * What this browser remembers about the personal (self) key across page loads,
 * per user.
 *
 *  - `onTrust`: the commitment of a self key taken on first contact without
 *    our own valid signature. It is never signed or published from here:
 *    signing it would turn "whatever the server sent" into "signed by us", and
 *    publishing it would spread that. Cleared when a copy opening to the same
 *    key arrives with our own valid signature.
 *  - `retired` / `retiredPseudonyms`: the self keys this browser moved off (by
 *    commitment, and by the pseudonym they wrote under). Never adopted again,
 *    and a record naming one is not chased, so two genuine keys cannot make
 *    devices flip back and forth.
 *  - `adoptedAt`: the last adoption (ms). At most one a day.
 */
interface PersonalCopyState {
  onTrust?: string;
  /**
   * More self keys on trust, by commitment: two spellings of this account
   * each kept one, and both stay on trust (the adoption in
   * loadPinnedKeysFromStorage).
   */
  onTrustAlso?: string[];
  retired: string[];
  retiredPseudonyms: string[];
  adoptedAt?: number;
}

/** Whether the self key with this commitment is on trust here. */
const onTrustHas = (state: PersonalCopyState, commit: string): boolean =>
  state.onTrust === commit || (state.onTrustAlso ?? []).includes(commit);

/** The self key with this commitment is no longer on trust (our own signature on it, or moved off). */
function dropOnTrust(state: PersonalCopyState, commit: string): void {
  if (state.onTrust === commit) state.onTrust = undefined;
  if (state.onTrustAlso) {
    state.onTrustAlso = state.onTrustAlso.filter((c) => c !== commit);
    if (state.onTrustAlso.length === 0) delete state.onTrustAlso;
  }
}
const PERSONAL_COPY_STATE_KEY = 'pingolin.personal_copy_state';
const ADOPT_AT_MOST_EVERY_MS = 24 * 60 * 60 * 1000;

const PERSONAL_COPY_SPELLINGS: SpellingStore<Record<string, unknown>> = {
  prefix: PERSONAL_COPY_STATE_KEY,
  parse: parseObject,
  text: (value) => JSON.stringify(value),
  fold: foldPersonalCopyStates,
  settled: () => true,
};

function loadPersonalCopyState(): PersonalCopyState {
  if (!pinStorageUserId) return { retired: [], retiredPseudonyms: [] };
  try {
    const raw = localStorage.getItem(`${PERSONAL_COPY_STATE_KEY}.${pinStorageUserId}`);
    const parsed = raw ? (JSON.parse(raw) as Partial<PersonalCopyState>) : {};
    const also = Array.isArray(parsed.onTrustAlso) ? parsed.onTrustAlso.filter((c): c is string => typeof c === 'string') : [];
    return {
      onTrust: parsed.onTrust,
      ...(also.length ? { onTrustAlso: also } : {}),
      retired: Array.isArray(parsed.retired) ? parsed.retired : [],
      retiredPseudonyms: Array.isArray(parsed.retiredPseudonyms) ? parsed.retiredPseudonyms : [],
      adoptedAt: parsed.adoptedAt,
    };
  } catch {
    return { retired: [], retiredPseudonyms: [] };
  }
}

/**
 * The self keys this browser moved off in this tab, kept read-only below
 * version 1 (0, -1, …) so check-ins, personal places and personal history
 * sealed under them still open: adoption adds a key, it never deletes one.
 * They live in memory only; after a reload the ones the server keeps as
 * retired copies (a key replaced by one sealed alone, a reset's new key) come
 * back through `keepRetiredPersonalCopies`. Never sealed under: the active key
 * is always the highest version.
 */
const MAX_RETIRED_SELF_KEYS = 5;
function retireSelfKey(key: Uint8Array): void {
  let versions = circleKeyVersions.get(SELF_CIRCLE_ID);
  if (!versions) {
    versions = new Map();
    circleKeyVersions.set(SELF_CIRCLE_ID, versions);
  }
  const slot = Math.min(1, ...versions.keys()) - 1;
  versions.set(slot, key);
  const below = Array.from(versions.keys()).filter((v) => v < 1).sort((a, b) => b - a);
  for (const v of below.slice(MAX_RETIRED_SELF_KEYS)) {
    const old = versions.get(v);
    if (old) secureErase(old);
    versions.delete(v);
  }
}

/** Is this exact personal key held here, in use or retired? */
function selfKeyHeldAnywhere(key: Uint8Array): boolean {
  if (!sodium) return false;
  for (const k of circleKeyVersions.get(SELF_CIRCLE_ID)?.values() ?? []) {
    if (k.length === key.length && sodium.memcmp(k, key)) return true;
  }
  return false;
}

function savePersonalCopyState(state: PersonalCopyState): void {
  if (!pinStorageUserId) return;
  try {
    localStorage.setItem(`${PERSONAL_COPY_STATE_KEY}.${pinStorageUserId}`, JSON.stringify(state));
  } catch {
    // Private mode or full: the rules still hold for this page load's decisions.
  }
}

/** Was the self key held here taken on trust (and so must not be signed or re-published)? */
export function selfKeyTakenOnTrust(): boolean {
  const held = circleKeys.get(SELF_CIRCLE_ID);
  if (!held) return false;
  return onTrustHas(loadPersonalCopyState(), keyCommitment(held));
}

/** Does this browser hold, or remember holding, any version of this circle's key? */
function circleHoldsAnyVersion(circleId: string): boolean {
  const mem = memoryOf(circleId);
  if (mem && (mem.floor > 0 || Object.keys(mem.commits).length > 0)) return true;
  return (circleKeyVersions.get(circleId)?.size ?? 0) > 0;
}

/**
 * Does `key` open the circle's sealed name? Tries every AAD a name may carry
 * (field-only from creation, id-bound from a rename) and the v1 empty AAD,
 * exactly as `decryptDataV2` reads it, but with this one key only.
 */
function keyOpensCircleName(key: Uint8Array, circleId: string, sealed: EncryptedData): boolean {
  if (!sodium) return false;
  let nonce: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    nonce = decodeEncrypted(sealed.nonce);
    ciphertext = decodeEncrypted(sealed.ciphertext);
  } catch {
    return false;
  }
  for (const aad of [...circleFieldReadAadsV2(circleId, 'name'), null]) {
    try {
      if (sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, key)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function rememberKeyVersion(circleId: string, version: number, key: Uint8Array, persist: boolean): void {
  const mem = memoryOf(circleId) ?? { floor: 0, commits: {} };
  mem.commits[String(version)] = keyCommitment(key);
  if (version > mem.floor) mem.floor = version;
  const versions = Object.keys(mem.commits).map(Number).sort((a, b) => b - a);
  for (const v of versions.slice(KEY_MEMORY_MAX_VERSIONS)) delete mem.commits[String(v)];
  keepMemory(circleId, mem);
  if (persist) persistKeyMemory();
}

/** Set or clear the taken-on-trust mark of one version (see `CircleKeyMemory.trust`). */
function setTakenOnTrust(circleId: string, version: number, onTrust: boolean, persist: boolean): void {
  const mem = memoryOf(circleId) ?? { floor: 0, commits: {} };
  const marked = new Set(mem.trust ?? []);
  if (marked.has(version) === onTrust) return;
  if (onTrust) marked.add(version);
  else marked.delete(version);
  mem.trust = Array.from(marked).sort((a, b) => b - a).slice(0, KEY_MEMORY_MAX_VERSIONS);
  if (mem.trust.length === 0) delete mem.trust;
  keepMemory(circleId, mem);
  if (persist) persistKeyMemory();
}

/** Was this version of the circle's key taken on trust (never signed or handed on from here)? */
export function circleKeyTakenOnTrust(circleId: string, version: number): boolean {
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  return (memoryOf(circleId)?.trust ?? []).includes(version);
}

/**
 * The key new data would be sealed under was taken on trust. A browser that
 * may re-key the circle does so at once (as for `activeKeyCameViaPreviousIdentity`);
 * until then nothing hands it on.
 */
export function activeKeyTakenOnTrust(circleId: string): boolean {
  const active = getActiveKeyVersion(circleId);
  return active !== null && circleKeyTakenOnTrust(circleId, active);
}

function markCameViaPreviousIdentity(circleId: string, version: number, persist: boolean): void {
  const mem = memoryOf(circleId) ?? { floor: 0, commits: {} };
  const prev = new Set(mem.prev ?? []);
  prev.add(version);
  mem.prev = Array.from(prev).sort((a, b) => b - a).slice(0, KEY_MEMORY_MAX_VERSIONS);
  keepMemory(circleId, mem);
  if (persist) persistKeyMemory();
}

/**
 * The key new data would be sealed under came to this browser only through an
 * identity from before a password reset, and whoever held that identity knows
 * it. A browser that may re-key the circle does so before sealing anything
 * new; a newer version ends it.
 */
export function activeKeyCameViaPreviousIdentity(circleId: string): boolean {
  const active = getActiveKeyVersion(circleId);
  if (active === null) return false;
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  return (memoryOf(circleId)?.prev ?? []).includes(active);
}

/**
 * Point `circleKeys` (the active key, what writers seal under) and
 * `circleKeyChains` (every held version, newest first, what readers try) at the
 * versioned store. The active key is the highest version held, unless it is
 * below the remembered floor. Then there is no active key: it is a key this
 * browser has already moved past (a replayed old wrap), and sealing anything
 * new under it would hand it to whoever the rotation cut off.
 */
function rebuildKeyViews(circleId: string): void {
  const versions = circleKeyVersions.get(circleId);
  if (!versions || versions.size === 0) {
    circleKeys.delete(circleId);
    activeVersions.delete(circleId);
    circleKeyChains.delete(circleId);
    if (circleId === SELF_CIRCLE_ID) setSelfKeyLoaded(false);
    return;
  }
  const sorted = Array.from(versions.entries()).sort((a, b) => b[0] - a[0]);
  const setActive = (version: number | null) => {
    const key = version === null ? undefined : versions.get(version);
    if (version !== null && key) {
      circleKeys.set(circleId, key);
      activeVersions.set(circleId, version);
    } else {
      circleKeys.delete(circleId);
      activeVersions.delete(circleId);
    }
  };
  const gate = gated(circleId) ? recordGate!.sealing(circleId) : { kind: 'legacy' as const };
  if (gate.kind === 'unknown') {
    // Nothing kept for this circle, and this load's records import hasn't run
    // yet: it may have records the server hasn't shown. Nothing is sealed
    // until the import says; history still reads.
    setActive(null);
  } else if (gate.kind === 'recorded') {
    // A circle with records: only the version this browser accepted.
    setActive(gate.version);
  } else {
    const floor = memoryOf(circleId)?.floor ?? 0;
    const moved = circleServerVersions.get(circleId) ?? 0;
    const [topVersion] = sorted[0];
    // Below version 1 are retired personal keys: read with, never sealed under.
    if (topVersion >= 1 && topVersion >= floor && topVersion >= moved) {
      setActive(topVersion);
    } else {
      setActive(null);
      if (topVersion >= 1) console.warn(
        `[crypto] circle ${circleId}: the newest key held (v${topVersion}) is older than ` +
        (topVersion < floor
          ? `one this browser already accepted (v${floor})`
          : `the circle's current key (v${moved}) — a newer key has not reached us`) +
        ' — not sealing anything under it',
      );
    }
  }
  circleKeyChains.set(circleId, sorted.map(([, k]) => k));
  if (circleId === SELF_CIRCLE_ID) setSelfKeyLoaded(circleKeys.has(circleId));
}

/** Put one version into the versioned store (and memory), then refresh the views. */
function installKeyVersion(
  circleId: string,
  version: number,
  key: Uint8Array,
  opts: { persist?: boolean } = {},
): void {
  let versions = circleKeyVersions.get(circleId);
  if (!versions) {
    versions = new Map();
    circleKeyVersions.set(circleId, versions);
  }
  const previous = versions.get(version);
  if (previous && previous !== key) secureErase(previous);
  versions.set(version, key);
  if (opts.persist !== false) rememberKeyVersion(circleId, version, key, true);
  rebuildKeyViews(circleId);
}

/**
 * Record the version the server says a circle has moved to (GET /circles
 * `key_version`). Call it with every circle list, after importing keys: when
 * this browser holds only older versions, the circle has no active key until
 * the newer one arrives: history still reads, and nothing new is sealed.
 */
export function noteCircleKeyVersion(circleId: string, version: number): void {
  // The personal key is no circle's: a listed nil "circle" at v2 would leave
  // it below the version "moved to" and switch it off.
  if (namesPersonalSlot(circleId)) return;
  if (!Number.isInteger(version) || version < 1 || version > MAX_KEY_VERSION) return;
  if (circleServerVersions.get(circleId) === version) return;
  circleServerVersions.set(circleId, version);
  if (circleKeyVersions.has(circleId)) rebuildKeyViews(circleId);
}

/** The version of the active key for a circle (what new data is sealed under), or null when there is none. */
export function getActiveKeyVersion(circleId: string): number | null {
  if (!circleKeys.has(circleId)) return null;
  return activeVersions.get(circleId) ?? null;
}

/** The newest version held for a circle, sealable or not: for "is my copy current?" checks, never for sealing. */
export function newestHeldKeyVersion(circleId: string): number | null {
  const held = Array.from(circleKeyVersions.get(circleId)?.keys() ?? []).filter((v) => v >= 1);
  return held.length ? Math.max(...held) : null;
}

// -----------------------------------------------------------------------------
// The records engine's view of the keys (lib/refreshImport's KeyStore; the
// SDK's held_keys / drop_held_key / add_verified_key)
// -----------------------------------------------------------------------------

/**
 * Every key held for a real circle at a version >= 1. The records engine never
 * sees the personal key: served "records" for a nil circle would otherwise
 * judge it, drop it, or add a version to it.
 */
export function heldCircleKeyVersions(circleId: string): Array<[number, Uint8Array]> {
  if (namesPersonalSlot(circleId)) return [];
  return Array.from(circleKeyVersions.get(circleId)?.entries() ?? []).filter(([v]) => v >= 1);
}

/**
 * Drop the copy held for (circle, version): one that fails its record's tag is
 * never used again, to seal or to read. What this browser remembers of it goes
 * too, so the right copy can be taken later.
 */
export function dropHeldCircleKey(circleId: string, version: number): boolean {
  if (namesPersonalSlot(circleId)) return false;
  const versions = circleKeyVersions.get(circleId);
  const key = versions?.get(version);
  if (!versions || !key) return false;
  versions.delete(version);
  secureErase(key);
  const mem = memoryOf(circleId);
  if (mem && String(version) in mem.commits) {
    delete mem.commits[String(version)];
    persistKeyMemory();
  }
  if (versions.size === 0) circleKeyVersions.delete(circleId);
  rebuildKeyViews(circleId);
  return true;
}

/** Keep a key the records' walk verified, for a version not held yet; a held version is never replaced. */
export function addVerifiedCircleKey(circleId: string, version: number, key: Uint8Array): boolean {
  if (namesPersonalSlot(circleId)) return false;
  if (!Number.isInteger(version) || version < 1 || version > MAX_KEY_VERSION || key.length !== 32) return false;
  const held = circleKeyVersions.get(circleId)?.get(version);
  if (held) {
    if (keyCommitment(held) !== keyCommitment(key)) {
      console.warn(`[crypto] a verified key for circle ${circleId} v${version} differs from the one held; keeping the held one`);
    }
    return false;
  }
  // A key the records vouch for (its record's tag, or the anchor check) is the
  // version's key: a different one remembered from an earlier load is not held
  // now and fails that record, as a held one would be dropped.
  const remembered = memoryOf(circleId)?.commits[String(version)];
  if (remembered && remembered !== keyCommitment(key)) {
    console.warn(`[crypto] circle ${circleId} v${version}: the records vouch for another key than the one remembered; taking theirs`);
  }
  installKeyVersion(circleId, version, new Uint8Array(key));
  return true;
}

/** The highest key version this browser has ever accepted for a circle (0 = none). */
export function getKeyVersionFloor(circleId: string): number {
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  return memoryOf(circleId)?.floor ?? 0;
}

/** True when some version of the circle's key is held, even one too old to write with. */
export function hasAnyCircleKeyVersion(circleId: string): boolean {
  return (circleKeyVersions.get(circleId)?.size ?? 0) > 0;
}

/**
 * Did this browser hold exactly this key version before the current page load?
 * True only when the commitment remembered from storage at load time matches
 * the key held now. The line a signature must not cross: vouching for a key
 * first accepted in this load would turn "whatever the server sent" into
 * "signed by us".
 */
export function heldBeforeThisLoad(circleId: string, version: number): boolean {
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const before = keyMemoryBaseline.get(circleKeyOf(circleId))?.[String(version)];
  const held = circleKeyVersions.get(circleId)?.get(version);
  return !!before && !!held && keyCommitment(held) === before;
}

// =============================================================================
// Safety numbers (Signal-style SAS for out-of-band verification)
// =============================================================================

/**
 * Compute the 60-decimal-digit safety number for an out-of-band verification
 * with a peer (12 groups of 5 digits, single ASCII space between groups).
 *
 * Symmetric: `peer.computeSafetyNumber(self) === self.computeSafetyNumber(peer)`
 * thanks to lex-min ordering of the two material blobs.
 *
 * Mirrors `mobile-sdk::compute_safety_number`.
 */
export function computeSafetyNumber(
  selfUserId: string,
  peerUserId: string,
  peerSharingPubkeyHex: string,
  peerSigningPubkeyHex: string,
): string {
  if (!sodium) throw new Error('Crypto not initialized');
  if (!userPublicKey) throw new Error('No sharing public key loaded');
  if (!signingKey) throw new Error('No signing keypair loaded');

  const selfUuid = uuidToBytes(selfUserId);
  const peerUuid = uuidToBytes(peerUserId);
  const peerSharingBytes = hexToBytes(peerSharingPubkeyHex);
  if (peerSharingBytes.length !== 32) throw new Error('peer sharing pubkey must be 32 bytes');
  const peerSigningBytes = hexToBytes(peerSigningPubkeyHex);
  if (peerSigningBytes.length !== 32) throw new Error('peer signing pubkey must be 32 bytes');

  // Build 80-byte material blobs: user_id || sharing_pk || signing_pk
  const materialSelf = new Uint8Array(80);
  materialSelf.set(selfUuid, 0);
  materialSelf.set(userPublicKey, 16);
  materialSelf.set(signingKey.publicKey, 48);

  const materialPeer = new Uint8Array(80);
  materialPeer.set(peerUuid, 0);
  materialPeer.set(peerSharingBytes, 16);
  materialPeer.set(peerSigningBytes, 48);

  // Lex compare and concatenate smaller-first.
  const selfFirst = lexLessOrEqual(materialSelf, materialPeer);
  const combined = new Uint8Array(160);
  if (selfFirst) {
    combined.set(materialSelf, 0);
    combined.set(materialPeer, 80);
  } else {
    combined.set(materialPeer, 0);
    combined.set(materialSelf, 80);
  }

  // sas_key = blake3.derive_key("pingolin.sas.v1", "safety_number")
  // sas_bytes = blake3.keyed_hash(sas_key, combined)[..30]
  const sasKey = blake3DeriveKey('pingolin.sas.v1', new TextEncoder().encode('safety_number'));
  const fullHash = blake3KeyedHash(sasKey, combined);
  const sasBytes = fullHash.slice(0, 30);

  // 30 bytes -> 60-digit zero-padded decimal string.
  // BigInt.fromBytesBE: build hex then BigInt('0x'+hex).
  const hex = bytesToHex(sasBytes);
  const big = BigInt('0x' + hex);
  // Zero-pad to at least 60 digits, then take the most-significant 60. A 30-byte
  // value is up to 73 decimal digits, so without the slice `.match(/.{1,5}/g)`
  // below would give about 15 groups and never match the number the mobile SDK and
  // note-ui show. Mirrors mobile-sdk crypto.rs `format!("{:0>60}", ...)[..60]` and
  // note-ui, which use the first 60 chars: exactly 12 groups of 5.
  const sas60 = big.toString().padStart(60, '0').slice(0, 60);

  // Format as 12 groups of 5 separated by single ASCII space.
  const groups = sas60.match(/.{1,5}/g);
  if (!groups) throw new Error('safety number formatting failed');
  return groups.join(' ');
}

function lexLessOrEqual(a: Uint8Array, b: Uint8Array): boolean {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] < b[i]) return true;
    if (a[i] > b[i]) return false;
  }
  return a.length <= b.length;
}

/**
 * Why `storeCircleKey` refused a wrap, for callers that react differently.
 *
 * `roster`: the signer is not pinned for this circle but the circle is
 * established (it has pins), or the wrap is an unauthenticated new version of a
 * circle this browser already holds. Both are what a genuine rotation by a
 * member this browser has not pinned yet looks like: fetch and pin the roster,
 * then retry once. Every other refusal is final.
 */
export class CircleKeyRefusedError extends Error {
  constructor(message: string, readonly retryAfterRoster: boolean) {
    super(message);
    this.name = 'CircleKeyRefusedError';
  }
}

/**
 * The post-quantum roots of identities restored from before a password reset: they open the
 * X-Wing seals made for those identities, only after this tab's own root has failed, as the
 * restored sharing keys open classical wraps.
 */
let earlierRoots: Uint8Array[] = [];

/** How the account portal seals an earlier root for the apps: under a key from the current root. */
const PREVIOUS_IDENTITY_WRAP_CONTEXT = 'pingolin.account.previous_identity_wrap.v1';

/**
 * Take in the restored identities' roots, the blobs `/auth/previous-identities` serves as
 * `app_sealed_pq_root`. Each opens only under a key derived from this tab's root; one sealed
 * under a root since replaced opens nothing. Adds to the roots held (a sign-out clears them).
 * Returns how many are held.
 */
export function importEarlierRoots(sealed: Array<{ nonce: string; ciphertext: string }>): number {
  if (!sodium || !pqRoot || sealed.length === 0) return earlierRoots.length;
  const wrap = blake3DeriveKey(PREVIOUS_IDENTITY_WRAP_CONTEXT, pqRoot);
  try {
    for (const blob of sealed) {
      let root: Uint8Array;
      try {
        root = decryptWithKey(blob, wrap);
      } catch {
        continue;
      }
      const s = sodium;
      if (root.length === 32 && !s.memcmp(root, pqRoot) && !earlierRoots.some((held) => s.memcmp(held, root))) {
        earlierRoots.push(root);
      } else {
        secureErase(root);
      }
    }
  } finally {
    secureErase(wrap);
  }
  return earlierRoots.length;
}

/**
 * A seal made before a reset: the key it holds and the X-Wing key it was sealed to, opened with
 * an earlier root held here. Its signature is not checked here.
 */
function openXWingSealWithEarlierRoot(
  sealHex: string, recipientUserId: string, circleId: string, keyVersion: number,
): { key: Uint8Array; kem: Uint8Array; mldsa: Uint8Array | null } | null {
  if (!sodium || earlierRoots.length === 0) return null;
  const context = circleId === SELF_CIRCLE_ID ? PERSONAL_KEY_COPY_XWING_CONTEXT : CIRCLE_KEY_WRAP_XWING_CONTEXT;
  for (const root of earlierRoots) {
    let seed: Uint8Array | null = null;
    try {
      seed = deriveXWingSeed(root);
      const opened = openFromXWing(
        sodium, seed, sodium.from_hex(sealHex), context, circleKeyWrapAad(uuidToBytes(circleId), keyVersion, uuidToBytes(recipientUserId)),
      );
      if (opened && opened.length === 32) {
        // That identity's own ML-DSA key, for a copy it signed itself.
        let mldsa: Uint8Array | null = null;
        if (pqSignModule) {
          const mldsaSeed = pqSignModule.deriveMlDsaSeed(root);
          try {
            mldsa = pqSignModule.mlDsaPublicKey(mldsaSeed);
          } finally {
            secureErase(mldsaSeed);
          }
        }
        return { key: opened, kem: xwingPublicKey(sodium, seed), mldsa };
      }
      if (opened) secureErase(opened);
    } catch {
      // Not this root.
    } finally {
      if (seed) secureErase(seed);
    }
  }
  return null;
}

/**
 * Whether a seal's signature verifies under `signerHex` (either domain) over the digest that covers
 * `kem`, with its ML-DSA half under `mldsaKey` over the same digest (`sealMldsaHalfStands`). This
 * account's own copy (sender = recipient) only with that half under a known key.
 */
function xwingSealSignedFor(
  sealHex: string, signatureHex: string, mldsaHex: string | undefined, mldsaKey: Uint8Array | null, signerHex: string,
  senderUserId: string, recipientUserId: string, circleId: string, keyVersion: number, kem: Uint8Array,
): boolean {
  if (!sodium) return false;
  if (mldsaHex && !pqSignModule) return false;
  const own = sameId(senderUserId, recipientUserId);
  // A signer whose post-quantum-only statement is kept here signs seals only as pairs,
  // checked under the ML-DSA key kept with it.
  const heldTo = heldSigner(circleId, senderUserId, recipientUserId);
  const halfKey = heldTo.held ? heldTo.mldsaKey : mldsaKey;
  if (halfMissingWhereRequired(mldsaHex, circleId, keyVersion, own || heldTo.held)) return false;
  try {
    const seal = sodium.from_hex(sealHex);
    const signature = sodium.from_hex(signatureHex);
    const signer = sodium.from_hex(signerHex);
    if (signature.length !== 64 || signer.length !== 32) return false;
    const sender = uuidToBytes(senderUserId);
    const recipient = uuidToBytes(recipientUserId);
    const circle = uuidToBytes(circleId);
    const s = sodium;
    return [DOMAIN_ROTATION_MEMBER_WRAP_XWING, DOMAIN_CIRCLE_MEMBER_WRAP_XWING].some((domain) => {
      const digest = xwingWrapSignatureDigest(domain, sender, recipient, circle, null, keyVersion, seal, kem);
      return s.crypto_sign_verify_detached(signature, digest, signer) && sealMldsaHalfStands(digest, mldsaHex, halfKey, own || heldTo.held);
    });
  } catch {
    return false;
  }
}

/**
 * The key an X-Wing seal holds, opened with this tab's root without checking its signature: for a
 * first contact only (nobody in the circle pinned yet), taken on trust as a classical first
 * contact is. The personal copy is never a first contact from anyone else.
 */
function openXWingSealOnTrust(sealHex: string, recipientUserId: string, circleId: string, keyVersion: number): Uint8Array | null {
  if (!sodium || !pqRoot) return null;
  let seed: Uint8Array | null = null;
  try {
    seed = deriveXWingSeed(pqRoot);
    const context = circleId === SELF_CIRCLE_ID ? PERSONAL_KEY_COPY_XWING_CONTEXT : CIRCLE_KEY_WRAP_XWING_CONTEXT;
    const opened = openFromXWing(
      sodium, seed, sodium.from_hex(sealHex), context, circleKeyWrapAad(uuidToBytes(circleId), keyVersion, uuidToBytes(recipientUserId)),
    );
    if (opened && opened.length !== 32) {
      secureErase(opened);
      return null;
    }
    return opened;
  } catch {
    return null;
  } finally {
    if (seed) secureErase(seed);
  }
}

/**
 * A copy that is an X-Wing seal alone, under the signer the classical path would use for the same
 * copy: our own signing key for our own copy, a pinned sender's pinned key; a sender not pinned
 * only while nobody in the circle is (a first contact, taken on trust). With no classical wrap
 * beside it, a seal that does not verify or open is refused.
 */
function takeSealAlone(p: {
  circleId: string;
  keyVersion: number;
  senderUserId: string;
  recipientUserId: string;
  selfLabelled: boolean;
  pqWrapHex?: string;
  pqWrapSignatureHex?: string;
  pqWrapSignatureMldsaHex?: string;
}): { key: Uint8Array; authenticated: boolean; signerHex: string | null; viaEarlierRoot: boolean } {
  if (!p.pqWrapHex || !p.pqWrapSignatureHex) {
    throw new CircleKeyRefusedError(`storeCircleKey: circle ${p.circleId} v${p.keyVersion}: a copy is a classical wrap or an X-Wing seal`, false);
  }
  let signerHex: string | null = null;
  let authenticated = false;
  if (p.selfLabelled) {
    if (!signingKey || !hasAuthoritativeSigningKey()) {
      throw new CircleKeyRefusedError(`storeCircleKey: our own sealed copy of circle ${p.circleId} v${p.keyVersion} needs our signing key`, false);
    }
    signerHex = bytesToHex(signingKey.publicKey);
    authenticated = true;
  } else {
    const pinned = p.senderUserId ? (getPinnedKeys(p.circleId, p.senderUserId)?.signingPubkeyHex ?? '') : '';
    if (pinned.length > 0) {
      signerHex = pinned;
      authenticated = true;
    } else if (circleHasAnyPin(p.circleId)) {
      throw new CircleKeyRefusedError(
        `storeCircleKey: REJECTING a sealed copy from an unpinned signer for established circle ${p.circleId} v${p.keyVersion} — refresh members and retry`,
        true,
      );
    }
  }
  const key = signerHex
    ? openXWingWrap(
      p.pqWrapHex, p.pqWrapSignatureHex, p.pqWrapSignatureMldsaHex, signerHex, p.senderUserId, p.recipientUserId, p.circleId,
      p.keyVersion,
    )
    : openXWingSealOnTrust(p.pqWrapHex, p.recipientUserId, p.circleId, p.keyVersion);
  if (key) return { key, authenticated, signerHex, viaEarlierRoot: false };
  // One that opens with this tab's root but is not signed as it must be is refused.
  const opensHere = openXWingSealOnTrust(p.pqWrapHex, p.recipientUserId, p.circleId, p.keyVersion);
  if (opensHere) {
    secureErase(opensHere);
    throw new CircleKeyRefusedError(
      `storeCircleKey: REFUSING a sealed copy of circle ${p.circleId} v${p.keyVersion}: its signature does not verify`,
      false,
    );
  }
  // One sealed for another X-Wing key: before a reset, if a restored earlier root opens it, as a
  // classical wrap made for a restored identity; signed (our own copy) by a restored identity, or
  // (a member's) by their pinned key. Else it cannot be opened here: the state before a restore,
  // not a refusal, as for a classical wrap.
  const earlier = openXWingSealWithEarlierRoot(p.pqWrapHex, p.recipientUserId, p.circleId, p.keyVersion);
  if (!earlier) throw new Error('Failed to decrypt circle key');
  const signers = p.selfLabelled ? getPreviousSigningPublicKeysHex() : (authenticated && signerHex ? [signerHex] : []);
  // Its ML-DSA half under the restored identity's own key for our own copy, else the
  // sender's pinned one.
  const pinnedMldsa = p.selfLabelled || !signerHex ? null : getPinnedMldsaKeyFor(p.circleId, p.senderUserId, signerHex);
  const mldsaKey = p.selfLabelled ? earlier.mldsa : (pinnedMldsa && sodium ? sodium.from_hex(pinnedMldsa) : null);
  const signed = signers.some((s) =>
    xwingSealSignedFor(
      p.pqWrapHex!, p.pqWrapSignatureHex!, p.pqWrapSignatureMldsaHex, mldsaKey, s, p.senderUserId, p.recipientUserId,
      p.circleId, p.keyVersion, earlier.kem,
    ));
  if (!signed) {
    secureErase(earlier.key);
    throw new CircleKeyRefusedError(
      `storeCircleKey: REFUSING a sealed copy of circle ${p.circleId} v${p.keyVersion} that a restored root opens: not signed as it must be`,
      false,
    );
  }
  console.info(`[crypto] circle ${p.circleId} v${p.keyVersion} opened with a restored pre-reset root`);
  return { key: earlier.key, authenticated: true, signerHex: p.selfLabelled ? null : signerHex, viaEarlierRoot: true };
}

/**
 * Store a circle key (decrypt from encrypted form).
 * Called when joining a circle or loading circle memberships.
 *
 * Mirrors mobile-sdk `store_circle_key`:
 *
 * Authentication of the wrap:
 * - Self-labelled (sender == recipient == us; always so for the self key):
 *   a signature must verify under our signing key → authenticated. Unsigned,
 *   or signed while only the shortcut key is loaded → unauthenticated. The
 *   server decides the sender label, so "it says it is ours" is never enough:
 *   a server could then install a key of its choosing.
 * - Sender has a circle pin: must verify under the pinned key, else refused →
 *   authenticated.
 * - Sender unpinned, circle has pins: refused (`retryAfterRoster`).
 * - Sender unpinned, no pins: unauthenticated (first contact, TOFU).
 *
 * Version rules, after the unwrap. "Held" means held now or remembered from an
 * earlier page load (CircleKeyMemory):
 * - version held, identical bytes → ok (idempotent re-import);
 * - version held, different bytes → refused; only our own signed self key may
 *   replace the self key;
 * - version not held, circle holds another version → authenticated only;
 * - circle holds nothing at all → the first key: authenticated only (signed
 *   by a member this browser confirmed (pinned) or by us), unless
 *   `allowFirstContact` says nothing here can be confirmed yet; that key is
 *   taken on trust. An export file's keys never come here: they read
 *   that file only (`openExportFileKeys`). Given the
 *   circle's name as sealed under this very version (`sealedName`), the key
 *   must also open it: verify before adopt, so a wrong key delivered first is
 *   never held. The personal (self) key may be a first contact on trust.
 * A version below the highest ever accepted is kept as history and never
 * becomes the key new data is sealed under (`rebuildKeyViews`).
 *
 * `persist: false` applies every rule but records nothing for later loads.
 *
 * Returns `'retired'` for the personal key of an identity from before a
 * reset: kept to read with, not the key in use.
 */
export function storeCircleKey(
  circleId: string,
  /** The classical wrap; null with `ephemeralPublicKey` for a copy that is a seal alone. */
  encryptedKey: EncryptedData | null,
  ephemeralPublicKey: string | null,
  verify?: {
    /** Wrap signer's user id (uuid), from the response `sender_user_id`. */
    senderUserId?: string;
    /** The current user's id (recipient of the wrap), for the sig input. */
    recipientUserId?: string;
    /** Hex wrap signature, from the response `wrap_signature`. */
    wrapSignatureHex?: string;
    /** Version this wrap carries (the member's wrap version, not the circle's). */
    keyVersion?: number;
    /** False: apply the rules, remember nothing (default true). */
    persist?: boolean;
    /**
     * A first key for this circle may be taken unauthenticated: nothing here
     * can be confirmed yet.
     */
    allowFirstContact?: boolean;
    /** The circle's name as sealed under this version: a first key must open it. */
    sealedName?: EncryptedData;
    /**
     * Self key only: the pseudonym the account's personal data is written under
     * (`user_pseudonym` on the self-key reads). A served copy replaces the one held
     * here only when (a) the held one is not that key, (b) the served one is, and
     * (c) it is signed by our own signing key.
     */
    recordedPseudonym?: string;
    /**
     * The same key sealed to this account's X-Wing key and the signer's
     * signature over it, as GET /circles and GET /circles/keys serve them
     * (`pq_wrap`, `pq_wrap_signature`). Checked under the signer the
     * classical wrap verified under; it must hold the same key.
     */
    pqWrapHex?: string;
    pqWrapSignatureHex?: string;
    /**
     * The ML-DSA half of the seal's signature (`pq_wrap_signature_mldsa`). Checked under the
     * signer's ML-DSA key when one is known (ours for our own copy, else the pinned one); the
     * caller awaits `ensureMlDsa` first.
     */
    pqWrapSignatureMldsaHex?: string;
  },
): 'stored' | 'retired' {
  if (!sodium || !userPrivateKey) throw new Error('No private key available');

  const recipientUserId = verify?.recipientUserId ?? '';
  // Pins and key memory are namespaced by the signed-in user; make sure the
  // namespace is the recipient's before any rule reads them.
  if (recipientUserId && recipientUserId !== pinStorageUserId) loadPinnedKeysFromStorage(recipientUserId);
  else if (!pinsLoaded) loadPinnedKeysFromStorage();

  const keyVersion = verify?.keyVersion;
  if (typeof keyVersion !== 'number' || !Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > MAX_KEY_VERSION) {
    throw new CircleKeyRefusedError(
      `storeCircleKey: implausible key_version ${String(keyVersion)} for circle ${circleId} — refusing`,
      false,
    );
  }

  // The personal key comes under exactly SELF_CIRCLE_ID, as the server's
  // `Uuid::nil()` spells it. Any other spelling of the nil id is a server
  // naming the personal key's slot as a circle: its key memory is the
  // personal key's (canonical), and the self key's rules keyed on the raw id
  // would never apply to it.
  if (circleId !== SELF_CIRCLE_ID && namesPersonalSlot(circleId)) {
    throw new CircleKeyRefusedError(`storeCircleKey: ${circleId} names the personal key's slot, not a circle — refusing`, false);
  }
  const isSelfKey = circleId === SELF_CIRCLE_ID;
  const sigHex = verify?.wrapSignatureHex ?? '';
  // The personal key is the owner's wrap to themselves by definition, whatever
  // an (older) server sends as its sender.
  const senderUserId = isSelfKey && recipientUserId ? recipientUserId : (verify?.senderUserId ?? '');
  // Canonical: our own id in another spelling is still our own label, which
  // then proves nothing without our own signature.
  const selfLabelled = senderUserId.length > 0 && sameId(senderUserId, recipientUserId);
  // The sender is a member whose post-quantum-only statement this browser has kept, for the
  // identity pinned now. A copy from them counts only as a seal signed by both halves
  // (`viaPairedSeal`, set below).
  const senderHeld = !isSelfKey && !selfLabelled && heldSigner(circleId, senderUserId, recipientUserId).held;
  let viaPairedSeal = false;

  // What the rules below need from whichever form the copy came in.
  let authenticated = false;
  // The signer key the classical wrap (or a seal alone) verified under, if it did: an X-Wing
  // seal beside a classical wrap is checked under the same key.
  let signerHexUsed: string | null = null;
  // Our own copy made for an identity from before a password reset, signed
  // by that identity: the key it opened to. Stored new only.
  let openedByPreviousOwn: Uint8Array | null = null;
  let circleKey: Uint8Array | null = null;
  let viaPrevious = false;
  // A seal alone: no classical wrap.
  const sealAlone = !encryptedKey || !ephemeralPublicKey;
  if (sealAlone) {
    const taken = takeSealAlone({
      circleId, keyVersion, senderUserId, recipientUserId, selfLabelled,
      pqWrapHex: verify?.pqWrapHex, pqWrapSignatureHex: verify?.pqWrapSignatureHex,
      pqWrapSignatureMldsaHex: verify?.pqWrapSignatureMldsaHex,
    });
    circleKey = taken.key;
    authenticated = taken.authenticated;
    signerHexUsed = taken.signerHex;
    // Opened with a restored earlier root: as a classical wrap opened with a restored identity:
    // our own copy signed by that identity is stored new only, a personal key retired.
    viaPrevious = taken.viaEarlierRoot;
    if (taken.viaEarlierRoot && selfLabelled) openedByPreviousOwn = taken.key;
    // From a held sender a seal alone opens only signed by both halves (openXWingWrap and
    // xwingSealSignedFor require the half, under the kept ML-DSA key).
    viaPairedSeal = senderHeld;
  } else {
    // Decode ephemeral public key
    const ephemeralPk = sodium.from_hex(ephemeralPublicKey);

    // Decode the wrap
    const nonce = sodium.from_hex(encryptedKey.nonce);
    const ciphertext = sodium.from_hex(encryptedKey.ciphertext);

    // A circle-key wrap is signed under one of two domains and the wire carries
    // no discriminator: circle_member_wrap (create / join / invite / own wraps)
    // or rotation_member_wrap (key rotation / member-eject re-wrap). Either
    // proves the signer authored this wrap: the signed input binds circle,
    // recipient, key_version, ephemeral key, nonce and ciphertext.
    const verifiesUnder = (signerHex: string): boolean => {
      for (const domain of [DOMAIN_CIRCLE_MEMBER_WRAP, DOMAIN_ROTATION_MEMBER_WRAP]) {
        if (verifyWrap(signerHex, sigHex, {
          domain,
          senderUserId,
          recipientUserId,
          circleId,
          placeId: '',
          keyVersion,
          ephemeralPubkeyHex: ephemeralPublicKey,
          wrapNonceHex: encryptedKey.nonce,
          wrapCiphertextHex: encryptedKey.ciphertext,
        })) return true;
      }
      return false;
    };

    const s = sodium; // narrowed above; TS loses it inside the closure
    const unwrapWith = (privateKey: Uint8Array): Uint8Array | null => {
      try {
        const secret = s.crypto_scalarmult(privateKey, ephemeralPk);
        const key = deriveWrappingKey(secret, 'pingolin.circle_key_wrap');
        return s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, null, nonce, key);
      } catch {
        return null;
      }
    };

    if (selfLabelled) {
      // Our own wrap. The server chose that label, so it proves nothing until a
      // signature verifies under our own signing key.
      if (sigHex.length > 0 && signingKey) {
        let ok = false;
        try {
          ok = verifiesUnder(bytesToHex(signingKey.publicKey));
        } catch {
          ok = false;
        }
        if (ok) {
          authenticated = true;
          signerHexUsed = bytesToHex(signingKey.publicKey);
        } else if (signingKeySource === 'real') {
          // Not signed by the key in use. A copy made for this identity must
          // carry this identity's signature: refused.
          const mine = unwrapWith(userPrivateKey);
          if (mine) {
            secureErase(mine);
            throw new CircleKeyRefusedError(
              `storeCircleKey: the signature on our own wrap for circle ${circleId} v${keyVersion} does not verify under our signing key — refusing to store`,
              false,
            );
          }
          // Made for an identity from before a reset. It counts only when that
          // identity's key opens it and it verifies under that identity's
          // signing key, restored with it: never a key the server names, and
          // never one identity's signature for another's copy.
          let opener: PreviousIdentityKeys | null = null;
          let opened: Uint8Array | null = null;
          for (const p of previousIdentities) {
            opened = unwrapWith(p.privateKey);
            if (opened) {
              opener = p;
              break;
            }
          }
          if (!opened || !opener) {
            // Sealed to an identity this browser does not hold: the state before
            // a restore, not a refusal. The circle reads as locked since the
            // reset, and a restore brings the identity that opens it.
            throw new Error('Failed to decrypt circle key');
          }
          let byThatIdentity = false;
          if (opener.signingPublicKey) {
            try {
              byThatIdentity = verifiesUnder(bytesToHex(opener.signingPublicKey));
            } catch {
              byThatIdentity = false;
            }
          }
          if (!byThatIdentity) {
            secureErase(opened);
            throw new CircleKeyRefusedError(
              `storeCircleKey: our own wrap for circle ${circleId} v${keyVersion} is sealed to an identity from before a reset and does not verify under that identity's signing key — refusing to store`,
              false,
            );
          }
          authenticated = true;
          openedByPreviousOwn = opened;
        }
        // Only the shortcut key is loaded: it cannot check a signature made with
        // the real key, so the wrap is simply unauthenticated.
      }
    } else {
      // Resolve the sender's pinned signing key. Never trust a signing key
      // supplied by the server for verification.
      const pinnedSignerHex = senderUserId
        ? (getPinnedKeys(circleId, senderUserId)?.signingPubkeyHex ?? '')
        : '';
      if (pinnedSignerHex.length > 0) {
        // A legitimate wrap from a pinned signer always carries a verifiable
        // signature; a stripped or forged one is a relay attack.
        if (sigHex.length === 0 || recipientUserId.length === 0) {
          throw new CircleKeyRefusedError(
            `storeCircleKey: pinned signer but wrap not verifiable for circle ${circleId} v${keyVersion} (hasSig=${sigHex.length > 0}) — refusing to store`,
            false,
          );
        }
        let ok = false;
        try {
          ok = verifiesUnder(pinnedSignerHex);
        } catch (e) {
          throw new CircleKeyRefusedError(
            `storeCircleKey: wrap signature verification error for circle ${circleId} v${keyVersion}: ${e instanceof Error ? e.message : String(e)}`,
            false,
          );
        }
        if (!ok) {
          throw new CircleKeyRefusedError(
            `storeCircleKey: wrap signature INVALID for circle ${circleId} v${keyVersion} (tried member + rotation domains) — refusing to store`,
            false,
          );
        }
        authenticated = true;
        signerHexUsed = pinnedSignerHex;
      } else if (circleHasAnyPin(circleId)) {
        // Established circle but a signer we have never pinned for it. Signed
        // or not, a relay's key substitution looks the same. The caller
        // refreshes the roster (which pins any genuinely-new signer, and raises
        // the key-change alarm for a changed one) and retries once.
        throw new CircleKeyRefusedError(
          `storeCircleKey: REJECTING wrap from an unpinned signer for established circle ${circleId} v${keyVersion} — refresh members and retry`,
          true,
        );
      }
      // else: nobody in this circle is pinned yet: unauthenticated, and the
      // version rules below decide whether that is still first contact.
    }

    // Unwrap with the current key; if that fails, try any identity the user has
    // recovered from before a password reset.
    //
    // A reset replaces the keypair, so every wrap made for the old public key
    // stops opening while all of the circle's data is still there. The fallback is
    // strictly a read path: these keys are never used to wrap anything, so nothing
    // gets re-sealed to an identity the user has moved off.
    //
    // Current first, deliberately: trying a previous key first would keep an
    // account on a superseded identity after a legitimate rotation.
    circleKey = openedByPreviousOwn ?? unwrapWith(userPrivateKey);
    viaPrevious = openedByPreviousOwn !== null;
    if (!circleKey) {
      for (const previous of getPreviousPrivateKeys()) {
        circleKey = unwrapWith(previous);
        if (circleKey) {
          viaPrevious = true;
          console.info(
            `[crypto] circle ${circleId} opened with a recovered pre-reset identity`,
          );
          break;
        }
      }
    }

    if (!circleKey) {
      throw new Error('Failed to decrypt circle key');
    }
    // Mirrors the SDK's ingest check: a planted wrong-length key would make
    // every later encrypt for this circle throw.
    if (circleKey.length !== 32) {
      secureErase(circleKey);
      throw new CircleKeyRefusedError(
        `storeCircleKey: the wrap for circle ${circleId} v${keyVersion} does not hold a 32-byte key — refusing`,
        false,
      );
    }
  }
  if (!circleKey) throw new Error('Failed to decrypt circle key');

  // An X-Wing seal beside the classical wrap must hold the same key, under
  // the signer the classical wrap verified under. The classical wrap is the
  // source of truth for now: a seal that does not verify or open is set
  // aside; one that opens to another key is a tampered row, refused. A copy
  // opened through an identity from before a reset is not sealed to the
  // current root.
  if (verify?.pqWrapHex && verify.pqWrapSignatureHex && !viaPrevious && !sealAlone) {
    const sealed = openXWingWrap(
      verify.pqWrapHex, verify.pqWrapSignatureHex, verify.pqWrapSignatureMldsaHex, signerHexUsed, senderUserId,
      recipientUserId, circleId, keyVersion,
    );
    if (sealed) {
      const same = sealed.length === circleKey.length && sodium.memcmp(sealed, circleKey);
      secureErase(sealed);
      // From a held sender the seal opened only signed by both halves: the key is the seal's.
      viaPairedSeal = same && senderHeld;
      if (!same) {
        secureErase(circleKey);
        throw new CircleKeyRefusedError(
          `storeCircleKey: the X-Wing seal for circle ${circleId} v${keyVersion} holds another key — refusing`,
          false,
        );
      }
    } else {
      console.warn(`storeCircleKey: X-Wing seal for circle ${circleId} v${keyVersion} set aside (no root, no verified signer, or it does not open)`);
    }
  }

  if (viaPrevious && isSelfKey) {
    // The personal key of an identity from before a reset, signed by that
    // identity or (a legacy copy) unsigned: kept to read what it sealed,
    // retired below version 1. Never the key in use, never adopted, signed
    // or published from here; a new key is minted over it. An unsigned one
    // is taken only while no personal key is in use here (first contact), as
    // the SDK does.
    if (selfKeyHeldAnywhere(circleKey)) {
      secureErase(circleKey);
      return 'retired';
    }
    if (!openedByPreviousOwn && circleKeys.has(SELF_CIRCLE_ID)) {
      secureErase(circleKey);
      throw new CircleKeyRefusedError(
        'storeCircleKey: an unsigned personal copy sealed before a reset, while a personal key is in use here — refusing',
        false,
      );
    }
    retireSelfKey(circleKey);
    rebuildKeyViews(SELF_CIRCLE_ID);
    return 'retired';
  }

  const persist = verify?.persist !== false;
  const commit = keyCommitment(circleKey);
  const held = heldCommitment(circleId, keyVersion);
  // A key this browser does not hold yet is not taken from a classical wrap of a member who is
  // post-quantum only, nor from a seal of theirs with one half. A version already held with these
  // very bytes is the re-import it always was, so a copy they wrote before their statement keeps
  // opening here; a browser that does not hold it asks for access (the caller does, on this
  // refusal), and a member's app replaces the stored copy.
  if (senderHeld && !viaPairedSeal && held !== commit) {
    secureErase(circleKey);
    throw new CircleKeyRefusedError(
      `storeCircleKey: circle ${circleId} v${keyVersion}: a copy from a member who is post-quantum only counts only as a seal signed by both halves — refusing`,
      false,
    );
  }
  const firstKey = held === null && !circleHoldsAnyVersion(circleId);
  if (held !== null) {
    if (held !== commit) {
      // Never replace a version already held with different key bytes: that
      // swap is how a relabelled or replayed wrap would roll a circle back to a
      // key a removed member holds. The one exception is the personal key,
      // which a device of ours may legitimately re-key, but only with our own
      // signature on it. Adopted only with the real signing key: the stand-in
      // cannot check a signature the account's devices made, so the copy is
      // flagged and not adopted.
      const ourSignedSelfKey = isSelfKey && selfLabelled && authenticated && signingKeySource === 'real';
      const copyState = isSelfKey ? loadPersonalCopyState() : null;
      const adoptionAllowed = !!copyState
        && !copyState.retired.includes(commit)
        && !(copyState.adoptedAt && Date.now() - copyState.adoptedAt < ADOPT_AT_MOST_EVERY_MS);
      if (!ourSignedSelfKey || !adoptionAllowed || !selfKeyMayReplace(circleKey, recipientUserId, verify?.recordedPseudonym)) {
        secureErase(circleKey);
        throw new CircleKeyRefusedError(
          `storeCircleKey: circle ${circleId} v${keyVersion} is already held with DIFFERENT key bytes — refusing to replace it`,
          false,
        );
      }
      console.warn(`[crypto] storeCircleKey: our own signed self key replaces the one held (v${keyVersion})`);
      const previous = circleKeyVersions.get(circleId)?.get(keyVersion);
      if (copyState && persist) {
        // Never back: the key moved off is retired, and one adoption a day.
        copyState.retired = [...copyState.retired.filter((c) => c !== held), held].slice(-20);
        if (previous && recipientUserId) {
          const was = deriveUserPseudonymFromKey(previous, recipientUserId);
          copyState.retiredPseudonyms = [...copyState.retiredPseudonyms.filter((p) => p !== was), was].slice(-20);
        }
        copyState.adoptedAt = Date.now();
        dropOnTrust(copyState, held);
        savePersonalCopyState(copyState);
      }
      // Adoption adds: what was written under the old key stays readable here.
      if (previous) retireSelfKey(new Uint8Array(previous));
    }
  } else if (!firstKey && !authenticated) {
    // A new version for a circle this browser already holds a key for must be
    // vouched for by a signer we trust. Unsigned, it could be a key of the
    // server's choosing; from an unpinned signer, the roster has to be pinned
    // first.
    secureErase(circleKey);
    throw new CircleKeyRefusedError(
      `storeCircleKey: unauthenticated wrap for circle ${circleId} v${keyVersion}, a circle this browser already holds a key for — refusing`,
      !selfLabelled,
    );
  } else if (firstKey && !isSelfKey) {
    // The first key for a circle. Taken on trust, it could be the server's own
    // key, served to a newcomer: the newcomer would seal everything under the
    // server's key and refuse the real one later ("held, different bytes").
    // Refused unless a member this browser confirmed signed it; the caller
    // confirms the roster and retries once.
    if (!authenticated && !verify?.allowFirstContact) {
      secureErase(circleKey);
      throw new CircleKeyRefusedError(
        `storeCircleKey: the first key for circle ${circleId} v${keyVersion} is not signed by a member this browser confirmed — refusing`,
        true,
      );
    }
    if (verify?.sealedName && !keyOpensCircleName(circleKey, circleId, verify.sealedName)) {
      secureErase(circleKey);
      throw new CircleKeyRefusedError(
        `storeCircleKey: the first key for circle ${circleId} v${keyVersion} does not open the circle's name — refusing`,
        false,
      );
    }
    if (!authenticated) {
      console.warn(
        `[crypto] storeCircleKey: accepting an unconfirmed first key for circle ${circleId} v${keyVersion} (nothing here can be confirmed yet — trust on first use)`,
      );
    }
  } else if (!authenticated) {
    console.warn(
      `[crypto] storeCircleKey: accepting first-contact wrap for circle ${circleId} v${keyVersion} (nothing held yet — TOFU)`,
    );
  }

  if (isSelfKey && persist) {
    const copyState = loadPersonalCopyState();
    if (authenticated && onTrustHas(copyState, commit)) {
      // Our own valid signature on a copy that opens to the same key.
      dropOnTrust(copyState, commit);
      savePersonalCopyState(copyState);
    } else if (!authenticated && held === null) {
      // First contact on trust: never signed or re-published from here.
      copyState.onTrust = commit;
      savePersonalCopyState(copyState);
    }
  }
  // A copy that fails the tag of the version's record this browser holds is
  // refused, whoever signed its wrap.
  if (!isSelfKey && gated(circleId) && recordGate!.contradicts(circleId, keyVersion, circleKey)) {
    secureErase(circleKey);
    throw new CircleKeyRefusedError(
      `storeCircleKey: circle ${circleId} v${keyVersion}'s copy does not verify its record's tag — refusing`,
      false,
    );
  }
  installKeyVersion(circleId, keyVersion, circleKey, { persist });
  if (!isSelfKey && gated(circleId)) {
    // A version the records took as the reference is accepted once its key is
    // held: the views follow at once, not at the next import.
    recordGate!.keyArrived(circleId, keyVersion);
    rebuildKeyViews(circleId);
  }
  // A version whose copy here opened only through an identity from before a
  // reset: that identity knows the key, so the circle is re-keyed by someone
  // who may. Marked by how it opened, whether or not this browser remembers
  // the version from before the reset (the key memory outlives a sign-out on
  // purpose). Never cleared for that version.
  if (viaPrevious && !isSelfKey) markCameViaPreviousIdentity(circleId, keyVersion, persist);
  // Taken on trust: a new version installed with nothing to authenticate it.
  // Only this account's own signature on the same key clears it.
  if (!isSelfKey) {
    if (!authenticated && held === null) setTakenOnTrust(circleId, keyVersion, true, persist);
    else if (authenticated && selfLabelled) setTakenOnTrust(circleId, keyVersion, false, persist);
  }
  return 'stored';
}

/**
 * For a self key with our own signature, about to replace the one held here:
 * only onto the key the account's personal data is written under, and never
 * off it. With no pseudonym recorded there is nothing to say which key that
 * is, so nothing replaces the key held here (sdk `NothingRecorded`;
 * `personalCopyVerdict` says the same).
 */
function selfKeyMayReplace(candidate: Uint8Array, userId: string, recorded?: string): boolean {
  if (!recorded) return false;
  if (!userId) return false;
  const want = recorded.toLowerCase();
  const held = circleKeys.get(SELF_CIRCLE_ID);
  const heldIsIt = !!held && deriveUserPseudonymFromKey(held, userId) === want;
  return !heldIsIt && deriveUserPseudonymFromKey(candidate, userId) === want;
}

/**
 * The pseudonym the self key held here writes personal data under, or null
 * when this browser holds none. Compared with the account's recorded
 * `user_pseudonym`, it says whether this browser holds the key.
 */
export function heldSelfKeyPseudonym(userId: string): string | null {
  const held = circleKeys.get(SELF_CIRCLE_ID);
  return held && userId ? deriveUserPseudonymFromKey(held, userId) : null;
}

/** A personal copy as the self-key reads serve it. */
export interface PublishedPersonalCopy {
  /** The classical copy; empty strings for a copy that is a seal alone. */
  encryptedKey: EncryptedData;
  ephemeralPublicKey: string;
  keyVersion: number;
  wrapSignatureHex?: string;
  /** The copy as an X-Wing seal to this account's own key, and the account's signature over it. */
  pqWrapHex?: string;
  pqWrapSignatureHex?: string;
  /** That signature's ML-DSA half, by this account's own ML-DSA key. */
  pqWrapSignatureMldsaHex?: string;
}

/** A personal copy that is a seal alone: no classical wrap, a whole seal. */
function isSealAloneCopy(copy: PublishedPersonalCopy): boolean {
  return !copy.encryptedKey.ciphertext && !!copy.pqWrapHex && !!copy.pqWrapSignatureHex;
}

/**
 * Does an X-Wing seal carry this account's own signature, over the digest that covers its own
 * X-Wing key: both halves, the Ed25519 one and its ML-DSA half by this account's own ML-DSA key? A
 * seal with its Ed25519 half alone is not this account's own.
 */
function ownSealSignatureVerifies(
  sealHex: string, signatureHex: string, mldsaHex: string | undefined, userId: string, circleId: string, keyVersion: number,
): boolean {
  if (!sodium || !pqRoot || !signingKey || signingKeySource !== 'real') return false;
  if (!mldsaHex || !pqSignModule) return false;
  let seed: Uint8Array | null = null;
  try {
    seed = deriveXWingSeed(pqRoot);
    const kem = xwingPublicKey(sodium, seed);
    const me = uuidToBytes(userId);
    const circle = uuidToBytes(circleId);
    const seal = sodium.from_hex(sealHex);
    const signature = sodium.from_hex(signatureHex);
    const s = sodium;
    const own = signingKey.publicKey;
    const mldsaKey = sealSignerMldsaKey(pqRoot, userId, userId, circleId, bytesToHex(own));
    return [DOMAIN_ROTATION_MEMBER_WRAP_XWING, DOMAIN_CIRCLE_MEMBER_WRAP_XWING].some((domain) => {
      const digest = xwingWrapSignatureDigest(domain, me, me, circle, null, keyVersion, seal, kem);
      return s.crypto_sign_verify_detached(signature, digest, own) && sealMldsaHalfStands(digest, mldsaHex, mldsaKey, true);
    });
  } catch {
    return false;
  } finally {
    if (seed) secureErase(seed);
  }
}

/** Open a self-key copy with this account's current identity only; null when it does not open to a 32-byte key. */
function openPersonalCopy(copy: PublishedPersonalCopy, withRecovered: boolean, userId = ''): Uint8Array | null {
  // A copy that is a seal alone opens with the root, under the personal-copy context.
  if (isSealAloneCopy(copy)) return userId ? openXWingSealOnTrust(copy.pqWrapHex!, userId, SELF_CIRCLE_ID, copy.keyVersion) : null;
  if (!sodium || !userPrivateKey) return null;
  const s = sodium;
  const open = (privateKey: Uint8Array): Uint8Array | null => {
    try {
      const secret = s.crypto_scalarmult(privateKey, s.from_hex(copy.ephemeralPublicKey));
      const key = deriveWrappingKey(secret, 'pingolin.circle_key_wrap');
      const opened = s.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null, s.from_hex(copy.encryptedKey.ciphertext), null, s.from_hex(copy.encryptedKey.nonce), key,
      );
      if (opened.length === 32) return opened;
      secureErase(opened);
      return null;
    } catch {
      return null;
    }
  };
  const current = open(userPrivateKey);
  if (current || !withRecovered) return current;
  for (const previous of getPreviousPrivateKeys()) {
    const k = open(previous);
    if (k) return k;
  }
  return null;
}

/** Does `copy` carry this account's own valid signature (either wrap domain)? Needs the real signing key. */
function ownSignatureVerifies(copy: PublishedPersonalCopy, userId: string): boolean {
  if (isSealAloneCopy(copy)) {
    return ownSealSignatureVerifies(
      copy.pqWrapHex!, copy.pqWrapSignatureHex!, copy.pqWrapSignatureMldsaHex, userId, SELF_CIRCLE_ID, copy.keyVersion,
    );
  }
  if (!signingKey || signingKeySource !== 'real' || !copy.wrapSignatureHex) return false;
  for (const domain of [DOMAIN_CIRCLE_MEMBER_WRAP, DOMAIN_ROTATION_MEMBER_WRAP]) {
    try {
      if (verifyWrap(bytesToHex(signingKey.publicKey), copy.wrapSignatureHex, {
        domain,
        senderUserId: userId,
        recipientUserId: userId,
        circleId: SELF_CIRCLE_ID,
        placeId: '',
        keyVersion: copy.keyVersion,
        ephemeralPubkeyHex: copy.ephemeralPublicKey,
        wrapNonceHex: copy.encryptedKey.nonce,
        wrapCiphertextHex: copy.encryptedKey.ciphertext,
      })) return true;
    } catch {
      // not ours
    }
  }
  return false;
}

/**
 * The holder's check (the SDK's `checkPublishedPersonalCopy`): for a browser
 * whose own personal key IS the account's recorded one, what is wrong with the
 * copy the server publishes, if anything. Stores nothing, and opens with this
 * account's current keys only: a copy only a recovered identity opens is one
 * the other devices cannot open.
 *
 *  - `opens`: it opens to the key in use and carries our own valid signature;
 *  - `unsigned`: it opens to the key in use without a valid signature: sign it;
 *  - `cannot-open`: re-publish the key in use (hourly at most, never a key
 *    taken on trust);
 *  - `opens-to-different-key`: another genuine key is published. Nothing: that
 *    is repaired by adoption, never by re-publishing;
 *  - `no-key-here` / `no-signing-key`: nothing to decide from here.
 */
export type PublishedCopyStatus = 'opens' | 'unsigned' | 'cannot-open' | 'opens-to-different-key' | 'no-key-here' | 'no-signing-key';

export function checkPublishedPersonalCopy(userId: string, copy: PublishedPersonalCopy): PublishedCopyStatus {
  const held = circleKeys.get(SELF_CIRCLE_ID);
  if (!held || !userId) return 'no-key-here';
  const opened = openPersonalCopy(copy, false, userId);
  if (!opened) return 'cannot-open';
  const same = keyCommitment(opened) === keyCommitment(held);
  secureErase(opened);
  if (!same) return 'opens-to-different-key';
  if (!hasAuthoritativeSigningKey()) return 'no-signing-key';
  return ownSignatureVerifies(copy, userId) ? 'opens' : 'unsigned';
}

/**
 * The retired copies the server keeps (GET /users/me/self-key/retired): personal keys this account
 * replaced. Each one that carries this account's own valid signature and opens here is kept
 * read-only, as a key this tab moved off is (`retireSelfKey`), so the fixes, check-ins and places
 * sealed under it open as history: never current, never sealed under. Without it a browser that
 * did not make the replacement reads the newest fix, sealed before a phone took the new key, as
 * one it cannot open. Returns how many keys were added, or null when this browser cannot check a
 * copy yet (no account key, or only the stand-in signing key).
 */
export function keepRetiredPersonalCopies(userId: string, copies: PublishedPersonalCopy[]): number | null {
  if (!sodium || !userPrivateKey || !userId) return null;
  if (!hasAuthoritativeSigningKey()) return null;
  let added = 0;
  for (const copy of copies.slice(0, MAX_RETIRED_SELF_KEYS)) {
    if (!ownSignatureVerifies(copy, userId)) continue;
    const opened = openPersonalCopy(copy, true, userId);
    if (!opened) continue;
    if (selfKeyHeldAnywhere(opened)) {
      secureErase(opened);
      continue;
    }
    retireSelfKey(opened);
    added++;
  }
  if (added) rebuildKeyViews(SELF_CIRCLE_ID);
  return added;
}

/**
 * The verdict on the served personal copy for a browser that does not hold the
 * recorded key (the SDK's `checkPersonalKeyAdoption`). Stores nothing;
 * `storeCircleKey` applies the same rules when it adopts. The first check that
 * fails, in the sdk's order:
 *
 *  - `nothing-recorded`, `own-copy-matches` (run the holder's check instead);
 *  - `retired-key`: the record names a key this browser retired, or the copy
 *    is one; it is never taken back;
 *  - `no-signing-key`: only the stand-in signing key is here, which cannot
 *    check our devices' signatures: flag, never adopt;
 *  - `unsigned`, `signature-invalid`: no valid signature of this account's;
 *    `unsigned` raises the flag, an invalid one is only logged;
 *  - `cannot-open`: raise the flag;
 *  - `pseudonym-mismatch`: the copy is not the recorded key, only "another
 *    device sent last"; no flag;
 *  - `too-soon`: one adoption a day;
 *  - `adopt`.
 */
export type PersonalCopyVerdict =
  | 'malformed'
  | 'nothing-recorded'
  | 'own-copy-matches'
  | 'retired-key'
  | 'no-signing-key'
  | 'unsigned'
  | 'signature-invalid'
  | 'cannot-open'
  | 'pseudonym-mismatch'
  | 'too-soon'
  | 'adopt';

export function personalCopyVerdict(userId: string, copy: PublishedPersonalCopy, recordedPseudonym?: string): PersonalCopyVerdict {
  if (!sodium || !userPrivateKey || !userId) return 'malformed';
  const recorded = recordedPseudonym?.toLowerCase();
  if (!recorded) return 'nothing-recorded';
  const held = circleKeys.get(SELF_CIRCLE_ID);
  if (held && deriveUserPseudonymFromKey(held, userId) === recorded) return 'own-copy-matches';
  const state = loadPersonalCopyState();
  if (state.retiredPseudonyms.includes(recorded)) return 'retired-key';
  if (!hasAuthoritativeSigningKey()) return 'no-signing-key';
  if (!copy.wrapSignatureHex) return 'unsigned';
  if (!ownSignatureVerifies(copy, userId)) return 'signature-invalid';
  const opened = openPersonalCopy(copy, true, userId);
  if (!opened) return 'cannot-open';
  const retired = state.retired.includes(keyCommitment(opened));
  const derives = deriveUserPseudonymFromKey(opened, userId) === recorded;
  secureErase(opened);
  if (retired) return 'retired-key';
  if (!derives) return 'pseudonym-mismatch';
  if (state.adoptedAt && Date.now() - state.adoptedAt < ADOPT_AT_MOST_EVERY_MS) return 'too-soon';
  return 'adopt';
}

/**
 * Import a key chain to derive previous key versions from the current key.
 * Each link encrypts a previous key with a newer key. The chain is traversed
 * backward from the current version to derive all previous keys.
 *
 * This enables new members (who only receive the current key) to decrypt
 * historical data encrypted with older key versions.
 */
/**
 * Create a key chain link: encrypt the current (old) circle key with a new key.
 * Called during rotation before replacing the key. Returns the chain link data
 * to upload with the rotation request.
 */
export function createKeyChainLink(
  oldCircleId: string,
  newCircleId: string,
  currentVersion: number,
): { from_version: number; to_version: number; encrypted_key: string; nonce: string } | null {
  if (!sodium) return null;
  // Never the personal key sealed under a circle's new key, or a circle's
  // under it: a listed nil "circle" re-keyed would hand the server the
  // personal key.
  if (namesPersonalSlot(oldCircleId) || namesPersonalSlot(newCircleId)) return null;

  const oldKey = circleKeys.get(oldCircleId);
  const newKey = circleKeys.get(newCircleId);
  if (!oldKey || !newKey) return null;

  const nonce = sodium.randombytes_buf(24);
  const encrypted = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    oldKey, null, null, nonce, newKey
  );

  return {
    from_version: currentVersion + 1, // new version
    to_version: currentVersion,        // old version
    encrypted_key: sodium.to_hex(encrypted),
    nonce: sodium.to_hex(nonce),
  };
}

/**
 * The key-chain link from a rotation's new key (held under its temp id, to be
 * `fromVersion`) down to the version `toVersion` this browser holds: the one
 * its refresh record's link_to names, which need not be the active key. Null
 * when either key isn't here.
 */
export function createKeyChainLinkDown(
  circleId: string,
  tempCircleId: string,
  fromVersion: number,
  toVersion: number,
): { from_version: number; to_version: number; encrypted_key: string; nonce: string } | null {
  if (!sodium) return null;
  if (namesPersonalSlot(circleId)) return null; // as createKeyChainLink
  if (!Number.isInteger(toVersion) || toVersion < 1 || !Number.isInteger(fromVersion) || fromVersion <= toVersion) return null;
  const older = circleKeyVersions.get(circleId)?.get(toVersion);
  const newer = tempCircleId.startsWith('temp_') ? circleKeys.get(tempCircleId) : undefined;
  if (!older || !newer) return null;
  const nonce = sodium.randombytes_buf(24);
  const encrypted = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(older, null, null, nonce, newer);
  return {
    from_version: fromVersion,
    to_version: toVersion,
    encrypted_key: sodium.to_hex(encrypted),
    nonce: sodium.to_hex(nonce),
  };
}

/**
 * What only this browser holds for a record it builds (lib/refreshBuild): this
 * account's published keys, the record's key tag computed with the new key a
 * rotation holds under `tempCircleId` (it never leaves this module), and the
 * account's signature with its real signing key. Every other member's device
 * checks that signature against the account's published key, so the stand-in is
 * refused, as for statements. Throws when a key isn't here: the rotation aborts
 * (fail closed).
 */
export function recordMaterial(tempCircleId: string): RecordMaterial {
  if (!sodium || !userPublicKey) throw new Error('No keypair available');
  if (!signingKey || signingKeySource !== 'real') {
    throw new Error('This browser has no signing key that other members can check');
  }
  if (!tempCircleId.startsWith('temp_') || !circleKeys.has(tempCircleId)) throw new Error(`Temp circle key not found: ${tempCircleId}`);
  const ownSigning = new Uint8Array(signingKey.publicKey);
  return {
    ownSharing: new Uint8Array(userPublicKey),
    ownSigning,
    keyTag: (digest) => {
      const key = circleKeys.get(tempCircleId);
      if (!key) throw new Error(`Temp circle key not found: ${tempCircleId}`);
      return recordKeyTag(key, digest);
    },
    newKeySecret: () => {
      const key = circleKeys.get(tempCircleId);
      if (!key) throw new Error(`Temp circle key not found: ${tempCircleId}`);
      return recordCircleSecret(key);
    },
    sign: (digest) => {
      // Still the same real key: a record signed by another would be refused everywhere.
      if (!sodium || !signingKey || signingKeySource !== 'real' || !sodium.memcmp(signingKey.publicKey, ownSigning)) {
        throw new Error('This browser has no signing key that other members can check');
      }
      if (digest.length !== 32) throw new Error('A record signs a 32-byte digest');
      return sodium.crypto_sign_detached(digest, signingKey.secretKey);
    },
    // The signature's ML-DSA half, once this tab holds the root and the ML-DSA code. From an
    // account held to pairs a record without that half is not built, so it never goes out with
    // the Ed25519 half alone.
    signMldsa: (digest) => {
      const half = signDigestMldsaHalf(digest);
      if (!half && thisAccountHeldToPairs()) throw new Error(PAIR_NOT_MADE);
      return half;
    },
  };
}

/**
 * This account's head for a circle (lib/refreshImport's ownHeadToPublish),
 * signed with its current real signing key. Null with only a stand-in loaded:
 * a head under a key no member confirms is ignored everywhere, so none is
 * published.
 */
export function signCircleHead(headBytes: Uint8Array): Uint8Array | null {
  if (!sodium || !signingKey || signingKeySource !== 'real') return null;
  return sodium.crypto_sign_detached(recordHeadDigest(headBytes), signingKey.secretKey);
}

/**
 * The ML-DSA half of this account's signature over a 32-byte digest (a record's signed digest, a
 * head's digest), by its ML-DSA key; undefined without the root or the ML-DSA code: the Ed25519
 * half then goes alone.
 */
export function signDigestMldsaHalf(digest: Uint8Array): Uint8Array | undefined {
  const half = pqRoot && sodium ? mldsaHalfHex(pqRoot, digest) : undefined;
  return half && sodium ? sodium.from_hex(half) : undefined;
}

/** The ML-DSA half of this account's head signature (`signCircleHead`), as `signDigestMldsaHalf`. */
export function signCircleHeadMldsa(headBytes: Uint8Array): Uint8Array | undefined {
  return signDigestMldsaHalf(recordHeadDigest(headBytes));
}

/** This account's own ML-DSA public key, from its root; null without the root or the ML-DSA code. */
export function ownMlDsaPublicKey(): Uint8Array | null {
  if (!pqRoot || !pqSignModule) return null;
  const seed = pqSignModule.deriveMlDsaSeed(pqRoot);
  try {
    return pqSignModule.mlDsaPublicKey(seed);
  } catch {
    return null;
  } finally {
    secureErase(seed);
  }
}

/**
 * Whether `half` is `key`'s ML-DSA signature over `digest`. False while the ML-DSA code is not
 * loaded: a half under a known key is refused then, never skipped.
 */
export function mlDsaHalfVerifies(key: Uint8Array, digest: Uint8Array, half: Uint8Array): boolean {
  if (!pqSignModule) return false;
  try {
    return pqSignModule.mlDsaVerify(key, digest, half);
  } catch {
    return false;
  }
}

/** The ML-DSA key pinned for `userId` in `circleId` with `signingKey` (`getPinnedMldsaKeyFor`), as bytes. */
export function pinnedMldsaKeyBytes(circleId: string, userId: string, signingKey: Uint8Array): Uint8Array | null {
  const pinned = getPinnedMldsaKeyFor(circleId, userId, bytesToHex(signingKey));
  return pinned && sodium ? sodium.from_hex(pinned) : null;
}

/**
 * Whether the account `userId`, as the identity with `signingKey`, is held to pairs in this
 * browser, and the ML-DSA key the halves of their statements, heads and records are checked
 * under. A statement is kept for an identity, not for a circle: the question is asked for the
 * signing key the caller verifies under, which in a circle the account is not pinned in yet is
 * the identity pin's (`getIdentityPin`). So the invitation that brings this browser into a new
 * circle is held to the statement too.
 *
 * Held when a statement is kept for that identity: the key kept with it, whatever is pinned or
 * served since. When the kept entry does not read, or names another sharing key than the one
 * this browser goes by for them (the circle's pin, else the identity pin, each only while it is
 * for this signing key), the key pinned for them in the circle, and with none pinned nothing of
 * theirs counts (`key: null`). Null: nothing is kept for that identity.
 */
export function heldMemberKey(circleId: string, userId: string, signingKey: Uint8Array): { key: Uint8Array | null } | null {
  if (!sodium) return null;
  if (!pinsLoaded) loadPinnedKeysFromStorage();
  const account = pinStorageUserId;
  const user = canonicalIdOrNull(userId);
  if (!account || !user) return null;
  const signingHex = bytesToHex(signingKey).toLowerCase();
  const kept = keptPqOnly(account, user, signingHex);
  if (kept.state === 'none') return null;
  try {
    const pin = getPinnedKeysOrIdentity(circleId, userId);
    const known = pin && pin.signingPubkeyHex.toLowerCase() === signingHex ? pin.sharingPubkeyHex.toLowerCase() : null;
    if (kept.state === 'kept' && (known === null || kept.identity.sharingPubkeyHex === known)) {
      return { key: sodium.from_hex(kept.identity.mldsaPubkeyHex) };
    }
    const mldsa = getPinnedMldsaKeyFor(circleId, userId, signingHex);
    return { key: mldsa ? sodium.from_hex(mldsa) : null };
  } catch {
    return { key: null };
  }
}

export function importKeyChain(
  circleId: string,
  keyChain: Array<{ from_version: number; to_version: number; encrypted_key: string; nonce: string }>,
  opts: { persist?: boolean } = {},
): void {
  if (!sodium) return;
  const versions = circleKeyVersions.get(circleId);
  if (!versions || versions.size === 0) return;

  // Only well-formed links: each seals an older version under a newer one. The
  // server supplies both labels, and a link relabelled `2 -> 2` would otherwise
  // overwrite the current key with the revoked one (mirrors the SDK's
  // `import_key_chain_link`). A circle with refresh records takes a step of
  // more than one version only where a record held here names it, never below
  // its anchor, and every key a link yields must verify the record (or the
  // anchor check) of the version it leads to. Everywhere else: one version
  // down.
  type Link = { to: number; encrypted_key: string; nonce: string; verifies?: (key: Uint8Array) => boolean };
  const linksFrom = new Map<number, Link[]>();
  for (const link of keyChain) {
    const { from_version: from, to_version: to } = link;
    if (!Number.isInteger(from) || !Number.isInteger(to) || to < 1 || to >= from || from > MAX_KEY_VERSION) {
      console.warn(`[crypto] importKeyChain: ignoring malformed link ${from} -> ${to} for circle ${circleId}`);
      continue;
    }
    const rule = gated(circleId) ? recordGate!.linkRule(circleId, from, to) : ({ rule: 'legacy' } as const);
    if (rule.rule === 'refuse') {
      console.info(`[crypto] importKeyChain: link ${from} -> ${to} for circle ${circleId} not taken: ${rule.why}`);
      continue;
    }
    if (rule.rule === 'legacy' && to !== from - 1) {
      console.warn(`[crypto] importKeyChain: ignoring malformed link ${from} -> ${to} for circle ${circleId}`);
      continue;
    }
    const list = linksFrom.get(from) ?? [];
    list.push({ to, encrypted_key: link.encrypted_key, nonce: link.nonce, verifies: rule.rule === 'checked' ? rule.verifies : undefined });
    linksFrom.set(from, list);
  }

  // Walk down from the newest version held. A link can only ever produce an
  // older version, so the active key is never touched.
  let changed = false;
  let version = Math.max(...versions.keys());
  while (version > 1) {
    const key = versions.get(version);
    const links = linksFrom.get(version) ?? [];
    const targets = key ? Array.from(new Set(links.map((l) => l.to))).sort((a, b) => b - a) : [];
    for (const target of targets) {
      let opened: Uint8Array | null = null;
      for (const link of links.filter((l) => l.to === target)) {
        try {
          const nonce = decodeEncrypted(link.nonce);
          const ciphertext = decodeEncrypted(link.encrypted_key);
          const candidate = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, null, nonce, key!);
          if (!candidate || candidate.length !== 32) continue;
          if (link.verifies && !link.verifies(candidate)) {
            console.warn(`[crypto] importKeyChain: link ${version} -> ${target} for circle ${circleId} yields a key its record doesn't vouch for — ignoring it`);
            secureErase(candidate);
            continue;
          }
          opened = candidate;
          break;
        } catch {
          // Not this link: try the next one for the same step.
        }
      }
      if (!opened) continue;
      const held = heldCommitment(circleId, target);
      if (versions.has(target)) {
        if (held !== keyCommitment(opened)) {
          // Never overwrite a version already held with different bytes.
          console.warn(
            `[crypto] importKeyChain: link ${version} -> ${target} for circle ${circleId} opens to a DIFFERENT key than the one held — ignoring it`,
          );
        }
        secureErase(opened); // identical re-walk, or refused
      } else if (held !== null && held !== keyCommitment(opened) && !links.some((l) => l.to === target && l.verifies)) {
        // Remembered from an earlier load with other bytes, and nothing vouches for this one.
        console.warn(
          `[crypto] importKeyChain: link ${version} -> ${target} for circle ${circleId} opens to a DIFFERENT key than the one held — ignoring it`,
        );
        secureErase(opened);
      } else {
        versions.set(target, opened);
        if (opts.persist !== false) rememberKeyVersion(circleId, target, opened, false);
        changed = true;
      }
    }
    version -= 1;
  }

  if (changed) {
    if (opts.persist !== false) persistKeyMemory();
    rebuildKeyViews(circleId);
  }
}

/**
 * Prepare circle creation by generating a new circle key.
 * Returns encrypted circle key and ephemeral public key for the server.
 */
export function prepareCircleCreation(): CircleCreationData {
  if (!sodium || !userPublicKey) throw new Error('No public key available');

  // Generate random circle key (32 bytes)
  const circleKey = sodium.randombytes_buf(32);

  // Generate ephemeral keypair for ECDH
  const ephemeralKeypair = sodium.crypto_box_keypair();

  // Compute shared secret with our public key
  const sharedSecret = sodium.crypto_scalarmult(
    ephemeralKeypair.privateKey,
    userPublicKey
  );

  // Derive wrapping key
  const wrappingKey = deriveWrappingKey(sharedSecret, 'pingolin.circle_key_wrap');

  // Encrypt the circle key
  const nonce = sodium.randombytes_buf(24); // XChaCha20 nonce
  const encryptedCircleKey = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    circleKey,
    null, // additional data
    null, // nsec
    nonce,
    wrappingKey
  );

  // Generate temporary circle ID
  const tempCircleId = `temp_${sodium.to_hex(nonce.slice(0, 8))}`;

  // Store circle key locally for immediate use
  circleKeys.set(tempCircleId, circleKey);

  return {
    encryptedCircleKey: {
      nonce: sodium.to_hex(nonce),
      ciphertext: sodium.to_hex(encryptedCircleKey),
    },
    ephemeralPublicKey: sodium.to_hex(ephemeralKeypair.publicKey),
    tempCircleId,
  };
}

/**
 * Finalize circle creation by remapping temp ID to real ID. True when the real
 * id was new here: no version of its key held or remembered before (the server
 * chose the id, so only then is it a circle this browser just made).
 */
export function finalizeCircleCreation(tempCircleId: string, realCircleId: string, keyVersion = 1): boolean {
  const key = circleKeys.get(tempCircleId);
  if (!key) {
    throw new Error(`Temp circle key not found: ${tempCircleId}`);
  }
  // A key minted here never goes into the personal key's slot: a re-keyed nil
  // "circle" would replace the personal key with one the server was handed.
  if (namesPersonalSlot(realCircleId)) {
    deleteCircleKey(tempCircleId);
    throw new Error(`${realCircleId} names the personal key's slot, not a circle: the new key is dropped`);
  }
  const newHere = !holdsOrRemembersCircleKey(realCircleId);

  circleKeys.delete(tempCircleId);
  // A key this browser minted and the server has accepted at `keyVersion`
  // (1 for a new circle, the rotation's new version otherwise): the one key
  // there is no question about, so it goes straight into the versioned store.
  installKeyVersion(realCircleId, keyVersion, key);
  return newHere;
}

/**
 * Finalize a new circle's creation under the id the server answered. A circle
 * id this browser already knows is never a new circle, so nothing is
 * installed over it (as in the SDK): one it holds or remembers a key for, or
 * one with records here (the latched mark of a circle it left included). Then
 * the new key is dropped and false is returned. True when installed.
 */
export function finalizeNewCircle(tempCircleId: string, realCircleId: string): boolean {
  if (!circleKeys.has(tempCircleId)) throw new Error(`Temp circle key not found: ${tempCircleId}`);
  if (circleIdKnownHere(realCircleId)) {
    deleteCircleKey(tempCircleId);
    return false;
  }
  finalizeCircleCreation(tempCircleId, realCircleId, 1);
  return true;
}

/**
 * Whether a circle id is one this browser already knows, so no new circle is
 * ever made under it (finalizeNewCircle; a reserved id before its genesis is
 * built): a key held or remembered for it, or records here (a latch
 * included). And while the kept records can't be read, what they hold about
 * the id can't be told: every id counts as known then (as in the SDK).
 */
export function circleIdKnownHere(circleId: string): boolean {
  // The personal key's slot, in any spelling, even with nothing held for it.
  if (namesPersonalSlot(circleId)) return true;
  const knownByRecords = gated(circleId) && recordGate!.sealing(circleId).kind === 'recorded';
  const unreadable = gated(circleId) && !recordGate!.keptReadable();
  return holdsOrRemembersCircleKey(circleId) || knownByRecords || unreadable;
}

/**
 * Whether a new circle could be installed here now, whatever id it gets:
 * false while the kept records can't be read, since every id counts as known
 * then (circleIdKnownHere). The create asks first, so no circle is made on
 * the server that this browser would never install.
 */
export function newCircleInstallable(): boolean {
  return recordGate === null || recordGate.keptReadable();
}

// Nil UUID for personal/self tracking
export const SELF_CIRCLE_ID = '00000000-0000-0000-0000-000000000000';
// `user_self_keys.key_version`: the self key has only ever had version 1.
const SELF_KEY_VERSION = 1;

/**
 * Check if we have a self key.
 * Returns a reactive signal accessor for SolidJS reactivity.
 */
export function hasSelfKey(): boolean {
  // Return signal value for reactivity in SolidJS components
  return selfKeyLoaded();
}

/**
 * A generated self key the server has not accepted yet.
 *
 * `prepareSelfKey` does not install its key into `circleKeys`: the caller would
 * be sealing under it while the POST that publishes it is still in flight. If
 * that POST were refused, the browser would go on encrypting every new personal
 * location under a key the server does not hold and no other device can obtain.
 *
 * So the key waits here until the server has taken it: `commitSelfKey()` on a
 * 2xx, `discardSelfKey()` on anything else. Nothing reaches `circleKeys` in
 * between, so a refusal can be recovered from.
 */
let pendingSelfKey: Uint8Array | null = null;

/**
 * Generate a new self key for personal tracking.
 *
 * Returns the wrap to publish. The key is not usable yet: call `commitSelfKey()`
 * once the server has accepted it, or `discardSelfKey()` if it has not. See
 * `pendingSelfKey` for why the order matters.
 */
export function prepareSelfKey(ownerUserId?: string, opts: { pqSeal?: boolean } = {}): {
  encryptedSelfKey: EncryptedData;
  ephemeralPublicKey: string;
  /** Our signature over this wrap (hex), or '' when no real signing key is loaded. */
  wrapSignature: string;
  /**
   * The account's pseudonym under exactly this key, published with it as
   * the recorded one ('' without `ownerUserId`).
   */
  userPseudonym: string;
  /** With `opts.pqSeal`: the same key sealed to this account's own X-Wing key. */
  pqWrap?: string;
  pqWrapSignature?: string;
  /** The seal signature's ML-DSA half, when made. */
  pqWrapSignatureMldsa?: string;
} {
  if (!sodium || !userPublicKey) throw new Error('No public key available');

  // Generate random self key (32 bytes)
  const selfKey = sodium.randombytes_buf(32);

  // Generate ephemeral keypair for ECDH
  const ephemeralKeypair = sodium.crypto_box_keypair();

  // Compute shared secret with our public key
  const sharedSecret = sodium.crypto_scalarmult(
    ephemeralKeypair.privateKey,
    userPublicKey
  );

  // Derive wrapping key
  const wrappingKey = deriveWrappingKey(sharedSecret, 'pingolin.circle_key_wrap');

  // Encrypt the self key
  const nonce = sodium.randombytes_buf(24); // XChaCha20 nonce
  const encryptedSelfKey = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    selfKey,
    null, // additional data
    null, // nsec
    nonce,
    wrappingKey
  );

  // Hold it, do not install it. Any earlier pending key is dead the moment a new
  // one is generated, so erase it rather than leaking it for the tab's lifetime.
  discardSelfKey();
  pendingSelfKey = selfKey;

  const wrap = {
    nonce: sodium.to_hex(nonce),
    ciphertext: sodium.to_hex(encryptedSelfKey),
  };
  const ephemeralPublicKey = sodium.to_hex(ephemeralKeypair.publicKey);

  // Sign it as our own wrap, so our other devices can tell it from one the
  // server made up. Only with the real signing key: a shortcut signature
  // would be refused by every device holding our real one.
  let wrapSignature = '';
  if (ownerUserId && hasAuthoritativeSigningKey()) {
    try {
      wrapSignature = signWrap({
        domain: DOMAIN_CIRCLE_MEMBER_WRAP,
        senderUserId: ownerUserId,
        recipientUserId: ownerUserId,
        circleId: SELF_CIRCLE_ID,
        placeId: '',
        keyVersion: SELF_KEY_VERSION,
        ephemeralPubkeyHex: ephemeralPublicKey,
        wrapNonceHex: wrap.nonce,
        wrapCiphertextHex: wrap.ciphertext,
      });
    } catch (e) {
      console.warn('[crypto] could not sign the new self key (publishing it unsigned):', errorLine(e));
    }
  }

  const userPseudonym = ownerUserId ? deriveUserPseudonymFromKey(selfKey, ownerUserId) : '';
  const sealed = ownerUserId && opts.pqSeal ? sealPersonalKeyCopy(selfKey, ownerUserId) : null;
  return {
    encryptedSelfKey: wrap, ephemeralPublicKey, wrapSignature, userPseudonym,
    ...(sealed ? { pqWrap: sealed.pqWrapHex, pqWrapSignature: sealed.pqWrapSignatureHex } : {}),
    ...(sealed?.pqWrapSignatureMldsaHex ? { pqWrapSignatureMldsa: sealed.pqWrapSignatureMldsaHex } : {}),
  };
}

/**
 * Install the pending self key, now that the server holds it too.
 *
 * Returns false when there is nothing pending (a double commit, or a commit
 * after a discard), so a caller that has lost track cannot silently believe a
 * key is loaded when none is.
 */
export function commitSelfKey(): boolean {
  if (!pendingSelfKey) return false;
  const key = pendingSelfKey;
  pendingSelfKey = null;
  // storeSelfKey erases whatever was in the slot before taking the new one.
  storeSelfKey(key);
  return true;
}

/**
 * Throw away a pending self key the server did not accept.
 *
 * Idempotent, and safe to call when nothing is pending. After this the browser
 * has no self key rather than one nobody else holds: the account's personal
 * locations are sealed under the key the server kept, and this browser cannot
 * open or add to them until it obtains that one.
 */
export function discardSelfKey(): void {
  secureErase(pendingSelfKey);
  pendingSelfKey = null;
}

/**
 * Store a self key from the server (when key already exists on server).
 * Securely erases any existing key before storing the new one.
 */
export function storeSelfKey(circleKey: Uint8Array): void {
  // Our own key, accepted by the server: it replaces whatever self key was
  // held and is what later loads must see again. installKeyVersion erases the
  // bytes it replaces, so a different key in use is first kept to read with,
  // retired below version 1, and never taken back: what it sealed stays
  // readable here.
  const replaced = circleKeyVersions.get(SELF_CIRCLE_ID)?.get(SELF_KEY_VERSION);
  if (replaced && !(replaced.length === circleKey.length && sodium?.memcmp(replaced, circleKey))) {
    const state = loadPersonalCopyState();
    const commit = keyCommitment(replaced);
    state.retired = [...state.retired.filter((c) => c !== commit), commit].slice(-20);
    savePersonalCopyState(state);
    retireSelfKey(new Uint8Array(replaced));
  }
  installKeyVersion(SELF_CIRCLE_ID, SELF_KEY_VERSION, circleKey);
}

/**
 * Encrypt data with a circle's key.
 */
export function encryptData(circleId: string, plaintext: string): EncryptedData {
  if (!sodium) throw new Error('Crypto not initialized');

  const circleKey = circleKeys.get(circleId);
  if (!circleKey) {
    throw new Error(`Circle key not found: ${circleId}`);
  }

  const nonce = sodium.randombytes_buf(24);
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    sodium.from_string(plaintext),
    null,
    null,
    nonce,
    circleKey
  );

  return {
    nonce: sodium.to_hex(nonce),
    ciphertext: sodium.to_hex(ciphertext),
  };
}

/**
 * BLAKE3 keyed-hash of an event type under the circle key. Matches the mobile
 * SDK's CryptoManager.compute_event_type_hash exactly
 * (`blake3::keyed_hash(circle_key_32, event_type_bytes)`), so a client can
 * report an event (e.g. destination "arrival", boundary "enter"/"exit") with a
 * routing tag: the server can match and record it, and cannot tell the type from
 * it without the circle key.
 */
export function computeEventTypeHash(circleId: string, eventType: string): string {
  if (!sodium) throw new Error('Crypto not initialized');
  const circleKey = circleKeys.get(circleId);
  if (!circleKey) {
    throw new Error(`Circle key not found: ${circleId}`);
  }
  if (circleKey.length !== 32) {
    throw new Error('Circle key must be 32 bytes for keyed BLAKE3 hash');
  }
  const digest = blake3KeyedHash(circleKey, new TextEncoder().encode(eventType));
  return sodium.to_hex(digest);
}

/**
 * Detect if a string is hex encoded (vs base64).
 * Hex only contains 0-9, a-f, A-F characters.
 */
function isHexEncoded(str: string): boolean {
  return /^[0-9a-fA-F]+$/.test(str);
}

/**
 * Decode a string from either hex or base64 format.
 */
function decodeEncrypted(str: string): Uint8Array {
  if (!sodium) throw new Error('Crypto not initialized');
  if (isHexEncoded(str)) {
    return sodium.from_hex(str);
  }
  // Assume base64 if not hex
  return sodium.from_base64(str, sodium.base64_variants.ORIGINAL);
}

/**
 * Turn decrypted plaintext bytes into the string every caller in this app
 * expects.
 *
 * Almost every plaintext we seal is a UTF-8 document: JSON, a number, an id. The
 * one exception is a location, whose plaintext is the packed binary form in
 * `locationCodec.ts` (18-35 bytes instead of 170-240 bytes of JSON). Those bytes
 * are not text: `sodium.to_string` would turn them into replacement characters,
 * irreversibly.
 *
 * A packed payload starts with a byte that cannot begin valid UTF-8, so the two
 * forms are unambiguous. Detecting it here, at the single point where bytes
 * become a string, means every caller (the map stores, the history views, SOS,
 * check-ins, destinations, the export modal) works on a JSON string and never
 * has to handle the packed form.
 *
 * This is a plaintext-format concern only. It does not touch keys, nonces, AAD or
 * which ciphertext is opened.
 */
function plaintextToString(plaintext: Uint8Array): string {
  if (isPackedLocation(plaintext)) {
    return packedLocationToJson(plaintext);
  }
  if (!sodium) throw new Error('Crypto not initialized');
  return sodium.to_string(plaintext);
}

// =============================================================================
// Per-place key envelope encryption
//
// Each place gets a fresh random place_key. Encrypted_* fields on the place
// are encrypted under the place_key. The place_key itself is wrapped under
// the user's self-key (owner) and under each sharing circle's key (one wrap
// per place_shares row). The same row decrypts for owner and circle members.
//
// Domain-separation AAD: every place_key wrap and every v1 place-field
// ciphertext is bound to a fixed AAD string in the AEAD authentication.
// Same value used by mobile-sdk's wrap_place_key / encrypt_with_place_key.
// AEAD tag verification fails closed if the AAD doesn't match, so a
// blob from another context (location msg_key wrap, session key wrap)
// can't be substituted into a place row even if the underlying circle
// key is correct.
// =============================================================================
const AAD_PLACE_KEY_WRAP = new TextEncoder().encode('pingolin/v1/place_key');
const AAD_PLACE_FIELD = new TextEncoder().encode('pingolin/v1/place_field');

// ── AAD v2: context-bound ciphertext ────────────────────────────────────────
// Deterministic length-prefixed TLV hashed to 32 bytes with per-payload domain
// separation. MUST stay byte-identical to mobile-sdk crypto.rs aad_v2_context /
// place_field_aad_v2: after a mismatch, no other client can open it. Layout:
// LP(container) || u32_le(key_version) || LP(id) || LP(extra), where LP(x) =
// u16_le(len) || bytes.
export function aadV2Context(
  domain: string,
  container: string,
  keyVersion: number,
  id: string,
  extra: string,
): Uint8Array {
  const contextKey = blake3DeriveKey('pingolin.aad.v2.context', new TextEncoder().encode(domain));
  const enc = new TextEncoder();
  const parts: number[] = [];
  const lp = (s: string) => {
    const b = enc.encode(s);
    parts.push(b.length & 0xff, (b.length >> 8) & 0xff); // u16 LE length prefix
    for (const x of b) parts.push(x);
  };
  lp(container);
  // u32 LE key_version
  parts.push(
    keyVersion & 0xff,
    (keyVersion >> 8) & 0xff,
    (keyVersion >> 16) & 0xff,
    (keyVersion >> 24) & 0xff,
  );
  lp(id);
  lp(extra);
  return blake3KeyedHash(contextKey, new Uint8Array(parts));
}

// Place-field AAD v2: binds the immutable field tag (name/location/address/
// notes/…), NOT place_id (unassigned at create; the per-place key already
// separates places, so field confusion is the residual gap). Parity vector
// locked in the Rust test place_aad_v2_cross_language_vector:
//   placeFieldAadV2("name") === dce3922c84d3d8c5b115bab227fe56d391919c00ff693bada9f3812c8c7b5133
function placeFieldAadV2(fieldTag: string): Uint8Array {
  return aadV2Context('pingolin.aad.v2.place', '', 0, '', fieldTag);
}

// Circle-field AAD v2: binds a circle-key ciphertext to its circle + field tag
// (name/timestamp/user_id/device_id/event_type/…). Parity vector locked in
// the Rust test circle_field_aad_v2_cross_language_vector:
//   circleFieldAadV2("11111111-1111-1111-1111-111111111111","name")
//     === d0deb693043120a8aaf335445338546cd5f9c2e7330fae2881e42bffc020fb04
function circleFieldAadV2(circleId: string, fieldTag: string): Uint8Array {
  return aadV2Context('pingolin.aad.v2.circle_field', circleId, 0, '', fieldTag);
}

// Circle-field AAD for a circle's "name" and for everything else. A new circle's
// name is encrypted under a throwaway `temp_<nonce>` circle id before the server
// assigns the real one (finalizeCircleCreation only remaps the key, it can't
// re-seal), so an AAD bound to that id would never match afterwards and the
// circle would show as "Encrypted Circle". That name is therefore bound to the
// field only (empty circleId), like place fields: the per-circle key already
// scopes it. MUST match Rust circle_field_aad_v2_for. Parity vector
// locked in the Rust test circle_name_aad_v2_is_field_only_and_vectored:
//   circleFieldAadV2('', 'name')
//     === 7e7b1066902e1ae6cbcbbe83faaf2e421119d5195af7f86b053bacc112fd2bf0
// Write-side AAD. Only a name sealed during circle creation, under a `temp_` id,
// is field-only. Every other write stays id-bound, including place names (tag
// 'name' under a real circleId) and circle renames, so sealed place names and
// their geofence alerts keep working. Real UUIDs never start with 'temp_'.
// Mirrors Rust circle_field_write_aad_v2 byte-for-byte.
function circleFieldWriteAadV2(circleId: string, fieldTag: string): Uint8Array {
  return fieldTag === 'name' && circleId.startsWith('temp_')
    ? circleFieldAadV2('', fieldTag)
    : circleFieldAadV2(circleId, fieldTag);
}

// Read-side candidate AADs (tried in order, then the v1 empty-AAD fallback). For
// 'name' accept both field-only (temp-created circle names) AND id-bound (place
// names, renames, window-sealed names); other fields id-bound only. Mirrors Rust
// circle_field_read_aads_v2.
function circleFieldReadAadsV2(circleId: string, fieldTag: string): Uint8Array[] {
  return fieldTag === 'name'
    ? [circleFieldAadV2('', fieldTag), circleFieldAadV2(circleId, fieldTag)]
    : [circleFieldAadV2(circleId, fieldTag)];
}

// Location-envelope payload AAD v2: binds the envelope-encrypted location
// ciphertext to the location domain. The per-message msg_key is random and
// never reused, so a swapped (wrap, payload) pair already fails at the payload
// AEAD; this adds domain separation. Parity vector locked in the Rust test
// location_aad_v2_cross_language_vector:
//   locationAadV2() === 4924f6d7049bfe7e0b80767e0b68c45a3b54ee0d33612d720c485aede8b17ac6
function locationAadV2(): Uint8Array {
  return aadV2Context('pingolin.aad.v2.location', '', 0, '', '');
}

// Msg-key-wrap AAD v2: binds a wrapped msg_key to the target it was wrapped
// for. Parity vector locked in the Rust test location_aad_v2_cross_language_vector:
//   msgKeyWrapAadV2("11111111-1111-1111-1111-111111111111")
//     === ef0100b3f0ede73eb6bdc418663db2f49bbd95e1d121b18976565c979fb4bf97
function msgKeyWrapAadV2(targetId: string): Uint8Array {
  return aadV2Context('pingolin.aad.v2.msg_key_wrap', targetId, 0, '', '');
}

// The AADs of a profile picture and of its key's two wraps. Each has its own
// domain, so none opens as another, and each binds everything that says whose
// picture it is: the owner, the picture's id, and for a circle's wrap the circle
// and the version of the circle key that wraps it. Ids in their canonical
// spelling. MUST stay byte-identical to mobile-sdk crypto.rs avatar_image_aad /
// avatar_wrap_circle_aad / avatar_wrap_owner_aad. Parity vectors locked in the
// Rust test avatar_aad_cross_language_vector and in crypto.aad.test.ts.
function avatarImageAad(ownerUserId: string, avatarId: string): Uint8Array {
  return aadV2Context('pingolin.aad.v2.avatar_image', ownerUserId, 0, avatarId, '');
}

function avatarWrapCircleAad(circleId: string, keyVersion: number, ownerUserId: string, avatarId: string): Uint8Array {
  return aadV2Context('pingolin.aad.v2.avatar_wrap_circle', circleId, keyVersion, ownerUserId, avatarId);
}

function avatarWrapOwnerAad(ownerUserId: string, avatarId: string): Uint8Array {
  return aadV2Context('pingolin.aad.v2.avatar_wrap_owner', ownerUserId, 0, ownerUserId, avatarId);
}

// Sender binding: location AAD v3 binds the location payload AEAD to the
// sender's per-circle user pseudonym (in the container slot, like
// msgKeyWrapAadV2 binds target_id), so the server can drop or
// reorder a row but can't re-attribute it to a different user: the reader derives
// the claimed pseudonym from the user_id it resolves the row to and the sender
// bound its own, so any relabel fails the AEAD tag. Same TLV framing as
// aadV2Context, new domain, key_version/id/extra stay 0/empty. MUST stay
// byte-identical to mobile-sdk crypto.rs location_aad_v3. Parity vector locked in
// the Rust test location_aad_v3_cross_language_vector (user pseudonym "testpseudo123"):
//   locationAadV3("testpseudo123") === 712a74a6dd5e773df27e1408c00190b8ea0e7fd4dbe4b61dbce768ff856c631e
export function locationAadV3(senderPseudonym: string): Uint8Array {
  return aadV2Context('pingolin.aad.v3.location', senderPseudonym, 0, '', '');
}

// Sender binding: derive a user's per-circle pseudonym from the active circle
// key + user id. Mirrors Rust pingolin_crypto::privacy::derive_user_pseudonym (and
// the SDK's CryptoManager::derive_user_pseudonym, which also keys off the active
// circle key): BLAKE3 derive_key under "pingolin.privacy.pseudonym.user.v2" over
// circle_key||user_id, first 16 bytes hex-encoded. Returns null when we hold no
// key for the circle.
//
// NOTE: this derivation from the active key is for what the browser sends or looks up
// under the key in use (check-ins, alert rules). Location reads don't use it: the v3
// readers (tryDecryptLocationV3 / …WithSessionKey / tryEnvelopeDecryptLocationV3)
// re-derive the pseudonym per held circle-key version via deriveUserPseudonymFromKey, so
// a row sealed under a superseded version still verifies after a circle-key rotation
// (mirroring mobile-sdk's *_for_user variants). With the active key alone every such row
// would be dropped.
export function deriveUserPseudonym(circleId: string, userId: string): string | null {
  if (!sodium) throw new Error('Crypto not initialized');
  const circleKey = circleKeys.get(circleId);
  if (!circleKey) return null;
  return deriveUserPseudonymFromKey(circleKey, userId);
}

// Raw pseudonym construction, split out from `deriveUserPseudonym` so the
// cross-language parity vector can pin it directly with a fixed circle key (no
// store lookup). track-web is the only reimplementation of this derivation (Android
// and iOS call the SDK's Rust), so the vitest over this function is what pins
// Rust<->TS. BLAKE3 derive_key under "pingolin.privacy.pseudonym.user.v2" over
// raw_32B_circle_key || utf8(user_id), lowercase-hex of the first 16 bytes. MUST
// stay byte-identical to Rust pingolin_crypto::privacy::derive_user_pseudonym.
export function deriveUserPseudonymFromKey(circleKey: Uint8Array, userId: string): string {
  if (!sodium) throw new Error('Crypto not initialized');
  const userIdBytes = new TextEncoder().encode(userId);
  const keyMaterial = new Uint8Array(circleKey.length + userIdBytes.length);
  keyMaterial.set(circleKey, 0);
  keyMaterial.set(userIdBytes, circleKey.length);
  const hash = blake3DeriveKey('pingolin.privacy.pseudonym.user.v2', keyMaterial);
  return bytesToHex(hash.slice(0, 16));
}

/**
 * Generate a fresh 256-bit symmetric key for a place. Returned as a 64-char
 * lowercase hex string. Caller is responsible for not logging it.
 */
export function generatePlaceKey(): string {
  if (!sodium) throw new Error('Crypto not initialized');
  return sodium.to_hex(sodium.randombytes_buf(32));
}

/**
 * Wrap a place_key under a target's symmetric key (circle key or self key).
 * Returns the (wrappedKey, wrappedKeyNonce) pair the server's
 * /api/v1/places/:id/share endpoint and `places.wrapped_key` column expect.
 */
export function wrapPlaceKey(targetId: string, placeKeyHex: string): { wrappedKey: string; wrappedKeyNonce: string } {
  if (!sodium) throw new Error('Crypto not initialized');
  const targetKey = circleKeys.get(targetId);
  if (!targetKey) throw new Error(`Target key not found: ${targetId}`);
  const placeKey = sodium.from_hex(placeKeyHex);
  if (placeKey.length !== 32) throw new Error('place_key must be 32 bytes');

  const nonce = sodium.randombytes_buf(24);
  const wrapped = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    placeKey, AAD_PLACE_KEY_WRAP, null, nonce, targetKey,
  );
  return { wrappedKey: sodium.to_hex(wrapped), wrappedKeyNonce: sodium.to_hex(nonce) };
}

/**
 * Unwrap a place_key. Tries each known key version newest-first so a wrap
 * issued under an older circle key still decrypts. Returns the place_key
 * as a 64-char hex string.
 */
export function unwrapPlaceKey(
  targetId: string,
  wrappedKey: string,
  wrappedKeyNonce: string,
): string {
  if (!sodium) throw new Error('Crypto not initialized');
  const nonce = decodeEncrypted(wrappedKeyNonce);
  const ciphertext = decodeEncrypted(wrappedKey);

  const keys = circleKeyChains.get(targetId) || [];
  const currentKey = circleKeys.get(targetId);
  if (currentKey && keys.length === 0) keys.push(currentKey);
  if (keys.length === 0) throw new Error(`Target key not found: ${targetId}`);

  for (const key of keys) {
    try {
      const plain = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null, ciphertext, AAD_PLACE_KEY_WRAP, nonce, key,
      );
      if (plain && plain.length === 32) return sodium.to_hex(plain);
    } catch {
      continue;
    }
  }
  throw new Error('unwrapPlaceKey: decryption failed with all key versions');
}

// Whether place and circle fields are written under the v2 AAD (true) or the
// v1 AAD; readers take both. Mirrors mobile-sdk's AAD_V2_WRITE_ENABLED.
const AAD_V2_WRITE_ENABLED = true;

/**
 * AAD v2 place-field encrypt. `fieldTag` is the immutable field name
 * (name/location/address/notes/…) and MUST match the tag the reader passes and
 * the mobile client. Writes v1 (static AAD_PLACE_FIELD) while
 * AAD_V2_WRITE_ENABLED is off; decryptWithPlaceKeyV2 reads both. Binds the
 * field, not place_id: the per-place key already separates places.
 */
export function encryptWithPlaceKeyV2(placeKeyHex: string, plaintext: string, fieldTag: string): EncryptedData {
  if (!sodium) throw new Error('Crypto not initialized');
  const placeKey = sodium.from_hex(placeKeyHex);
  if (placeKey.length !== 32) throw new Error('place_key must be 32 bytes');
  const nonce = sodium.randombytes_buf(24);
  const aad = AAD_V2_WRITE_ENABLED ? placeFieldAadV2(fieldTag) : AAD_PLACE_FIELD;
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    sodium.from_string(plaintext), aad, null, nonce, placeKey,
  );
  return { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ciphertext) };
}

/**
 * AAD v2 place-field decrypt: try the v2 field-bound AAD, then fall back to the
 * v1 static AAD so legacy ciphertext still reads. libsodium throws on tag
 * mismatch, so each attempt is guarded; a field-swapped v2 ciphertext fails both
 * → rejected.
 */
export function decryptWithPlaceKeyV2(placeKeyHex: string, encryptedData: EncryptedData, fieldTag: string): string {
  if (!sodium) throw new Error('Crypto not initialized');
  // Capture the non-null instance so the tryAad closure below keeps the
  // narrowing (TS doesn't carry the guard into a nested closure).
  const s = sodium;
  const placeKey = s.from_hex(placeKeyHex);
  if (placeKey.length !== 32) throw new Error('place_key must be 32 bytes');
  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);
  const tryAad = (aad: Uint8Array): string | null => {
    try {
      const plain = s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, placeKey);
      return plain ? s.to_string(plain) : null;
    } catch {
      return null;
    }
  };
  const v2 = tryAad(placeFieldAadV2(fieldTag));
  if (v2 !== null) return v2;
  const v1 = tryAad(AAD_PLACE_FIELD);
  if (v1 !== null) return v1;
  throw new Error('decryptWithPlaceKeyV2: decryption failed');
}

// =============================================================================
// Profile pictures (avatars). Mirrors mobile-sdk's seal_avatar / open_avatar and
// wrap_/unwrap_avatar_key_for_circle / _for_self.
//
// Each picture has its own random 256-bit key and its own id. The picture is
// sealed once under that key; the key is wrapped under each circle's key in use,
// for that circle's members, and under the personal key, for the owner. The
// server stores ciphertext only. The AADs bind a picture to its owner and its
// id, and a wrap to its circle, key version, owner and picture, so the server
// can't serve one person's picture as another's, nor move a wrap. Every byte
// field is a Uint8Array here; base64 is the API's.
// =============================================================================

/** A picture sealed under its key: what the server stores. */
export interface AvatarSealed {
  /** 24 bytes, random. */
  nonce: Uint8Array;
  /** The picture's ciphertext with its 16-byte tag. */
  ciphertext: Uint8Array;
}

/** A picture's key wrapped for a circle's members or for its owner: what the server stores. */
export interface AvatarKeyWrap {
  /** The circle key version the wrap is under; 0 for the owner's wrap. */
  keyVersion: number;
  /** 24 bytes, random. */
  nonce: Uint8Array;
  /** The wrapped 32-byte key with its 16-byte tag: 48 bytes. */
  wrapped: Uint8Array;
}

/** The most a sealed picture may be, its tag included. */
const MAX_AVATAR_CIPHERTEXT_BYTES = 131072;
const AEAD_TAG_BYTES = 16;

/** A circle's id in its canonical spelling; the personal key's slot, in any spelling, is no circle. */
function avatarCircleId(circleId: string): string {
  if (namesPersonalSlot(circleId)) throw new Error("the personal key's slot is no circle: no picture is shared with it");
  return canonicalId(circleId);
}

/** An avatar key's 32 bytes from its 64 hex characters; the caller erases them. */
function avatarKeyFromHex(avatarKeyHex: string): Uint8Array {
  if (!sodium) throw new Error('Crypto not initialized');
  if (!/^[0-9a-f]{64}$/i.test(avatarKeyHex)) throw new Error('an avatar key is 64 hex characters');
  return sodium.from_hex(avatarKeyHex);
}

/** Wrap an avatar key under `key`, which is never erased here: it is a held one. */
function sealAvatarKey(key: Uint8Array, avatarKeyHex: string, aad: Uint8Array): { nonce: Uint8Array; wrapped: Uint8Array } {
  if (!sodium) throw new Error('Crypto not initialized');
  const avatarKey = avatarKeyFromHex(avatarKeyHex);
  try {
    const nonce = sodium.randombytes_buf(24);
    return { nonce, wrapped: sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(avatarKey, aad, null, nonce, key) };
  } finally {
    secureErase(avatarKey);
  }
}

/** Open a wrapped avatar key with `key`, as 64 hex characters; throws on a wrong length or a tag that fails. */
function openAvatarKey(key: Uint8Array, nonce: Uint8Array, wrapped: Uint8Array, aad: Uint8Array): string {
  if (!sodium) throw new Error('Crypto not initialized');
  if (nonce.length !== 24) throw new Error('a nonce is 24 bytes');
  if (wrapped.length !== 32 + AEAD_TAG_BYTES) throw new Error(`a wrapped avatar key is ${32 + AEAD_TAG_BYTES} bytes`);
  const avatarKey = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, wrapped, aad, nonce, key);
  try {
    return sodium.to_hex(avatarKey);
  } finally {
    secureErase(avatarKey);
  }
}

/** A fresh 256-bit key for one picture, as 64 lowercase hex characters. A new picture gets a new key. Never logged. */
export function generateAvatarKey(): string {
  if (!sodium) throw new Error('Crypto not initialized');
  const key = sodium.randombytes_buf(32);
  try {
    return sodium.to_hex(key);
  } finally {
    secureErase(key);
  }
}

/** Seal a picture (1 to 131056 bytes) under its key, bound to its owner and its id. */
export function sealAvatar(avatarKeyHex: string, ownerUserId: string, avatarId: string, image: Uint8Array): AvatarSealed {
  if (!sodium) throw new Error('Crypto not initialized');
  const aad = avatarImageAad(canonicalId(ownerUserId), canonicalId(avatarId));
  if (image.length < 1 || image.length > MAX_AVATAR_CIPHERTEXT_BYTES - AEAD_TAG_BYTES) {
    throw new Error(`a picture is 1 to ${MAX_AVATAR_CIPHERTEXT_BYTES - AEAD_TAG_BYTES} bytes`);
  }
  const key = avatarKeyFromHex(avatarKeyHex);
  try {
    const nonce = sodium.randombytes_buf(24);
    return { nonce, ciphertext: sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(image, aad, null, nonce, key) };
  } finally {
    secureErase(key);
  }
}

/**
 * Open a picture sealed by `sealAvatar`: only as this owner's and under this
 * id. Throws otherwise; a ciphertext over 131072 bytes is refused unopened.
 */
export function openAvatar(
  avatarKeyHex: string, ownerUserId: string, avatarId: string, nonce: Uint8Array, ciphertext: Uint8Array,
): Uint8Array {
  if (!sodium) throw new Error('Crypto not initialized');
  const aad = avatarImageAad(canonicalId(ownerUserId), canonicalId(avatarId));
  if (nonce.length !== 24) throw new Error('a nonce is 24 bytes');
  if (ciphertext.length <= AEAD_TAG_BYTES || ciphertext.length > MAX_AVATAR_CIPHERTEXT_BYTES) {
    throw new Error(`a sealed picture is ${AEAD_TAG_BYTES + 1} to ${MAX_AVATAR_CIPHERTEXT_BYTES} bytes`);
  }
  const key = avatarKeyFromHex(avatarKeyHex);
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, key);
  } finally {
    secureErase(key);
  }
}

/**
 * Wrap a picture's key for a circle's members under the circle key in use, as
 * the display name is sealed: a browser that is behind has none, and then
 * nothing is wrapped. Bound to the circle, that version, the owner and the
 * picture. Throws for the personal key's slot.
 */
export function wrapAvatarKeyForCircle(circleId: string, avatarKeyHex: string, ownerUserId: string, avatarId: string): AvatarKeyWrap {
  const id = avatarCircleId(circleId);
  const key = circleKeys.get(id);
  const keyVersion = getActiveKeyVersion(id);
  if (!key || keyVersion === null) throw new Error(`No key in use for circle ${id}`);
  const aad = avatarWrapCircleAad(id, keyVersion, canonicalId(ownerUserId), canonicalId(avatarId));
  return { keyVersion, ...sealAvatarKey(key, avatarKeyHex, aad) };
}

/**
 * Open a picture's key that a member wrapped for the circle, with the circle
 * key held at exactly `keyVersion`: no other version is tried. Throws when that
 * version isn't held, when nothing opens, and for the personal key's slot.
 */
export function unwrapAvatarKeyForCircle(
  circleId: string, keyVersion: number, ownerUserId: string, avatarId: string, nonce: Uint8Array, wrapped: Uint8Array,
): string {
  const id = avatarCircleId(circleId);
  const key = keyVersion >= 1 ? circleKeyVersions.get(id)?.get(keyVersion) : undefined;
  if (!key) throw new Error(`No key held for circle ${id} at v${keyVersion}`);
  return openAvatarKey(key, nonce, wrapped, avatarWrapCircleAad(id, keyVersion, canonicalId(ownerUserId), canonicalId(avatarId)));
}

/** Wrap a picture's key for its owner, this account, under the personal key in use and only that. `keyVersion` is 0. */
export function wrapAvatarKeyForSelf(avatarKeyHex: string, ownerUserId: string, avatarId: string): AvatarKeyWrap {
  const key = circleKeys.get(SELF_CIRCLE_ID);
  if (!key) throw new Error('No personal key in use');
  const aad = avatarWrapOwnerAad(canonicalId(ownerUserId), canonicalId(avatarId));
  return { keyVersion: 0, ...sealAvatarKey(key, avatarKeyHex, aad) };
}

/**
 * Open the owner's own wrap (`wrapAvatarKeyForSelf`) with any personal key
 * held, the one in use first, then the retired ones. Throws when none opens it.
 */
export function unwrapAvatarKeyForSelf(ownerUserId: string, avatarId: string, nonce: Uint8Array, wrapped: Uint8Array): string {
  const aad = avatarWrapOwnerAad(canonicalId(ownerUserId), canonicalId(avatarId));
  let refused: unknown = new Error('No personal key held');
  for (const key of liveReadKeys(SELF_CIRCLE_ID)) {
    try {
      return openAvatarKey(key, nonce, wrapped, aad);
    } catch (err) {
      refused = err;
    }
  }
  throw refused;
}

/**
 * Decrypt data with a circle's key.
 */
export function decryptData(circleId: string, encryptedData: EncryptedData): string {
  if (!sodium) throw new Error('Crypto not initialized');

  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);

  // Try all key versions (current + previous from key chain)
  const keys = circleKeyChains.get(circleId) || [];
  const currentKey = circleKeys.get(circleId);
  if (currentKey && keys.length === 0) {
    keys.push(currentKey); // Fallback if chain wasn't imported
  }

  if (keys.length === 0) {
    throw new Error(`Circle key not found: ${circleId}`);
  }

  for (const key of keys) {
    try {
      const plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null, ciphertext, null, nonce, key
      );
      if (plaintext) return plaintextToString(plaintext);
    } catch {
      continue; // Try next key version
    }
  }

  throw new Error('Decryption failed with all key versions');
}

/**
 * Cross-rotation helper; mirrors mobile-sdk `try_v3_location_payload`. Tries the
 * v3 sender-bound payload for one (decryptKey, pseudonymKey) pair: derive the
 * sender's user pseudonym from `pseudonymKey` (a held circle-key version) via the
 * parity-locked `deriveUserPseudonymFromKey`, build `locationAadV3(pseudonym)`,
 * and AEAD-open the payload under `decryptKey`. Returns the plaintext JSON string
 * on an AEAD tag match (authentic → the caller commits, no legacy fallback) or
 * `null` on a tag miss (the caller tries the next circle-key version). Separating
 * `decryptKey` from `pseudonymKey` lets the session/envelope paths keep a fixed
 * decrypt key (resolved session key / unwrapped msg_key) while the pseudonym
 * varies across circle-key versions: the pseudonym is always a function of the
 * circle key, never the session/msg key.
 */
function tryV3LocationPayload(
  decryptKey: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  pseudonymKey: Uint8Array,
  userId: string,
): string | null {
  if (!sodium) throw new Error('Crypto not initialized');
  const pseudonym = deriveUserPseudonymFromKey(pseudonymKey, userId);
  const aad = locationAadV3(pseudonym);
  try {
    const plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, decryptKey);
    if (plaintext) return plaintextToString(plaintext);
  } catch {
    /* AEAD tag miss under this version's pseudonym → null (caller tries next) */
  }
  return null;
}

/**
 * Reader (circle-key half), cross-rotation-safe: decrypt a location payload under
 * the sender-bound v3 AAD, re-deriving the claimed user pseudonym per held
 * circle-key version (deriving from the active key only would drop a row sealed
 * under a now-superseded version after any rotation). For each held version the
 * pseudonym is derived from that version's key and the payload is opened under the
 * same key. Returns the plaintext JSON on the first AEAD tag match, which proves
 * the server did not relabel this row to a different user, or `null` on a total
 * miss so the caller can fall back to the legacy unbound decrypt. Never throws on a
 * tag mismatch (a `null` return is the fallback signal). `userId` is the row's
 * resolved+attributed user id (the same id the sender's derive_user_pseudonym bound
 * at encrypt time). Mirrors mobile-sdk decrypt_location_bound_for_user.
 */
export function tryDecryptLocationV3(
  circleId: string,
  encryptedData: EncryptedData,
  userId: string,
): string | null {
  if (!sodium) throw new Error('Crypto not initialized');
  const keys = circleKeyChains.get(circleId) || [];
  const currentKey = circleKeys.get(circleId);
  if (currentKey && keys.length === 0) keys.push(currentKey);
  if (keys.length === 0) return null;

  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);
  // Per-version: decrypt key === pseudonym-source key === this circle-key version.
  for (const key of keys) {
    const v3 = tryV3LocationPayload(key, nonce, ciphertext, key, userId);
    if (v3 !== null) return v3;
  }
  return null;
}

/**
 * Reader (session-key half), cross-rotation-safe: decrypt a location payload
 * under the sender-bound v3 AAD with a cached session key. The session key is the
 * fixed decrypt key (it seals the payload); the claimed pseudonym is always a
 * function of the circle key, so we re-derive it per held circle-key version and
 * try each: a row bound under a now-superseded version still verifies after a
 * rotation (deriving from the active key only would drop it). Returns the
 * plaintext JSON on the first tag match or `null` to fall back to the legacy
 * empty-AAD session decrypt. `userId` is the row's resolved+attributed user id.
 * Mirrors mobile-sdk decrypt_location_with_session_key_bound_for_user (session
 * half).
 */
export function tryDecryptLocationV3WithSessionKey(
  circleId: string,
  sessionKeyId: string,
  encryptedData: EncryptedData,
  userId: string,
): string | null {
  if (!sodium) throw new Error('Crypto not initialized');
  const sessionKey = heldSessionKey(circleId, sessionKeyId)?.key;
  if (!sessionKey) return null;
  const keys = circleKeyChains.get(circleId) || [];
  const currentKey = circleKeys.get(circleId);
  if (currentKey && keys.length === 0) keys.push(currentKey);
  if (keys.length === 0) return null;

  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);
  // Fixed decrypt key (the session key); pseudonym varies per circle-key version.
  for (const ck of keys) {
    const v3 = tryV3LocationPayload(sessionKey, nonce, ciphertext, ck, userId);
    if (v3 !== null) return v3;
  }
  return null;
}

/**
 * AAD v2 circle-field encrypt. `fieldTag` is the immutable field name and MUST
 * match the reader's tag + the mobile client. Writes v1 (empty AAD) while
 * AAD_V2_WRITE_ENABLED is off; decryptDataV2 reads both.
 */
export function encryptDataV2(circleId: string, plaintext: string, fieldTag: string): EncryptedData {
  if (!sodium) throw new Error('Crypto not initialized');
  return encryptBytesV2(circleId, sodium.from_string(plaintext), fieldTag);
}

/**
 * Byte-level core of `encryptDataV2`. Identical key, nonce and AAD handling, but
 * it takes bytes instead of a string, so a caller sealing a packed location
 * (binary, not text) shares the exact same AAD selection rather than repeating it.
 */
function encryptBytesV2(circleId: string, plaintext: Uint8Array, fieldTag: string): EncryptedData {
  if (!sodium) throw new Error('Crypto not initialized');
  const circleKey = circleKeys.get(circleId);
  if (!circleKey) throw new Error(`Circle key not found: ${circleId}`);
  const nonce = sodium.randombytes_buf(24);
  const aad = AAD_V2_WRITE_ENABLED ? circleFieldWriteAadV2(circleId, fieldTag) : null;
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    plaintext, aad, null, nonce, circleKey,
  );
  return { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ciphertext) };
}

// Mirrors mobile-sdk's PACKED_LOCATION_WRITE_ENABLED. `false` writes the legacy
// JSON document instead; readers accept both either way, so flipping it back off
// is the rollback lever. Only the plaintext bytes are affected, never a key, a
// nonce or an AAD.
const PACKED_LOCATION_WRITE_ENABLED = true;

/**
 * Seal a location under a circle key, with the packed plaintext.
 *
 * The web writes far fewer locations than the phones do (a check-in's attached
 * position; the browser never uploads a location fix of its own), but it uses the
 * same plaintext format so a phone and a browser always agree on what a location
 * looks like. `fieldTag` picks the AAD exactly as `encryptDataV2` would.
 */
export function encryptLocationV2(
  circleId: string,
  location: LocationInput,
  fieldTag: string = 'location',
): EncryptedData {
  if (!sodium) throw new Error('Crypto not initialized');
  const plaintext = PACKED_LOCATION_WRITE_ENABLED
    ? encodeLocation(location)
    : sodium.from_string(
        JSON.stringify({
          latitude: location.latitude,
          longitude: location.longitude,
          altitude: location.altitude ?? null,
          speed: location.speed ?? null,
          heading: location.heading ?? null,
          accuracy: location.accuracy ?? null,
          timestamp: location.timestamp,
          battery_level: location.battery_level ?? null,
          is_charging: location.is_charging ?? null,
        }),
      );
  return encryptBytesV2(circleId, plaintext, fieldTag);
}

/**
 * AAD v2 circle-field decrypt: try the v2 circle+field AAD across all key
 * versions, then fall back to the v1 empty AAD so legacy ciphertext still
 * reads. A relabelled/field-swapped v2 ciphertext fails both → rejected.
 */
export function decryptDataV2(circleId: string, encryptedData: EncryptedData, fieldTag: string): string {
  return decryptDataV2With(liveReadKeys(circleId), circleId, encryptedData, fieldTag);
}

/**
 * Every key a read of a circle may open with here: every version held,
 * newest first, else the one in use.
 */
function liveReadKeys(circleId: string): Uint8Array[] {
  const keys = [...(circleKeyChains.get(circleId) ?? [])];
  const currentKey = circleKeys.get(circleId);
  if (currentKey && keys.length === 0) keys.push(currentKey);
  return keys;
}

/**
 * A circle field opened only with the key in use (the version the circle's
 * records accepted, or the active legacy version), and only while that key is
 * `version`, the one a rotation replaces: never an older version a removed
 * member still holds, nor the highest one accepted below the circle's while
 * this browser is behind it. Looked up by the canonical id; the personal
 * key's slot is no circle. Throws when no such key is in use or it doesn't
 * open the field.
 */
export function decryptCircleFieldInUse(circleId: string, version: number, encryptedData: EncryptedData, fieldTag: string): string {
  const id = circleIdFromServer(circleId);
  const key = id === null ? undefined : circleKeys.get(id);
  if (id === null || !key || activeVersions.get(id) !== version) {
    throw new Error(`No key in use at v${version} for circle ${circleId}`);
  }
  return decryptDataV2With([key], id, encryptedData, fieldTag);
}

/** `decryptDataV2` with exactly these keys, tried in order. */
function decryptDataV2With(keys: Uint8Array[], circleId: string, encryptedData: EncryptedData, fieldTag: string): string {
  if (!sodium) throw new Error('Crypto not initialized');
  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);
  if (keys.length === 0) throw new Error(`Circle key not found: ${circleId}`);
  const aads: (Uint8Array | null)[] = [...circleFieldReadAadsV2(circleId, fieldTag), null];
  for (const aad of aads) {
    for (const key of keys) {
      try {
        const plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, key);
        if (plaintext) return plaintextToString(plaintext);
      } catch {
        continue;
      }
    }
  }
  throw new Error('decryptDataV2: decryption failed with all key versions');
}

/** A session-key answer (GET /circles/{id}/session-keys/{id}): session_keys.rs SessionKeyResponse. */
export interface SessionKeyAnswer {
  session_key_id: string;
  encrypted_session_key: string;
  key_nonce: string;
  key_version: number;
}

/**
 * Import a peer session key into `circleId`'s cache, under the id the row named
 * (`requestedId`): an answer for any other id is refused. It opens only with
 * the circle key held at the version the answer names, and counts as that
 * version; no other version is tried. Upgrade-only, as sessionKeyCache says.
 * Throws when refused.
 */
export function importSessionKey(circleId: string, requestedId: string, answer: SessionKeyAnswer): void {
  if (!sodium) throw new Error('Crypto not initialized');
  const namespace = sessionKeyNamespace(circleId);
  if (namespace === null) throw new Error(`Session key refused: ${circleId} names no circle`);
  if (typeof answer.session_key_id !== 'string'
    || normalizeSessionKeyId(answer.session_key_id) !== normalizeSessionKeyId(requestedId)) {
    throw new Error('Session key refused: the answer is for another session key');
  }
  const version = answer.key_version;
  const circleKey = Number.isInteger(version) ? circleKeyVersions.get(namespace)?.get(version) : undefined;
  if (!circleKey) throw new Error(`Session key refused: no key held for ${circleId} at v${version}`);

  let sessionKey: Uint8Array;
  try {
    sessionKey = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null, decodeEncrypted(answer.encrypted_session_key), null, decodeEncrypted(answer.key_nonce), circleKey,
    );
  } catch {
    throw new Error('Failed to decrypt session key');
  }
  if (!sessionKey || sessionKey.length !== 32) throw new Error('Failed to decrypt session key');

  const cacheKey = `${namespace}|${normalizeSessionKeyId(requestedId)}`;
  const held = sessionKeyCache.get(cacheKey);
  if (held) {
    if (sodium.memcmp(held.key, sessionKey)) {
      secureErase(sessionKey);
      return;
    }
    if (version <= held.keyVersion) {
      secureErase(sessionKey);
      throw new Error(`Session key refused: another key is held under that id, opened at v${held.keyVersion}`);
    }
    secureErase(held.key);
  }
  sessionKeyCache.set(cacheKey, { key: sessionKey, keyVersion: version });
}

/** The session key `circleId` holds under `sessionKeyId`, if any. */
function heldSessionKey(circleId: string, sessionKeyId: string): HeldSessionKey | undefined {
  const cacheKey = sessionCacheKey(circleId, sessionKeyId);
  return cacheKey === null ? undefined : sessionKeyCache.get(cacheKey);
}

/**
 * Decrypt data using the session key `circleId` holds under `sessionKeyId`.
 */
export function decryptWithSessionKey(circleId: string, sessionKeyId: string, encryptedData: EncryptedData): string {
  if (!sodium) throw new Error('Crypto not initialized');

  const sessionKey = heldSessionKey(circleId, sessionKeyId)?.key;
  if (!sessionKey) throw new Error(`Session key not found: ${sessionKeyId}`);

  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);

  const plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null, ciphertext, null, nonce, sessionKey
  );

  if (!plaintext) throw new Error('Session key decryption failed');
  return plaintextToString(plaintext);
}

/**
 * Check if `circleId` holds a session key under `sessionKeyId`.
 */
export function hasSessionKey(circleId: string, sessionKeyId: string): boolean {
  return heldSessionKey(circleId, sessionKeyId) !== undefined;
}

/**
 * Envelope-encrypted payload fields (from Android SDK / mobile-sdk).
 * When present, the ciphertext is encrypted with a random msg_key,
 * and wrapped_msg_key contains msg_key encrypted with the circle/self key.
 */
export interface EnvelopeEncryptedData extends EncryptedData {
  wrapped_msg_key: string;       // hex-encoded wrapped msg_key
  wrapped_msg_key_nonce: string;  // hex-encoded nonce for the key wrap
}

/**
 * Decrypt envelope-encrypted data.
 *
 * Envelope encryption (used by mobile SDK):
 * 1. A random msg_key encrypts the actual data (XChaCha20-Poly1305)
 * 2. The msg_key is wrapped (encrypted) with the circle/self key (XChaCha20-Poly1305)
 *
 * This function unwraps the msg_key, then decrypts the ciphertext.
 */
export function envelopeDecryptData(
  circleId: string,
  encryptedData: EnvelopeEncryptedData
): string {
  return envelopeDecryptDataWith(liveReadKeys(circleId), circleId, encryptedData);
}

/** `envelopeDecryptData` with exactly these keys, tried in order. */
function envelopeDecryptDataWith(keys: Uint8Array[], circleId: string, encryptedData: EnvelopeEncryptedData): string {
  if (!sodium) throw new Error('Crypto not initialized');

  // Try all key versions to unwrap the msg_key
  if (keys.length === 0) throw new Error(`Circle key not found: ${circleId}`);

  const wrapNonce = decodeEncrypted(encryptedData.wrapped_msg_key_nonce);
  const wrappedKey = decodeEncrypted(encryptedData.wrapped_msg_key);

  // Try the v2 wrap AAD (per-target) first, then the v1 empty AAD, per key
  // version. envelopeDecryptData handles only location envelopes on web, so rows
  // written before v2 (empty AAD) are safe here: the v2 attempt fails and v1
  // opens them.
  const wrapV2Aad = msgKeyWrapAadV2(circleId);
  let msgKey: Uint8Array | null = null;
  for (const key of keys) {
    for (const ad of [wrapV2Aad, null] as (Uint8Array | null)[]) {
      try {
        const result = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
          null, wrappedKey, ad, wrapNonce, key
        );
        if (result && result.length === 32) { msgKey = result; break; }
      } catch { /* try next AAD / key version */ }
    }
    if (msgKey) break;
  }

  if (!msgKey) throw new Error('Failed to unwrap msg_key with any key version');

  // Step 2: Decrypt the ciphertext using the unwrapped msg_key
  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);

  // v2 location payload AAD first, then v1 empty AAD.
  let plaintext: Uint8Array | null = null;
  for (const ad of [locationAadV2(), null] as (Uint8Array | null)[]) {
    try {
      plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null, ciphertext, ad, nonce, msgKey
      );
      break;
    } catch { /* try next AAD */ }
  }

  // Securely erase msg_key from memory
  try {
    sodium.memzero(msgKey);
  } catch {
    // Best-effort cleanup
  }

  if (!plaintext) {
    throw new Error('Envelope decryption failed');
  }

  return plaintextToString(plaintext);
}

/**
 * Reader (envelope / wrapped-msg-key half), cross-rotation-safe: unwrap the
 * msg_key (unchanged: the wrap is target-bound, orthogonal to sender-binding)
 * then try to decrypt the payload under the sender-bound v3 AAD, re-deriving the
 * claimed pseudonym per held circle-key version and opening under the fixed
 * unwrapped msg_key. An envelope written under a now-superseded version still
 * verifies after a rotation (deriving from the active key only would drop it).
 * Returns the plaintext JSON on the first AEAD tag match, which proves the server
 * did not relabel this shared-location row to a different user, or `null` on any
 * miss (unwrap failure or a total v3 payload-tag miss) so the caller can fall
 * back to the legacy `envelopeDecryptData` (v2 locationAadV2 then v1 empty).
 * Never throws (a `null` return is the fallback signal). `userId` is the row's
 * resolved+attributed user id. Mirrors mobile-sdk
 * unwrap_and_decrypt_location_bound_for_user.
 */
export function tryEnvelopeDecryptLocationV3(
  circleId: string,
  encryptedData: EnvelopeEncryptedData,
  userId: string,
): string | null {
  if (!sodium) throw new Error('Crypto not initialized');
  const keys = circleKeyChains.get(circleId) || [];
  const currentKey = circleKeys.get(circleId);
  if (currentKey && keys.length === 0) keys.push(currentKey);
  if (keys.length === 0) return null;

  const wrapNonce = decodeEncrypted(encryptedData.wrapped_msg_key_nonce);
  const wrappedKey = decodeEncrypted(encryptedData.wrapped_msg_key);

  // Unwrap the msg_key, as envelopeDecryptData does (v2 wrap AAD then v1, per
  // key version). The wrap is target-bound, never pseudonym-bound.
  const wrapV2Aad = msgKeyWrapAadV2(circleId);
  let msgKey: Uint8Array | null = null;
  for (const key of keys) {
    for (const ad of [wrapV2Aad, null] as (Uint8Array | null)[]) {
      try {
        const result = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, wrappedKey, ad, wrapNonce, key);
        if (result && result.length === 32) { msgKey = result; break; }
      } catch { /* try next AAD / key version */ }
    }
    if (msgKey) break;
  }
  if (!msgKey) return null;

  // Payload: v3 sender-bound AAD only, opened under the fixed unwrapped msg_key with
  // the pseudonym re-derived per circle-key version (first tag match commits). The
  // legacy v2/v1 payload decrypt is the caller's fallback (via envelopeDecryptData),
  // matching the SDK's order.
  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);
  let result: string | null = null;
  for (const ck of keys) {
    const v3 = tryV3LocationPayload(msgKey, nonce, ciphertext, ck, userId);
    if (v3 !== null) { result = v3; break; }
  }

  try { sodium.memzero(msgKey); } catch { /* best-effort cleanup */ }

  return result;
}

// -----------------------------------------------------------------------------
// Which key version opened it. A key a removed member
// still holds opens rows that look fresh, so these readers say which
// circle-key version opened what they return: the same keys, the same order
// (newest first) and the same AADs as the readers above. The rule for live
// data is the callers': a value is current only if isCurrentKeyVersion.
// -----------------------------------------------------------------------------

/** Every version held for a circle with its key, newest first: the order every reader tries them in. */
function heldVersionsNewestFirst(circleId: string): Array<[number, Uint8Array]> {
  return Array.from(circleKeyVersions.get(circleId)?.entries() ?? []).sort((a, b) => b[0] - a[0]);
}

/** A location payload opened, and the version whose key opened it. */
export interface OpenedPayload {
  json: string;
  /**
   * The payload's own key, the one that unwrapped its message key, or the one
   * its session key was opened under. A retired personal key is ≤ 0.
   */
  keyVersion: number;
  /** The v3 sender-bound AAD opened it: the server didn't relabel the row. */
  senderVerified: boolean;
}

/**
 * Open a location row's payload as the readers above do (an envelope by the
 * version that unwraps its message key, a "s:" row by the session key this
 * circle holds under that id, else directly; v3 (bound to `bindUserId`)
 * first, then legacy) and say which version opened it. Null when nothing
 * opens it (a "s:" row whose key isn't held here included).
 */
export function openLocationPayload(
  circleId: string,
  payload: { nonce: string; ciphertext: string; key_id?: string; wrapped_msg_key?: string; wrapped_msg_key_nonce?: string },
  bindUserId: string | null,
): OpenedPayload | null {
  if (!sodium) throw new Error('Crypto not initialized');
  const held = heldVersionsNewestFirst(circleId);
  const nonce = decodeEncrypted(payload.nonce);
  const ciphertext = decodeEncrypted(payload.ciphertext);
  const open = (key: Uint8Array, aad: Uint8Array | null): string | null => {
    try {
      const plaintext = sodium!.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, key);
      return plaintext ? plaintextToString(plaintext) : null;
    } catch {
      return null;
    }
  };
  const bound = (decryptKey: Uint8Array): string | null => {
    if (!bindUserId) return null;
    for (const [, pseudonymKey] of held) {
      const v3 = tryV3LocationPayload(decryptKey, nonce, ciphertext, pseudonymKey, bindUserId);
      if (v3 !== null) return v3;
    }
    return null;
  };

  if (payload.wrapped_msg_key && payload.wrapped_msg_key_nonce) {
    const wrapNonce = decodeEncrypted(payload.wrapped_msg_key_nonce);
    const wrappedKey = decodeEncrypted(payload.wrapped_msg_key);
    const wrapV2Aad = msgKeyWrapAadV2(circleId);
    for (const [keyVersion, key] of held) {
      let msgKey: Uint8Array | null = null;
      for (const ad of [wrapV2Aad, null] as (Uint8Array | null)[]) {
        try {
          const result = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, wrappedKey, ad, wrapNonce, key);
          if (result && result.length === 32) { msgKey = result; break; }
        } catch { /* try next AAD */ }
      }
      if (!msgKey) continue;
      // The first version that unwraps the message key decides, as envelopeDecryptData does.
      try {
        const v3 = bound(msgKey);
        if (v3 !== null) return { json: v3, keyVersion, senderVerified: true };
        for (const ad of [locationAadV2(), null] as (Uint8Array | null)[]) {
          const json = open(msgKey, ad);
          if (json !== null) return { json, keyVersion, senderVerified: false };
        }
        return null;
      } finally {
        secureErase(msgKey);
      }
    }
    return null;
  }

  if (payload.key_id && payload.key_id.startsWith('s:')) {
    const session = heldSessionKey(circleId, payload.key_id);
    if (!session) return null;
    const v3 = bound(session.key);
    if (v3 !== null) return { json: v3, keyVersion: session.keyVersion, senderVerified: true };
    const json = open(session.key, null);
    return json === null ? null : { json, keyVersion: session.keyVersion, senderVerified: false };
  }

  if (bindUserId) {
    for (const [keyVersion, key] of held) {
      const v3 = tryV3LocationPayload(key, nonce, ciphertext, key, bindUserId);
      if (v3 !== null) return { json: v3, keyVersion, senderVerified: true };
    }
  }
  for (const [keyVersion, key] of held) {
    const json = open(key, null);
    if (json !== null) return { json, keyVersion, senderVerified: false };
  }
  return null;
}

/** decryptDataV2 (a sealed timestamp, a sealed user id), and the version whose key opened it. */
export function decryptDataV2Opened(
  circleId: string,
  encryptedData: EncryptedData,
  fieldTag: string,
): { text: string; keyVersion: number } {
  if (!sodium) throw new Error('Crypto not initialized');
  const held = heldVersionsNewestFirst(circleId);
  if (held.length === 0) throw new Error(`Circle key not found: ${circleId}`);
  const nonce = decodeEncrypted(encryptedData.nonce);
  const ciphertext = decodeEncrypted(encryptedData.ciphertext);
  const aads: (Uint8Array | null)[] = [...circleFieldReadAadsV2(circleId, fieldTag), null];
  for (const aad of aads) {
    for (const [keyVersion, key] of held) {
      try {
        const plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, key);
        if (plaintext) return { text: plaintextToString(plaintext), keyVersion };
      } catch {
        continue;
      }
    }
  }
  throw new Error('decryptDataV2: decryption failed with all key versions');
}

/**
 * Whether `keyVersion` is the version this browser seals the circle (or the
 * personal slot) under: the one test for "current" (equality). A version
 * below it is retired; one above it is held while its record waits or was
 * refused. Both are history. Callers never compare versions themselves.
 */
export function isCurrentKeyVersion(circleId: string, keyVersion: number): boolean {
  const id = namesPersonalSlot(circleId) ? SELF_CIRCLE_ID : canonicalIdOrNull(circleId);
  if (id === null) return false;
  const active = getActiveKeyVersion(id);
  return active !== null && active === keyVersion;
}

/**
 * Whether this browser holds the key in use for a circle (or the personal
 * key): the one anything new is sealed, wrapped or published under. The gate
 * for writes. A browser that is behind has none, and a retired personal key
 * (below version 1) never counts.
 *
 * The SDK's name for the same gate (`has_circle_key_in_use`). `hasCircleKey`
 * is the SDK's name for the read gate below, never for this one.
 */
export function hasCircleKeyInUse(circleId: string): boolean {
  return circleKeys.has(circleId);
}

/**
 * Whether this browser holds any key for a circle (or the personal key): the one
 * in use, an older version while it is behind, or a retired personal key. The
 * gate for reads, since every decrypt tries each of them. With only retired
 * personal keys held (a load after a restore, before or without a new personal
 * key), `hasCircleKeyInUse` is false while the old data still opens: read gates
 * see retired keys, write gates only the key in use. The SDK's `has_circle_key`.
 */
export function hasCircleKey(circleId: string): boolean {
  return circleKeys.has(circleId) || (circleKeyChains.get(circleId)?.length ?? 0) > 0;
}

/**
 * Keys read out of an export file: each opened from the file's own copy of
 * this account's membership wrap, to read that file and nothing else. The
 * export's rows carry no signer, so such a key is the server's word: it lives
 * only behind this token, never in the key store, so no sealer, delivery,
 * signature or records import ever reaches it, and no function hands its
 * bytes out. `eraseExportFileKeys` wipes them.
 */
export type ExportFileKeys = { readonly exportFile: true };
const exportFileKeyMaps = new WeakMap<ExportFileKeys, Map<string, Uint8Array[]>>();

/**
 * Open the export's circle wraps into a file-only key store. A key is taken
 * for a (circle, version) unless this browser holds or remembers that version
 * with other bytes: then the key held here reads the file, and the file's is
 * never used.
 */
export function openExportFileKeys(
  rows: Array<{ circleId: string; version: number; wrap: EncryptedData; ephemeralPublicKey: string }>,
): ExportFileKeys {
  const file: ExportFileKeys = Object.freeze({ exportFile: true as const });
  const keys = new Map<string, Uint8Array[]>();
  exportFileKeyMaps.set(file, keys);
  for (const row of rows) {
    const id = circleIdFromServer(row.circleId);
    if (id === null || !Number.isInteger(row.version) || row.version < 1 || row.version > MAX_KEY_VERSION) continue;
    const key = openOwnWrap(row.wrap, row.ephemeralPublicKey);
    if (!key) continue;
    const held = heldCommitment(id, row.version);
    if (key.length !== 32 || (held !== null && held !== keyCommitment(key))) {
      if (key.length === 32) console.warn(`[crypto] the export's key for circle ${id} v${row.version} is not the one this browser holds: the file is read without it`);
      secureErase(key);
      continue;
    }
    keys.set(id, [...(keys.get(id) ?? []), key]);
  }
  return file;
}

/** Wipe an export file's keys. */
export function eraseExportFileKeys(file: ExportFileKeys): void {
  const keys = exportFileKeyMaps.get(file);
  if (!keys) return;
  for (const list of keys.values()) for (const key of list) secureErase(key);
  keys.clear();
  exportFileKeyMaps.delete(file);
}

/**
 * Read one of the export's fields: with every key this browser holds for the
 * circle first, then the file's own. Envelope rows (a wrapped message key)
 * the same way. `fromFile`: only the file's own key opened it, so what it
 * says is the server's word (a restore never makes it real).
 */
export function decryptExportField(
  file: ExportFileKeys,
  circleId: string,
  encrypted: EncryptedData,
  fieldTag: string,
): { text: string; fromFile: boolean } {
  const id = canonicalIdOrNull(circleId) ?? circleId;
  const read = (keys: Uint8Array[]): string => {
    const envelope = encrypted as Partial<EnvelopeEncryptedData>;
    return envelope.wrapped_msg_key && envelope.wrapped_msg_key_nonce
      ? envelopeDecryptDataWith(keys, id, encrypted as EnvelopeEncryptedData)
      : decryptDataV2With(keys, id, encrypted, fieldTag);
  };
  const live = liveReadKeys(id);
  const fromFile = exportFileKeyMaps.get(file)?.get(id) ?? [];
  if (live.length > 0) {
    try {
      return { text: read(live), fromFile: false };
    } catch (err) {
      if (fromFile.length === 0) throw err;
    }
  }
  return { text: read(fromFile), fromFile: true };
}

/** A wrap to this account opened with its private key, or a restored pre-reset identity's; null when none opens it. */
function openOwnWrap(wrap: EncryptedData, ephemeralPublicKey: string): Uint8Array | null {
  if (!sodium || !userPrivateKey) return null;
  let eph: Uint8Array;
  let nonce: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    eph = sodium.from_hex(ephemeralPublicKey);
    nonce = sodium.from_hex(wrap.nonce);
    ciphertext = sodium.from_hex(wrap.ciphertext);
  } catch {
    return null;
  }
  for (const privateKey of [userPrivateKey, ...getPreviousPrivateKeys()]) {
    try {
      const secret = sodium.crypto_scalarmult(privateKey, eph);
      return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, null, nonce, deriveWrappingKey(secret, 'pingolin.circle_key_wrap'));
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The only domains `sealWithPersonalKey` serves: the waiting changes a
 * browser keeps in IndexedDB, and the notices of the ones it dropped.
 * Nothing else is sealed this way, so nothing else can be opened as one of
 * them.
 */
export const PENDING_CHANGE_SEAL = 'pingolin.aad.v2.pending_change';
export const PENDING_NOTICE_SEAL = 'pingolin.aad.v2.pending_notice';
const PERSONAL_SEAL_DOMAINS = new Set([PENDING_CHANGE_SEAL, PENDING_NOTICE_SEAL]);

/** What a personal seal is bound to: its associated data, so none of it can be edited. */
export interface PersonalSealBinding {
  account: string;
  id: string;
  /** Every other bound field, already in one canonical string. */
  extra: string;
}

function personalSealAad(domain: string, bind: PersonalSealBinding): Uint8Array {
  if (!PERSONAL_SEAL_DOMAINS.has(domain)) throw new Error(`not a personal-seal domain: ${domain}`);
  return aadV2Context(domain, bind.account, 0, bind.id, bind.extra);
}

/**
 * Seal a local record under the personal key in use: what a change waiting on
 * this browser holds (names, emails, coordinates) never sits readable in the
 * browser profile. The binding goes into the associated data, so a record
 * whose id, account, circle, kind or times were edited does not open. Throws
 * when no personal key is in use here: then a change cannot be kept safely.
 */
export function sealWithPersonalKey(domain: string, bind: PersonalSealBinding, plaintext: string): EncryptedData {
  if (!sodium) throw new Error('Crypto not initialized');
  const key = circleKeys.get(SELF_CIRCLE_ID);
  if (!key) throw new Error('No personal key in use');
  const nonce = sodium.randombytes_buf(24);
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    sodium.from_string(plaintext), personalSealAad(domain, bind), null, nonce, key,
  );
  return { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ciphertext) };
}

/**
 * Open a `sealWithPersonalKey` record with any personal key held, in use or
 * retired, as personal history is read. `null` when none opens it: edited,
 * sealed under a personal key this browser no longer holds, or not one of
 * these records at all.
 */
export function openWithPersonalKeys(domain: string, bind: PersonalSealBinding, sealed: EncryptedData): string | null {
  if (!sodium) return null;
  let aad: Uint8Array;
  let nonce: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    aad = personalSealAad(domain, bind);
    nonce = sodium.from_hex(sealed.nonce);
    ciphertext = sodium.from_hex(sealed.ciphertext);
  } catch {
    return null;
  }
  if (nonce.length !== 24) return null;
  const keys = circleKeyChains.get(SELF_CIRCLE_ID) ?? [];
  const inUse = circleKeys.get(SELF_CIRCLE_ID);
  for (const key of inUse && keys.length === 0 ? [inUse] : keys) {
    try {
      return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, key));
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * `openWithPersonalKeys` under the personal key in use only. A record that
 * opens only under a retired one can still be read now, but not after a
 * reload (a key retired by an adoption is kept in memory only), so its owner
 * seals it again under the key in use.
 */
export function openWithPersonalKeyInUse(domain: string, bind: PersonalSealBinding, sealed: EncryptedData): string | null {
  const inUse = circleKeys.get(SELF_CIRCLE_ID);
  if (!sodium || !inUse) return null;
  try {
    const aad = personalSealAad(domain, bind);
    const nonce = sodium.from_hex(sealed.nonce);
    if (nonce.length !== 24) return null;
    const ciphertext = sodium.from_hex(sealed.ciphertext);
    return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, inUse));
  } catch {
    return null;
  }
}

/**
 * Wrap a circle key for a specific member's public key.
 * Used during key rotation: encrypts the circle key for a member using ECDH.
 *
 * When `senderUserId`, `recipientUserId`, `keyVersion`, and a signing key are all
 * available, the wrap context is signed under domain
 * `pingolin.sig.v1.circle_member_wrap` (or `pingolin.sig.v1.rotation_member_wrap`
 * if the caller passes that domain). The signature is returned as `wrapSignature`
 * (128-char lowercase hex). When no signing key is loaded, `wrapSignature` is the
 * empty string.
 *
 * Called with only `(circleId, memberPublicKeyHex)`, it signs nothing and
 * returns `wrapSignature: ''`.
 *
 * `recipientSigningPubkeyHex` is accepted for caller-side TOFU pinning at the
 * call site (via `pinMemberKeys`); it is not bound into the signature input
 * (the signed context is locked).
 */
export function wrapCircleKeyForMember(
  circleId: string,
  memberPublicKeyHex: string,
  options?: {
    senderUserId?: string;
    recipientUserId?: string;
    recipientSigningPubkeyHex?: string;
    keyVersion?: number;
    domain?: string;
    /**
     * The real circle id the signature binds, when `circleId` only names where
     * the key is held: a rotation's new key lives under a `temp_…` id until
     * the server accepts it. Signing over the temp id cannot work (it is not a
     * UUID); an unsigned wrap is refused by every device already holding the
     * circle.
     */
    signCircleId?: string;
  },
): { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string; wrapSignature: string } {
  if (!sodium) throw new Error('Crypto not initialized');

  // The personal key is no circle's key: it is wrapped only as this account's
  // own copy (under its exact slot, to this browser's own key, labelled for
  // this account: republishPersonalCopy), never to anyone a server lists in a
  // nil "circle".
  if (namesPersonalSlot(circleId) || namesPersonalSlot(options?.signCircleId)) {
    const ownCopy = circleId === SELF_CIRCLE_ID
      && options?.signCircleId === undefined
      && !!userPublicKey
      && memberPublicKeyHex.toLowerCase() === sodium.to_hex(userPublicKey)
      && (options?.recipientUserId === undefined || sameId(options.recipientUserId, options.senderUserId));
    if (!ownCopy) throw new Error('the personal key is wrapped for this account only, never as a circle key');
  }

  const circleKey = circleKeys.get(circleId);
  if (!circleKey) throw new Error(`Circle key not found: ${circleId}`);
  // A key taken on trust is handed to nobody from here: a member who pinned
  // us would take it as authenticated. The circle is re-keyed instead.
  if (activeKeyTakenOnTrust(circleId)) {
    throw new Error(`the key for circle ${circleId} was taken on trust; it is not handed on`);
  }

  // Decode member's public key
  const memberPublicKey = sodium.from_hex(memberPublicKeyHex);

  // Generate ephemeral keypair for ECDH
  const ephemeralKeypair = sodium.crypto_box_keypair();

  // Compute shared secret
  const sharedSecret = sodium.crypto_scalarmult(
    ephemeralKeypair.privateKey,
    memberPublicKey
  );

  // Derive wrapping key
  const wrappingKey = deriveWrappingKey(sharedSecret, 'pingolin.circle_key_wrap');

  // Encrypt circle key
  const nonce = sodium.randombytes_buf(24);
  const encrypted = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    circleKey,
    null,
    null,
    nonce,
    wrappingKey
  );

  const nonceHex = sodium.to_hex(nonce);
  const ctHex = sodium.to_hex(encrypted);
  const ephHex = sodium.to_hex(ephemeralKeypair.publicKey);

  // Sign the wrap context if we have everything we need, and only with the
  // account's real signing key. A shortcut-key signature fails for every
  // receiver that pinned us, which is worse than none: an unsigned wrap is at
  // least accepted at first contact.
  let wrapSignature = '';
  const senderUserId = options?.senderUserId;
  const recipientUserId = options?.recipientUserId;
  if (hasAuthoritativeSigningKey() && senderUserId && recipientUserId) {
    const domain = options?.domain ?? DOMAIN_CIRCLE_MEMBER_WRAP;
    try {
      wrapSignature = signWrap({
        domain,
        senderUserId,
        recipientUserId,
        circleId: options?.signCircleId ?? circleId,
        placeId: '',
        keyVersion: options?.keyVersion ?? 0,
        ephemeralPubkeyHex: ephHex,
        wrapNonceHex: nonceHex,
        wrapCiphertextHex: ctHex,
      });
    } catch (e) {
      console.warn('[crypto] wrap signature emission failed (continuing without):', errorLine(e));
      wrapSignature = '';
    }
  }
  // recipientSigningPubkeyHex is accepted but not bound into sig_input (locked wire format).
  void options?.recipientSigningPubkeyHex;

  return {
    encryptedCircleKey: { nonce: nonceHex, ciphertext: ctHex },
    ephemeralPublicKey: ephHex,
    wrapSignature,
  };
}

/**
 * Sign a wrap of our own key that the server stores for us: a circle's
 * creation wrap, the self key, or any self slot an older client left unsigned
 * (mirrors mobile-sdk `sign_own_circle_key_wrap`).
 *
 * Signs only if the wrap opens with our private key to exactly the key this
 * browser holds for (`circleId`, `keyVersion`): it never vouches for a key it
 * does not already hold, so a server cannot obtain our signature over a key it
 * chose. Returns the 128-hex signature, or null when any condition is unmet
 * (no real signing key, version not held, wrap does not open to it).
 */
export function signOwnWrap(
  circleId: string,
  ownerUserId: string,
  keyVersion: number,
  encryptedKey: EncryptedData,
  ephemeralPublicKey: string,
): string | null {
  if (!sodium || !userPrivateKey || !ownerUserId) return null;
  if (!hasAuthoritativeSigningKey()) return null;
  // Never our signature on a key taken on trust: that is how whatever a server
  // sent at first contact would become "signed by us".
  if (circleKeyTakenOnTrust(circleId, keyVersion)) return null;
  // The personal key's own mark lives in its copy state, not in the circles'
  // key memory: never signed while taken on trust, whoever asks and however
  // the nil id is spelled.
  if (namesPersonalSlot(circleId) && selfKeyTakenOnTrust()) return null;
  const held = circleKeyVersions.get(circleId)?.get(keyVersion);
  if (!held) return null;
  let opened: Uint8Array | null = null;
  try {
    const secret = sodium.crypto_scalarmult(userPrivateKey, sodium.from_hex(ephemeralPublicKey));
    const key = deriveWrappingKey(secret, 'pingolin.circle_key_wrap');
    opened = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null, sodium.from_hex(encryptedKey.ciphertext), null, sodium.from_hex(encryptedKey.nonce), key,
    );
  } catch {
    opened = null;
  }
  if (!opened) return null;
  const same = opened.length === held.length && sodium.memcmp(opened, held);
  secureErase(opened);
  if (!same) return null;
  return signWrap({
    domain: DOMAIN_CIRCLE_MEMBER_WRAP,
    senderUserId: ownerUserId,
    recipientUserId: ownerUserId,
    circleId,
    placeId: '',
    keyVersion,
    ephemeralPubkeyHex: ephemeralPublicKey,
    wrapNonceHex: encryptedKey.nonce,
    wrapCiphertextHex: encryptedKey.ciphertext,
  });
}

/**
 * Delete a circle key when leaving a circle.
 * Securely erases the key material before removing from memory.
 */
export function deleteCircleKey(circleId: string): boolean {
  // Leaving a nil "circle" is not a reason to erase the personal key; only a
  // sign-out does (clearAllKeys).
  if (namesPersonalSlot(circleId)) return false;
  return eraseHeldKeys(circleId);
}

/** Tests only: erase the personal key held here, as deleteCircleKey did before it refused the slot. */
export function __deletePersonalKeyForTests(): boolean {
  return eraseHeldKeys(SELF_CIRCLE_ID);
}

function eraseHeldKeys(circleId: string): boolean {
  const key = circleKeys.get(circleId);
  const versions = circleKeyVersions.get(circleId);
  if (!key && !versions) return false;

  // Securely erase the key before removing reference
  secureErase(key ?? null);
  circleKeys.delete(circleId);
  activeVersions.delete(circleId);
  if (versions) {
    for (const k of versions.values()) secureErase(k);
    circleKeyVersions.delete(circleId);
  }

  // Also erase and drop the key chain (current + previous key versions) for
  // this circle. It holds live copies of the key material, so without this the
  // circle's whole rotation history would stay readable in memory after
  // leaving.
  const chain = circleKeyChains.get(circleId);
  if (chain) {
    for (const k of chain) secureErase(k);
    circleKeyChains.delete(circleId);
  }

  // Reset reactive signal if this was the self key
  if (circleId === SELF_CIRCLE_ID) {
    setSelfKeyLoaded(false);
  }
  return true;
}

/**
 * Securely erase a Uint8Array by overwriting with zeros. Keeps this
 * copy of the key material from staying in memory.
 */
function secureErase(data: Uint8Array | null): void {
  if (!data || !sodium) return;
  try {
    sodium.memzero(data);
  } catch {
    // Fallback: manually zero the array if memzero fails
    data.fill(0);
  }
}

/**
 * Clear all keys (logout).
 * Securely erases key material before clearing references.
 */
export function clearAllKeys(): void {
  // Securely erase user keys before clearing references
  secureErase(userPrivateKey);
  secureErase(userPublicKey);
  if (pqRoot) secureErase(pqRoot);
  pqRoot = null;
  for (const r of earlierRoots) secureErase(r);
  earlierRoots = [];

  // A self key generated but never accepted by the server is still key material
  // sitting in memory; it is not in circleKeys, so the sweep below misses it.
  discardSelfKey();

  // Securely erase all circle keys, every version in every rotation chain, and
  // every cached peer session key before the maps are dropped below. The chains
  // and the session cache hold live key material too.
  for (const circleKey of circleKeys.values()) {
    secureErase(circleKey);
  }
  for (const chain of circleKeyChains.values()) {
    for (const k of chain) secureErase(k);
  }
  for (const held of sessionKeyCache.values()) {
    secureErase(held.key);
  }

  // Erase signing key.
  if (signingKey) {
    secureErase(signingKey.secretKey);
    secureErase(signingKey.publicKey);
  }
  signingKey = null;
  signingKeySource = null;

  // Clear the pin set in memory but keep this user's durable, namespaced pin
  // blob on disk. Pins are namespaced by user id (pinBlobStorageKey()), so
  // preserving the blob across logout keeps the fail-closed share-wrap verify
  // from re-opening a first-contact (TOFU) window on the next login, which loads
  // it again via loadPinnedKeysFromStorage(userId). User B's session doesn't
  // read user A's pins, since the namespace is the user id. Also sweeps the
  // non-per-user base key and the legacy encrypted-scheme keys.
  pinnedKeys.clear();
  // The circle key memory follows the same rule as the pins: kept on disk,
  // namespaced by user, so a same-account re-login is not first contact again.
  keyMemory.clear();
  pinsLoaded = false;
  pinStorageUserId = null;
  localStorage.removeItem(PIN_STORAGE_BLOB_KEY);
  localStorage.removeItem(KEY_MEMORY_STORAGE_KEY);
  localStorage.removeItem(PIN_STORAGE_LEGACY_NONCE_KEY);
  sessionStorage.removeItem(PIN_STORAGE_LEGACY_CLIENT_KEY);

  for (const versions of circleKeyVersions.values()) {
    for (const k of versions.values()) secureErase(k);
  }
  userPrivateKey = null;
  userPublicKey = null;
  circleKeys.clear();
  activeVersions.clear();
  circleKeyChains.clear();
  circleKeyVersions.clear();
  circleServerVersions.clear();
  recordGate?.clear();
  sessionKeyCache.clear();
  setSelfKeyLoaded(false);
  // Clear all persisted keys (localStorage and sessionStorage)
  clearPersistedKeys();
  clearSessionStorage();
}

/**
 * Encrypt the current user keys and store in sessionStorage.
 * Returns the client key (base64).
 *
 * The wrapping key is also stored (STORAGE_KEY_CLIENTKEY) so same-origin restore
 * reads it locally via getLocalClientKey() instead of from the server. This lives in
 * sessionStorage (tab-scoped), not localStorage: the blob and the key that unlocks
 * it are stored side by side, so keeping them tab-scoped shrinks the XSS persistence
 * window; cross-tab/post-close restore re-federates the key from the account portal
 * (stores/auth.ts). When `clientKeyBase64` is supplied (e.g. the key handed over in
 * a cross-origin redirect fragment) it is reused as the wrapping key so the
 * persisted client key matches the key the caller already holds; otherwise a fresh
 * random key is minted.
 */
export function persistKeysToStorage(clientKeyBase64?: string): string | null {
  if (!sodium || !userPrivateKey) return null;

  try {
    // Reuse the supplied wrapping key (fragment handoff) or mint a fresh one.
    const clientKey = clientKeyBase64
      ? sodium.from_base64(clientKeyBase64, sodium.base64_variants.ORIGINAL)
      : sodium.randombytes_buf(32);

    // Generate nonce
    const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);

    // Encrypt the private key
    const ciphertext = sodium.crypto_secretbox_easy(userPrivateKey, nonce, clientKey);

    // Store in sessionStorage (base64 encoded): tab-scoped, not localStorage.
    sessionStorage.setItem(STORAGE_KEY_BLOB, sodium.to_base64(ciphertext, sodium.base64_variants.ORIGINAL));
    sessionStorage.setItem(STORAGE_KEY_NONCE, sodium.to_base64(nonce, sodium.base64_variants.ORIGINAL));

    const clientKeyB64 = sodium.to_base64(clientKey, sodium.base64_variants.ORIGINAL);
    // Persist the wrapping key client-side (never to the server).
    // sessionStorage, not localStorage: see persistKeysToStorage docstring.
    sessionStorage.setItem(STORAGE_KEY_CLIENTKEY, clientKeyB64);
    return clientKeyB64;
  } catch (e) {
    console.error('Failed to persist keys to storage:', errorLine(e));
    return null;
  }
}

/**
 * Restore user keys from sessionStorage using the locally-persisted wrapping key.
 * Returns true if keys were successfully restored.
 */
export async function restoreKeysFromStorage(clientKeyBase64: string): Promise<boolean> {
  if (!sodium) {
    await initCrypto();
  }
  if (!sodium) return false;

  try {
    // Get encrypted blob from sessionStorage (tab-scoped, not localStorage)
    const blobBase64 = sessionStorage.getItem(STORAGE_KEY_BLOB);
    const nonceBase64 = sessionStorage.getItem(STORAGE_KEY_NONCE);

    if (!blobBase64 || !nonceBase64) {
      return false;
    }

    // Decode the wrapping key
    const clientKey = sodium.from_base64(clientKeyBase64, sodium.base64_variants.ORIGINAL);

    // Decode blob and nonce
    const ciphertext = sodium.from_base64(blobBase64, sodium.base64_variants.ORIGINAL);
    const nonce = sodium.from_base64(nonceBase64, sodium.base64_variants.ORIGINAL);

    // Decrypt private key
    const privateKeyBytes = sodium.crypto_secretbox_open_easy(ciphertext, nonce, clientKey);

    if (!privateKeyBytes || privateKeyBytes.length !== 32) {
      // Decryption failed: clear invalid data
      clearPersistedKeys();
      return false;
    }

    // Securely erase any existing keys before storing new ones
    if (userPrivateKey) {
      sodium.memzero(userPrivateKey);
    }
    if (userPublicKey) {
      sodium.memzero(userPublicKey);
    }

    // Restore keys to memory
    userPrivateKey = privateKeyBytes;
    userPublicKey = sodium.crypto_scalarmult_base(userPrivateKey);

    return true;
  } catch (e) {
    console.error('Failed to restore keys from storage:', errorLine(e));
    clearPersistedKeys();
    return false;
  }
}

/**
 * Restore user keys from the encrypted blob the server stores for the other origins.
 * The key that opens it comes from the account portal, not from the server, so no
 * localStorage or password is needed here.
 *
 * @param clientKeyBase64 - Base64-encoded client key, handed over by the account portal
 * @param encryptedPrivateKeyBase64 - Base64-encoded encrypted private key from server
 * @param nonceBase64 - Base64-encoded nonce from server
 * @returns true if keys were successfully restored
 */
export async function restoreKeysFromServer(
  clientKeyBase64: string,
  encryptedPrivateKeyBase64: string,
  nonceBase64: string
): Promise<boolean> {
  if (!sodium) {
    await initCrypto();
  }
  if (!sodium) return false;

  try {
    // Decode client key
    const clientKey = sodium.from_base64(clientKeyBase64, sodium.base64_variants.ORIGINAL);

    // Decode encrypted private key and nonce
    const ciphertext = sodium.from_base64(encryptedPrivateKeyBase64, sodium.base64_variants.ORIGINAL);
    const nonce = sodium.from_base64(nonceBase64, sodium.base64_variants.ORIGINAL);

    // Decrypt private key using NaCl secretbox
    const privateKeyBytes = sodium.crypto_secretbox_open_easy(ciphertext, nonce, clientKey);

    if (!privateKeyBytes || privateKeyBytes.length !== 32) {
      console.error('Failed to decrypt private key from server - invalid key length');
      return false;
    }

    // Securely erase any existing keys before storing new ones
    if (userPrivateKey) {
      sodium.memzero(userPrivateKey);
    }
    if (userPublicKey) {
      sodium.memzero(userPublicKey);
    }

    // Restore keys to memory
    userPrivateKey = privateKeyBytes;
    userPublicKey = sodium.crypto_scalarmult_base(userPrivateKey);

    // Also persist to sessionStorage for page refreshes on this origin
    persistToSessionStorage();

    console.log('Successfully restored E2EE keys from server (cross-origin)');
    return true;
  } catch (e) {
    console.error('Failed to restore keys from server:', errorLine(e));
    return false;
  }
}

/**
 * Check if there are persisted keys in sessionStorage.
 */
export function hasPersistedKeys(): boolean {
  return sessionStorage.getItem(STORAGE_KEY_BLOB) !== null;
}

/**
 * Read the locally-persisted wrapping key. Same-origin key restore uses this
 * instead of asking the server, which deliberately does not store it. Returns
 * null for legacy data written before the wrapping key was persisted locally.
 * Reads from sessionStorage (tab-scoped), never localStorage.
 */
export function getLocalClientKey(): string | null {
  return sessionStorage.getItem(STORAGE_KEY_CLIENTKEY);
}

/**
 * Clear persisted keys from sessionStorage. Also sweeps the legacy localStorage
 * entries so key material written by an older build never lingers there.
 */
export function clearPersistedKeys(): void {
  sessionStorage.removeItem(STORAGE_KEY_BLOB);
  sessionStorage.removeItem(STORAGE_KEY_NONCE);
  sessionStorage.removeItem(STORAGE_KEY_CLIENTKEY);
  // Legacy sweep: earlier builds persisted these in localStorage.
  localStorage.removeItem(STORAGE_KEY_BLOB);
  localStorage.removeItem(STORAGE_KEY_NONCE);
  localStorage.removeItem(STORAGE_KEY_CLIENTKEY);
}

/**
 * Persist decrypted private key to sessionStorage for instant page refresh.
 * sessionStorage survives page refresh but clears when tab/browser closes. No
 * server call is needed on a refresh.
 */
export function persistToSessionStorage(): void {
  if (!sodium || !userPrivateKey) return;

  try {
    const keyBase64 = sodium.to_base64(userPrivateKey, sodium.base64_variants.ORIGINAL);
    sessionStorage.setItem(SESSION_KEY, keyBase64);
    // Persist the loaded signing key so a refresh keeps it
    // (carries the real Ed25519 seed across reloads instead of the shortcut).
    if (signingKey) {
      sessionStorage.setItem(SESSION_SIGNING_SECRET, sodium.to_base64(signingKey.secretKey, sodium.base64_variants.ORIGINAL));
      sessionStorage.setItem(SESSION_SIGNING_PUBLIC, sodium.to_base64(signingKey.publicKey, sodium.base64_variants.ORIGINAL));
      if (signingKeySource) sessionStorage.setItem(SESSION_SIGNING_SOURCE, signingKeySource);
    }
    if (pqRoot) {
      sessionStorage.setItem(SESSION_PQ_ROOT, sodium.to_base64(pqRoot, sodium.base64_variants.ORIGINAL));
    }
  } catch (e) {
    console.error('Failed to persist keys to sessionStorage:', errorLine(e));
  }
}

/**
 * Restore user keys from sessionStorage (instant, no server call needed).
 * Returns true if keys were successfully restored.
 */
export async function restoreFromSessionStorage(): Promise<boolean> {
  if (!sodium) {
    await initCrypto();
  }
  if (!sodium) return false;

  try {
    const keyBase64 = sessionStorage.getItem(SESSION_KEY);
    if (!keyBase64) return false;

    const privateKeyBytes = sodium.from_base64(keyBase64, sodium.base64_variants.ORIGINAL);

    if (privateKeyBytes.length !== 32) {
      clearSessionStorage();
      return false;
    }

    // Securely erase any existing keys before storing new ones
    if (userPrivateKey) {
      sodium.memzero(userPrivateKey);
    }
    if (userPublicKey) {
      sodium.memzero(userPublicKey);
    }

    // Restore keys to memory
    userPrivateKey = privateKeyBytes;
    userPublicKey = sodium.crypto_scalarmult_base(userPrivateKey);

    // Restore the persisted signing key (carries the real Ed25519
    // seed across refreshes). auth.ts installs the X25519 shortcut only when
    // nothing was persisted here.
    const storedRoot = sessionStorage.getItem(SESSION_PQ_ROOT);
    if (storedRoot) {
      try {
        const root = sodium.from_base64(storedRoot, sodium.base64_variants.ORIGINAL);
        if (root.length === 32) {
          if (pqRoot) secureErase(pqRoot);
          pqRoot = root;
        } else {
          sessionStorage.removeItem(SESSION_PQ_ROOT);
        }
      } catch {
        sessionStorage.removeItem(SESSION_PQ_ROOT);
      }
    }

    const signSec = sessionStorage.getItem(SESSION_SIGNING_SECRET);
    const signPub = sessionStorage.getItem(SESSION_SIGNING_PUBLIC);
    if (signSec && signPub) {
      try {
        const sec = sodium.from_base64(signSec, sodium.base64_variants.ORIGINAL);
        const pub = sodium.from_base64(signPub, sodium.base64_variants.ORIGINAL);
        if (sec.length === 64 && pub.length === 32) {
          if (signingKey) { try { sodium.memzero(signingKey.secretKey); } catch { signingKey.secretKey.fill(0); } }
          signingKey = { publicKey: pub, secretKey: sec };
          // A tab persisted before the source was recorded: the shortcut is
          // recognisable, because it is derived from the key restored above.
          const recorded = sessionStorage.getItem(SESSION_SIGNING_SOURCE);
          if (recorded === 'real' || recorded === 'shortcut') {
            signingKeySource = recorded;
          } else {
            const derived = sodium.crypto_sign_seed_keypair(userPrivateKey);
            signingKeySource = sodium.memcmp(derived.publicKey, pub) ? 'shortcut' : 'real';
            try { sodium.memzero(derived.privateKey); } catch { derived.privateKey.fill(0); }
          }
        }
      } catch (e) {
        console.warn('Failed to restore signing key from sessionStorage:', errorLine(e));
      }
    }

    return true;
  } catch (e) {
    console.error('Failed to restore keys from sessionStorage:', errorLine(e));
    clearSessionStorage();
    return false;
  }
}

/**
 * Clear keys from sessionStorage.
 */
export function clearSessionStorage(): void {
  sessionStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(SESSION_PQ_ROOT);
  sessionStorage.removeItem(SESSION_SIGNING_SECRET);
  sessionStorage.removeItem(SESSION_SIGNING_PUBLIC);
  sessionStorage.removeItem(SESSION_SIGNING_SOURCE);
}

// ===========================================================================
// Identities from before a password reset
// ===========================================================================

/**
 * Derive an app-specific key from the user's sharing private key.
 *
 * BLAKE2b keyed by the label, matching the account portal's `sealForApps` and
 * note's own vault-key derivation: the same construction in all three places,
 * so a key derived for one purpose can never open another's.
 *
 * Not the BLAKE3 `deriveWrappingKey` above: that one is for ECDH shared secrets
 * and its context strings belong to a different scheme.
 */
export function deriveAppKey(privateKey: Uint8Array, label: string): Uint8Array {
  if (!sodium) throw new Error('Crypto not initialized');
  return sodium.crypto_generichash(32, privateKey, sodium.from_string(label));
}

/** Open a base64 secretbox blob with a key we already hold. */
export function decryptWithKey(
  blob: { nonce: string; ciphertext: string },
  key: Uint8Array,
): Uint8Array {
  if (!sodium) throw new Error('Crypto not initialized');
  return sodium.crypto_secretbox_open_easy(
    sodium.from_base64(blob.ciphertext, sodium.base64_variants.ORIGINAL),
    sodium.from_base64(blob.nonce, sodium.base64_variants.ORIGINAL),
    key,
  );
}

/** The current sharing private key, or null before keys are loaded. */
export function getSharingPrivateKey(): Uint8Array | null {
  return userPrivateKey;
}

/**
 * Superseded identities, tried when the current key cannot unwrap something.
 *
 * Held apart from `userPrivateKey` on purpose: nothing may ever wrap with these.
 * They exist to read what a previous identity sealed, never to seal anything
 * new, since the user has already moved off them.
 *
 * Restored with its signing key (v2), an identity also carries its signing
 * public key, sealed with it under a key derived from this browser's own, so
 * the server cannot name one. It recognises what that identity signed (its own
 * copies of circle keys, its own statements) and signs nothing: the secret
 * never comes here.
 */
export interface PreviousIdentityKeys {
  /** The X25519 sharing private key. */
  privateKey: Uint8Array;
  /** v2: its Ed25519 signing public key. */
  signingPublicKey?: Uint8Array;
}
let previousIdentities: PreviousIdentityKeys[] = [];

/** Replace the set (newest first); the private keys it held are wiped. */
export function setPreviousIdentities(ids: PreviousIdentityKeys[]): void {
  for (const id of previousIdentities) {
    try { sodium?.memzero(id.privateKey); } catch { id.privateKey.fill(0); }
  }
  previousIdentities = ids;
}

/** For the fallback in storeCircleKey; newest first. */
export function getPreviousPrivateKeys(): Uint8Array[] {
  return previousIdentities.map((id) => id.privateKey);
}

/** The identities held, as restored; newest first. */
export function getPreviousIdentities(): readonly PreviousIdentityKeys[] {
  return previousIdentities;
}

/** A 32-byte string that is a usable Ed25519 public key (a point on the curve, not of small order). */
export function isEd25519PublicKey(pk: Uint8Array): boolean {
  if (!sodium || pk.length !== 32) return false;
  try {
    sodium.crypto_sign_ed25519_pk_to_curve25519(pk);
    return true;
  } catch {
    return false;
  }
}

/**
 * The signing public keys of the earlier identities restored with v2 (hex):
 * what our own statements from before a reset verify under.
 */
export function getPreviousSigningPublicKeysHex(): string[] {
  return previousIdentities.flatMap((id) => (id.signingPublicKey ? [bytesToHex(id.signingPublicKey)] : []));
}

/**
 * The key pairs of the earlier identities restored with v2 (public keys only):
 * each one's sharing key, with the signing key it came with (one that couldn't
 * count was dropped on the way in). The records engine matches this account's
 * own entries against them, by commitment only. One restored with its sharing
 * key alone gives none.
 */
export function getPreviousKeyPairs(): Array<{ sharing: Uint8Array; signing: Uint8Array }> {
  if (!sodium) return [];
  const s = sodium;
  return previousIdentities.flatMap((id) =>
    id.signingPublicKey ? [{ sharing: s.crypto_scalarmult_base(id.privateKey), signing: id.signingPublicKey.slice() }] : []);
}

/**
 * The sharing public keys of the earlier identities this browser holds the
 * private keys of (restored with the recovery key): what lets a membership
 * statement bound to an identity from before a reset still be recognised as
 * ours. A public key the server lists proves nothing.
 */
export function getPreviousSharingPublicKeysHex(): string[] {
  if (!sodium) return [];
  const s = sodium;
  return getPreviousPrivateKeys().map((k) => s.to_hex(s.crypto_scalarmult_base(k)));
}
