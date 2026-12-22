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
 * The approval set: what this browser remembers about who belongs in each
 * circle.
 *
 * The server alone says who is listed in a circle. A member is shown and
 * handed the circle's key only when this browser confirms them: by a signed
 * invitation or admission that chains back to someone it already confirms
 * (lib/membershipConfirmation), or by a decision its own user made. This
 * record keeps what those confirmations must not forget:
 *
 *  - Approvals, each with its origin, because the rules differ by origin:
 *      `pre-round-2`: seeded from a roster by an earlier version (trust on
 *                     first use) before this version first ran here, or once from the
 *                     circle pins this browser held when it did, for the
 *                     pinned members its first complete roster lists
 *                     (`seedPreRound2Approvals` + `applyPinSeed`).
 *                     They stay, are shown until an owner/admin
 *                     re-vouches them, and an
 *                     owner/admin browser backfills them on the seed's own
 *                     evidence.
 *      `own`: this user's own choice (their invitation, "Let them in",
 *                     or "It's them" after a password reset).
 *      `statement`: confirmed here by a statement once; kept, so a member
 *                     whose inviter later leaves is not dropped.
 *      `first-key`: the member whose wrap gave this browser its first key
 *                     for a circle when nothing else could be confirmed
 *                     (taken on trust: the server could have sent it).
 *    `receiveOnly` marks a member confirmed by an invitation to an email
 *    (kind 2): shown and handed the key, but never trusted to sign anything.
 *    Their keys live here, never as pins.
 *    No approval is ever seeded from a roster again, and the pin seed
 *    runs once, from pins made before this version.
 *  - Tombstones: a member who drops off a complete roster leaves their
 *    statement ids (dead for good) and this browser's key version then. They
 *    come back only with a statement made at that version or later. Only a
 *    member ever gets one: never a pending invitee, never a pin alone.
 *  - Invitees: the invitations this browser sent, by the
 *    statement id it signed, with that statement's expiry. A pending invitee
 *    is not a member, so nothing here tombstones them; they are "chosen" only
 *    if they appear with that statement before it expires, and the record goes
 *    when they appear, when the invitation is withdrawn, or at expiry.
 *  - The members already backfilled (once each), and when each question
 *    was last asked (once per member per day).
 *
 * Kept per user in localStorage, with the pins' lifecycle: it survives a
 * same-user sign-out, and another account on the same browser reads its own
 * namespace. Read through storage on every call, so a second tab sees what the
 * first one recorded. It holds user ids, public keys and statement ids, and no
 * private key. An earlier version's records ({seeded, approved[]}) are read as
 * `pre-round-2` approvals, since every one of them predates this version.
 *
 * What was kept is never lost to a read that failed: the tombstones and dead
 * ids keep a removed member out, so losing them could hand a re-listed one
 * the key.
 *  - Kept text that can't be read (a read that threw, text that doesn't parse,
 *    a top level that isn't an object) is never "nothing kept" and never
 *    written over: this page load's changes stay in its memory, and nothing
 *    that depends on the records signs or delivers (`trustStrict`). The first
 *    sign-in after this browser's own sign-out replaces text that still
 *    doesn't decode (`resetUnreadableTrust`).
 *  - A circle whose record doesn't read in full (`readsInFull`) is kept as it
 *    is and written back verbatim; its changes stay in this page's memory, and
 *    that circle alone is strict.
 *  - Every id is kept by its canonical spelling where it is a UUID. A circle
 *    an earlier build kept under two spellings is folded into one
 *    record at load (`foldTrust`: whatever keeps someone out wins), written
 *    once under its canonical key, and the other spellings go only after that
 *    write reads back. While one of them doesn't read in full, all of them are
 *    kept as they are and the circle is strict.
 */

import { noteEntryUnreadable, noteStoreUnreadable } from './storeHealth';
import { canonicalIdOrNull, idKey } from './canonicalId';
import { errorLine } from './errorLine';

const STORAGE_PREFIX = 'pingolin.circle_delivery_approvals.';

export type ApprovalOrigin = 'pre-round-2' | 'own' | 'statement' | 'first-key';

export interface Approval {
  origin: ApprovalOrigin;
  /** Confirmed by an invitation to an email (kind 2) only. */
  receiveOnly?: boolean;
  /** receiveOnly: the keys to wrap to. Never used to verify anything. */
  sharingKeyHex?: string;
  signingKeyHex?: string;
  /**
   * The ids of this account's own statements that confirm the member here under
   * the key in use, noted on every pass (`noteConfirmingStatements`): after a
   * password reset, this browser's own record of which statement of ours let
   * them in. At most MAX_APPROVAL_STATEMENT_IDS, the newest kept.
   */
  statementIds?: string[];
  /** When it was recorded (ms). */
  at: number;
}

