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
 * Circle-key self-heal.
 *
 * `circleKeys` is an in-memory Map filled once per MapView mount, so a circle you
 * joined after this tab loaded (most often by accepting the invite on your phone)
 * has no key here, and every guard that calls `hasCircleKeyInUse()` fails. A
 * reload would fix it, because it remounts and refetches.
 *
 * This module makes the refetch happen at the guard instead, as
 * track-android's sender does (`LocationTrackingService.onAllSendsFailed` →
 * `importCircleKeys()`, behind a failure threshold and a 5-minute cooldown):
 * on a miss, pull keys once, then re-check.
 *
 * It does not own self-key regeneration. That POSTs over live key material and
 * is bounded to one attempt per page load in MapView; a heal path that can
 * fire from any store guard is the wrong place for it.
 */
import {
  hasCircleKeyInUse,
  storeCircleKey,
  ensureMlDsa,
  importKeyChain,
  hasUserKeys,
  signOwnWrap,
  heldBeforeThisLoad,
  holdsOrRemembersCircleKey,
  loadPinnedKeysFromStorage,
  CircleKeyRefusedError,
  SELF_CIRCLE_ID,
  heldSelfKeyPseudonym,
  selfKeyTakenOnTrust,
  personalCopyVerdict,
  checkPublishedPersonalCopy,
  type PublishedPersonalCopy,
  hasAuthoritativeSigningKey,
  wrapCircleKeyForMember,
  sealHeldPersonalCopy,
  getMyPublicKeyHex,
  DOMAIN_CIRCLE_MEMBER_WRAP,
  type EncryptedData,
  personalCopySealAlonePlan,
  keepRetiredPersonalCopies,
} from './crypto';
import { apiFetch } from './apiClient';
import { publishNewSelfKey } from './selfKeyPublish';
import { pqSealWritersEnabled, pqSealAloneWritersEnabled } from './pqWriters';
import { accountHeldToPairs, accountReadsSealAlone } from './accountReadiness';
import { sealAloneQuery, sealWireFields } from './sealAlone';
import { importRefreshRecords } from './refreshRecords';
import { canonicalId, circleIdFromServer, sameId } from './canonicalId';
import { adoptSpellings, type SpellingStore } from './accountSpellings';
import { errorLine } from './errorLine';

/** Don't hammer the endpoint when several guards miss at once. */
const HEAL_COOLDOWN_MS = 30_000;

let lastHealAtMs = 0;
/** In-flight import, so N simultaneous misses share one request. */
let inFlight: Promise<CircleKeyImport> | null = null;

export interface CircleKeyImport {
  /** Keys that decrypted and were stored. */
  imported: number;
  /**
   * The key lookup was refused (401/403) even after a token refresh.
   *
   * Distinct from `lookupOk: false`, which also covers a 5xx or a malformed
   * body. When this is set nothing is known about the account's keys, so the
   * caller must not report "no self key", which tells the user to sign out
   * and reload their encryption keys when the fault may be an auth-only
   * audience claim.
   */
  authFailed: boolean;
  /** The server returned a self key AND it opened. Drives regeneration. */
  hasSelfKeyFromServer: boolean;
  /**
   * The served self key opened only through an identity from before a
   * password reset, and is kept here to read with (retired). No device of
   * this account can use it as its key any more, so a new one is minted
   * over it: nothing to lose.
   */
  selfKeyRetired: boolean;
  /**
   * The server held a self key, whether or not we could open it.
   *
   * Minting a replacement is right when the account has no key yet, and wrong
   * when it has one this client merely cannot read, which is what a mismatched
   * sharing keypair looks like. In that second case another device is still
   * encrypting under the stored key, and `POST /users/me/self-key` is an
   * upsert, so "regenerating" would silently delete the only server copy of
   * the key that every existing personal row depends on.
   */
  selfKeyServed: boolean;
  /**
   * The lookup itself succeeded, so the two flags above mean what they say.
   *
   * Without this a failed fetch is indistinguishable from "the account has no
   * self key", and one dropped connection could authorise a mint. A caller
   * about to write over live key material must require this.
   */
  lookupOk: boolean;
}

/**
 * Lazy accessors the module cannot import: `stores/auth` would close a cycle
 * (auth → crypto → …). Wired once in App.tsx, mirroring `configureEvaluator`.
 */
let currentUserId: () => string | undefined = () => undefined;
/**
 * Fetch a circle's complete roster and confirm it: the members this browser
 * confirms are pinned, nobody else. `anchored` is false when nobody besides
 * this user can be confirmed yet. Lives in stores/circles.
 */
let confirmCircleRoster: (circleId: string) => Promise<{ complete: boolean; anchored: boolean }> =
  async () => ({ complete: false, anchored: false });
/** A first key was taken on trust from this sender: confirm the circle from them on. */
let anchorOnFirstKey: (circleId: string, senderUserId: string | undefined) => void = () => {};
/** This browser cannot use its copy of a circle's key: ask for a fresh one. */
let requestAccess: (circleId: string) => Promise<void> = async () => {};

