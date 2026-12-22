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
 * What this browser's person did that a circle's refresh records don't carry
 * yet, and the repair budget (the iOS app's RefreshLedger, rule for rule).
 *
 * Per circle:
 *  - `removals`: members this person removed without a new key (a removal while
 *    behind, or one the records couldn't carry then): named "removed" in this
 *    browser's next record of the circle, whatever the server's flag says,
 *    unless this account changed its mind since (`removalsStanding`);
 *  - `rejectedSeen`: versions rejected here for whom they include at the last import: a
 *    repair waits one pass (its member list may have been catching up);
 *  - `repaired`, `lastRepairAt`, `repairs`: the budget, each version repaired
 *    at most once, a circle at most once an hour, and never the successor of
 *    this browser's own repair rejected for the same member again;
 *  - `roles`: the role changes this person made on the
 *    server (a promotion, a demotion) that no record
 *    carries yet: only a record signed by the chain's
 *    owner changes a role, so the chain owner's browser
 *    writes them in its next record of the circle.
 *
 * Kept per account in localStorage beside the record state and the trust
 * records, and as strict: kept text that can't be read is never written over
 * and decides nothing (no rotation plans without knowing the removals); the
 * banner says so, and the first sign-in after this browser's own sign-out
 * replaces it. A circle's entry that doesn't read in full is kept as it is,
 * and that circle's key changes wait until then.
 *
 * Every id is kept by its canonical spelling where it is a UUID. A circle an
 * earlier build kept under two spellings is folded into one entry
 * (`foldLedger`: a removal stands), written under its canonical key, and the
 * other spellings go only after that write reads back. While one of them
 * doesn't read in full, or two give a member different roles or differ on the
 * hand-over, the circle reads as unreadable (nothing it decides runs) and
 * every spelling is kept as it is.
 */

import type { ChainRole } from './refreshRecord';
import type { VersionStatus } from './refreshRules';
import { parseStatementHex } from './membershipStatement';
import { repairable } from './recordedRotation';
import { noteEntryUnreadable, noteStoreUnreadable } from './storeHealth';
import { canonicalIdOrNull, idKey, sameId } from './canonicalId';
import { settledAtTake } from './ownerRoleChanges';

const PREFIX = 'pingolin.refresh_ledger.';

/** A repair at most once an hour per circle. */
export const REPAIR_SPACING_SECS = 3600;

/** A removal this browser's person made, and when (unix seconds). */
export interface LedgerRemoval {
  userId: string;
  at: number;
}

export interface LedgerCircle {
  removals: LedgerRemoval[];
  rejectedSeen: number[];
  repaired: number[];
  /** Unix seconds. */
  lastRepairAt?: number;
  /** This browser's own repairs: its record's version → the members the version it repaired was rejected for. */
  repairs: Record<string, string[]>;
  /**
   * Removals this person took back by re-inviting them, by that invitation's
   * statement id (canonical): noted again if the invitation is withdrawn;
   * once it has run out, settled at the next plan (`settleRunOut`): noted
   * again unless the member is on the complete list (they joined with it:
   * never kicked).
   */
  cleared?: Record<string, { removal: LedgerRemoval; expiresAt: number }>;
  /**
   * The role each member was last given by this person on the server, by user
   * id (canonical), until a record of this browser's carries it, or it never
   * can from here (`settleRoleChanges`). Optional: a ledger kept before it
   * reads as it did.
   */
  roles?: Record<string, ChainRole>;
  /**
   * The owner's hand-over this browser started: the member it hands the circle
   * to and the version of its record, from before the send until the server
   * reads back that member as the owner, or it stops for good. One per circle.
   * Optional: a ledger kept before it reads as it did.
   */
  handOver?: LedgerHandOver;
}

export interface LedgerHandOver {
  /** User id, canonical. */
  target: string;
  version: number;
}

export const emptyLedger = (): LedgerCircle => ({ removals: [], rejectedSeen: [], repaired: [], repairs: {} });

const keyFor = (me: string) => `${PREFIX}${idKey(me)}`;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isVersion = (v: unknown) => Number.isInteger(v) && (v as number) >= 1;
const isTime = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-fA-F-]{36}$/.test(v);
const ROLES: readonly unknown[] = ['owner', 'admin', 'member'];

type Kept = { ok: true; blob: Record<string, unknown> } | { ok: false; why: 'throw' | 'decode' };

function readKept(me: string): Kept {
  let raw: string | null;
  try {
    raw = localStorage.getItem(keyFor(me));
  } catch {
    noteStoreUnreadable('ledger', me);
    return { ok: false, why: 'throw' };
  }
  if (raw === null) return { ok: true, blob: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed)) {
      if (Object.values(parsed).some((e) => valid(e) === null)) noteEntryUnreadable('ledger', me);
      return { ok: true, blob: parsed };
    }
  } catch {
    // Doesn't decode: below.
  }
  noteStoreUnreadable('ledger', me);
  return { ok: false, why: 'decode' };
}

