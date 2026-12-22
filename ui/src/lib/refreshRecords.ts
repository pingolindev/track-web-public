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
 * Refresh records at work in the web app: the signed-in account's records
 * engine (lib/refreshImport) wired to its keys (lib/crypto) and run after
 * every key import.
 *
 *  - The keys: the engine reads and changes them through
 *    lib/crypto's held / drop / add-verified calls, and
 *    lib/crypto asks the engine, through its record gate, which
 *    version it may seal under, whether a copy contradicts a
 *    record held here, and which key-chain links it may take.
 *  - The import: after every key import, one records read (`since` = each
 *    circle's head, 0 the first time in a page load), and each circle's
 *    records imported with its key chain and the members its last complete
 *    roster pass judged (none yet: an incomplete list, so a record waits
 *    rather than being refused, and the store is asked to judge the circle's
 *    list). Then the circle's links are taken again, now that its records are
 *    held, and the key views follow the new decisions; the store hears which
 *    circles were imported. A roster pass imports again, shortly after, with
 *    its members.
 *  - A fresh copy of a circle's key is asked for only by an import that had
 *    the circle's key chain: without it (the circle list's import, for a
 *    circle joined in this load) a chain that can't be walked is no evidence;
 *    the next key import brings the chain.
 *  - A key change this browser made: the link it sent goes with every import
 *    until one decides its version, so the change's own record
 *    doesn't wait for the next key import. Its own link alone is no chain.
 *  - Nothing is sealed on a circle this browser keeps nothing for until this
 *    load's import has run for it; a read that fails is tried again.
 *  - Every page of the account keeps the same state: the browser's storage
 *    event makes this page take another page's change at once.
 *
 *  - After each import, this account's head for the circle goes to the
 *    server when the server serves none it can check, or
 *    an older one: at most once per circle per import.
 *
 * Eligibility decides deliveries and rotations (stores/circles), and a
 * circle with records changes its key only with a record this browser built
 * (lib/refreshBuild): rotations, ejects, repairs, the transition of a circle
 * made without refresh records, and a new circle's genesis. Not here yet:
 * the settlement of a fork.
 */

import {
  addVerifiedCircleKey,
  configureRecordGate,
  dropHeldCircleKey,
  getPreviousKeyPairs,
  getSigningPublicKeyHex,
  hasAuthoritativeSigningKey,
  heldCircleKeyVersions,
  importKeyChain,
  ensureMlDsa,
  heldMemberKey,
  ownMlDsaPublicKey,
  pinnedMldsaKeyBytes,
  refreshKeyViews,
  signCircleHead,
  signCircleHeadMldsa,
  thisAccountHeldToPairs,
} from './crypto';
import { putOwnHead, readRefreshRecords, type RecordsRead } from './refreshFetch';
import { RefreshRecords, type RefreshRecordsReport, type SignedHead } from './refreshImport';
import { unhex, type ChainLink, type ListedMember } from './refreshRules';
import { circlesWithRecordState, recordStateReadable } from './refreshState';
import { forgetLedger } from './refreshLedger';
import { errorLine } from './errorLine';

/** A failed records read is tried again after this long. */
export const RETRY_READ_MS = 30_000;
/** A roster pass imports again this long after the last one (several come together at load). */
export const AFTER_PASS_MS = 500;

let engine: RefreshRecords | null = null;
let engineUser: string | null = null;
/** Each circle's key chain, from the last key import. */
let lastLinks = new Map<string, ChainLink[]>();
/**
 * Each circle's links this browser sent with a key change the server took.
 * The imports between that change and the next key import (a roster pass's)
 * have no chain that serves them yet, and without its link the change's own
 * record waits, and the builder refuses the next change. Kept apart from
 * lastLinks, which a key import replaces whole: one that read a replica from
 * before the change would drop the link again. A link goes in only while its
 * version is above this browser's head, and goes once an import decides that
 * version.
 */
let ownLinks = new Map<string, ChainLink[]>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let afterPassTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<Map<string, RefreshRecordsReport> | null> | null = null;
/** Another import was asked for while one ran: one more runs after it. */
let queued = false;