export function configureCircleKeyHeal(deps: {
  currentUserId: () => string | undefined;
  confirmCircleRoster?: (circleId: string) => Promise<{ complete: boolean; anchored: boolean }>;
  anchorOnFirstKey?: (circleId: string, senderUserId: string | undefined) => void;
  requestAccess?: (circleId: string) => Promise<void>;
}): void {
  currentUserId = deps.currentUserId;
  if (deps.confirmCircleRoster) confirmCircleRoster = deps.confirmCircleRoster;
  if (deps.anchorOnFirstKey) anchorOnFirstKey = deps.anchorOnFirstKey;
  if (deps.requestAccess) requestAccess = deps.requestAccess;
}

/**
 * The sealed name of each circle whose name is sealed under a known key
 * version (the server's `name_key_version`), for checking a first key against
 * it. Empty on any failure: the name check is then skipped and the signature
 * check still applies.
 */
async function sealedCircleNames(): Promise<Map<string, { name: EncryptedData; version: number }>> {
  const out = new Map<string, { name: EncryptedData; version: number }>();
  try {
    const res = await apiFetch(`/api/v1/circles${sealAloneQuery()}`);
    if (!res.ok) return out;
    const body = await res.json();
    const items = body?.data?.items ?? [];
    for (const c of Array.isArray(items) ? items : []) {
      // By the circle's canonical id, as the bundles are; nothing for a row
      // that names no circle.
      const id = circleIdFromServer(c?.id);
      if (id && c.encrypted_name?.nonce && c.encrypted_name?.ciphertext && typeof c.name_key_version === 'number') {
        out.set(id, { name: { nonce: c.encrypted_name.nonce, ciphertext: c.encrypted_name.ciphertext }, version: c.name_key_version });
      }
    }
  } catch {
    // the name check is an extra, never a precondition
  }
  return out;
}

/**
 * Why the last import did not produce a usable key for a circle, for the
 * "Locked circle" explanation. Absent = imported (or never seen).
 *
 * - `refused`: the wrap was there and was refused: a signature or pin did
 *   not check out, or it would have replaced a key this browser already
 *   holds. "This circle's key couldn't be verified."
 * - `unreadable`: the wrap does not open with any key this browser has,
 *   typically because it is sealed to the identity before a password reset.
 */
export type CircleKeyOutcome = 'refused' | 'unreadable';
const lastOutcomes = new Map<string, CircleKeyOutcome>();

export function circleKeyOutcome(circleId: string): CircleKeyOutcome | undefined {
  return lastOutcomes.get(circleId);
}

interface KeyBundle {
  circle_id: string;
  /** The classical wrap; absent on a copy that is a seal alone (served only when asked). */
  encrypted_circle_key?: { nonce: string; ciphertext: string };
  ephemeral_public_key?: string;
  key_version: number;
  sender_user_id?: string;
  wrap_signature?: string;
  /** Post-quantum: the same key sealed to this account's X-Wing key, and its signature. */
  pq_wrap?: string;
  pq_wrap_signature?: string;
  /** That signature's ML-DSA half, when its signer made one. */
  pq_wrap_signature_mldsa?: string;
  key_chain?: Array<{ from_version: number; to_version: number; encrypted_key: string; nonce: string }>;
  /** Self key only: the pseudonym the account's personal data is under. */
  user_pseudonym?: string;
  /** Self key only: another device asked for this copy again. */
  republish_requested?: boolean;
}

/**
 * The bundles as this browser takes them: the personal key's under exactly
 * SELF_CIRCLE_ID, the server's `Uuid::nil()` (its one route for both); every
 * other one must name a circle, and is kept by the circle's canonical id. A
 * bundle under another spelling of the nil id, or under an id that isn't a
 * UUID, is dropped and counted: never stored, chained, asked about, or
 * signed. Otherwise a nil id without hyphens could reach the personal key's
 * memory unmarked, and get a self key taken on trust signed.
 */
function keyBundlesFromServer(served: KeyBundle[]): KeyBundle[] {
  const kept: KeyBundle[] = [];
  for (const b of served) {
    if (b?.circle_id === SELF_CIRCLE_ID) {
      kept.push(b);
      continue;
    }
    const id = circleIdFromServer(b?.circle_id);
    if (id !== null) kept.push({ ...b, circle_id: id });
  }
  if (kept.length < served.length) console.warn(`[circleKeyHeal] dropped ${served.length - kept.length} key bundle(s) that name no circle`);
  return kept;
}

/**
 * Sign our own unsigned wraps that the server stores for us: a circle's
 * creation wrap, a self slot an older client left unsigned, and the self key.
 * Until they are signed, a device that holds nothing yet has to take them on
 * trust; once signed, a substitute fails.
 *
 * Only a key this browser held before this page load is vouched for
 * (`heldBeforeThisLoad`). A key first accepted in this load came off the
 * server on trust (first contact), and signing it would turn "whatever the
 * server sent" into "signed by us". `signOwnWrap` additionally checks the wrap
 * opens to exactly the key held. Once per wrap per load; best-effort and
 * fire-and-forget: nothing here can lose a key.
 */