export interface Tombstone {
  /** Statement ids (hex) the member had when they dropped off. */
  statementIds: string[];
  /** This browser's key version for the circle then. */
  version: number;
  at: number;
}

/** One invitation this browser sent, under the statement id it signed. */
export interface Invitee {
  /** The account it names (kind 1); null for an invitation to an address (kind 2). */
  userId: string | null;
  /** The signed invitation's expiry (ms). */
  expiresAt: number;
}

export interface CircleTrust {
  approvals: Record<string, Approval>;
  tombstones: Record<string, Tombstone>;
  /** Statement ids that never confirm anybody again. */
  deadStatementIds: string[];
  /** The statement ids each listed member carried at the last complete roster. */
  seenStatementIds: Record<string, string[]>;
  /** Invitations this browser sent and nobody has appeared with yet, by statement id. */
  invitees: Record<string, Invitee>;
  /**
   * The users the one-time pin seed found for this circle. Applied by the
   * first complete roster (`applyPinSeed`): only those it lists are seeded.
   */
  seedPending?: string[];
  /** Members this browser has re-vouched (once each). */
  backfilled: string[];
  /**
   * The id of every admission the backfill signed for a member, kept before
   * its request went out: the backfill looks for them on the member's row
   * before it signs again, and stops at MAX_BACKFILL_IDS for a member.
   */
  backfillIds: Record<string, string[]>;
  /** Questions asked, by `${kind}:${userId}` → ms (once per member per day). */
  askedAt: Record<string, number>;
  /**
   * This browser created the circle (`recordCircleCreated`). It is the only
   * owner signal delivery trusts: the role the server reports can be anything
   * the server likes, so it never widens who gets the key.
   */
  createdHere?: true;
}

type Blob = Record<string, CircleTrust>;

/** The most admissions the backfill signs for one member. */
export const MAX_BACKFILL_IDS = 20;

/** The most of this account's own confirming statement ids an approval keeps. */
export const MAX_APPROVAL_STATEMENT_IDS = 20;

export const emptyTrust = (): CircleTrust => ({
  approvals: {},
  tombstones: {},
  deadStatementIds: [],
  seenStatementIds: {},
  invitees: {},
  backfilled: [],
  backfillIds: {},
  askedAt: {},
});

/**
 * Where a blob lives when localStorage refuses the write (blocked storage, a
 * full quota). Only for this page load.
 */
const unsaved = new Map<string, Blob>();
/** This page load's changes while the kept text can't be read: never written, and dropped once it reads again. */
const refused = new Map<string, Blob>();
/**
 * This page load's changes to circles whose record doesn't read in full, with
 * the kept record they were made on (its JSON): never written, and dropped if
 * that record changes.
 */
const heldBack = new Map<string, Record<string, { on: string; trust: CircleTrust }>>();

/** Every id kept here by its key: canonical where it is a UUID, else trimmed and lower-cased. */
const norm = idKey;
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const storageKey = (me: string): string => `${STORAGE_PREFIX}${norm(me)}`;

const isKeyHex = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const ORIGINS: ApprovalOrigin[] = ['pre-round-2', 'own', 'statement', 'first-key'];

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStringList = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isNumber = (v: unknown): boolean => typeof v === 'number';
const optional = (v: unknown, ok: (x: unknown) => boolean): boolean => v === undefined || ok(v);
const recordOf = (v: unknown, ok: (x: unknown) => boolean): boolean => isRecord(v) && Object.values(v).every(ok);

const approvalReadsInFull = (a: unknown): boolean =>
  isRecord(a) && ORIGINS.includes(a.origin as ApprovalOrigin) && optional(a.at, isNumber)
  && optional(a.receiveOnly, (x) => typeof x === 'boolean') && optional(a.sharingKeyHex, isKeyHex) && optional(a.signingKeyHex, isKeyHex)
  && optional(a.statementIds, (ids) => isStringList(ids) && (ids as unknown[]).length <= MAX_APPROVAL_STATEMENT_IDS);

// `neverListed` tombstones, written by an earlier version, are skipped by design
// (see readCircle).
const tombstoneReadsInFull = (t: unknown): boolean =>
  isRecord(t) && (t.neverListed === true || (isNumber(t.version) && optional(t.statementIds, isStringList) && optional(t.at, isNumber)));

const inviteeReadsInFull = (i: unknown): boolean =>
  isRecord(i) && isNumber(i.expiresAt) && optional(i.userId, (x) => x === null || typeof x === 'string');

