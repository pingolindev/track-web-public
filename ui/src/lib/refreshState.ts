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
 * What this browser remembers about each circle's refresh records, kept per
 * account next to the circle trust records: the web counterpart of the SDK's
 * reserved pins-blob entries (`~rrh`, `~rra`, `~rrm`, `~rrv`), field for
 * field.
 *
 * Per circle, only what the import (lib/refreshImport) decided:
 *  - `head`: the record this browser took as its reference, the newest one:
 *    its version, chain value and digest. The next records must follow it; a
 *    served record at or below it that isn't this browser's own is a fork.
 *  - `sealing`: the version it seals under (0: none).
 *  - `forked`: two chains were seen; nothing is sealed, delivered
 *    or rotated until an import of the whole chain settles it.
 *  - `anchor`: what checks the key the circle's secret S comes
 *    from: the first record's version V0, the anchor A (V0 for a
 *    genesis, V0 - 1 for a transition), the first record's digest
 *    and the tag the anchor key must verify over it. So S can be
 *    derived again on a later load without the first record.
 *  - `facts`: each member's last word by code: the last
 *    version a record named them, in which state and role,
 *    with which key commitment, the last version that
 *    included them, and whether a departure counts.
 *  - `history`: this browser's chain values and signers by
 *    version, the last 100 up to its head, for the fork rule; with
 *    the wire_chain of the copy taken at each, once known, and the
 *    record's format when it is 2 (a format-2 record links its
 *    predecessor's whole signed wire, and formats only go up).
 *  - `own`: this browser's own record (its wire bytes, hex), from
 *    the server's 200 until an import takes a record at or above its
 *    version: while it is there the circle seals under its version,
 *    with the key its tag names, or under nothing, never an older
 *    version (a reload between an eject's 200 and that import would
 *    otherwise seal under a key the member removed holds).
 *  - `waiting`: every version above the head where a
 *    record waits here, with that record's chain value: no
 *    record is built on the head until an import decides
 *    each, whatever a later import withholds or serves
 *    there instead, or a reload forgets.
 * A circle has an entry only once it has records (or a head latched
 * it): it is never legacy again. A circle this account left (or
 * deleted) keeps a mark instead, until a state is kept for it again
 * (a re-join): another page of the account then takes the leave,
 * and never writes back a fork it saw. A circle that had records
 * here keeps a latched mark, `{ left: true, latched: true }`, so a
 * re-join counts as having records whatever the server serves; one
 * that never had records keeps `{ left: true }`, and its re-join is
 * the import's to decide.
 *
 * Kept per user in localStorage, like the trust records: it survives a reload
 * (the web re-imports every key from the server on each load, so without this
 * each load would be first sight again) and a same-user sign-out, and another
 * account on the same browser reads its own namespace. Nothing here is secret:
 * codes and commitments are keyed by the circle's secret S and reveal nothing
 * without it, and S itself is never stored: the web derives it again on each
 * load, once the anchor key is checked, and keeps it in memory only.
 *
 * An entry that doesn't hold together as a whole is not read as a state: it
 * stays as it is, written back as it is, and the engine holds that circle
 * latched and forked. Kept text that can't be read at all (a read that threw,
 * text that doesn't parse, a top level that isn't an object) is never
 * "nothing kept": nothing is written over it, the engine reads each circle as
 * on a fresh install (its import checked against the account's own head) and
 * seals nothing it can't keep, and only the first sign-in after this
 * browser's own sign-out replaces it (`resetUnreadableRecordState`).
 */

import { MAX_VERSION, parseWire, type ChainRole, type EntryState } from './refreshRecord';
import { noteEntryUnreadable, noteStoreUnreadable } from './storeHealth';

const STORAGE_PREFIX = 'pingolin.circle_refresh_records.';

/** How many of this browser's own chain values are kept per circle (the SDK's `~rrv`). */
export const MAX_KEPT_CHAINS = 100;

export interface StoredFact {
  version: number;
  state: EntryState;
  role: ChainRole;
  /** Hex, 32 bytes. */
  commitment: string;
  lastIncluded: number;
  departureMayCount: boolean;
  /**
   * The standing inclusion's commitment, hex, or null. Optional: a fact kept
   * before it existed reads fail-closed: its commitment only when it is an
   * inclusion, else null.
   */
  inclusion?: string | null;
  /** The last version a record named them as anything but pending. Optional: a fact kept before this field reads its own version. */
  lastNamedNotPending?: number;
  /**
   * The public keys (hex, 32 bytes each) of the confirmed row a record
   * accepted here matched when it included this code. Optional: none kept
   * (a fact kept before them), and a signer who has left since then waits.
   */
  vouched?: { sharing: string; signing: string };
}

export interface StoredChain {
  /** Chain value and digest: hex, 32 bytes each. */
  head: { version: number; chain: string; digest: string } | null;
  /** 0: nothing to seal under. */
  sealing: number;
  forked: boolean;
  /** The version from which a seal of the circle's key needs its ML-DSA half; none: not known. */
  pairsFrom?: number;
  /** Digest and tag: hex, 32 bytes each. */
  anchor: { v0: number; anchor: number; digest: string; tag: string } | null;
  /** By code (hex, 32 bytes). */
  facts: Record<string, StoredFact>;
  /**
   * By version (decimal): chain value and signer code, hex; with the key tag
   * and the digest of its record when that record vouched for its tag here
   * (bound to the step when read); the wire_chain of the copy taken there
   * once known (hex, 32 bytes), and `format: 2` for a format-2 record (none:
   * format 1). Kept before format 2: neither.
   */
  history: Record<string, { chain: string; signer: string; tag?: string; digest?: string; wire?: string; format?: 2 }>;
  /** This browser's own record, taken by the server and not taken back here yet: its wire bytes, hex. */
  own?: string;
  /** The records waited on above the head: by version (decimal), their chain values (hex, 32 bytes). */
  waiting?: Record<string, string>;
  /**
   * The versions passed over above the head (rejected here, for whom they
   * include or as misattributed): by version (decimal), each record's chain
   * value (hex, 32 bytes) and what it counted: the codes of the removals that
   * counted in it and the roles it moved (only when rejected for whom it
   * includes), by code. Kept exactly as a wait is, and counted while its
   * record isn't judged again, so a reload never forgets its removals.
   */
  passed?: Record<string, { chain: string; removals: string[]; roles: Record<string, ChainRole> }>;
}

type Blob = Record<string, unknown>;

const keyFor = (me: string) => `${STORAGE_PREFIX}${me.toLowerCase()}`;
const HEX32 = /^[0-9a-f]{64}$/;
const STATES: readonly EntryState[] = ['included', 'pending', 'removed', 'departed'];
const ROLES: readonly ChainRole[] = ['owner', 'admin', 'member'];

const isVersion = (v: unknown, min: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= MAX_VERSION;
const isHex32 = (v: unknown): v is string => typeof v === 'string' && HEX32.test(v);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const LEFT = { left: true } as const;
const LEFT_LATCHED = { left: true, latched: true } as const;
const isLeft = (v: unknown) => isObject(v) && v.left === true;
const isLatchedLeft = (v: unknown) => isLeft(v) && (v as Record<string, unknown>).latched === true;

/** The kept text: nothing yet (`{}`), a blob, or unreadable (why: the read threw, or the text doesn't decode). */
type Kept = { ok: true; blob: Blob } | { ok: false; why: 'throw' | 'decode' };

function readKept(me: string): Kept {
  let raw: string | null;
  try {
    raw = localStorage.getItem(keyFor(me));
  } catch {
    noteStoreUnreadable('records', me);
    return { ok: false, why: 'throw' };
  }
  if (raw === null) return { ok: true, blob: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed)) {
      if (Object.values(parsed).some(isBad)) noteEntryUnreadable('records', me);
      return { ok: true, blob: parsed };
    }
  } catch {
    // Doesn't decode: below.
  }
  noteStoreUnreadable('records', me);
  return { ok: false, why: 'decode' };
}