/** A kept entry, when every part of it holds; otherwise null. */
function valid(e: unknown): LedgerCircle | null {
  if (!isObject(e)) return null;
  const { removals, rejectedSeen, repaired, lastRepairAt, repairs } = e;
  if (!Array.isArray(removals) || !removals.every((r) => isObject(r) && isId(r.userId) && isTime(r.at))) return null;
  if (!Array.isArray(rejectedSeen) || !rejectedSeen.every(isVersion)) return null;
  if (!Array.isArray(repaired) || !repaired.every(isVersion)) return null;
  if (lastRepairAt !== undefined && !isTime(lastRepairAt)) return null;
  if (!isObject(repairs)) return null;
  for (const [v, ids] of Object.entries(repairs)) {
    if (!isVersion(Number(v)) || String(Number(v)) !== v || !Array.isArray(ids) || !ids.every(isId)) return null;
  }
  const { cleared } = e;
  if (cleared !== undefined) {
    if (!isObject(cleared)) return null;
    for (const [id, c] of Object.entries(cleared)) {
      if (!isId(id) || !isObject(c) || !isTime(c.expiresAt) || !isObject(c.removal)) return null;
      if (!isId(c.removal.userId) || !isTime(c.removal.at)) return null;
    }
  }
  const { roles } = e;
  if (roles !== undefined) {
    if (!isObject(roles)) return null;
    for (const [id, role] of Object.entries(roles)) {
      if (!isId(id) || !ROLES.includes(role)) return null;
    }
  }
  const { handOver } = e;
  if (handOver !== undefined && !(isObject(handOver) && isId(handOver.target) && isVersion(handOver.version))) return null;
  return e as unknown as LedgerCircle;
}

/** Whether the circle's ledger can be read now (the text, and its entry). */
export function ledgerReadable(me: string, circleId: string): boolean {
  return readLedger(me, circleId) !== null;
}

/** Every key `circleId` is kept under in the blob, whatever its spelling. */
const spellingsIn = (blob: Record<string, unknown>, circleId: string): string[] =>
  Object.keys(blob).filter((k) => idKey(k) === idKey(circleId));

/**
 * The circle's entry, from every spelling it is kept under: empty when there is
 * none; one read as ever; several folded when each reads (`foldLedger`); null
 * when one doesn't read or they can't fold.
 */
function entryOf(blob: Record<string, unknown>, circleId: string): LedgerCircle | null {
  const spellings = spellingsIn(blob, circleId);
  if (spellings.length === 0) return emptyLedger();
  const entries = spellings.map((k) => valid(blob[k]));
  if (entries.some((e) => e === null)) return null;
  if (entries.length === 1) return entries[0];
  return foldLedger(spellings.map((k, i) => ({ canonical: k === idKey(circleId), entry: entries[i]! })));
}