const signAttempted = new Set<string>();
async function signUnsignedOwnWraps(bundles: KeyBundle[], me: string): Promise<void> {
  for (const b of bundles) {
    const isSelf = b.circle_id === SELF_CIRCLE_ID;
    if (b.wrap_signature) continue;
    // A copy that is a seal alone has no classical wrap to sign; its seal is signed already.
    if (!b.encrypted_circle_key || !b.ephemeral_public_key) continue;
    if (!isSelf && !sameId(b.sender_user_id, me)) continue;
    if (signAttempted.has(`${b.circle_id}:${b.key_version}`)) continue;
    if (!heldBeforeThisLoad(b.circle_id, b.key_version)) continue;
    // A personal key taken on trust is never vouched for from here: that
    // would put our signature on a server-chosen key.
    if (isSelf && selfKeyTakenOnTrust()) continue;
    signAttempted.add(`${b.circle_id}:${b.key_version}`);
    let signature: string | null = null;
    try {
      signature = signOwnWrap(b.circle_id, me, b.key_version, b.encrypted_circle_key!, b.ephemeral_public_key!);
    } catch {
      signature = null;
    }
    if (!signature) continue;
    try {
      // One route for both: the nil circle id addresses the self key. It
      // stores the signature only on these exact bytes, so it cannot land on
      // (or, as re-publishing old bytes could, revert) a key another device
      // published in the meantime.
      const res = await apiFetch(`/api/v1/circles/${b.circle_id}/wrap-signature`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key_version: b.key_version,
          encrypted_circle_key: b.encrypted_circle_key,
          ephemeral_public_key: b.ephemeral_public_key,
          wrap_signature: signature,
        }),
      });
      if (res.ok) {
        console.info(`[circleKeyHeal] signed our own ${isSelf ? 'self key' : `wrap for circle ${b.circle_id}`} (v${b.key_version})`);
      } else {
        // 409 key_wrap_changed: a rotation replaced the wrap meanwhile; the
        // next import sees the new one. 404/405: a server without the route.
        console.info(`[circleKeyHeal] own-wrap signature not stored for ${b.circle_id}: HTTP ${res.status}`);
      }
    } catch (e) {
      console.info(`[circleKeyHeal] own-wrap signature upload failed for ${b.circle_id}:`, errorLine(e));
    }
  }
}

/**
 * Fetch every circle key the server holds for us and store the ones that open.
 *
 * `recipientUserId` is required: `storeCircleKey` treats `senderUserId
 * === recipientUserId` as a self-signed wrap and verifies it against
 * our own signing key. Without it the self slot a rotation writes for
 * the rotating member reads as "unpinned signer" and is rejected, and
 * the circle can't be opened here after rotating it on this browser.
 */