/** An entry that is there, isn't a leave mark, and doesn't hold together. */
const isBad = (entry: unknown): boolean => entry !== undefined && !isLeft(entry) && valid(entry) === null;

/** Whether this user's kept text can be read now; while it can't, nothing is written over it. */
export function recordStateReadable(me: string): boolean {
  return readKept(me).ok;
}

/**
 * Whether the circle's kept entry is there but doesn't hold together (not a
 * state, not a leave mark): it stays as it is, and the circle is held strict.
 */
export function recordStateBad(me: string, circleId: string): boolean {
  const kept = readKept(me);
  return kept.ok && isBad(kept.blob[circleId.toLowerCase()]);
}

/**
 * At the first sign-in after this browser's own sign-out: kept text that still
 * doesn't decode is replaced by nothing (the state of a fresh profile); in
 * text that reads, only the entries that still don't hold together go, and
 * every other entry stays as it was: those circles read their chains again as
 * on first sight, with the account's own heads. A read that throws replaces
 * nothing: it is only tried again. True when anything was replaced.
 */
export function resetUnreadableRecordState(me: string): boolean {
  const kept = readKept(me);
  if (!kept.ok && kept.why !== 'decode') return false;
  try {
    if (!kept.ok) {
      localStorage.removeItem(keyFor(me));
      console.warn('[refresh] the kept record state could not be read; replaced at this sign-in');
      return true;
    }
    const bad = Object.keys(kept.blob).filter((id) => isBad(kept.blob[id]));
    if (bad.length === 0) return false;
    for (const id of bad) delete kept.blob[id];
    localStorage.setItem(keyFor(me), JSON.stringify(kept.blob));
    console.warn(`[refresh] ${bad.length} kept entr${bad.length === 1 ? 'y' : 'ies'} that didn't hold together replaced at this sign-in`);
    return true;
  } catch {
    return false;
  }
}