/**
 * One entry from a circle's entries kept under several spellings: a removal
 * stands (one pending under any spelling stays pending, whatever another
 * spelling cleared), and it gives the same result folded again. Nothing here
 * is capped.
 * - removals: every member's, at the later time; rejected-seen and repaired
 *   versions: every one; the last repair: the latest;
 * - repairs: every version, the canonical spelling's on a clash, else every
 *   member named; cleared: every one, the canonical spelling's on a clash;
 * - roles and the hand-over: null (the circle can't be read) when two differ.
 */
function foldLedger(entries: Array<{ canonical: boolean; entry: LedgerCircle }>): LedgerCircle | null {
  const out = emptyLedger();
  const ordered = [...entries].sort((a, b) => Number(b.canonical) - Number(a.canonical));
  for (const { entry } of ordered) {
    for (const r of entry.removals) {
      const uid = idKey(r.userId);
      const had = out.removals.find((x) => idKey(x.userId) === uid);
      if (!had) out.removals.push({ userId: uid, at: r.at });
      else had.at = Math.max(had.at, r.at);
    }
    out.rejectedSeen = [...new Set([...out.rejectedSeen, ...entry.rejectedSeen])].sort((a, b) => a - b);
    out.repaired = [...new Set([...out.repaired, ...entry.repaired])].sort((a, b) => a - b);
    if (entry.lastRepairAt !== undefined) out.lastRepairAt = Math.max(out.lastRepairAt ?? entry.lastRepairAt, entry.lastRepairAt);
    for (const [v, ids] of Object.entries(entry.repairs)) {
      out.repairs[v] = out.repairs[v] === undefined ? ids.map(idKey) : out.repairs[v];
    }
    for (const [sid, c] of Object.entries(entry.cleared ?? {})) {
      const id = idKey(sid);
      out.cleared = { ...(out.cleared ?? {}), [id]: out.cleared?.[id] ?? { removal: { userId: idKey(c.removal.userId), at: c.removal.at }, expiresAt: c.expiresAt } };
    }
    for (const [uid, role] of Object.entries(entry.roles ?? {})) {
      const id = idKey(uid);
      if (out.roles?.[id] !== undefined && out.roles[id] !== role) return null;
      out.roles = { ...(out.roles ?? {}), [id]: role };
    }
    if (entry.handOver) {
      const handOver = { target: idKey(entry.handOver.target), version: entry.handOver.version };
      if (out.handOver && (out.handOver.target !== handOver.target || out.handOver.version !== handOver.version)) return null;
      out.handOver = handOver;
    }
  }
  // A version several spellings repaired with no canonical record: every member any of them named.
  if (!ordered.some(({ canonical }) => canonical)) {
    for (const v of Object.keys(out.repairs)) {
      out.repairs[v] = [...new Set(ordered.flatMap(({ entry }) => (entry.repairs[v] ?? []).map(idKey)))];
    }
  }
  return out;
}

/**
 * Write `next` as the circle's entry under its canonical key (or drop it when
 * empty), and only once that write reads back, remove the other spellings.
 * False when a write doesn't hold.
 */
function writeEntry(me: string, blob: Record<string, unknown>, circleId: string, next: LedgerCircle | undefined): boolean {
  const id = idKey(circleId);
  const others = spellingsIn(blob, circleId).filter((k) => k !== id);
  const first: Record<string, unknown> = { ...blob };
  if (next === undefined) delete first[id];
  else first[id] = next;
  try {
    const text = JSON.stringify(first);
    localStorage.setItem(keyFor(me), text);
    if (localStorage.getItem(keyFor(me)) !== text) return false;
    if (others.length === 0) return true;
    for (const k of others) delete first[k];
    const second = JSON.stringify(first);
    localStorage.setItem(keyFor(me), second);
    return localStorage.getItem(keyFor(me)) === second;
  } catch {
    return false;
  }
}