let currentUserId: () => string | undefined = () => undefined;
/** The members a circle's last complete roster pass judged; `complete: false` when none ran in this load. */
let membersOf: (circleId: string) => { members: ListedMember[]; complete: boolean } = () => ({ members: [], complete: false });
/** This browser can't use its copy of a circle's key: ask the members' apps for a fresh one. */
let requestAccess: (circleId: string) => void = () => {};
/** A circle's records wait on a list no roster pass in this load has judged: judge it. */
let judgeRoster: (circleId: string) => void = () => {};
/** An import ran for these circles: what waited for their keys to be in use can go. */
let imported: (reports: Map<string, RefreshRecordsReport>) => void = () => {};
let afterImport: () => void = () => {};
/** The records read (tests replace it). */
let read: (since: Record<string, number>) => Promise<RecordsRead> = (since) => readRefreshRecords(since);
/** This account's head for a circle, to the server, with its signature's ML-DSA half when made (tests replace it). */
let publish: (circleId: string, head: Uint8Array, signature: Uint8Array, signatureMldsa?: Uint8Array) => Promise<boolean> =
  (circleId, head, signature, signatureMldsa) => putOwnHead(circleId, head, signature, undefined, signatureMldsa);

/**
 * The ML-DSA keys the import checks halves under. Read at each use, never when the engine is
 * made (tests mock lib/crypto by name).
 */
const mldsaKeys = {
  pinned: (circleId: string, userId: string, signingKey: Uint8Array): Uint8Array | null => {
    try {
      return pinnedMldsaKeyBytes(circleId, userId, signingKey);
    } catch {
      return null;
    }
  },
  own: (): Uint8Array | null => {
    try {
      return ownMlDsaPublicKey();
    } catch {
      return null;
    }
  },
  // Who is held to pairs, by what this browser has kept.
  held: (circleId: string, userId: string, signingKey: Uint8Array): { key: Uint8Array | null } | null => {
    try {
      return heldMemberKey(circleId, userId, signingKey);
    } catch {
      return null;
    }
  },
  ownHeld: (): boolean => {
    try {
      return thisAccountHeldToPairs();
    } catch {
      return false;
    }
  },
};

const storageKey = (me: string) => `pingolin.circle_refresh_records.${me.toLowerCase()}`;

function onStorage(e: StorageEvent): void {
  if (!engine || !engineUser) return;
  if (e.key !== null && e.key !== storageKey(engineUser)) return;
  engine.refreshFromStorage();
  refreshKeyViews();
}

/** This account's current signing key (its own head is checked under it); none with only the stand-in loaded. */
function ownSigningKey(): Uint8Array | null {
  try {
    return hasAuthoritativeSigningKey() ? unhex(getSigningPublicKeyHex()) : null;
  } catch {
    return null;
  }
}

/** The engine for the signed-in account: a new one when the account changes. */
function engineNow(): RefreshRecords | null {
  const me = currentUserId()?.toLowerCase();
  if (!me) return null;
  if (engine && engineUser === me) return engine;
  engine = new RefreshRecords(
    me,
    { held: heldCircleKeyVersions, drop: dropHeldCircleKey, addVerified: addVerifiedCircleKey },
    ownSigningKey,
    // What this account restored from before a password reset.
    getPreviousKeyPairs,
    mldsaKeys,
  );
  engineUser = me;
  lastLinks = new Map();
  ownLinks = new Map();
  return engine;
}

/**
 * Above zero while this account is being swept before it publishes its post-quantum-only
 * statement (`ownHeadsPaired`): then a head the server serves with one half is published
 * again as a pair after the import.
 */
let sweepingHeads = 0;
/** The head publishes the last import started, to wait for where a caller needs them done. */
let lastPublishing: Promise<unknown> = Promise.resolve();

