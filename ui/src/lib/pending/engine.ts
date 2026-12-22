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
 * The runner for waiting changes, with everything it touches injected: the
 * store, the seal, the clock, the account, the gate, the kinds and the look at
 * what the server holds. `stores/pendingChanges.ts` wires the browser's real
 * ones in; the tests wire fakes.
 *
 * What it guarantees, whatever a kind does:
 *  - nothing runs for another account than the one signed in, nor for a circle
 *    this browser is behind on (the live gate's cheap half; the live function
 *    keeps its own);
 *  - first-in-first-out per circle: a change waiting for its next try, or
 *    refused for being behind, ends the circle's pass;
 *  - a change past its age limit is dropped with its line and never sent, even
 *    while the circle stays behind; one that may have gone out is never told
 *    "wasn't done" without a look, and waits for one at most until
 *    `lookedForUntil`, then "may have gone out";
 *  - the signing kinds (invite, promote, letIn): every statement id a run signs
 *    is stored before its request goes out; a change holding ids looks (the
 *    primary, one snapshot) before it signs again, and never sooner than
 *    LOOK_AFTER_SEND_MS after its last send (a request still in flight has ended
 *    by then); when it ends, ids die only on a positive answer: the 2xx for the
 *    request that carried one, or a look naming another saved id as held or
 *    answering that none is. A look that can't run kills nothing, and a look's
 *    404 means "gone" only when the whole circle list agrees. Dead ids are saved
 *    durably before the record goes; if they can't be, the change is parked.
 *  - every kind: "may have gone out" is sealed into the record before a request
 *    leaves (fail closed); a merge restarts the age limit only while that mark
 *    was never set; a tap on one past its limit and maybe sent replaces it,
 *    under a new id.
 *  - done, dropped and cancelled changes are deleted; a dropped one leaves its
 *    notice. A record that doesn't open is deleted unrun; one that opens only
 *    under a retired personal key is sealed again under the key in use. A parked
 *    change stays parked whatever its unsealed state says.
 */

import {
  ADMISSION_KINDS,
  AGE_LIMIT_MS,
  FIELDS_MERGE,
  LOOK_AFTER_SEND_MS,
  MAX_PER_ACCOUNT,
  MAX_PER_CIRCLE,
  MAX_SIGNED_IDS,
  NOTICE_KEPT_MS,
  UNREADABLE_INVITE_KEPT_MS,
  SAME_TAP_MS,
  SIGNING_KINDS,
  backoffMs,
  lookedForUntil,
  mayHaveGoneOut,
  mayStillLand,
  mergeKey,
  newChangeId,
  sameInputs,
  type LineRef,
  type LiveResult,
  type NeedsPerson,
  type PendingChange,
  type PendingKind,
  type PendingNotice,
  type Recheck,
  type RunContext,
  type SignedId,
} from './model';
import { lines } from './lines';
import { openChange, openNotice, sealChange, sealField, sealNotice, sealedUnderKeyInUse, type Sealer } from './records';
import type { PendingStorage, StoredChange, StoredNotice } from './storage';

export interface KindHandler {
  /**
   * Re-read the world the way the screens do, and decide. `look` is what the
   * look found: a promote's or a letIn's own admission stored
   * (`admissionHeld`).
   */
  recheck(change: PendingChange, look?: { admissionHeld?: string }): Promise<Recheck>;
  /** Call the same function the button calls, with the stored inputs; it reports in `ctx.result`. */
  run(change: PendingChange, ctx: RunContext): Promise<void>;
  /** The line for a permanent refusal, from its code; `lines.notDone` when there is none. */
  refusalLine?(change: PendingChange, result: Extract<LiveResult, { status: 'permanent' }>): LineRef | undefined;
  /**
   * Its re-check sees a request of its own that landed ('alreadyDone'), so
   * its 'run' means none did. At its age limit a change that may have gone
   * out is then looked at, never told "wasn't done" without it; of a kind
   * without it (renew, destination), it "may have gone out".
   */
  seesOwnLanding?: boolean;
  /**
   * promote only, for Cancel after a lost answer: did the role in fact
   * change? `null` when it can't be told now.
   */
  wentOut?(change: PendingChange): Promise<boolean | null>;
  /**
   * letIn only: this change's own admission is held as it ends, so this
   * browser's choice is recorded before it may go, never ended without it.
   * True once recorded and read back (or nobody is left to choose); false when
   * it can't be now: the change waits and tries again.
   */
  chooseHeld?(change: PendingChange, heldId: string): Promise<boolean>;
}

/** A look at which of a change's saved statement ids the server holds. */
export type LookAnswer =
  /** The ids (as saved) the server holds, as a pending invitation, a member's invitation or a vouch. */
  | { ok: true; held: Set<string> }
  /**
   * Couldn't look (offline, 429, 5xx): kill nothing. `gone`: the server
   * answered 404, which means "gone" only when the complete circle list
   * agrees (`circleState`); otherwise it is one more look that couldn't
   * run.
   */
  | { ok: false; gone?: boolean };

export interface EngineDeps {
  storage: PendingStorage;
  sealer: Sealer;
  now(): number;
  /** The signed-in account now (lower case), or null. */
  account(): string | null;
  /** The account's personal key is in use here: records can be sealed, and opened. */
  keysReady(): boolean;
  /** This browser holds the circle's current key: the live gate's cheap half. */
  holdsCurrent(circleId: string): boolean;
  /**
   * This account's real signing key is loaded here: a change that waited for
   * the password ("Waiting for your password") runs again.
   */
  signingReady(): boolean;
  /** 'gone': the circle list, freshly read, no longer has it. 'unknown': not read yet. */
  circleState(circleId: string): 'member' | 'gone' | 'unknown';
  handler(kind: PendingKind): KindHandler | undefined;
  look(circleId: string, ids: string[]): Promise<LookAnswer>;
  /**
   * At the end of a signing kind's change: `dead` go dead on this device,
   * and an invitation's invitee record binds only `held`. True once that is
   * durably saved; false, and the change is parked, not deleted.
   */
  settle(change: PendingChange, held: SignedId | null, dead: string[]): boolean;
  /** The stored changes moved: redraw here and tell the other tabs. */
  changed(): void;
}