/** The circle's ledger; empty when nothing is kept; null when it can't be read (nothing it decides runs). */
export function readLedger(me: string, circleId: string): LedgerCircle | null {
  const kept = readKept(me);
  if (!kept.ok) return null;
  const entry = entryOf(kept.blob, circleId);
  // Kept under several spellings and folded: written once under its canonical key.
  if (entry && spellingsIn(kept.blob, circleId).length > 1) writeEntry(me, kept.blob, circleId, entry);
  return entry;
}

/**
 * Change one circle's entry. False, and nothing written, while the kept text
 * or the entry can't be read, or when the write doesn't hold. Every other
 * entry is written back as it was read.
 */
export function updateLedger(me: string, circleId: string, change: (c: LedgerCircle) => void): boolean {
  const kept = readKept(me);
  if (!kept.ok) return false;
  const entry = entryOf(kept.blob, circleId);
  if (!entry) return false;
  const next: LedgerCircle = JSON.parse(JSON.stringify(entry));
  change(next);
  if (next.cleared && Object.keys(next.cleared).length === 0) delete next.cleared;
  if (next.roles && Object.keys(next.roles).length === 0) delete next.roles;
  const empty = next.removals.length === 0 && next.rejectedSeen.length === 0 && next.repaired.length === 0
    && next.lastRepairAt === undefined && Object.keys(next.repairs).length === 0 && next.cleared === undefined
    && next.roles === undefined && next.handOver === undefined;
  return writeEntry(me, kept.blob, circleId, empty ? undefined : next);
}

/** This account is no longer in the circle: its ledger goes (a re-join starts from its own records). */
export function forgetLedger(me: string, circleId: string): boolean {
  const kept = readKept(me);
  if (!kept.ok) return false;
  const spellings = spellingsIn(kept.blob, circleId);
  if (spellings.length === 0) return true;
  for (const k of spellings) delete kept.blob[k];
  try {
    localStorage.setItem(keyFor(me), JSON.stringify(kept.blob));
    return true;
  } catch {
    return false;
  }
}

/**
 * At the first sign-in after this browser's own sign-out: kept text that still
 * doesn't decode goes; in text that reads, only the entries that still don't
 * read in full go (as the record state's). True when anything was replaced.
 */
export function resetUnreadableLedger(me: string): boolean {
  const kept = readKept(me);
  if (!kept.ok && kept.why !== 'decode') return false;
  try {
    if (!kept.ok) {
      localStorage.removeItem(keyFor(me));
      return true;
    }
    // An entry that doesn't read, and every spelling of a circle whose spellings can't fold.
    const bad = Object.keys(kept.blob).filter((id) => valid(kept.blob[id]) === null || entryOf(kept.blob, id) === null);
    if (bad.length === 0) return false;
    for (const id of bad) delete kept.blob[id];
    localStorage.setItem(keyFor(me), JSON.stringify(kept.blob));
    return true;
  } catch {
    return false;
  }
}

/** Remember a removal this browser's person made (again: the newer time). */
export function noteRemoval(me: string, circleId: string, userId: string, at: number): boolean {
  // A removal's subject is excluded by it: one that names no account is refused, never kept as a string that matches nobody.
  const subject = canonicalIdOrNull(userId);
  if (subject === null) return false;
  return updateLedger(me, circleId, (c) => {
    c.removals = c.removals.filter((r) => idKey(r.userId) !== subject);
    c.removals.push({ userId: subject, at });
  });
}

/**
 * This browser's person re-invited or let in someone it had removed, deciding
 * at `decidedAt`: its pending removal of them goes, if it was made before that
 * decision. A re-invite (`invitation`: its statement id and expiry) keeps what
 * it took back, so a withdrawal of that invitation notes it again
 * (`noteRemovalAgain`).
 */