export async function importCircleKeysFromServer(): Promise<CircleKeyImport> {
  const result: CircleKeyImport = { imported: 0, hasSelfKeyFromServer: false, selfKeyRetired: false, selfKeyServed: false, lookupOk: false, authFailed: false };
  if (!hasUserKeys()) return result;

  // Copies that are a seal alone are asked for only by a tab that holds the root.
  const response = await apiFetch(`/api/v1/circles/keys${sealAloneQuery()}`);
  // A 401 that survived apiFetch's refresh-and-retry is an auth problem, not a
  // statement about this account's keys. Saying so lets the caller avoid
  // reporting "no self key", and telling the user to reload key material, when
  // nothing could be read at all.
  if (response.status === 401 || response.status === 403) {
    result.authFailed = true;
    return result;
  }
  if (!response.ok) return result;

  const data = await response.json();
  if (!data.success || !Array.isArray(data.data)) return result;

  // Past every early return: whatever the list contains is the truth about
  // this account, not a network artefact.
  result.lookupOk = true;

  const me = currentUserId();
  // Pins and key memory are per user; read them in this user's namespace.
  if (me) loadPinnedKeysFromStorage(me);
  const bundles = keyBundlesFromServer(data.data as KeyBundle[]);

  // A circle this browser holds nothing for gets its first key here, which is
  // taken only from a member it confirms and only if it opens the circle's
  // name sealed under that very version.
  const firstKey = new Set(
    bundles.filter((b) => b.circle_id !== SELF_CIRCLE_ID && !holdsOrRemembersCircleKey(b.circle_id)).map((b) => b.circle_id),
  );
  const names = firstKey.size > 0 ? await sealedCircleNames() : new Map<string, { name: EncryptedData; version: number }>();
  // A seal signature's ML-DSA half is checked by code loaded on demand: load it first.
  if (bundles.some((b) => b.pq_wrap_signature_mldsa)) await ensureMlDsa();

  const importOne = (keyBundle: KeyBundle, opts: { allowFirstContact?: boolean } = {}): 'stored' | 'retired' => {
    const sealed = names.get(keyBundle.circle_id);
    return storeCircleKey(
      keyBundle.circle_id,
      // Null with the ephemeral key: a copy that is a seal alone.
      keyBundle.encrypted_circle_key
        ? { nonce: keyBundle.encrypted_circle_key.nonce, ciphertext: keyBundle.encrypted_circle_key.ciphertext }
        : null,
      keyBundle.ephemeral_public_key ?? null,
      {
        senderUserId: keyBundle.sender_user_id,
        recipientUserId: me,
        wrapSignatureHex: keyBundle.wrap_signature,
        keyVersion: keyBundle.key_version,
        pqWrapHex: keyBundle.pq_wrap,
        pqWrapSignatureHex: keyBundle.pq_wrap_signature,
        pqWrapSignatureMldsaHex: keyBundle.pq_wrap_signature_mldsa,
        allowFirstContact: opts.allowFirstContact,
        sealedName: sealed && sealed.version === keyBundle.key_version ? sealed.name : undefined,
        recordedPseudonym: keyBundle.circle_id === SELF_CIRCLE_ID ? keyBundle.user_pseudonym : undefined,
      },
    );
  };

  // Circles whose wrap was refused only for want of a confirmed roster: a
  // rotation by a member this browser has not confirmed yet, or a first key,
  // looks exactly like that. They get one retry, after the roster is read and
  // confirmed.
  const needRoster: KeyBundle[] = [];

  for (const keyBundle of bundles) {
    // Recorded before the decrypt attempt: "the account has a self key" and
    // "we can read it" are different facts and the caller needs both.
    if (keyBundle.circle_id === SELF_CIRCLE_ID) {
      result.selfKeyServed = true;
    }
    try {
      const stored = importOne(keyBundle);
      lastOutcomes.delete(keyBundle.circle_id);
      // Only after storeCircleKey returns: it throws when the wrap does not
      // decrypt. Paired with selfKeyServed above, the caller can tell a corrupt
      // wrap (served, unopenable, protecting nothing) from a live key belonging
      // to another keypair (served, unopenable, protecting everything). The
      // personal key of an identity from before a reset opens but is only kept
      // to read with: it is not the account's key in use here.
      if (keyBundle.circle_id === SELF_CIRCLE_ID) {
        result.hasSelfKeyFromServer = stored !== 'retired';
        result.selfKeyRetired = stored === 'retired';
      }
      result.imported++;
      // Previous key versions, so historical data still decrypts.
      if (keyBundle.key_chain && keyBundle.key_chain.length > 0) {
        importKeyChain(keyBundle.circle_id, keyBundle.key_chain);
      }
    } catch (err) {
      if (err instanceof CircleKeyRefusedError && err.retryAfterRoster && keyBundle.circle_id !== SELF_CIRCLE_ID) {
        needRoster.push(keyBundle);
        continue;
      }
      lastOutcomes.set(keyBundle.circle_id, err instanceof CircleKeyRefusedError ? 'refused' : 'unreadable');
      if (keyBundle.circle_id !== SELF_CIRCLE_ID) void requestAccess(keyBundle.circle_id);
      if (keyBundle.circle_id === SELF_CIRCLE_ID) {
        // hasSelfKeyFromServer stays false, but selfKeyServed is already true,
        // so the caller knows this is "cannot read" rather than "does not
        // exist". It must not mint over it on that basis alone: only a corrupt
        // wrap protects nothing. A good key may belong to a keypair this
        // browser does not have, while the phone reads it fine and is still
        // writing under it.
        console.warn('[circleKeyHeal] Self key from server is undecryptable:', errorLine(err));
      } else {
        console.error(`[circleKeyHeal] Failed to store key for circle ${keyBundle.circle_id}:`, errorLine(err));
      }
    }
  }

  for (const keyBundle of needRoster) {
    let pass = { complete: false, anchored: false };
    try {
      pass = await confirmCircleRoster(keyBundle.circle_id);
    } catch {
      pass = { complete: false, anchored: false };
    }
    // Nobody here can be confirmed yet (a legacy circle on a new browser, a
    // reset without the recovery key): the first key is taken on trust, once,
    // and the circle is confirmed from its sender on.
    const onTrust = firstKey.has(keyBundle.circle_id) && pass.complete && !pass.anchored;
    try {
      if (!pass.complete) throw new Error('the roster could not be read in full');
      importOne(keyBundle, { allowFirstContact: onTrust });
      if (onTrust) anchorOnFirstKey(keyBundle.circle_id, keyBundle.sender_user_id);
      lastOutcomes.delete(keyBundle.circle_id);
      result.imported++;
      if (keyBundle.key_chain && keyBundle.key_chain.length > 0) {
        importKeyChain(keyBundle.circle_id, keyBundle.key_chain);
      }
    } catch (err) {
      lastOutcomes.set(keyBundle.circle_id, 'refused');
      // Store nothing, and ask the other members' apps for a copy this
      // browser can take.
      void requestAccess(keyBundle.circle_id);
      console.error(`[circleKeyHeal] Failed to store key for circle ${keyBundle.circle_id} after confirming its roster:`, errorLine(err));
    }
  }

  // Every key import is followed by the records read. Awaited: on a circle
  // with records only a version the records accept is sealed under, and on
  // one this browser keeps nothing for, nothing until this load's import
  // has run; the guards that heal re-check after this.
  const links = new Map(bundles.filter((b) => b.circle_id !== SELF_CIRCLE_ID).map((b) => [b.circle_id, b.key_chain ?? []]));
  await importRefreshRecords(links).catch((e) => console.error('[circleKeyHeal] the records import failed:', errorLine(e)));

  if (me) {
    // Detached: signing is an upgrade of what is stored, never a precondition
    // for reading it.
    void signUnsignedOwnWraps(bundles, me);
    const selfBundle = bundles.find((b) => b.circle_id === SELF_CIRCLE_ID);
    if (selfBundle) {
      void settlePersonalCopy(selfBundle, me);
      // Awaited: the personal fix read right after this import may be sealed
      // under a key replaced since, which opens only with its retired copy
      // (there is one only beside a published copy).
      await readRetiredPersonalCopies(me);
    }
  }

  return result;
}