/**
 * Whether a circle's kept record reads in full: nothing in it that `readCircle`
 * would drop or coerce. With one malformed entry (a tombstone without its
 * version, a statement id that isn't text, a backfill list past its cap) the
 * whole record is kept as it is and the circle is strict. A record in the older
 * shape reads in full, as do the retired fields.
 */
function readsInFull(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (raw.v !== 2) return isStringList(raw.approved);
  return optional(raw.approvals, (v) => recordOf(v, approvalReadsInFull))
    && optional(raw.tombstones, (v) => recordOf(v, tombstoneReadsInFull))
    && optional(raw.deadStatementIds, isStringList)
    && optional(raw.seenStatementIds, (v) => recordOf(v, isStringList))
    && optional(raw.invitees, (v) => recordOf(v, inviteeReadsInFull))
    && optional(raw.seedPending, isStringList)
    && optional(raw.backfilled, isStringList)
    && optional(raw.backfillIds, (v) => recordOf(v, (ids) => isStringList(ids) && (ids as unknown[]).length <= MAX_BACKFILL_IDS))
    && optional(raw.askedAt, (v) => recordOf(v, isNumber))
    && optional(raw.createdHere, (x) => x === true);
}

function readApproval(raw: unknown): Approval | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!ORIGINS.includes(r.origin as ApprovalOrigin)) return null;
  const a: Approval = { origin: r.origin as ApprovalOrigin, at: typeof r.at === 'number' ? r.at : 0 };
  if (r.receiveOnly === true) a.receiveOnly = true;
  if (isKeyHex(r.sharingKeyHex)) a.sharingKeyHex = r.sharingKeyHex.toLowerCase();
  if (isKeyHex(r.signingKeyHex)) a.signingKeyHex = r.signingKeyHex.toLowerCase();
  const ids = [...new Set(strings(r.statementIds).map(norm))].slice(-MAX_APPROVAL_STATEMENT_IDS);
  if (ids.length > 0) a.statementIds = ids;
  return a;
}

function readCircle(raw: unknown): CircleTrust | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const t = emptyTrust();
  if (r.v !== 2) {
    // The older shape: { seeded, approved: [ids] }. Every entry predates this
    // version.
    if (!Array.isArray(r.approved)) return null;
    for (const id of strings(r.approved)) t.approvals[norm(id)] = { origin: 'pre-round-2', at: 0 };
    return t;
  }
  if (r.approvals && typeof r.approvals === 'object') {
    for (const [id, a] of Object.entries(r.approvals as Record<string, unknown>)) {
      const approval = readApproval(a);
      if (approval) t.approvals[norm(id)] = approval;
    }
  }
  if (r.tombstones && typeof r.tombstones === 'object') {
    for (const [id, value] of Object.entries(r.tombstones as Record<string, unknown>)) {
      const tomb = value as Record<string, unknown> | null;
      if (!tomb || typeof tomb !== 'object' || typeof tomb.version !== 'number') continue;
      // Written by an earlier version for someone never listed here: a
      // pending invitee's retired invite-time approval, or a user seeded
      // from a pin alone. Neither was a removal, so neither leaves a
      // tombstone.
      if (tomb.neverListed === true) continue;
      t.tombstones[norm(id)] = {
        statementIds: strings(tomb.statementIds).map(norm),
        version: tomb.version,
        at: typeof tomb.at === 'number' ? tomb.at : 0,
      };
    }
  }
  t.deadStatementIds = strings(r.deadStatementIds).map(norm);
  if (r.seenStatementIds && typeof r.seenStatementIds === 'object') {
    for (const [id, ids] of Object.entries(r.seenStatementIds as Record<string, unknown>)) {
      t.seenStatementIds[norm(id)] = strings(ids).map(norm);
    }
  }
  if (r.invitees && typeof r.invitees === 'object') {
    for (const [id, value] of Object.entries(r.invitees as Record<string, unknown>)) {
      const inv = value as Record<string, unknown> | null;
      if (!inv || typeof inv !== 'object' || typeof inv.expiresAt !== 'number') continue;
      t.invitees[norm(id)] = { userId: typeof inv.userId === 'string' ? norm(inv.userId) : null, expiresAt: inv.expiresAt };
    }
  }
  if (Array.isArray(r.seedPending)) t.seedPending = strings(r.seedPending).map(norm);
  // `ownStatementIds`, which earlier versions wrote, is not read any more:
  // an invitation makes its invitee chosen only through `invitees`, bounded
  // by its expiry.
  t.backfilled = strings(r.backfilled).map(norm);
  if (r.backfillIds && typeof r.backfillIds === 'object') {
    for (const [id, ids] of Object.entries(r.backfillIds as Record<string, unknown>)) {
      t.backfillIds[norm(id)] = strings(ids).map(norm).slice(-MAX_BACKFILL_IDS);
    }
  }
  if (r.askedAt && typeof r.askedAt === 'object') {
    for (const [k, when] of Object.entries(r.askedAt as Record<string, unknown>)) {
      if (typeof when === 'number') t.askedAt[k] = when;
    }
  }
  if (r.createdHere === true) t.createdHere = true;
  return t;
}