export function clearRemoval(
  me: string,
  circleId: string,
  userId: string,
  decidedAt: number,
  invitation?: { statementId: string; expiresAt: number },
): boolean {
  const c = readLedger(me, circleId);
  if (!c) return false;
  // Taking a removal back admits the member again: only an account that is surely theirs does it.
  const stale = (r: LedgerRemoval) => sameId(r.userId, userId) && r.at < decidedAt;
  const taken = c.removals.filter(stale);
  if (taken.length === 0) return true;
  return updateLedger(me, circleId, (e) => {
    e.removals = e.removals.filter((r) => !stale(r));
    if (invitation) {
      const latest = taken.reduce((a, b) => (b.at > a.at ? b : a));
      e.cleared = { ...(e.cleared ?? {}), [idKey(invitation.statementId)]: { removal: latest, expiresAt: invitation.expiresAt } };
    }
  });
}

/**
 * This person withdrew the invitation `statementId`: a removal it had taken
 * back is noted again, as it was. True when there was none, or it is noted
 * again.
 */
export function noteRemovalAgain(me: string, circleId: string, statementId: string): boolean {
  const c = readLedger(me, circleId);
  if (!c) return false;
  const id = idKey(statementId);
  const kept = c.cleared?.[id];
  if (!kept) return true;
  return updateLedger(me, circleId, (e) => {
    delete e.cleared![id];
    if (!e.removals.some((r) => idKey(r.userId) === idKey(kept.removal.userId))) e.removals.push(kept.removal);
  });
}

/**
 * At a plan: a re-invite that ran out unused must not take its removal back
 * for good. Each one past its expiry (`now`) is settled: the removal is noted
 * again, as it was, when the member isn't on the complete list (`onList`); a
 * member who is on it joined with the invitation and is never removed for it.
 * True when nothing is left to settle (or it was settled); false while the
 * ledger can't be written.
 */
export function settleRunOut(me: string, circleId: string, now: number, onList: (userId: string) => boolean): boolean {
  const c = readLedger(me, circleId);
  if (!c) return false;
  const runOut = Object.entries(c.cleared ?? {}).filter(([, k]) => k.expiresAt < now);
  if (runOut.length === 0) return true;
  return updateLedger(me, circleId, (e) => {
    for (const [id, k] of runOut) {
      delete e.cleared![id];
      if (onList(k.removal.userId)) continue;
      if (!e.removals.some((r) => idKey(r.userId) === idKey(k.removal.userId))) e.removals.push(k.removal);
    }
  });
}

/**
 * Remember a role this browser's person gave a member on the server (the
 * latest wins). False, and nothing written, while the ledger can't be read or
 * the write doesn't hold: the caller keeps it for the page.
 */
export function noteRoleChange(me: string, circleId: string, userId: string, role: ChainRole): boolean {
  const uid = canonicalIdOrNull(userId);
  if (uid === null) return false;
  return updateLedger(me, circleId, (c) => {
    c.roles = { ...(c.roles ?? {}), [uid]: role };
  });
}

/** Remember the owner's hand-over of the circle to `target`, with its record's version. False while it can't be kept. */
export function noteHandOver(me: string, circleId: string, target: string, version: number): boolean {
  const to = canonicalIdOrNull(target);
  if (to === null) return false;
  return updateLedger(me, circleId, (c) => {
    c.handOver = { target: to, version };
  });
}

/** The hand-over is done, or stops for good. False while the ledger can't be written. */
export function clearHandOver(me: string, circleId: string): boolean {
  const c = readLedger(me, circleId);
  if (!c) return false;
  if (!c.handOver) return true;
  return updateLedger(me, circleId, (e) => {
    delete e.handOver;
  });
}

/**
 * These role changes, by member and role, are written in a record the server
 * took, or never can be from here (this account isn't the chain's owner: they
 * stay the server's). Each leaves only while the ledger still holds that same
 * role: a change made while the record was on its way stays owed
 * (lib/ownerRoleChanges `settledAtTake`). False while the ledger can't be
 * written.
 */