/** Accounts whose retired personal copies this page has read (once a page: they change only when a key is replaced). */
const retiredCopiesRead = new Set<string>();

/**
 * The retired personal copies, kept to read history with (crypto `keepRetiredPersonalCopies`).
 * Read again on a later import only when this browser could not check them yet.
 */
export async function readRetiredPersonalCopies(me: string): Promise<void> {
  if (retiredCopiesRead.has(me)) return;
  let copies: KeyBundle[];
  try {
    const res = await apiFetch(`/api/v1/users/me/self-key/retired${sealAloneQuery()}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return;
    const body = await res.json();
    copies = Array.isArray(body?.data) ? body.data : [];
  } catch (e) {
    console.info('[circleKeyHeal] could not read the retired personal copies:', errorLine(e));
    return;
  }
  if (copies.length === 0) {
    retiredCopiesRead.add(me);
    return;
  }
  // The newest first: the latest fixes were sealed under the key replaced last.
  const newestFirst = [...copies].sort((a, b) =>
    String((b as { retired_at?: string }).retired_at ?? '').localeCompare(String((a as { retired_at?: string }).retired_at ?? '')));
  try {
    if (newestFirst.some((c) => c.pq_wrap_signature_mldsa)) await ensureMlDsa();
  } catch {
    return;
  }
  let added: number | null;
  try {
    added = keepRetiredPersonalCopies(me, newestFirst.map(copyOf));
  } catch (e) {
    console.info('[circleKeyHeal] the retired personal copies were not kept:', errorLine(e));
    return;
  }
  if (added === null) return;
  retiredCopiesRead.add(me);
  if (added) console.info(`[circleKeyHeal] kept ${added} retired personal key(s) to read history with`);
}

/**
 * What this browser does about the personal copy the server served, by itself,
 * never "reload this page" or "Repair my other devices", within the rules
 * every device follows. A hacked server can wake and flag at will, so every
 * limit lives here too:
 *
 *  - This browser holds the recorded key: the holder's check. `cannot-open` →
 *    re-publish that key, signed, with its pseudonym: only a key not taken on
 *    trust, only with the real signing key, at most once an hour, never a mint.
 *    `unsigned` → signed in place by `signUnsignedOwnWraps`. A copy that opens
 *    to a different key → nothing: that is repaired by adoption, never by
 *    re-publishing.
 *  - It does not: the adoption verdict (adoption itself happened, if allowed,
 *    when the import stored the copy). `cannot-open`, `unsigned`, or only the
 *    stand-in signing key here → report it (`POST /users/me/self-key/unreadable`
 *    with the copy's sha256), once per distinct copy. `pseudonym-mismatch` (or
 *    nothing recorded) → no report: if this browser's own key opens the copy,
 *    the record is wrong, and it is repaired with the compare-and-set.
 *    `signature-invalid` is only logged.
 */
const REPUBLISH_AT_MOST_EVERY_MS = 60 * 60 * 1000;
let lastRepublishAt = 0;
// Kept by the account's canonical id.
const REPORTED_PREFIX = 'pingolin.personal_copy_reported';
const REPUBLISHED_PREFIX = 'pingolin.personal_copy_republished_at';
const reportedKey = (me: string) => `${REPORTED_PREFIX}.${canonicalId(me)}`;
const republishedKey = (me: string) => `${REPUBLISHED_PREFIX}.${canonicalId(me)}`;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The copies reported from every spelling of the account: all of them. */
const REPORTED_SPELLINGS: SpellingStore<unknown[]> = {
  prefix: REPORTED_PREFIX,
  parse: (text) => {
    const v = parseJson(text);
    return Array.isArray(v) ? v : null;
  },
  text: (value) => JSON.stringify(value),
  fold: (sources) => {
    const seen = new Set<string>();
    const value: unknown[] = [];
    for (const s of sources) {
      for (const x of s.value) {
        const k = JSON.stringify(x);
        if (!seen.has(k)) {
          seen.add(k);
          value.push(x);
        }
      }
    }
    return { value, lost: new Set() };
  },
  settled: () => true,
};

/** The last republish from every spelling of the account: the latest. */
const REPUBLISHED_SPELLINGS: SpellingStore<number> = {
  prefix: REPUBLISHED_PREFIX,
  parse: (text) => {
    const v = parseJson(text);
    return typeof v === 'number' ? v : null;
  },
  text: (value) => JSON.stringify(value),
  fold: (sources) => ({ value: Math.max(...sources.map((s) => s.value)), lost: new Set() }),
  settled: () => true,
};

let spellingsAdoptedFor: string | null = null;

/** Once per account in a page load: what was kept under another spelling of its id is adopted (lib/accountSpellings). */
function adoptOtherSpellings(me: string): void {
  const account = canonicalId(me);
  if (spellingsAdoptedFor === account) return;
  spellingsAdoptedFor = account;
  try {
    adoptSpellings(localStorage, REPORTED_SPELLINGS, account);
    adoptSpellings(localStorage, REPUBLISHED_SPELLINGS, account);
  } catch {
    // The limits still hold for this page load.
  }
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The limits still hold for this page load.
  }
}

/** At most this often per account here: a rotation of the personal key for seals alone, a pass over the retired copies. */
const SEALS_ALONE_ROTATE_EVERY_MS = 60 * 60 * 1000;
const SEALS_ALONE_RETIRED_EVERY_MS = 6 * 60 * 60 * 1000;
const sealsAloneRotatedKey = (me: string) => `pingolin.personal_copy_seals_alone.rotated.${me}`;
const sealsAloneRetiredKey = (me: string) => `pingolin.personal_copy_seals_alone.retired.${me}`;

/** What `finishPersonalCopyAlone` did. */
export interface PersonalCopyAloneResult {
  rotated: boolean;
  /** Retired copies that took a seal made here, and ones that kept the seal they had. */
  retiredSealed: number;
  retiredDropped: number;
}

/**
 * The personal copy, for a browser that holds the key
 * in use and was served it as the published copy (`settlePersonalCopy`, status 'opens'). Once every
 * session of the account reads seals alone and this page writes them:
 *  - a published copy that still has a classical wrap is replaced by a new personal key sealed alone
 *    (`publishNewSelfKey` with `rotateForSealsAlone`): the server keeps the replaced copy, retired,
 *    and this browser keeps the old key to read with;
 *  - each retired copy with a classical wrap loses it (`POST /users/me/self-key/seal-alone`, named by
 *    the wrap's sha256): one whose seal opens to the same key keeps that seal, one without a seal is
 *    sealed here first (`personalCopySealAlonePlan`).
 * The server refuses both while any session of the account does not read seals alone.
 */
export async function finishPersonalCopyAlone(me: string, bundle: KeyBundle, now = Date.now()): Promise<PersonalCopyAloneResult> {
  const result: PersonalCopyAloneResult = { rotated: false, retiredSealed: 0, retiredDropped: 0 };
  if (!pqSealWritersEnabled() || !pqSealAloneWritersEnabled() || !accountReadsSealAlone()) return result;
  if (selfKeyTakenOnTrust() || !hasAuthoritativeSigningKey()) return result;
  if (bundle.encrypted_circle_key && now - readJson<number>(sealsAloneRotatedKey(me), 0) >= SEALS_ALONE_ROTATE_EVERY_MS) {
    writeJson(sealsAloneRotatedKey(me), now);
    const published = await publishNewSelfKey(me, { rotateForSealsAlone: true });
    result.rotated = published.status === 'published';
    console.info(`[circleKeyHeal] personal key replaced by one sealed alone: ${published.status}`);
  }
  if (!result.rotated && now - readJson<number>(sealsAloneRetiredKey(me), 0) < SEALS_ALONE_RETIRED_EVERY_MS) return result;
  writeJson(sealsAloneRetiredKey(me), now);
  let retired: KeyBundle[];
  try {
    const res = await apiFetch(`/api/v1/users/me/self-key/retired${sealAloneQuery()}`);
    if (!res.ok) return result;
    const body = await res.json();
    retired = Array.isArray(body?.data) ? body.data : [];
  } catch {
    return result;
  }
  if (!retired.some((c) => c.encrypted_circle_key)) return result;
  try {
    // A seal's ML-DSA half is checked, and a new seal's made, with the ML-DSA code loaded.
    await ensureMlDsa();
  } catch {
    return result;
  }
  for (const copy of retired) {
    if (!copy.encrypted_circle_key) continue;
    const plan = personalCopySealAlonePlan(me, copyOf(copy));
    if (!plan) continue;
    try {
      const res = await apiFetch('/api/v1/users/me/self-key/seal-alone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          copy_sha256: await copySha256(copy),
          ...(plan.kind === 'seal'
            ? {
                pq_wrap: plan.pqWrapHex,
                pq_wrap_signature: plan.pqWrapSignatureHex,
                ...(plan.pqWrapSignatureMldsaHex ? { pq_wrap_signature_mldsa: plan.pqWrapSignatureMldsaHex } : {}),
              }
            : {}),
        }),
      });
      if (res.ok) {
        if (plan.kind === 'seal') result.retiredSealed++;
        else result.retiredDropped++;
      }
    } catch {
      // The next pass tries again.
    }
  }
  if (result.retiredSealed || result.retiredDropped) {
    console.info(`[circleKeyHeal] retired personal copies as seals alone: ${result.retiredSealed} sealed, ${result.retiredDropped} kept their seal`);
  }
  return result;
}

/** sha256 over the served copy's raw bytes, as the server computes it: encrypted_self_key ‖ nonce ‖ ephemeral. */
async function copySha256(bundle: KeyBundle): Promise<string> {
  const hexToBytes = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((b) => parseInt(b, 16)));
  // A copy that is a seal alone is named by its seal, as the server names it.
  const parts = bundle.encrypted_circle_key
    ? [bundle.encrypted_circle_key.ciphertext, bundle.encrypted_circle_key.nonce, bundle.ephemeral_public_key ?? ''].map(hexToBytes)
    : [hexToBytes(bundle.pq_wrap ?? '')];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  const digest = await crypto.subtle.digest('SHA-256', all);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function copyOf(bundle: KeyBundle): PublishedPersonalCopy {
  return {
    // Empty for a copy that is a seal alone, which carries its seal instead.
    encryptedKey: { nonce: bundle.encrypted_circle_key?.nonce ?? '', ciphertext: bundle.encrypted_circle_key?.ciphertext ?? '' },
    ephemeralPublicKey: bundle.ephemeral_public_key ?? '',
    pqWrapHex: bundle.pq_wrap,
    pqWrapSignatureHex: bundle.pq_wrap_signature,
    pqWrapSignatureMldsaHex: bundle.pq_wrap_signature_mldsa,
    keyVersion: bundle.key_version,
    wrapSignatureHex: bundle.wrap_signature,
  };
}

async function settlePersonalCopy(bundle: KeyBundle, me: string): Promise<void> {
  adoptOtherSpellings(me);
  if (bundle.pq_wrap_signature_mldsa) await ensureMlDsa();
  const copy = copyOf(bundle);
  const verdict = personalCopyVerdict(me, copy, bundle.user_pseudonym);
  if (verdict === 'own-copy-matches') {
    const status = checkPublishedPersonalCopy(me, copy);
    if (status === 'opens') {
      writeJson(reportedKey(me), []);
      // The key in use is held here and published as itself.
      await finishPersonalCopyAlone(me, bundle).catch((e) => {
        console.info('[circleKeyHeal] personal copy, seals alone:', errorLine(e));
      });
      return;
    }
    if (status !== 'cannot-open') return;
    const last = Math.max(lastRepublishAt, readJson<number>(republishedKey(me), 0));
    if (hasAuthoritativeSigningKey() && !selfKeyTakenOnTrust() && Date.now() - last >= REPUBLISH_AT_MOST_EVERY_MS) {
      lastRepublishAt = Date.now();
      writeJson(republishedKey(me), lastRepublishAt);
      await republishPersonalCopy(me);
    }
    return;
  }
  if (verdict === 'nothing-recorded' || verdict === 'pseudonym-mismatch') {
    const status = checkPublishedPersonalCopy(me, copy);
    if (status === 'opens' || status === 'unsigned') await repairPersonalRecord(me, bundle);
    return;
  }
  if (verdict === 'signature-invalid') {
    console.warn('[circleKeyHeal] the personal copy carries a signature that is not ours; not adopted, not reported');
    return;
  }
  if (verdict !== 'cannot-open' && verdict !== 'unsigned' && verdict !== 'no-signing-key') return;
  let sha: string;
  try {
    sha = await copySha256(bundle);
  } catch {
    return;
  }
  const reported = readJson<string[]>(reportedKey(me), []);
  if (reported.includes(sha)) return; // once per distinct copy
  try {
    const res = await apiFetch('/api/v1/users/me/self-key/unreadable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ copy_sha256: sha }),
    });
    if (res.ok) writeJson(reportedKey(me), [...reported, sha].slice(-20));
    console.info(`[circleKeyHeal] personal copy not usable here (${verdict}); asked the other devices (HTTP ${res.status})`);
  } catch (e) {
    console.info('[circleKeyHeal] could not report the personal copy:', errorLine(e));
  }
}

/**
 * This browser's own key opens the published copy, but the record names
 * another key (or none): correct it, on exactly the copy read.
 */
async function repairPersonalRecord(me: string, bundle: KeyBundle): Promise<void> {
  const pseudonym = heldSelfKeyPseudonym(me);
  if (!pseudonym) return;
  try {
    const res = await apiFetch('/api/v1/users/me/self-key/pseudonym', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key_version: bundle.key_version,
        encrypted_circle_key: bundle.encrypted_circle_key,
        ephemeral_public_key: bundle.ephemeral_public_key,
        // A copy that is a seal alone is named by its seal.
        ...(bundle.encrypted_circle_key ? {} : { pq_wrap: bundle.pq_wrap }),
        user_pseudonym: pseudonym,
      }),
    });
    console.info(`[circleKeyHeal] the personal copy's record now names the key it carries (HTTP ${res.status})`);
  } catch (e) {
    console.info('[circleKeyHeal] could not repair the personal record:', errorLine(e));
  }
}

/**
 * Re-publish the personal key held here for this account's other devices:
 * the same key, wrapped for this account's current keys, signed, with its
 * pseudonym. Never a key taken on trust, never unsigned.
 */
async function republishPersonalCopy(me: string): Promise<void> {
  if (selfKeyTakenOnTrust() || !hasAuthoritativeSigningKey()) return;
  const pseudonym = heldSelfKeyPseudonym(me);
  if (!pseudonym) return;
  let wrapped: { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string; wrapSignature: string };
  try {
    wrapped = wrapCircleKeyForMember(SELF_CIRCLE_ID, getMyPublicKeyHex(), {
      senderUserId: me,
      recipientUserId: me,
      keyVersion: 1,
      domain: DOMAIN_CIRCLE_MEMBER_WRAP,
    });
  } catch (e) {
    console.info('[circleKeyHeal] could not wrap the personal key for re-publishing:', errorLine(e));
    return;
  }
  if (!wrapped.wrapSignature) return; // unsigned, the others would refuse it
  // The same key sealed to this account's own X-Wing key beside the wrap, or alone when every
  // session of the account reads one. The seal goes with its ML-DSA half once that code is loaded;
  // without it, the Ed25519 half alone.
  if (pqSealWritersEnabled()) await ensureMlDsa().catch(() => {});
  const sealed = pqSealWritersEnabled() ? sealHeldPersonalCopy(me) : null;
  const alone = !!sealed && pqSealAloneWritersEnabled() && accountReadsSealAlone();
  // The writers' rule: from an account held to pairs the personal copy is a seal signed by both
  // halves, alone, or it is not written.
  if (accountHeldToPairs() && !(alone && sealed?.pqWrapSignatureMldsaHex)) {
    console.info('[circleKeyHeal] the personal copy is not re-published: only a seal may go and none could be made');
    return;
  }
  try {
    const res = await apiFetch('/api/v1/users/me/self-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(alone ? {} : {
          encrypted_self_key: wrapped.encryptedCircleKey,
          ephemeral_public_key: wrapped.ephemeralPublicKey,
          wrap_signature: wrapped.wrapSignature,
        }),
        user_pseudonym: pseudonym,
        ...sealWireFields(sealed),
        // The same key, re-wrapped: never a new one (see selfKeyPublish).
        replace: true,
      }),
    });
    console.info(`[circleKeyHeal] re-published the personal copy for this account's other devices (HTTP ${res.status})`);
  } catch (e) {
    console.info('[circleKeyHeal] personal copy re-publish failed:', errorLine(e));
  }
}