/** A stored entry, when every part of it holds; otherwise null (as if nothing were kept). */
function valid(s: unknown): StoredChain | null {
  if (!isObject(s)) return null;
  const { head, sealing, forked, anchor, facts, history } = s;
  if (head !== null && !(isObject(head) && isVersion(head.version, 1) && isHex32(head.chain) && isHex32(head.digest))) return null;
  if (!isVersion(sealing, 0) || typeof forked !== 'boolean') return null;
  // A head is only ever taken with the anchor that checked its chain.
  if (head !== null && anchor === null) return null;
  if (anchor !== null) {
    if (!isObject(anchor) || !isVersion(anchor.v0, 1) || !isVersion(anchor.anchor, 1)) return null;
    // A genesis anchors on its own version, a transition on the one before.
    if (anchor.anchor !== anchor.v0 && anchor.anchor + 1 !== anchor.v0) return null;
    if (!isHex32(anchor.digest) || !isHex32(anchor.tag)) return null;
  }
  if (!isObject(facts) || !isObject(history)) return null;
  for (const [code, f] of Object.entries(facts)) {
    if (!HEX32.test(code) || !isObject(f)) return null;
    if (!isVersion(f.version, 1) || !isVersion(f.lastIncluded, 0) || typeof f.departureMayCount !== 'boolean') return null;
    if (!STATES.includes(f.state as EntryState) || !ROLES.includes(f.role as ChainRole) || !isHex32(f.commitment)) return null;
    if (f.inclusion !== undefined && f.inclusion !== null && !isHex32(f.inclusion)) return null;
    if (f.lastNamedNotPending !== undefined && !isVersion(f.lastNamedNotPending, 0)) return null;
    if (f.vouched !== undefined && !(isObject(f.vouched) && isHex32(f.vouched.sharing) && isHex32(f.vouched.signing))) return null;
  }
  for (const [version, h] of Object.entries(history)) {
    if (!isVersion(Number(version), 1) || String(Number(version)) !== version) return null;
    if (!isObject(h) || !isHex32(h.chain) || !isHex32(h.signer)) return null;
    // A step's wire and format that don't read leave the circle waiting, as
    // any part of its state that doesn't read (the SDK's `~rrx`).
    if (h.wire !== undefined && !isHex32(h.wire)) return null;
    if (h.format !== undefined && h.format !== 2) return null;
  }
  // Waits above the head, never at or below it, each on a record named by its chain value.
  if (s.waiting !== undefined) {
    if (!isObject(s.waiting) || Object.keys(s.waiting).length === 0) return null;
    for (const [version, value] of Object.entries(s.waiting)) {
      if (!isVersion(Number(version), 1) || String(Number(version)) !== version || !isHex32(value)) return null;
      if (head !== null && Number(version) <= (head as { version: number }).version) return null;
    }
  }
  // Passed over above the head, never at or below it, each named by its
  // record's chain value, with the removals (codes) and roles (by code) it counted.
  if (s.passed !== undefined) {
    if (!isObject(s.passed) || Object.keys(s.passed).length === 0) return null;
    for (const [version, kept] of Object.entries(s.passed)) {
      if (!isVersion(Number(version), 1) || String(Number(version)) !== version || !isObject(kept)) return null;
      if (!isHex32(kept.chain) || !Array.isArray(kept.removals) || !kept.removals.every(isHex32) || !isObject(kept.roles)) return null;
      if (!Object.entries(kept.roles).every(([code, role]) => HEX32.test(code) && ROLES.includes(role as ChainRole))) return null;
      if (head !== null && Number(version) <= (head as { version: number }).version) return null;
    }
  }
  // This browser's own record: one that reads, above the head.
  if (s.own !== undefined) {
    if (typeof s.own !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(s.own)) return null;
    try {
      const own = parseWire(Uint8Array.from(s.own.match(/../g)!, (b) => parseInt(b, 16)));
      if (head !== null && own.body.version <= (head as { version: number }).version) return null;
    } catch {
      return null;
    }
  }
  return s as unknown as StoredChain;
}