/** Wire the records into the app: lib/crypto's gate, the account, the roster, the access request. */
export function configureRefreshRecords(deps: {
  currentUserId: () => string | undefined;
  membersOf?: (circleId: string) => { members: ListedMember[]; complete: boolean };
  requestAccess?: (circleId: string) => void;
  judgeRoster?: (circleId: string) => void;
  imported?: (reports: Map<string, RefreshRecordsReport>) => void;
  /** After every import that got an answer, also one that listed no circle with records. */
  afterImport?: () => void;
  read?: (since: Record<string, number>) => Promise<RecordsRead>;
  publish?: (circleId: string, head: Uint8Array, signature: Uint8Array, signatureMldsa?: Uint8Array) => Promise<boolean>;
}): void {
  currentUserId = deps.currentUserId;
  if (deps.membersOf) membersOf = deps.membersOf;
  if (deps.requestAccess) requestAccess = deps.requestAccess;
  if (deps.judgeRoster) judgeRoster = deps.judgeRoster;
  if (deps.imported) imported = deps.imported;
  if (deps.afterImport) afterImport = deps.afterImport;
  if (deps.read) read = deps.read;
  if (deps.publish) publish = deps.publish;
  configureRecordGate({
    sealing: (circleId) => engineNow()?.sealingDecision(circleId) ?? { kind: 'unknown' },
    contradicts: (circleId, version, key) => engineNow()?.copyContradictsRecord(circleId, version, key) ?? false,
    pairsFrom: (circleId) => engineNow()?.pairsFrom(circleId) ?? null,
    keyArrived: (circleId, version) => engineNow()?.acceptReferenceWithKey(circleId, version),
    linkRule: (circleId, from, to) => engineNow()?.linkRule(circleId, from, to) ?? { rule: 'refuse', why: 'no account signed in' },
    keptReadable: () => {
      const me = currentUserId()?.toLowerCase();
      return !!me && recordStateReadable(me);
    },
    forget: (circleId) => {
      engineNow()?.forgetCircle(circleId);
      ownLinks.delete(circleId.toLowerCase());
      // The person's removals and the repair budget go with the circle (a re-join starts from its records).
      if (engineUser) forgetLedger(engineUser, circleId);
    },
    clear: () => resetRefreshRecords(),
  });
  if (typeof window !== 'undefined') {
    window.removeEventListener('storage', onStorage);
    window.addEventListener('storage', onStorage);
  }
}

/** Sign-out: nothing of this account's records stays in memory (what is kept stays, per account). */
export function resetRefreshRecords(): void {
  engine = null;
  engineUser = null;
  lastLinks = new Map();
  ownLinks = new Map();
  if (retryTimer) clearTimeout(retryTimer);
  if (afterPassTimer) clearTimeout(afterPassTimer);
  retryTimer = null;
  afterPassTimer = null;
  inFlight = null;
  queued = false;
}

/** The signed-in account's engine, for eligibility, roles and the builder (null: nobody signed in). */
export function refreshRecords(): RefreshRecords | null {
  return engineNow();
}

/**
 * After a key import: read every circle's records and import each. `links`:
 * each circle's key chain from that import (kept for the later imports a
 * roster pass asks for). Null when the read gave no answer (tried again
 * later); otherwise each circle's report.
 */