/**
 * Look at the personal copy again now, on the page's own clock while this
 * browser cannot use what it holds: adopt a copy another device published,
 * or report again. Shares an import already in flight.
 */
export async function recheckPersonalCopy(): Promise<void> {
  if (!hasUserKeys()) return;
  if (!inFlight) {
    lastHealAtMs = Date.now();
    inFlight = importCircleKeysFromServer()
      .catch((err) => {
        console.warn('[circleKeyHeal] personal copy re-check failed:', errorLine(err));
        return { imported: 0, hasSelfKeyFromServer: false, selfKeyRetired: false, selfKeyServed: false, lookupOk: false, authFailed: false };
      })
      .finally(() => {
        inFlight = null;
      });
  }
  await inFlight;
}

/**
 * True when `circleId`'s key is usable, pulling keys once if it isn't.
 *
 * Returns false without a network call when no user keys are loaded at all:
 * that is the account-key failure, which the auth store's restore ladder
 * already handles and which no amount of key-fetching can fix.
 */
export async function ensureCircleKey(circleId: string, opts: { force?: boolean } = {}): Promise<boolean> {
  if (hasCircleKeyInUse(circleId)) return true;
  if (!hasUserKeys()) return false;

  const now = Date.now();
  if (!inFlight) {
    // A miss inside the cooldown still gets an answer, just without a second
    // request: whatever the last import found is what we have. A person
    // waiting on a save (`awaitCircleKey`) may skip the cooldown.
    if (!opts.force && now - lastHealAtMs < HEAL_COOLDOWN_MS) return false;
    lastHealAtMs = now;
    inFlight = importCircleKeysFromServer()
      .catch((err) => {
        console.warn('[circleKeyHeal] key refresh failed:', errorLine(err));
        return { imported: 0, hasSelfKeyFromServer: false, selfKeyRetired: false, selfKeyServed: false, lookupOk: false, authFailed: false };
      })
      .finally(() => {
        inFlight = null;
      });
  }

  await inFlight;
  return hasCircleKeyInUse(circleId);
}