/** This user's stored state for a circle; null when none is kept (or it doesn't hold together, or can't be read). */
export function readRecordState(me: string | undefined, circleId: string): StoredChain | null {
  if (!me) return null;
  const kept = readKept(me);
  return kept.ok ? valid(kept.blob[circleId.toLowerCase()]) : null;
}

/**
 * Store one circle's state. The write is read back: false when it didn't hold
 * (a full quota), or when the kept text can't be read (nothing is written
 * over it), and the caller must then seal on nothing it couldn't keep. Every
 * other circle's entry is written back as it was read, one that doesn't hold
 * together included. Only the last MAX_KEPT_CHAINS history entries are written.
 */
export function writeRecordState(me: string | undefined, circleId: string, state: StoredChain): boolean {
  if (!me) return false;
  const kept = readKept(me);
  if (!kept.ok) return false;
  const blob = kept.blob;
  const history: StoredChain['history'] = {};
  const versions = Object.keys(state.history).map(Number).sort((a, b) => b - a).slice(0, MAX_KEPT_CHAINS);
  for (const v of versions) history[String(v)] = state.history[String(v)];
  blob[circleId.toLowerCase()] = { ...state, history };
  const text = JSON.stringify(blob);
  try {
    localStorage.setItem(keyFor(me), text);
    return localStorage.getItem(keyFor(me)) === text;
  } catch {
    return false;
  }
}

/**
 * Forget a circle this user is no longer in (the SDK's `forgetCircle`): its
 * state goes, and the mark that this account left it stays, so another page's
 * fork for the circle never comes back over the leave. `latched`: the circle
 * had records here, and the mark keeps the latch (a latched mark stays one).
 */
export function forgetRecordState(me: string | undefined, circleId: string, opts: { latched?: boolean } = {}): void {
  if (!me) return;
  const kept = readKept(me);
  // Kept text that can't be read is not written over, a leave included.
  if (!kept.ok) return;
  const blob = kept.blob;
  const id = circleId.toLowerCase();
  blob[id] = opts.latched || isLatchedLeft(blob[id]) ? LEFT_LATCHED : LEFT;
  try {
    localStorage.setItem(keyFor(me), JSON.stringify(blob));
  } catch {
    // A failed forget leaves facts about a circle this user left; they bind
    // nothing: a re-join starts from its own records.
  }
}

/** Whether this user left a circle that had records here: its mark keeps the latch. */
export function recordStateLatchedMark(me: string | undefined, circleId: string): boolean {
  if (!me) return false;
  const kept = readKept(me);
  return kept.ok && isLatchedLeft(kept.blob[circleId.toLowerCase()]);
}

/** Whether this user left the circle (or deleted it) since a state was last kept for it; false when that can't be read. */
export function recordStateLeft(me: string | undefined, circleId: string): boolean {
  if (!me) return false;
  const kept = readKept(me);
  return kept.ok && isLeft(kept.blob[circleId.toLowerCase()]);
}

/** Circles this user has any record state for (a circle left is not one; none while it can't be read). */
export function circlesWithRecordState(me: string | undefined): string[] {
  if (!me) return [];
  const kept = readKept(me);
  return kept.ok ? Object.entries(kept.blob).filter(([, v]) => !isLeft(v)).map(([id]) => id) : [];
}