/**
 * The kept text: its circles (those whose record reads in full, and, as they
 * were stored (under their stored key), those whose record doesn't), or
 * unreadable (why: the read threw, or the text doesn't decode). Never
 * "nothing kept" when it can't be read.
 */
type Kept =
  | { ok: true; blob: Blob; raw: Record<string, Array<{ key: string; value: unknown }>>; parsed: Record<string, unknown> }
  | { ok: false; why: 'throw' | 'decode' };

/** The spelling of a circle kept as it is that this page reads it by: its canonical one if kept, else the first. */
const keptValue = (spellings: Array<{ key: string; value: unknown }>, id: string): unknown =>
  (spellings.find((e) => e.key === id) ?? spellings[0]).value;

function load(me: string): Kept {
  let json: string | null;
  try {
    json = localStorage.getItem(storageKey(me));
  } catch {
    noteStoreUnreadable('trust', me);
    return { ok: false, why: 'throw' };
  }
  if (json === null) return { ok: true, blob: {}, raw: {}, parsed: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed)) {
    noteStoreUnreadable('trust', me);
    return { ok: false, why: 'decode' };
  }
  // Every spelling a circle was kept under, by its key.
  const spellingsOf = new Map<string, Array<{ key: string; value: unknown }>>();
  for (const [circleId, value] of Object.entries(parsed)) {
    const id = norm(circleId);
    spellingsOf.set(id, [...(spellingsOf.get(id) ?? []), { key: circleId, value }]);
  }
  const blob: Blob = {};
  const raw: Record<string, Array<{ key: string; value: unknown }>> = {};
  const folded: string[] = [];
  for (const [id, spellings] of spellingsOf) {
    const reads = spellings.map(({ value }) => (readsInFull(value) ? readCircle(value) : null));
    if (reads.some((t) => t === null)) raw[id] = spellings;
    else if (spellings.length === 1) blob[id] = reads[0]!;
    else {
      blob[id] = foldTrust(spellings.map(({ key }, i) => ({ canonical: key === id, trust: reads[i]! })));
      folded.push(id);
    }
  }
  if (Object.keys(raw).length > 0) noteEntryUnreadable('trust', me);
  if (folded.length > 0) writeFold(me, parsed, folded, blob);
  return { ok: true, blob, raw, parsed };
}

/**
 * One record from a circle's records kept under several spellings:
 * whatever keeps someone out wins, and it gives
 * the same result folded again.
 *  - tombstones: per member, every statement id, the higher version, the later time;
 *  - dead and seen statement ids: every one;
 *  - approvals: none for a member the fold tombstones (the removal wins); where
 *    two disagree, the canonical spelling's, and with none there, none (the
 *    member is asked about again: strict);
 *  - invitees: every one, the earlier expiry on a clash, and none where two
 *    name different accounts;
 *  - the backfill lists: every one, capped as ever (the only caps);
 *  - askedAt: the latest; seedPending and createdHere only when every record holds them.
 */