export function importRefreshRecords(links?: Map<string, ChainLink[]>): Promise<Map<string, RefreshRecordsReport> | null> {
  if (links) lastLinks = new Map(Array.from(links, ([id, l]) => [id.toLowerCase(), l]));
  if (inFlight) {
    queued = true;
    return inFlight;
  }
  inFlight = (async () => {
    let result = await importNow();
    while (queued) {
      queued = false;
      result = await importNow();
    }
    return result;
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function importNow(): Promise<Map<string, RefreshRecordsReport> | null> {
  const records = engineNow();
  if (!records) return null;
  const me = engineUser!;
  const heads = records.headVersions(circlesWithRecordState(me));
  const answer = await read(heads);
  // The halves beside records, heads and statements are checked under ML-DSA keys, and a half
  // under a known key is refused while the code isn't loaded: the code first.
  if (answer.ok && answer.circles.length > 0) {
    try {
      await ensureMlDsa();
    } catch (e) {
      console.warn('[refresh] ML-DSA code not loaded; halves under known keys are refused:', errorLine(e));
    }
  }
  // The account changed while the read was out: its answer is not this account's.
  if (engineNow() !== records) return null;
  if (!answer.ok) {
    console.warn('[refresh] the records read gave no answer; trying again shortly');
    if (!retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void importRefreshRecords();
      }, RETRY_READ_MS);
    }
    return null;
  }
  const reports = new Map<string, RefreshRecordsReport>();
  const publishing: Array<Promise<void>> = [];
  const now = Math.floor(Date.now() / 1000);
  for (const circle of answer.circles) {
    const id = circle.circleId;
    const chainHere = lastLinks.get(id);
    const head = heads[id.toLowerCase()] ?? 0;
    const links = withOwnLinks(chainHere ?? [], id, head);
    const { members, complete } = membersOf(id);
    const own = circle.heads.find((h) => h.userId === me);
    const others = circle.heads.filter((h) => h.userId !== me);
    let report: RefreshRecordsReport;
    try {
      report = records.importRecords(
        id,
        circle.records.map((r) => ({ wire: r.wire, signature: r.signature, ...(r.signatureMldsa ? { signatureMldsa: r.signatureMldsa } : {}) })),
        links,
        members,
        complete,
        own ? { head: own.head, signature: own.signature, ...(own.signatureMldsa ? { signatureMldsa: own.signatureMldsa } : {}) } : null,
        others,
        now,
      );
    } catch (e) {
      console.error(`[refresh] circle ${id}: the import failed`, errorLine(e));
      continue;
    }
    reports.set(id, report);
    settleOwnLinks(id, head, report);
    // Its records are held now: the links the key import couldn't check are taken again.
    if (records.circleHasRefreshRecords(id) && links.length > 0) importKeyChain(id, links);
    if (report.askForFreshCopy) {
      if (chainHere) requestAccess(id);
      else console.info(`[refresh] circle ${id}: imported without its key chain; the next key import brings it`);
    }
    if (report.forked) console.warn(`[refresh] circle ${id} forked: nothing is sealed, delivered or rotated until it settles`);
    if (!complete && report.versions.some((r) => r.state === 'waiting')) judgeRoster(id);
    refreshKeyViews([id]);
    publishing.push(publishOwnHead(records, id, own ? { head: own.head, signature: own.signature, ...(own.signatureMldsa ? { signatureMldsa: own.signatureMldsa } : {}) } : null));
  }
  if (reports.size > 0) imported(reports);
  // The heads go on their own: a slow publish never holds up what waits for the import.
  lastPublishing = Promise.all(publishing);
  void lastPublishing;
  try {
    afterImport();
  } catch (e) {
    console.warn('[refresh] what follows an import failed:', errorLine(e));
  }
  return reports;
}

/**
 * This browser's key change of a circle was taken by the server with
 * `link`: the imports in this page load pass the link with the circle's
 * chain until one decides its version. Nothing with nobody signed in.
 */
export function noteOwnLink(circleId: string, link: ChainLink): void {
  if (!engineNow()) return;
  const id = circleId.toLowerCase();
  const others = (ownLinks.get(id) ?? []).filter((l) => l.from_version !== link.from_version || l.to_version !== link.to_version);
  ownLinks.set(id, [...others, link]);
}

/** The circle's chain, with each own link above `head` that the chain doesn't serve. */
function withOwnLinks(chain: ChainLink[], circleId: string, head: number): ChainLink[] {
  const own = (ownLinks.get(circleId.toLowerCase()) ?? []).filter(
    (l) => l.from_version > head && !chain.some((c) => c.from_version === l.from_version && c.to_version === l.to_version),
  );
  return own.length ? [...chain, ...own] : chain;
}

/** The own links whose version is at or below `head`, or that this import decided (taken, the reference, or rejected), go. */
function settleOwnLinks(circleId: string, head: number, report: RefreshRecordsReport): void {
  const id = circleId.toLowerCase();
  const own = ownLinks.get(id);
  if (!own) return;
  const left = own.filter((l) => {
    if (l.from_version <= head) return false;
    const row = report.versions.find((v) => v.version === l.from_version);
    return !row || row.state === 'waiting';
  });
  if (left.length) ownLinks.set(id, left);
  else ownLinks.delete(id);
}

/**
 * After a circle's import, this account's head for it goes to the server
 * when the engine says it is due (`ownHeadToPublish`: none served that
 * verifies under the account's current key, or an older one; never while
 * forked), signed with the account's real signing key (none with only a
 * stand-in). A failure is logged, and the next import tries again; nothing
 * goes for an account that isn't signed in here any more.
 */
async function publishOwnHead(records: RefreshRecords, circleId: string, served: SignedHead | null): Promise<void> {
  try {
    // In the sweep before this account publishes its statement, a served head with one half
    // is none.
    const wantPair = sweepingHeads > 0;
    const head = records.ownHeadToPublish(circleId, served, wantPair);
    if (!head) return;
    const signature = signCircleHead(head);
    if (!signature) {
      console.info(`[refresh] circle ${circleId}: no head published without this account's own signing key`);
      return;
    }
    if (engineNow() !== records) return;
    // With its ML-DSA half once this tab can make one (the code is loaded by the import).
    let half: Uint8Array | undefined;
    try {
      half = signCircleHeadMldsa(head);
    } catch {
      half = undefined;
    }
    // An account held to pairs publishes no head with one half; the next import tries again.
    if (!half && (wantPair || thisAccountHeldToPairs())) {
      console.info(`[refresh] circle ${circleId}: no head published with one half; this account signs only pairs`);
      return;
    }
    await publish(circleId, head, signature, half);
  } catch (e) {
    console.warn(`[refresh] circle ${circleId}: this account's head wasn't published:`, errorLine(e));
  }
}

/**
 * The sweep's head part: whether, for every circle the server lists for this account that has
 * records, this account's own head is served back signed as a pair at the head of the chain
 * this browser read. One import first, which publishes again, as a pair, every head the
 * server holds with one half; then a fresh read of what the server serves. `not-yet` for
 * anything else: a read with no answer, a chain not at its head, a head not served back as a
 * pair, records served for a circle this browser has no chain of. The caller tries again at
 * its next start.
 *
 * The circles are the read's own, never a list from elsewhere: a list that is not loaded yet
 * would read as "no circles", and the account would publish with no head signed.
 */
export async function ownHeadsPaired(): Promise<'paired' | 'not-yet'> {
  const records = engineNow();
  if (!records) return 'not-yet';
  const me = engineUser!;
  sweepingHeads++;
  try {
    if (!(await importRefreshRecords())) return 'not-yet';
    await lastPublishing.catch(() => undefined);
  } finally {
    sweepingHeads--;
  }
  if (engineNow() !== records) return 'not-yet';
  const answer = await read(records.headVersions(circlesWithRecordState(me)));
  if (engineNow() !== records || !answer.ok) return 'not-yet';
  for (const circle of answer.circles) {
    const id = circle.circleId;
    const own = circle.heads.find((h) => h.userId === me) ?? null;
    const state = records.ownHeadState(
      id,
      own ? { head: own.head, signature: own.signature, ...(own.signatureMldsa ? { signatureMldsa: own.signatureMldsa } : {}) } : null,
    );
    // No chain here and nothing served for one: a circle without records has no head to sign.
    if (state === 'no-chain' && circle.records.length === 0 && circle.heads.length === 0) continue;
    if (state !== 'paired') {
      console.info(`[refresh] circle ${id}: this account's head is not served as a pair at the chain's head yet (${state})`);
      return 'not-yet';
    }
  }
  return 'paired';
}

/** This browser just created the circle without a genesis: it has no records (its key seals at once). */
export function noteCircleCreatedWithoutRecords(circleId: string): void {
  engineNow()?.noteCreatedWithoutRecords(circleId);
  refreshKeyViews([circleId]);
}

/** Whether this load's records import still has to decide about any of these circles. */
export function anyUndecided(circleIds: string[]): boolean {
  const records = engineNow();
  return !!records && circleIds.some((id) => records.sealingDecision(id).kind === 'unknown');
}

/** A roster pass judged a circle's complete list: import again shortly, with its members. */
export function importAfterRosterPass(): void {
  if (!engine) return;
  if (afterPassTimer) clearTimeout(afterPassTimer);
  afterPassTimer = setTimeout(() => {
    afterPassTimer = null;
    void importRefreshRecords();
  }, AFTER_PASS_MS);
}