export interface QueueRequest {
  circleId: string;
  kind: PendingKind;
  inputs: Record<string, unknown>;
  seen?: Record<string, unknown>;
  /** renew: it runs until the invitation's own expiry. */
  expiresAt?: number;
  /**
   * Its request may already have gone out (a dialog's own tries went
   * unanswered): kept marked so, it is only ever confirmed or dropped, never
   * sent again (shareNotDone).
   */
  sent?: true;
}

export type QueueOutcome =
  | { status: 'queued'; change: PendingChange }
  /** The circle already has 20 waiting. */
  | { status: 'tooMany' }
  /** It can't be kept (no personal key here, the account's 100, the store failed): refused. */
  | { status: 'refused' };

export type CancelOutcome = 'cancelled' | 'cancelling' | 'sending' | 'gone';

/** What an answer to a change's question lays over its inputs and `seen`. */
export interface AnswerPatch {
  inputs?: Record<string, unknown>;
  seen?: Record<string, unknown>;
}

type EndHow = 'done' | 'dropped' | 'already' | 'cancelled';

interface EndOutcome {
  how: EndHow;
  /** The id the server's own answer names as held (a 2xx, or a look). */
  heldId?: string;
  line?: LineRef;
  /** This pass's look, after the last signature, said none is held: a positive answer. */
  noneHeld?: boolean;
  /**
   * This run's own request, the one carrying the newest id, was answered: no
   * request of this change is in flight, so the look may run now.
   */
  answered?: boolean;
}

const lc = (s: string) => s.toLowerCase();

/** When the look may run for a change: LOOK_AFTER_SEND_MS after its newest statement was sent (0: any time). */
export function lookAllowedAt(c: Pick<PendingChange, 'signed'>): number {
  return c.signed.length === 0 ? 0 : Math.max(...c.signed.map((s) => s.at)) + LOOK_AFTER_SEND_MS;
}

export class PendingEngine {
  private pass: Promise<void> | null = null;