function foldTrust(records: Array<{ canonical: boolean; trust: CircleTrust }>): CircleTrust {
  const t = emptyTrust();
  for (const { trust } of records) {
    for (const [uid, tomb] of Object.entries(trust.tombstones)) {
      const had = t.tombstones[uid];
      t.tombstones[uid] = had
        ? { statementIds: [...new Set([...had.statementIds, ...tomb.statementIds])], version: Math.max(had.version, tomb.version), at: Math.max(had.at, tomb.at) }
        : copy(tomb);
    }
    t.deadStatementIds = [...new Set([...t.deadStatementIds, ...trust.deadStatementIds])];
    for (const [uid, ids] of Object.entries(trust.seenStatementIds)) {
      t.seenStatementIds[uid] = [...new Set([...(t.seenStatementIds[uid] ?? []), ...ids])];
    }
    t.backfilled = [...new Set([...t.backfilled, ...trust.backfilled])];
    for (const [uid, ids] of Object.entries(trust.backfillIds)) {
      t.backfillIds[uid] = [...new Set([...(t.backfillIds[uid] ?? []), ...ids])].slice(-MAX_BACKFILL_IDS);
    }
    for (const [k, when] of Object.entries(trust.askedAt)) t.askedAt[k] = Math.max(t.askedAt[k] ?? when, when);
  }
  const same = (a: Approval, b: Approval) => a.origin === b.origin && !!a.receiveOnly === !!b.receiveOnly
    && a.sharingKeyHex === b.sharingKeyHex && a.signingKeyHex === b.signingKeyHex;
  const members = new Set(records.flatMap(({ trust }) => Object.keys(trust.approvals)));
  for (const uid of members) {
    if (uid in t.tombstones) continue;
    const held = records.filter(({ trust }) => uid in trust.approvals);
    const first = held[0].trust.approvals[uid];
    if (held.every(({ trust }) => same(trust.approvals[uid], first))) {
      t.approvals[uid] = copy(held.reduce((a, { trust }) => (trust.approvals[uid].at > a.at ? trust.approvals[uid] : a), first));
    } else {
      const canonical = held.find(({ canonical }) => canonical);
      if (canonical) t.approvals[uid] = copy(canonical.trust.approvals[uid]);
    }
    // Our own confirming statements, every one any spelling noted (they only
    // ever let a question be asked).
    const ids = [...new Set(held.flatMap(({ trust }) => trust.approvals[uid].statementIds ?? []))].slice(-MAX_APPROVAL_STATEMENT_IDS);
    if (t.approvals[uid] && ids.length > 0) t.approvals[uid].statementIds = ids;
  }
  const statementIds = new Set(records.flatMap(({ trust }) => Object.keys(trust.invitees)));
  for (const sid of statementIds) {
    const recs = records.flatMap(({ trust }) => (trust.invitees[sid] ? [trust.invitees[sid]] : []));
    if (new Set(recs.map((r) => r.userId)).size > 1) continue;
    t.invitees[sid] = { userId: recs[0].userId, expiresAt: Math.min(...recs.map((r) => r.expiresAt)) };
  }
  if (records.every(({ trust }) => trust.seedPending)) {
    t.seedPending = records.slice(1).reduce((ids, { trust }) => ids.filter((id) => trust.seedPending!.includes(id)), records[0].trust.seedPending!);
  }
  if (records.every(({ trust }) => trust.createdHere)) t.createdHere = true;
  return t;
}

/**
 * Write the folded circles once, each under its canonical key, and remove
 * the other spellings only after that write reads back: two writes. Until
 * then, or if a write doesn't hold, the fold lives in this page's memory,
 * and nothing kept is removed.
 */
function writeFold(me: string, parsed: Record<string, unknown>, folded: string[], blob: Blob): void {
  const key = storageKey(me);
  const withFold: Record<string, unknown> = { ...parsed };
  for (const id of folded) withFold[id] = { v: 2, ...blob[id] };
  const without: Record<string, unknown> = {};
  for (const [storedKey, value] of Object.entries(withFold)) {
    if (storedKey !== norm(storedKey) && folded.includes(norm(storedKey))) continue;
    without[storedKey] = value;
  }
  try {
    const first = JSON.stringify(withFold);
    localStorage.setItem(key, first);
    if (localStorage.getItem(key) !== first) return;
    const second = JSON.stringify(without);
    localStorage.setItem(key, second);
    console.warn(`[deliveryApprovals] ${folded.length} circle record(s) kept under more than one spelling folded into one`);
  } catch {
    // Not written: the fold stands for this page load, and every spelling is kept.
  }
}

/**
 * The records as this page reads them: a circle kept as it is reads as far as
 * it reads, with this page's changes to it; while the kept text can't be read,
 * only this page's own changes.
 */
function read(me: string): Blob {
  const key = storageKey(me);
  const kept = load(me);
  if (!kept.ok) return copy(refused.get(key) ?? {});
  refused.delete(key);
  const pending = unsaved.get(key);
  if (pending) return copy(pending);
  for (const [id, spellings] of Object.entries(kept.raw)) kept.blob[id] = heldOn(key, id, keptValue(spellings, id));
  return copy(kept.blob);
}

/** A circle kept as it is, as this page reads it: as far as it reads, with this page's changes to that record. */
function heldOn(key: string, id: string, value: unknown): CircleTrust {
  const held = heldBack.get(key)?.[id];
  return held && held.on === JSON.stringify(value) ? held.trust : readCircle(value) ?? emptyTrust();
}

/**
 * Store the records. Nothing is written over kept text that can't be read
 * (this page load keeps its changes in memory), and a circle kept as it is
 * goes back verbatim, whatever `blob` holds for it; `forget` drops one.
 */