export function settleRoleChanges(me: string, circleId: string, changes: Iterable<readonly [string, ChainRole]>): boolean {
  const asked = [...changes].map(([id, role]) => [idKey(id), role] as const);
  if (asked.length === 0) return true;
  const c = readLedger(me, circleId);
  if (!c) return false;
  // Nothing of theirs at all: no write. Which entries go is judged once, on the
  // entry being written, by member and role.
  if (!Object.keys(c.roles ?? {}).some((id) => asked.some(([a]) => a === idKey(id)))) return true;
  return updateLedger(me, circleId, (e) => {
    const roles = new Map(Object.entries(e.roles ?? {}).map(([id, role]) => [idKey(id), role]));
    const done = new Set(settledAtTake(asked, roles).map(([id]) => id));
    e.roles = Object.fromEntries(Object.entries(e.roles ?? {}).filter(([id]) => !done.has(idKey(id))));
  });
}

/**
 * Pure: the removals that still stand. A removal made while behind stands at
 * this browser's next record of the circle, even after someone re-invited the
 * member (over-removal is fixed by one more invitation; under-removal leaks),
 * except when this account changed its mind since: a newer statement about
 * them in this circle, signed by this account and verified under its current
 * key (another of its devices), and not one dead here (withdrawn, or a
 * departed member's), clears it. Another admin's does not, nor one from
 * another circle. `statements`: each member's statements as the roster serves
 * them; `underMyCurrentKey`: whether a statement verifies under this
 * account's current signing key.
 */
export function removalsStanding(
  removals: LedgerRemoval[],
  me: string,
  circleId: string,
  statements: Map<string, Array<{ statementHex: string; signatureHex: string; signatureMldsaHex?: string }>>,
  dead: Iterable<string>,
  underMyCurrentKey: (statementHex: string, signatureHex: string, signatureMldsaHex?: string) => boolean,
): LedgerRemoval[] {
  const deadIds = new Set([...dead].map(idKey));
  const about = (uid: string) => [...statements].find(([id]) => idKey(id) === idKey(uid))?.[1] ?? [];
  // Each match takes a removal back (it admits the member): only ids that are
  // surely the same account's, circle's and statement's (sameId) match.
  return removals.filter((removal) => !about(removal.userId).some((st) => {
    const s = parseStatementHex(st.statementHex);
    return !!s
      && sameId(s.circleId, circleId)
      && !deadIds.has(idKey(s.statementId))
      && sameId(s.signerUserId, me)
      && sameId(s.subjectUserId, removal.userId)
      && s.issuedAt > removal.at
      && underMyCurrentKey(st.statementHex, st.signatureHex, st.signatureMldsaHex);
  }));
}

/**
 * Pure: whether this browser repairs a version rejected here now. Only on a
 * later pass than the one that first saw it rejected, at most once per
 * version, at most once an hour per circle, and never the successor of this
 * browser's own repair rejected for the same member again (two browsers with
 * different views must not ping-pong; `rejectedFor`).
 */
export function mayRepair(status: VersionStatus, circle: LedgerCircle, now: number, uncountedNamed: string[] = []): boolean {
  if (!circle.rejectedSeen.includes(status.version) || circle.repaired.includes(status.version)) return false;
  if (circle.lastRepairAt !== undefined && now - circle.lastRepairAt < REPAIR_SPACING_SECS) return false;
  const before = circle.repairs[String(status.version - 1)];
  if (before) {
    const again = new Set(before.map(idKey));
    if (rejectedFor(status, uncountedNamed).some((id) => again.has(id))) return false;
  }
  return true;
}

/**
 * The members a version was rejected here for, as the ping-pong stop compares
 * them: those the eligibility check refused (`notAllowed`), and the listed
 * members the rejected tip names whom the chain doesn't count here
 * (`uncountedNamed`: those nobody here matched have no id in the report).
 */
export function rejectedFor(status: VersionStatus, uncountedNamed: string[] = []): string[] {
  return [...new Set([...status.notAllowed, ...uncountedNamed].map(idKey))];
}

/** Pure: the versions rejected for whom they include at this pass, as the next pass reads them. */
export function rejectedSeenAfter(versions: VersionStatus[]): number[] {
  return repairable(versions).map((v) => v.version).sort((a, b) => a - b);
}