  constructor(private readonly deps: EngineDeps) {}

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /**
   * Every change of this account that opens. One that doesn't is deleted
   * without running, with its line (`lines.unreadable`), only while the
   * personal key is in use here, so a page still loading its keys deletes
   * nothing.
   */
  async load(account: string): Promise<PendingChange[]> {
    const { storage, sealer } = this.deps;
    const out: PendingChange[] = [];
    for (const s of await storage.listChanges(account)) {
      const c = openChange(sealer, s);
      if (c && c.account === account) {
        if (c.state === 'unreadable') {
          // Set aside while it couldn't be read (its line was shown then); a
          // restore opened it. It never runs: it is settled (the look, its
          // unheld ids killed), and then it goes.
          const parked = await this.settleSetAside(account, c);
          if (parked) out.push(parked);
          continue;
        }
        out.push(c);
        if (!sealedUnderKeyInUse(sealer, s)) await this.resealUnderKeyInUse(account, s, c);
        continue;
      }
      if (!this.deps.keysReady()) continue;
      await this.setAsideUnreadable(account, s);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * A record that opens only under a personal key since retired (an adoption
   * moved this account to another one) is sealed again under the key in use,
   * while the old one is still here: a key retired that way is not kept past a
   * reload. Only if the record is still the one read.
   */
  private async resealUnderKeyInUse(account: string, s: StoredChange, c: PendingChange): Promise<void> {
    let fresh: StoredChange;
    try {
      fresh = sealChange(this.deps.sealer, c);
    } catch {
      return;
    }
    const same = (a: StoredChange['inputs'] | undefined, b: StoredChange['inputs']) => !!a && a.nonce === b.nonce && a.ciphertext === b.ciphertext;
    await this.deps.storage.update(account, s.id, (cur) =>
      cur && same(cur.inputs, s.inputs) && same(cur.seen, s.seen) && same(cur.signed, s.signed) && same(cur.marks, s.marks)
        ? { put: { ...cur, inputs: fresh.inputs, seen: fresh.seen, signed: fresh.signed, marks: fresh.marks } }
        : null,
    );
  }

  /** The notices still to show; unreadable or older than a week ones go. */
  async notices(account: string): Promise<PendingNotice[]> {
    const { storage, sealer, now } = this.deps;
    const out: PendingNotice[] = [];
    for (const s of await storage.listNotices(account)) {
      const n = openNotice(sealer, s);
      if (n && n.account === account && now() - n.createdAt < NOTICE_KEPT_MS) {
        out.push(n);
      } else if (!n && !this.deps.keysReady()) {
        continue;
      } else {
        await storage.deleteNotice(account, s.id);
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  async dismissNotice(account: string, id: string): Promise<void> {
    await this.deps.storage.deleteNotice(account, id);
    this.deps.changed();
  }

  /**
   * A record that doesn't open: its line, once, and it never runs. A signing
   * kind's record may hold statement ids that can't be read now, spares a
   * restore could make count again: it is kept, inert, while they could (an
   * invite's until its `expiresAt` + 8 days, as a spare invitation lives 7
   * days, and a day of skew; a promote's or letIn's with no end, as admissions
   * never expire), until a restore opens it. Any other kind holds none: it is
   * deleted at once.
   */
  private async setAsideUnreadable(account: string, s: StoredChange): Promise<void> {
    const circleId = typeof s.circleId === 'string' ? s.circleId : '';
    const mayHoldSpares = SIGNING_KINDS.has(s.kind);
    if (mayHoldSpares && s.state === 'unreadable') {
      if (s.kind !== 'invite' || !(this.deps.now() >= s.expiresAt + UNREADABLE_INVITE_KEPT_MS)) return;
      await this.deps.storage.update(account, s.id, (cur) => (cur && cur.state === 'unreadable' ? { remove: true } : null));
      this.deps.changed();
      return;
    }
    let notice: StoredNotice | undefined;
    try {
      notice = this.notice(account, circleId, lines.unreadable());
    } catch {
      notice = undefined;
    }
    await this.deps.storage.update(account, s.id, (cur) => {
      if (!cur) return null;
      if (!mayHoldSpares) return { remove: true, notice };
      return { put: { ...cur, state: 'unreadable', attemptId: undefined, startedAt: undefined, needs: undefined }, notice };
    });
    this.deps.changed();
  }

  /**
   * A set-aside record a restore opened: parked to be settled (the runner
   * looks, kills its unheld ids, then deletes it), under the key in use now.
   * Nothing to settle without ids: it just goes. Returns it as parked, or
   * null once it is gone (or couldn't be parked yet: it stays set aside).
   */
  private async settleSetAside(account: string, c: PendingChange): Promise<PendingChange | null> {
    if (c.signed.length === 0) {
      await this.forget(c);
      return null;
    }
    const outcome: EndOutcome = { how: 'dropped' };
    const parked: PendingChange = { ...c, state: 'settling', marks: { ...c.marks, end: { how: outcome.how } } };
    let fresh: StoredChange;
    try {
      fresh = sealChange(this.deps.sealer, parked);
    } catch {
      return null;
    }
    const after = await this.deps.storage.update(account, c.id, (cur) =>
      cur && cur.state === 'unreadable' ? { put: { ...cur, state: 'settling', inputs: fresh.inputs, seen: fresh.seen, signed: fresh.signed, marks: fresh.marks } } : null,
    );
    this.deps.changed();
    return after?.state === 'settling' ? parked : null;
  }

  private notice(account: string, circleId: string, line: LineRef) {
    const n: PendingNotice = { id: newChangeId(), account, circleId, createdAt: this.deps.now(), line };
    return sealNotice(this.deps.sealer, n);
  }

  // ---------------------------------------------------------------------------
  // Queuing
  // ---------------------------------------------------------------------------

  async queue(req: QueueRequest): Promise<QueueOutcome> {
    const { storage, sealer, now } = this.deps;
    const account = this.deps.account();
    if (!account || !this.deps.keysReady()) return { status: 'refused' };
    const at = now();
    let existing: PendingChange[];
    try {
      existing = (await this.load(account)).filter((c) => c.state !== 'settling');
    } catch {
      return { status: 'refused' };
    }

    // Two identical taps this close together are one tap.
    const same = existing.find(
      (c) => c.kind === req.kind && c.circleId === req.circleId && at - c.createdAt < SAME_TAP_MS && sameInputs(c.inputs, req.inputs),
    );
    // …unless this one says it may have gone out and that one doesn't: the merge below marks it.
    if (same && !(req.sent && !same.marks.sent)) return { status: 'queued', change: same };

    // One change per target: the newest inputs win, or the fields merge.
    const key = mergeKey(req.kind, req.circleId, req.inputs);
    const target = key
      ? existing.find(
          (c) => (c.state === 'waiting' || c.state === 'needsPerson') && c.kind === req.kind && mergeKey(c.kind, c.circleId, c.inputs) === key,
        )
      : undefined;
    if (target && mayHaveGoneOut(target) && at >= target.expiresAt) {
      // Past its age limit and maybe sent, it is never sent again, only looked
      // at (`tooOldMaybeSent`): merged into it, this tap would never go out.
      // It replaces it. A signing kind's is left to end as it does, and the
      // tap is a change of its own.
      if (!SIGNING_KINDS.has(target.kind)) return this.supersede(account, target, req, at);
    } else if (target) {
      const merged = this.merge(target, req, at);
      let stored: StoredChange;
      try {
        stored = sealChange(sealer, merged);
      } catch {
        return { status: 'refused' };
      }
      const after = await storage.update(account, target.id, (cur) =>
        cur && (cur.state === 'waiting' || cur.state === 'needsPerson') ? { put: stored } : null,
      );
      if (after && after.inputs.ciphertext === stored.inputs.ciphertext) {
        this.deps.changed();
        return { status: 'queued', change: merged };
      }
      // It started running meanwhile: this tap is a change of its own.
    }

    if (existing.filter((c) => c.circleId === req.circleId).length >= MAX_PER_CIRCLE) return { status: 'tooMany' };
    if (existing.length >= MAX_PER_ACCOUNT) return { status: 'refused' };

    const expiresAt = req.expiresAt ?? at + AGE_LIMIT_MS[req.kind];
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= at) return { status: 'refused' };
    const change: PendingChange = {
      id: newChangeId(),
      account,
      circleId: req.circleId,
      kind: req.kind,
      createdAt: at,
      expiresAt,
      state: 'waiting',
      attempts: 0,
      nextAttemptAt: 0,
      inputs: req.inputs,
      seen: req.seen ?? {},
      signed: [],
      marks: req.sent ? { sent: true, sentAt: at } : {},
    };
    let stored: StoredChange;
    try {
      stored = sealChange(sealer, change);
    } catch {
      return { status: 'refused' };
    }
    try {
      await storage.update(account, change.id, () => ({ put: stored }));
    } catch {
      return { status: 'refused' };
    }
    this.deps.changed();
    return { status: 'queued', change };
  }

  /**
   * A tap on a target whose change is past its age limit and may have gone out
   * (`queue`): a new change, with a new id (the old one is a request id the server
   * may still hold), carrying what both asked (the fields merged, or the newest
   * inputs) and judged against what the person saw at this tap; then the old one
   * goes, with no line: the newest tap says what the person wants now. Refused
   * when it can't be kept, the old one left as it was.
   */
  private async supersede(account: string, target: PendingChange, req: QueueRequest, at: number): Promise<QueueOutcome> {
    const expiresAt = req.expiresAt ?? at + AGE_LIMIT_MS[req.kind];
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= at) return { status: 'refused' };
    const change: PendingChange = {
      id: newChangeId(),
      account,
      circleId: req.circleId,
      kind: req.kind,
      createdAt: at,
      expiresAt,
      state: 'waiting',
      attempts: 0,
      nextAttemptAt: 0,
      inputs: this.merge(target, req, at).inputs,
      seen: req.seen ?? target.seen,
      signed: [],
      marks: req.sent ? { sent: true, sentAt: at } : {},
    };
    let stored: StoredChange;
    try {
      stored = sealChange(this.deps.sealer, change);
      await this.deps.storage.update(account, change.id, () => ({ put: stored }));
    } catch {
      return { status: 'refused' };
    }
    try {
      await this.deps.storage.update(account, target.id, (cur) =>
        cur && (cur.state === 'waiting' || cur.state === 'needsPerson') ? { remove: true } : null,
      );
    } catch {
      // Left as it was: it ends with its own line at its look.
    }
    this.deps.changed();
    return { status: 'queued', change };
  }

  /**
   * `seen` stays the first change's (what the person saw first is what a
   * conflict is judged against), except for the kinds whose `seen` is the
   * keys of the question just answered (promote, letIn, renew): the newest
   * answer wins. A merge never touches `signed` or `marks`, but for a keep
   * marked sent: marked so, its last send now. A question left open is
   * answered by the new tap; the password is still needed.
   *
   * The age limit restarts from the new tap only while the change has never
   * gone out: once a request may have reached the server, it keeps its own
   * limit, so the server's 8-day request-id record still covers every resend.
   */
  private merge(target: PendingChange, req: QueueRequest, at: number): PendingChange {
    let inputs = req.inputs;
    if (FIELDS_MERGE.has(req.kind)) {
      const older = (target.inputs.fields ?? {}) as Record<string, unknown>;
      const newer = (req.inputs.fields ?? {}) as Record<string, unknown>;
      inputs = { ...target.inputs, ...req.inputs, fields: { ...older, ...newer } };
    }
    const newestSeen = req.kind === 'promote' || req.kind === 'letIn' || req.kind === 'renew';
    const limit = req.expiresAt ?? at + AGE_LIMIT_MS[req.kind];
    return {
      ...target,
      inputs,
      seen: newestSeen ? { ...(req.seen ?? {}) } : target.seen,
      expiresAt: mayHaveGoneOut(target) ? target.expiresAt : Math.max(target.expiresAt, limit),
      // Once maybe sent, always: a merge never takes the mark back.
      marks: req.sent ? { ...target.marks, sent: true, sentAt: at } : target.marks,
      state: target.state === 'needsPerson' && target.needs === 'password' ? 'needsPerson' : 'waiting',
      needs: target.state === 'needsPerson' && target.needs === 'password' ? 'password' : undefined,
      nextAttemptAt: 0,
    };
  }

  // ---------------------------------------------------------------------------
  // Cancel
  // ---------------------------------------------------------------------------

  async cancel(id: string): Promise<CancelOutcome> {
    const account = this.deps.account();
    if (!account) return 'gone';
    const stored = await this.deps.storage.getChange(account, id);
    if (!stored) return 'gone';
    const c = openChange(this.deps.sealer, stored);
    if (!c) {
      if (this.deps.keysReady()) await this.setAsideUnreadable(account, stored);
      return 'gone';
    }
    if (c.state === 'unreadable') return 'cancelling';
    if (c.state === 'running') return 'sending';
    if (c.state === 'cancelling' || c.state === 'settling') return 'cancelling';

    if (SIGNING_KINDS.has(c.kind) && c.signed.length > 0) {
      // After a lost answer: "Cancelling…" until the runner has looked. Its
      // end is sealed in the same step as the state, so no edit of the
      // unsealed state can make it run again.
      const cancelled: PendingChange = { ...c, state: 'cancelling', marks: { ...c.marks, end: { how: 'cancelled' } } };
      let marks: StoredChange['marks'];
      try {
        marks = sealField(this.deps.sealer, cancelled, 'marks', cancelled.marks);
      } catch {
        return 'sending';
      }
      const after = await this.deps.storage.update(account, id, (cur) =>
        cur && (cur.state === 'waiting' || cur.state === 'needsPerson')
          ? { put: { ...cur, state: 'cancelling', marks, attemptId: undefined, startedAt: undefined, needs: undefined } }
          : null,
      );
      if (!after || after.state !== 'cancelling') return after ? 'sending' : 'gone';
      this.deps.changed();
      const ended = await this.end(cancelled, { how: 'cancelled' });
      return ended ? 'cancelled' : 'cancelling';
    }

    // Removed at once, nothing is sent again. One line when it may already
    // have gone out (`cancelledMayHaveGone`); the app never undoes it by
    // itself. Only the runner's runs say 'unanswered', and a dialog's own
    // tries keep a change marked so without one: the mark counts too.
    let notice: StoredNotice | undefined;
    if (mayHaveGoneOut(c) || c.lastOutcome === 'unanswered') {
      try {
        notice = this.notice(account, c.circleId, lines.cancelledMayHaveGone(c));
      } catch {
        notice = undefined;
      }
    }
    const after = await this.deps.storage.update(account, id, (cur) =>
      cur && (cur.state === 'waiting' || cur.state === 'needsPerson') ? { remove: true, notice } : null,
    );
    this.deps.changed();
    return after ? 'sending' : 'cancelled';
  }

  /**
   * The person answered a question the change asked: what they chose goes into
   * it. A function reads the stored change, so the answer binds exactly what
   * its sealed question showed; null leaves it as it is. Returns the change as
   * it was asked, once the answer is stored; otherwise null.
   */
  async answer(id: string, answer: AnswerPatch | 'no' | ((c: PendingChange) => AnswerPatch | null)): Promise<PendingChange | null> {
    const account = this.deps.account();
    if (!account) return null;
    const stored = await this.deps.storage.getChange(account, id);
    const c = stored ? openChange(this.deps.sealer, stored) : null;
    if (!c || c.state !== 'needsPerson') return null;
    if (answer === 'no') {
      // "No" drops it silently: the person decided.
      await this.end(c, { how: 'dropped' });
      return c;
    }
    const patch = typeof answer === 'function' ? answer(c) : answer;
    if (!patch) return null;
    const next: PendingChange = {
      ...c,
      inputs: { ...c.inputs, ...(patch.inputs ?? {}) },
      seen: { ...c.seen, ...(patch.seen ?? {}) },
      state: 'waiting',
      needs: undefined,
      nextAttemptAt: 0,
    };
    const sealed = sealChange(this.deps.sealer, next);
    const after = await this.deps.storage.update(account, id, (cur) =>
      cur && cur.state === 'needsPerson' && cur.createdAt === c.createdAt ? { put: sealed } : null,
    );
    this.deps.changed();
    return after && after.state === 'waiting' ? c : null;
  }

  // ---------------------------------------------------------------------------
  // Running
  // ---------------------------------------------------------------------------

  /** One pass over every circle. Calls made while a pass runs share it. */
  runAll(): Promise<void> {
    if (!this.pass) {
      this.pass = this.runPass().finally(() => {
        this.pass = null;
      });
    }
    return this.pass;
  }

  private async runPass(): Promise<void> {
    const account = this.deps.account();
    if (!account || !this.deps.keysReady()) return;
    const all = await this.load(account);
    const byCircle = new Map<string, PendingChange[]>();
    for (const c of all) {
      const list = byCircle.get(c.circleId) ?? [];
      list.push(c);
      byCircle.set(c.circleId, list);
    }
    // Circles are independent; the one waiting longest goes first.
    for (const [circleId, list] of byCircle) {
      if (this.deps.account() !== account) return;
      await this.runCircle(account, circleId, list);
    }
  }

  private async runCircle(account: string, circleId: string, list: PendingChange[]): Promise<void> {
    const circle = this.deps.circleState(circleId);
    for (const c of list) {
      if (c.state === 'cancelling' || c.state === 'settling') {
        if (circle === 'gone') await this.forget(c);
        else await this.end(c, this.parked(c));
      }
    }
    let active = list.filter((c) => c.state === 'waiting' || c.state === 'running' || c.state === 'needsPerson');
    if (circle === 'gone') {
      // The circle went (deleted, or this account was taken out of it). Leaving
      // it yourself deletes its changes with no line (`forgetCircle`).
      for (const c of active) await this.end(c, { how: 'dropped', line: lines.circleGone(c) });
      return;
    }
    // Too old: dropped with its line and never sent, even while behind. One
    // that may have gone out is never told "wasn't done" without a look: of a
    // kind that sees its own landing it is looked at (`tooOldMaybeSent`); of
    // any other unsigned kind (renew, destination: their re-check can't tell),
    // it "may have gone out". The signing kinds look as they end.
    const now = this.deps.now();
    for (const c of active) {
      if (now < c.expiresAt) continue;
      const maybeSent = !SIGNING_KINDS.has(c.kind) && mayHaveGoneOut(c);
      if (maybeSent && this.deps.handler(c.kind)?.seesOwnLanding === true) {
        await this.tooOldMaybeSent(account, c);
      } else {
        await this.end(c, { how: 'dropped', line: maybeSent ? lines.tooOldMayHaveGone(c) : lines.tooOld(c) });
      }
    }
    active = active.filter((c) => now < c.expiresAt);
    if (!this.deps.holdsCurrent(circleId)) return;
    for (const c of active) {
      if (this.deps.account() !== account || c.account !== account) return;
      // A question waits for its answer; the password, until it was given.
      if (c.state === 'needsPerson' && !(c.needs === 'password' && this.deps.signingReady())) continue;
      if (c.state === 'waiting' && c.nextAttemptAt > this.deps.now()) return;
      if ((await this.runOne(account, c)) === 'stop') return;
    }
  }

  /**
   * At its age limit, an unsigned change that may have gone out: never sent,
   * and never told "wasn't done" without a look. Its re-check looks. Found
   * done: done, as any change found done. Not there, once a request of it
   * can no longer land (`mayStillLand`): dropped, with "this browser took
   * too long to catch up", or the re-check's own reason when it has one
   * (deleted, no longer in the circle…). Not known yet (a request may still
   * land, or it can't look now): kept with no line, looked at again later,
   * but never forever: a look that still can't answer at `lookedForUntil`
   * ends it with "may have gone out", never "wasn't done": a place share,
   * for one, may have landed all the same.
   */
  private async tooOldMaybeSent(account: string, c: PendingChange): Promise<void> {
    const now = this.deps.now();
    if (c.state === 'waiting' && c.nextAttemptAt > now) return;
    let recheck: Recheck | null = null;
    try {
      recheck = (await this.deps.handler(c.kind)?.recheck(c, {})) ?? null;
    } catch {
      recheck = null;
    }
    if (recheck?.status === 'alreadyDone') {
      await this.end(c, { how: 'already', line: recheck.line });
      return;
    }
    const landsBy = mayStillLand(c);
    if ((recheck?.status === 'drop' || recheck?.status === 'run') && now >= landsBy) {
      const own = recheck.status === 'drop' && recheck.line && recheck.line.key !== 'pending.notDone' ? recheck.line : undefined;
      await this.end(c, { how: 'dropped', line: own ?? lines.tooOld(c) });
      return;
    }
    if (now >= lookedForUntil(c)) {
      await this.end(c, { how: 'dropped', line: lines.tooOldMayHaveGone(c) });
      return;
    }
    await this.release(account, c, {
      state: c.state === 'needsPerson' ? 'needsPerson' : 'waiting',
      needs: c.needs,
      nextAttemptAt: Math.max(landsBy, now + backoffMs(Math.max(1, c.attempts))),
    });
  }

  /** How a parked change ends when its look can run again: as its sealed `marks.end` says. */
  private parked(c: PendingChange): EndOutcome {
    const end = c.marks.end;
    if (!end || end.how === 'cancelled') return { how: 'cancelled' };
    return { how: end.how, line: end.line };
  }

  private async runOne(account: string, c: PendingChange): Promise<'next' | 'stop'> {
    const handler = this.deps.handler(c.kind);
    if (!handler) return 'stop';
    const signing = SIGNING_KINDS.has(c.kind);
    let admissionHeld: string | undefined;
    let noneHeld = false;

    if (signing && c.signed.length > 0) {
      // A request carrying one of these may have been stored: look before
      // signing another, once any request still in flight has ended.
      const lookAt = this.lookAllowedAt(c);
      if (this.deps.now() < lookAt) {
        await this.release(account, c, { state: c.state === 'needsPerson' ? 'needsPerson' : 'waiting', needs: c.needs, nextAttemptAt: lookAt });
        return 'stop';
      }
      const answer = await this.deps.look(c.circleId, c.signed.map((s) => s.id));
      if (!answer.ok) {
        if (answer.gone && this.deps.circleState(c.circleId) === 'gone') {
          await this.forget(c);
          return 'next';
        }
        // A 404 while the circle is still listed is one more look that couldn't run.
        await this.release(account, c, { state: 'waiting', nextAttemptAt: this.deps.now() + backoffMs(Math.max(1, c.attempts)), outcome: 'look-failed' });
        return 'stop';
      }
      const held = c.signed.find((s) => answer.held.has(s.id));
      if (held && !ADMISSION_KINDS.has(c.kind)) {
        await this.end(c, { how: 'done', heldId: held.id });
        return 'next';
      }
      if (held) {
        // promote, letIn: the admission is stored; what follows it is
        // left (the role, or this browser's choice).
        admissionHeld = held.id;
      } else {
        noneHeld = true;
        if (c.signed.length >= MAX_SIGNED_IDS) {
          await this.end(c, { how: 'dropped', line: lines.notDone(c), noneHeld });
          return 'next';
        }
      }
    }

    let recheck: Recheck;
    try {
      recheck = await handler.recheck(c, { admissionHeld });
    } catch {
      await this.release(account, c, { state: 'waiting', nextAttemptAt: this.deps.now() + backoffMs(Math.max(1, c.attempts)), outcome: 'offline' });
      return 'stop';
    }
    switch (recheck.status) {
      case 'alreadyDone':
        await this.end(c, { how: 'already', line: recheck.line, noneHeld });
        return 'next';
      case 'drop': {
        // Not judged absent while a request of it may still land
        // (shareNotDone): a dialog that gave up on its tries, or a lost answer,
        // can't tell a request still being stored from one that never will be.
        // It waits, with no line, until LOOK_AFTER_SEND_MS after its last send,
        // as the look waits for statements (signing kinds look first, above);
        // found done meanwhile, it is done at once ('alreadyDone').
        const landsBy = signing ? 0 : mayStillLand(c);
        if (this.deps.now() < landsBy) {
          await this.release(account, c, { state: 'waiting', nextAttemptAt: landsBy });
          return 'stop';
        }
        await this.end(c, { how: 'dropped', line: recheck.line, noneHeld });
        return 'next';
      }
      case 'needsPerson':
        await this.release(account, c, { state: 'needsPerson', needs: recheck.needs, seen: recheck.seen });
        return 'next';
      case 'run':
        break;
    }

    // Marked running, durably, before anything goes out. Found running after a
    // restart, it may have gone out, and that is sealed in the same write (the
    // merge rule and a place share count it).
    const attemptId = newChangeId();
    const startedAt = this.deps.now();
    const foundRunning = c.state === 'running';
    let foundMarks: StoredChange['marks'] | undefined;
    if (foundRunning && !c.marks.sent) {
      try {
        foundMarks = sealField(this.deps.sealer, c, 'marks', { ...c.marks, sent: true, sentAt: startedAt });
      } catch {
        return 'stop';
      }
    }
    const marked = await this.deps.storage.update(account, c.id, (cur) =>
      cur && (cur.state === 'waiting' || cur.state === 'running' || (cur.state === 'needsPerson' && cur.needs === 'password'))
        ? {
            put: {
              ...cur,
              state: 'running',
              needs: undefined,
              attemptId,
              startedAt,
              attempts: (cur.attempts ?? 0) + 1,
              lastOutcome: cur.state === 'running' ? 'unanswered' : cur.lastOutcome,
              ...(foundMarks && cur.state === 'running' ? { marks: foundMarks } : {}),
            },
          }
        : null,
    );
    if (!marked || marked.attemptId !== attemptId) return 'next';
    let current: PendingChange = {
      ...c,
      state: 'running',
      attemptId,
      startedAt,
      attempts: marked.attempts,
      lastOutcome: marked.lastOutcome,
      marks: foundMarks ? { ...c.marks, sent: true, sentAt: startedAt } : c.marks,
    };
    this.deps.changed();

    const ctx: RunContext = { requestId: c.id, admissionHeld };
    // "May have gone out", sealed and saved before a request leaves; a write
    // that fails sends nothing (fail closed). A run whose request is then
    // refused outright takes back only the mark it set itself. Its last send
    // is stamped each time, a resend too: the window a request may still land
    // in runs from the newest (`mayStillLand`).
    const sentBefore = current.marks.sent === true;
    ctx.beforeRequest = async () => {
      const next: PendingChange = { ...current, marks: { ...current.marks, sent: true, sentAt: this.deps.now() } };
      const marks = sealField(this.deps.sealer, next, 'marks', next.marks);
      const saved = await this.deps.storage.update(account, c.id, (cur) =>
        cur && cur.state === 'running' && cur.attemptId === attemptId ? { put: { ...cur, marks } } : null,
      );
      if (!saved || saved.attemptId !== attemptId) throw new Error('the change could not be marked as sent');
      current = next;
    };
    if (signing) {
      ctx.beforeSend = async (statement) => {
        if (current.signed.length >= MAX_SIGNED_IDS) throw new Error('too many statements for one change');
        const entry: SignedId = { id: lc(statement.id), at: this.deps.now() };
        if (statement.subject !== undefined) entry.subject = statement.subject === null ? null : lc(statement.subject);
        if (statement.expiresAt !== undefined) entry.expiresAt = statement.expiresAt;
        const next: PendingChange = { ...current, signed: [...current.signed, entry], marks: { ...current.marks, sent: true, sentAt: entry.at } };
        const signed = sealField(this.deps.sealer, next, 'signed', next.signed);
        const marks = sealField(this.deps.sealer, next, 'marks', next.marks);
        const saved = await this.deps.storage.update(account, c.id, (cur) =>
          cur && cur.state === 'running' && cur.attemptId === attemptId ? { put: { ...cur, signed, marks } } : null,
        );
        if (!saved || saved.attemptId !== attemptId) throw new Error('the statement id could not be saved');
        current = next;
        noneHeld = false;
      };
    }
    try {
      await handler.run(current, ctx);
    } catch {
      ctx.result ??= { status: 'transient', sent: false };
    }
    const result: LiveResult = ctx.result ?? { status: 'transient', sent: false };

    switch (result.status) {
      case 'done':
        await this.end(current, { how: 'done', heldId: result.heldId, answered: true });
        return 'next';
      case 'already':
        await this.end(current, { how: 'already', line: result.line, noneHeld, answered: true });
        return 'next';
      case 'couldNotRun':
        // Refused outright, or what it needs isn't here: nothing was done. It
        // waits, and the next re-check decides from fresh, whole lists.
        await this.release(account, current, {
          state: 'waiting',
          nextAttemptAt: this.deps.now() + backoffMs(current.attempts),
          outcome: 'refused',
          unmarkSent: !sentBefore && current.marks.sent === true,
        });
        return 'stop';
      case 'behind':
        // Nothing went out: not an attempt. Counted, a change kept while
        // behind would come out of it with a backoff for failures it never
        // had, and after a lost answer would wait `backoffMs(7)`, 32
        // minutes, for a look allowed at 2.
        await this.release(account, current, { state: 'waiting', nextAttemptAt: 0, outcome: 'behind', takeBackAttempt: true });
        return 'stop';
      case 'transient':
        await this.release(account, current, {
          state: 'waiting',
          nextAttemptAt: this.deps.now() + backoffMs(current.attempts),
          outcome: result.sent ? 'unanswered' : 'offline',
        });
        return 'stop';
      case 'needsPerson':
        await this.release(account, current, { state: 'needsPerson', needs: result.needs, seen: result.seen });
        return 'next';
      case 'permanent':
        await this.end(current, {
          how: 'dropped',
          line: result.line ?? handler.refusalLine?.(current, result) ?? lines.notDone(current),
          // A refusal is not a positive answer about the ids of earlier runs.
          noneHeld: false,
          answered: true,
        });
        return 'next';
    }
  }

  /**
   * When a look (and so a kill) may run: LOOK_AFTER_SEND_MS after the newest
   * statement was sent, so any request of this change still in flight has
   * ended, stored or not.
   */
  private lookAllowedAt(c: PendingChange): number {
    return lookAllowedAt(c);
  }

  /**
   * Back to waiting (or asking), keeping everything else; only from this run's
   * own state. A question's `seen` is sealed into the record with it.
   */
  private async release(
    account: string,
    c: PendingChange,
    patch: {
      state: 'waiting' | 'needsPerson';
      nextAttemptAt?: number;
      needs?: NeedsPerson;
      outcome?: string;
      seen?: Record<string, unknown>;
      /** Take back the "may have gone out" this run set: its request was refused outright. */
      unmarkSent?: boolean;
      /** Take back the attempt this run counted: nothing was tried (`behind`). */
      takeBackAttempt?: boolean;
    },
  ): Promise<void> {
    let seen: StoredChange['seen'] | undefined;
    let marks: StoredChange['marks'] | undefined;
    try {
      if (patch.seen) seen = sealField(this.deps.sealer, c, 'seen', { ...c.seen, ...patch.seen });
      if (patch.unmarkSent) marks = sealField(this.deps.sealer, c, 'marks', { ...c.marks, sent: false, sentAt: undefined });
    } catch {
      return;
    }
    await this.deps.storage.update(account, c.id, (cur) => {
      if (!cur) return null;
      if (c.state === 'running' && (cur.state !== 'running' || cur.attemptId !== c.attemptId)) return null;
      if (c.state !== 'running' && cur.state !== c.state) return null;
      // Once an answer was lost, Cancel keeps saying so.
      const outcome = cur.lastOutcome === 'unanswered' ? 'unanswered' : patch.outcome ?? cur.lastOutcome;
      return {
        put: {
          ...cur,
          state: patch.state,
          needs: patch.state === 'needsPerson' ? patch.needs : undefined,
          nextAttemptAt: patch.nextAttemptAt ?? cur.nextAttemptAt,
          attempts: patch.takeBackAttempt ? Math.max(0, (cur.attempts ?? 0) - 1) : cur.attempts,
          attemptId: undefined,
          startedAt: undefined,
          lastOutcome: outcome,
          ...(seen ? { seen } : {}),
          ...(marks ? { marks } : {}),
        },
      };
    });
    this.deps.changed();
  }

  /**
   * A change ends: done, dropped, "already", or cancelled. For the signing
   * kinds its statement ids are settled first, and if that can't be decided
   * now the record is parked (`settling`, or still `cancelling`) with
   * nothing killed. Returns whether the record is gone.
   */
  private async end(c: PendingChange, outcome: EndOutcome): Promise<boolean> {
    const account = c.account;
    if (!SIGNING_KINDS.has(c.kind) || c.signed.length === 0) {
      await this.remove(c, outcome.how === 'cancelled' ? undefined : outcome.line);
      return true;
    }

    // The server's own answer to the request that carried it: that id is held.
    if (outcome.how === 'done' && outcome.heldId) {
      const held = c.signed.find((s) => s.id === lc(outcome.heldId!));
      if (held) {
        // The dead ids are saved durably before the record goes, or it is parked.
        if (!this.deps.settle(c, held, c.signed.filter((s) => s !== held).map((s) => s.id))) {
          await this.park(account, c, outcome);
          return false;
        }
        await this.remove(c, outcome.line);
        return true;
      }
    }

    let answer: LookAnswer;
    if (outcome.noneHeld) {
      answer = { ok: true, held: new Set() };
    } else if (!outcome.answered && this.deps.now() < this.lookAllowedAt(c)) {
      // A request of it may still be in flight: nothing is decided yet (parked
      // once; a change already parked is left as it is).
      if (!c.marks.end) await this.park(account, c, outcome);
      return false;
    } else {
      answer = await this.deps.look(c.circleId, c.signed.map((s) => s.id));
    }
    if (!answer.ok) {
      if (answer.gone && this.deps.circleState(c.circleId) === 'gone') {
        // Not this account's circle any more, as the whole circle list says
        // too: its ids go with the circle's other local state, and nothing is
        // settled against it.
        await this.remove(c, outcome.how === 'dropped' || outcome.how === 'already' ? outcome.line : undefined);
        return true;
      }
      // Couldn't look (a 404 alone included): nothing is killed, it waits.
      await this.park(account, c, outcome);
      return false;
    }
    const held = c.signed.find((s) => answer.held.has(s.id)) ?? null;
    const dead = c.signed.filter((s) => s !== held).map((s) => s.id);
    // letIn: its own admission is stored, so the choice here comes
    // first.
    const chooseHeld = held ? this.deps.handler(c.kind)?.chooseHeld : undefined;
    if (held && chooseHeld && !(await chooseHeld(c, held.id))) {
      await this.park(account, c, outcome);
      return false;
    }
    let line: LineRef | undefined;
    if (held) {
      if (outcome.how === 'cancelled') {
        // promote: a stored admission is not a promotion; only a changed
        // role is.
        const wentOut = c.kind === 'promote' ? await this.deps.handler(c.kind)?.wentOut?.(c) ?? null : true;
        if (wentOut === null) {
          await this.park(account, c, outcome);
          return false;
        }
        line = wentOut ? lines.alreadyWentOut(c) : undefined;
      } else if (c.kind === 'promote') {
        // promote: a stored admission is not a promotion; how the run ended
        // stands.
        line = outcome.line;
      } else {
        // One of its own is held: it is done, whatever this run was told.
        line = outcome.how === 'done' ? outcome.line : undefined;
      }
    } else {
      line = outcome.how === 'cancelled' || outcome.how === 'done' ? undefined : outcome.line;
    }
    if (!this.deps.settle(c, held, dead)) {
      await this.park(account, c, outcome);
      return false;
    }
    await this.remove(c, line);
    return true;
  }

  /**
   * Parked: `settling`, or "Cancelling…". How it ends is sealed into `marks`
   * in the same step as the state, so it opens parked whatever the unsealed
   * state says, and never runs again.
   */
  private async park(account: string, c: PendingChange, outcome: EndOutcome): Promise<void> {
    const state = outcome.how === 'cancelled' ? 'cancelling' : 'settling';
    const next: PendingChange = { ...c, marks: { ...c.marks, end: { how: outcome.how, line: outcome.line } } };
    let marks;
    try {
      marks = sealField(this.deps.sealer, next, 'marks', next.marks);
    } catch {
      return;
    }
    await this.deps.storage.update(account, c.id, (cur) =>
      cur ? { put: { ...cur, state, marks, attemptId: undefined, startedAt: undefined, needs: undefined } } : null,
    );
    this.deps.changed();
  }

  /** Deleted, leaving its line as a notice when it has one. */
  private async remove(c: PendingChange, line?: LineRef): Promise<void> {
    let notice: StoredNotice | undefined;
    if (line) {
      try {
        notice = this.notice(c.account, c.circleId, line);
      } catch {
        notice = undefined;
      }
    }
    await this.deps.storage.update(c.account, c.id, (cur) => (cur ? { remove: true, notice } : null));
    this.deps.changed();
  }

  /** Gone with its circle's other local state: nothing to settle against any more. */
  private async forget(c: PendingChange): Promise<void> {
    await this.deps.storage.update(c.account, c.id, (cur) => (cur ? { remove: true } : null));
    this.deps.changed();
  }

  /** The person left the circle: its changes go with no line. Ids are not killed: nothing here is held against them. */
  async forgetCircle(account: string, circleId: string): Promise<void> {
    for (const s of await this.deps.storage.listChanges(account)) {
      if (s.circleId !== circleId) continue;
      await this.deps.storage.update(account, s.id, (cur) => (cur ? { remove: true } : null));
    }
    this.deps.changed();
  }
}