function write(me: string, blob: Blob, forget?: string): void {
  const key = storageKey(me);
  const kept = load(me);
  if (!kept.ok) {
    refused.set(key, copy(blob));
    return;
  }
  const stored: Record<string, unknown> = {};
  for (const [circleId, t] of Object.entries(blob)) {
    if (!(circleId in kept.raw)) stored[circleId] = { v: 2, ...t };
  }
  for (const [id, spellings] of Object.entries(kept.raw)) {
    if (id === forget) continue;
    for (const { key: storedKey, value } of spellings) stored[storedKey] = value;
  }
  try {
    localStorage.setItem(key, JSON.stringify(stored));
    unsaved.delete(key);
  } catch (e) {
    unsaved.set(key, copy(blob));
    console.warn('[deliveryApprovals] could not persist the approval set (kept for this page load):', errorLine(e));
  }
}

/**
 * Whether this user's records are all stored in the browser, not only kept
 * for this page load because a write failed (a full quota, blocked storage),
 * or because the kept text can't be read; with `circleId`, also that the
 * circle's record reads in full (else its changes stay in memory). What must
 * outlive the page (the dead ids) asks this after writing.
 */
export function trustPersisted(me: string | undefined, circleId?: string): boolean {
  if (!me || unsaved.has(storageKey(me))) return false;
  const kept = load(me);
  return kept.ok && (circleId === undefined || !(norm(circleId) in kept.raw));
}

/**
 * Nothing that depends on this circle's records here may sign or deliver: the
 * kept text can't be read, or the circle's record doesn't read in full.
 * Questions may still be asked, and circles with refresh records go by the
 * chain.
 */
export function trustStrict(me: string | undefined, circleId: string): boolean {
  if (!me) return true;
  const kept = load(me);
  return !kept.ok || norm(circleId) in kept.raw;
}

/**
 * At the first sign-in after this browser's own sign-out: kept text that still
 * doesn't decode is replaced by nothing (a fresh profile's state, as in the
 * SDK); in text that reads, only the circles whose record still doesn't read
 * in full go, and every other record stays as it was stored. A read that
 * throws replaces nothing: it is only tried again. True when anything was
 * replaced.
 */
export function resetUnreadableTrust(me: string): boolean {
  const key = storageKey(me);
  const kept = load(me);
  if (!kept.ok && kept.why !== 'decode') return false;
  try {
    if (!kept.ok) {
      localStorage.removeItem(key);
      refused.delete(key);
      console.warn('[deliveryApprovals] the kept trust records could not be read; replaced at this sign-in');
      return true;
    }
    const bad = Object.entries(kept.raw);
    if (bad.length === 0) return false;
    for (const [id, spellings] of bad) {
      for (const { key: storedKey } of spellings) delete kept.parsed[storedKey];
      delete heldBack.get(key)?.[id];
    }
    localStorage.setItem(key, JSON.stringify(kept.parsed));
    console.warn(`[deliveryApprovals] ${bad.length} circle record(s) that didn't read in full replaced at this sign-in`);
    return true;
  } catch {
    return false;
  }
}

/** This user's record for one circle (a copy; empty when there is none). */
export function readCircleTrust(me: string | undefined, circleId: string): CircleTrust {
  if (!me) return emptyTrust();
  return read(me)[norm(circleId)] ?? emptyTrust();
}

/**
 * The circles this user keeps a record for here, each by its canonical id
 * where it is a UUID (records are kept by a trimmed, lower-cased id). A new
 * circle's id is none of them: a create answered with one would mark a circle
 * this browser already knows as made here.
 */
export function circlesWithTrust(me: string | undefined): string[] {
  if (!me) return [];
  return Object.keys(read(me)).map((id) => canonicalIdOrNull(id) ?? id);
}

/**
 * Read, change and store one circle's record in one step. `change` edits the
 * record in place. Returns a copy of what was stored.
 */
export function updateCircleTrust(
  me: string | undefined,
  circleId: string,
  change: (trust: CircleTrust) => void,
): CircleTrust {
  if (!me) return emptyTrust();
  const id = norm(circleId);
  const key = storageKey(me);
  const kept = load(me);
  if (kept.ok && !unsaved.has(key) && id in kept.raw) {
    // Kept as it is: the change stays in this page's memory, never written.
    const value = keptValue(kept.raw[id], id);
    const trust = heldOn(key, id, value);
    change(trust);
    heldBack.set(key, { ...heldBack.get(key), [id]: { on: JSON.stringify(value), trust } });
    return copy(trust);
  }
  const blob = read(me);
  const trust = blob[id] ?? emptyTrust();
  change(trust);
  blob[id] = trust;
  write(me, blob);
  return copy(trust);
}

/**
 * Is `userId` approved, not receive-only, in some circle other than
 * `exceptCircleId`? What lets a carried-over identity pin count as an anchor:
 * a pin backed by a confirmation somewhere, not one made by only seeing the
 * member listed.
 */