/**
 * `ensureCircleKey`, patiently, for something a person just asked for (saving a
 * place, sending a check-in): it looks again after each of `delaysMs`, so a key
 * that is still arriving is waited for instead of answered with "reload and try
 * again". The page may still be loading keys, or another member's app may be
 * handing the circle over, which this browser picks up on its next poll.
 * Bounded: `false` after the last look, and the caller then says so in plain
 * words.
 */
export async function awaitCircleKey(
  circleId: string,
  delaysMs: number[] = [2000, 5000, 10000],
): Promise<boolean> {
  if (await ensureCircleKey(circleId)) return true;
  for (const delay of delaysMs) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (await ensureCircleKey(circleId, { force: true })) return true;
  }
  return false;
}

/** Said when a circle still is not open here after `awaitCircleKey`. */
export const CIRCLE_NOT_OPEN_HERE =
  "This circle isn't open in this browser yet. Try again once it opens.";

/** The same for the personal record (the self key), which is no circle. */
export const PERSONAL_NOT_OPEN_HERE =
  "Your personal location isn't open in this browser yet. Try again once it opens.";

/** Which of the two to say after `awaitCircleKey(keyId)` gave up. */
export function notOpenHere(keyId: string): string {
  return keyId === SELF_CIRCLE_ID ? PERSONAL_NOT_OPEN_HERE : CIRCLE_NOT_OPEN_HERE;
}

/** Sign-out must not leave a cooldown that outlives the session. */
export function resetCircleKeyHeal(): void {
  lastHealAtMs = 0;
  inFlight = null;
  signAttempted.clear();
  lastOutcomes.clear();
  lastRepublishAt = 0;
  spellingsAdoptedFor = null;
  retiredCopiesRead.clear();
}