export function approvedInAnotherCircle(me: string | undefined, userId: string, exceptCircleId: string): boolean {
  if (!me) return false;
  const uid = norm(userId);
  for (const [circleId, t] of Object.entries(read(me))) {
    if (circleId === norm(exceptCircleId)) continue;
    const a = t.approvals[uid];
    if (a && !a.receiveOnly) return true;
  }
  return false;
}

const RANK: Record<ApprovalOrigin, number> = { 'first-key': 0, statement: 1, 'pre-round-2': 2, own: 3 };

/**
 * Record `userId` as approved. A full approval is never downgraded to
 * receive-only; a full one lifts receive-only. Between two of the same kind the
 * stronger origin stays, and a receive-only member's keys are the latest given.
 */
export function recordApproval(
  trust: CircleTrust,
  userId: string,
  approval: { origin: ApprovalOrigin; receiveOnly?: boolean; sharingKeyHex?: string; signingKeyHex?: string },
  now = Date.now(),
): void {
  const uid = norm(userId);
  const prev = trust.approvals[uid];
  if (prev && !prev.receiveOnly && approval.receiveOnly) return;
  const sameKind = !!prev && !!prev.receiveOnly === !!approval.receiveOnly;
  const origin = sameKind && RANK[prev!.origin] > RANK[approval.origin] ? prev!.origin : approval.origin;
  const next: Approval = { origin, at: now };
  if (approval.receiveOnly) {
    next.receiveOnly = true;
    if (approval.sharingKeyHex) next.sharingKeyHex = approval.sharingKeyHex.toLowerCase();
    if (approval.signingKeyHex) next.signingKeyHex = approval.signingKeyHex.toLowerCase();
  }
  if (prev?.statementIds?.length) next.statementIds = prev.statementIds;
  trust.approvals[uid] = next;
}

/**
 * `ids`, statements of this account's that confirm `userId` here under the key
 * in use, noted on its approval (`statement` or `own`; none without one) on
 * every pass, so an approval an earlier build wrote gets them on its first
 * pass.
 */
export function noteConfirmingStatements(trust: CircleTrust, userId: string, ids: string[]): void {
  const a = trust.approvals[norm(userId)];
  if (!a || (a.origin !== 'statement' && a.origin !== 'own') || ids.length === 0) return;
  const had = a.statementIds ?? [];
  const next = [...new Set([...had, ...ids.map(norm)])].slice(-MAX_APPROVAL_STATEMENT_IDS);
  if (next.length !== had.length || next.some((id, i) => id !== had[i])) a.statementIds = next;
}

const SEED_MARKER_PREFIX = 'pingolin.circle_trust_pin_seed.';

/**
 * The one-time seed from the pins this browser already held. A browser that
 * last ran a version from before approvals has no approval records, so
 * without this every member would be hidden and an owner would be asked about
 * each of them. What it does have is the circle pins that version recorded.
 * So, once per user on this browser: every circle with no record here
 * remembers the users it holds a circle pin for (`seedPending`), and its
 * first complete roster (`applyPinSeed`) gives those it lists one approval
 * each, with origin `pre-round-2`, which counts exactly like a roster seed. A
 * circle that already has a record is left alone.
 *
 * A pinned user that roster does not list gets nothing: no approval, no
 * invitee record, no tombstone. The earlier version pinned every member it
 * showed and every account it invited, and never retired a pin, so such a
 * user is either an invitation pending across the update or someone who left
 * or was removed, and a pin cannot tell the two apart. If they appear later,
 * the usual rules decide: a valid statement confirms them; with none, members
 * don't show them and an owner or admin is asked.
 *
 * `pinKeys` are the stored pin map's keys as crypto.ts loaded them from this
 * user's blob: `${circleId}:${userId}` for circle pins; `*:${userId}` identity
 * pins say nothing about a circle and are skipped, as is this user. The caller
 * is `loadPinnedKeysFromStorage`, at the moment this user's pins are first read
 * in a page load, before anything can add one, so they are the pins held before
 * this version ran. The marker makes it once: pins made afterwards (now only by
 * confirmation) never seed anything. A browser with no pins at all is marked
 * too. Returns how many pinned users were remembered.
 *
 * What stays trusted: a member pinned on view before the update and still
 * listed at the first roster, even one the server only made up.
 */
export function seedPreRound2Approvals(me: string | undefined, pinKeys: string[], now = Date.now()): number {
  if (!me) return 0;
  const marker = `${SEED_MARKER_PREFIX}${norm(me)}`;
  try {
    if (localStorage.getItem(marker) !== null) return 0;
  } catch {
    // Unreadable storage cannot remember that the seed ran: do not run it.
    return 0;
  }
  const byCircle = new Map<string, Set<string>>();
  for (const key of pinKeys) {
    if (key.startsWith('*:')) continue;
    const sep = key.lastIndexOf(':');
    if (sep <= 0) continue;
    const circleId = norm(key.slice(0, sep));
    const userId = norm(key.slice(sep + 1));
    if (!userId || userId === norm(me)) continue;
    if (!byCircle.has(circleId)) byCircle.set(circleId, new Set());
    byCircle.get(circleId)!.add(userId);
  }
  const blob = read(me);
  let seeded = 0;
  for (const [circleId, members] of byCircle) {
    if (blob[circleId]) continue;
    const trust = emptyTrust();
    trust.seedPending = Array.from(members);
    seeded += members.size;
    blob[circleId] = trust;
  }
  if (seeded > 0) write(me, blob);
  try {
    localStorage.setItem(marker, JSON.stringify({ at: now, seeded }));
  } catch {
    // Not remembered: the next load runs it again, over the same pins.
  }
  return seeded;
}

/**
 * The circle's first complete roster since the pin seed: the seeded users it
 * lists become `pre-round-2` approvals; the rest get nothing. Runs before
 * anyone is retired. Returns how many were approved.
 */
export function applyPinSeed(trust: CircleTrust, rosterUserIds: string[], now = Date.now()): number {
  if (!trust.seedPending) return 0;
  const listed = new Set(rosterUserIds.map(norm));
  let approved = 0;
  for (const userId of trust.seedPending) {
    if (!listed.has(userId)) continue;
    recordApproval(trust, userId, { origin: 'pre-round-2' }, now);
    approved++;
  }
  delete trust.seedPending;
  return approved;
}

/**
 * An invitation this browser just sent: the statement id it signed, the
 * account it names (kind 1; null for an address) and its expiry.
 */
export function recordInvitee(trust: CircleTrust, statementId: string, userId: string | null, expiresAtMs: number): void {
  trust.invitees[norm(statementId)] = { userId: userId ? norm(userId) : null, expiresAt: expiresAtMs };
}

/**
 * An invitation of ours that is withdrawn or refused: its id is dead for good
 * and its invitee record goes. Nothing else is left behind.
 */
export function forgetInvitee(trust: CircleTrust, statementId: string): void {
  const id = norm(statementId);
  if (!trust.deadStatementIds.includes(id)) trust.deadStatementIds.push(id);
  delete trust.invitees[id];
}

/**
 * As iOS's `forgetInviteesNoLongerPending`: a fresh, complete list of the
 * circle's pending invitations no longer shows one of this browser's. It was
 * accepted, declined, withdrawn or has lapsed, and absence cannot say which
 * (two lists come from replicas that can lag each other), so the record goes
 * and the id is not made dead: at worst an accept in flight confirms the
 * member through their statement instead of as this browser's choice. A record
 * whose expiry is at or past `recentExpiryFloorMs` (sent moments ago) is left
 * for the next list. Returns what went.
 */
export function forgetInviteesNoLongerPending(
  trust: CircleTrust,
  pendingStatementIds: string[],
  recentExpiryFloorMs: number,
): string[] {
  const listed = new Set(pendingStatementIds.map(norm));
  const gone: string[] = [];
  for (const [id, rec] of Object.entries(trust.invitees)) {
    if (listed.has(id) || rec.expiresAt >= recentExpiryFloorMs) continue;
    delete trust.invitees[id];
    gone.push(id);
  }
  return gone;
}

/**
 * A circle this browser just created: its creator is always confirmed, nobody
 * else yet, and this browser remembers that it created it (`createdHere`).
 */
export function recordCircleCreated(me: string | undefined, circleId: string): void {
  updateCircleTrust(me, circleId, (t) => {
    t.createdHere = true;
  });
}

/** Forget a circle this user left or deleted: a later re-join starts afresh (one kept as it is goes too). */
export function forgetDeliveryApprovals(me: string | undefined, circleId: string): void {
  if (!me) return;
  const id = norm(circleId);
  delete heldBack.get(storageKey(me))?.[id];
  const blob = read(me);
  if (!(id in blob)) return;
  delete blob[id];
  write(me, blob, id);
}

/** Was the question `kind` about `userId` asked within `withinMs`? */
export function askedRecently(trust: CircleTrust, kind: string, userId: string, withinMs: number, now = Date.now()): boolean {
  const at = trust.askedAt[`${kind}:${norm(userId)}`];
  return typeof at === 'number' && now - at < withinMs;
}

export function recordAsked(trust: CircleTrust, kind: string, userId: string, now = Date.now()): void {
  trust.askedAt[`${kind}:${norm(userId)}`] = now;
}
