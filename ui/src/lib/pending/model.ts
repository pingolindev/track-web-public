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

import type { QuotaError } from '../apiClient';

/**
 * "Waiting to sync" changes: what a person asked for while this browser was
 * behind one of their circles, kept until the browser catches up and then
 * carried out by the same code the button runs.
 *
 * This file is the shape of a change and the fixed rules around it. What is
 * stored is what the person asked for and its inputs, never anything sealed or
 * signed, never a version, a wrap or a key: the kinds that sign keep only the
 * ids of the statements their runs signed.
 */

/** The kinds this web client queues. */
export type PendingKind =
  | 'invite' // invite someone, by account or by address
  | 'promote' // make a member an admin
  | 'letIn' // let a member in ("Let them in")
  | 'renew' // renew an invitation
  | 'destination' // share a destination
  | 'arrived' // mark a destination as arrived
  | 'sharePlace' // share a place with the circle
  | 'editPlace' // change a place
  | 'placeAlert' // an alert on a member at a place
  | 'circlePlaceAlert' // a circle-wide place alert
  | 'batteryAlert' // a low-battery alert
  | 'alertChange' // change an alert
  | 'inactivityAlert'; // an inactivity alert

export const PENDING_KINDS: readonly PendingKind[] = [
  'invite', 'promote', 'letIn', 'renew', 'destination', 'arrived', 'sharePlace', 'editPlace',
  'placeAlert', 'circlePlaceAlert', 'batteryAlert', 'alertChange', 'inactivityAlert',
];

/**
 * The kinds that sign a statement with a fresh id on every run: each id is saved
 * before its request goes out, a change with saved ids looks up whether the
 * server stored one before it signs again, and when it ends every saved id but
 * the held one goes dead here. `renew` is not one: a renewal keeps the
 * original's id.
 */
export const SIGNING_KINDS: ReadonlySet<PendingKind> = new Set(['invite', 'promote', 'letIn']);

/**
 * Signing kinds whose statement is an admission something else follows: the
 * role for `promote`, this browser's choice for `letIn`. When the look finds
 * that admission stored, the change runs on for the rest instead of ending.
 */
export const ADMISSION_KINDS: ReadonlySet<PendingKind> = new Set(['promote', 'letIn']);

/** Kinds that need this account's real signing key (the web's stand-in key cannot sign). */
export const NEEDS_SIGNING_KEY: ReadonlySet<PendingKind> = new Set(['invite', 'promote', 'letIn', 'renew']);

export type PendingState =
  /** Waiting for this browser to catch up, or for its next try. */
  | 'waiting'
  /** Going out now ("Sending…"): cannot be cancelled. */
  | 'running'
  /** Asked the person again (a question, or the password); waits for the answer. */
  | 'needsPerson'
  /** Cancelled after a lost answer: the runner looks before it is gone. */
  | 'cancelling'
  /** Ended, but its statement ids are not settled yet: the look could not run. */
  | 'settling'
  /**
   * Signing kinds only: its record couldn't be read (told once,
   * `lines.unreadable`), and is kept, inert, while spares it may hold could
   * still count: it never runs. If a restore opens it, it is settled
   * (looked up, and the ids the server doesn't hold go dead).
   */
  | 'unreadable';

export type NeedsPerson = 'password' | 'question';

/** One statement a run of a signing change signed: its id, never the statement. */
export interface SignedId {
  /** The statement id as the web keeps them: a lower-case hyphenated UUID. */
  id: string;
  /** `invite`: the account the invitation named (null for an invitation to an address). */
  subject?: string | null;
  /** `invite`: when the invitation it carries runs out (ms), for its invitee record. */
  expiresAt?: number;
  /** When it was signed (ms). */
  at: number;
}

/**
 * At most this many ids per change: one look answers for all of them (the
 * route takes 20), and a server that keeps losing answers collects no more
 * than this many signed statements for one change.
 */
export const MAX_SIGNED_IDS = 20;

/**
 * No look (and so no id killed) sooner than this after the change's last
 * statement was sent: the client gives a request 30 s (apiClient `timeout =
 * 30000`), and track-backend's handler at most 30 s more
 * (`HTTP_REQUEST_TIMEOUT_SECS`, default 30), so a request still in flight when
 * its answer was lost has ended, stored or not.
 */
export const LOOK_AFTER_SEND_MS = 2 * 60 * 1000;

/**
 * How long an unreadable `invite` record is kept: a spare invitation signed
 * just before the change's `expiresAt` lives 7 days, plus a day of clock skew.
 * The spares of `promote` and `letIn` are admissions, which never expire:
 * their records are kept until a restore opens them.
 */
export const UNREADABLE_INVITE_KEPT_MS = 8 * 24 * 60 * 60 * 1000;

/** A line of copy: an i18n key and its parameters. */
export interface LineRef {
  key: string;
  params?: Record<string, string | number>;
  /** Parameters that are lines of copy themselves ({what}, {things}): translated first, then put in. */
  refs?: Record<string, { key: string; params?: Record<string, string | number> }>;
}

/**
 * What the runner decides on, sealed with the record like `inputs`: no edit
 * of the browser profile can change it. Never replaced by a merge, a
 * question or its answer.
 */
export interface ChangeMarks {
  /**
   * A request of this change may have reached the server: written durably
   * before one leaves (the merge rule, and `sharePlace` after a lost
   * answer). A run whose request is refused outright (`couldNotRun`) takes
   * back only what it set.
   */
  sent?: boolean;
  /**
   * When a request of it last may have left (ms): stamped with `sent`, by the
   * dialog's last try (a keep marked sent) or this runner's own send. Nothing
   * judges it absent sooner than LOOK_AFTER_SEND_MS after (`mayStillLand`).
   */
  sentAt?: number;
  /** Ended while the look couldn't run (`settling`, or cancelled: "Cancelling…"): it never runs again. */
  end?: { how: 'done' | 'dropped' | 'already' | 'cancelled'; line?: LineRef };
}

/** A request of it may have reached the server: a saved statement id, or the sealed mark. */
export function mayHaveGoneOut(c: Pick<PendingChange, 'signed' | 'marks'>): boolean {
  return c.signed.length > 0 || c.marks.sent === true;
}

/**
 * Until when a request of this maybe-sent change may still land (ms; 0: it
 * can't). A dialog that gave up on its tries, or a runner whose answer was
 * lost, can't tell a request still being stored from one that never will be, so
 * "it isn't there" means nothing before then: LOOK_AFTER_SEND_MS after its last
 * send, as the look waits for its statements. A record marked before `sentAt`
 * was kept counts from when it last started, or was made.
 */
export function mayStillLand(c: Pick<PendingChange, 'marks' | 'startedAt' | 'createdAt'>): number {
  if (c.marks.sent !== true) return 0;
  return (c.marks.sentAt ?? c.startedAt ?? c.createdAt) + LOOK_AFTER_SEND_MS;
}

/** A change as the runner and the screens see it, opened. */
export interface PendingChange<I = Record<string, unknown>, S = Record<string, unknown>> {
  /** Random UUID made here; also the server's `client_request_id`. */
  id: string;
  /** The signed-in account, lower case; checked again before every run. */
  account: string;
  circleId: string;
  kind: PendingKind;
  createdAt: number;
  expiresAt: number;
  state: PendingState;
  attemptId?: string;
  startedAt?: number;
  needs?: NeedsPerson;
  attempts: number;
  nextAttemptAt: number;
  /** Diagnostics only, a short code, never server text. Nothing decides on it but Cancel's line. */
  lastOutcome?: string;
  /** What the person chose, plain values only. */
  inputs: I;
  /** Facts captured when queued that the re-check compares against. */
  seen: S;
  /** Signing kinds only. */
  signed: SignedId[];
  /** Sealed: whether it may have gone out, and how a parked change ends. */
  marks: ChangeMarks;
}

/** A dropped change's one line, shown until seen (at most 7 days). */
export interface PendingNotice {
  id: string;
  account: string;
  circleId: string;
  createdAt: number;
  line: LineRef;
}

/** The age limits. `renew` runs until its invitation's own expiry, given when queued. */
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const AGE_LIMIT_MS: Record<PendingKind, number> = {
  invite: 7 * DAY,
  promote: 7 * DAY,
  letIn: 7 * DAY,
  renew: 7 * DAY,
  destination: DAY,
  arrived: 2 * HOUR,
  sharePlace: 7 * DAY,
  editPlace: 7 * DAY,
  placeAlert: 7 * DAY,
  circlePlaceAlert: 7 * DAY,
  batteryAlert: 7 * DAY,
  alertChange: 7 * DAY,
  inactivityAlert: 7 * DAY,
};

/**
 * Past its age limit, a change that may have gone out is kept for a look that
 * answers (`tooOldMaybeSent`), never forever: until as long again as its
 * kind's own limit. A look that still can't answer then (no network, the
 * server failing) ends it with "may have gone out"
 * (`lines.tooOldMayHaveGone`), never "wasn't done".
 */
export function lookedForUntil(c: Pick<PendingChange, 'kind' | 'expiresAt'>): number {
  return c.expiresAt + AGE_LIMIT_MS[c.kind];
}

/** Waiting changes per circle, and per account. */
export const MAX_PER_CIRCLE = 20;
export const MAX_PER_ACCOUNT = 100;
/** Two identical taps this close together are one tap. */
export const SAME_TAP_MS = 2000;
/** A notice is shown until seen, and kept at most this long. */
export const NOTICE_KEPT_MS = 7 * DAY;

/**
 * After a failure the change waits 30 s, then 1, 2, 4… minutes, at most an
 * hour, bounded by its age limit and never by a count of attempts.
 */
export function backoffMs(attempts: number): number {
  if (attempts <= 1) return 30_000;
  return Math.min(HOUR, 60_000 * 2 ** Math.min(attempts - 2, 10));
}

/**
 * One change per target: queuing again for the same target updates it (the
 * newest inputs win, or fields merge) instead of adding a second. Null:
 * never merged, every one is its own event.
 */
export function mergeKey(kind: PendingKind, circleId: string, inputs: Record<string, unknown>): string | null {
  const s = (v: unknown) => String(v ?? '').toLowerCase();
  switch (kind) {
    case 'invite':
      return `invite:${circleId}:${s(inputs.email)}`;
    case 'promote':
    case 'letIn':
      return `${kind}:${circleId}:${s(inputs.userId)}`;
    case 'renew':
      return `renew:${circleId}:${s(inputs.inviteId)}`;
    case 'sharePlace':
      return `sharePlace:${circleId}:${s(inputs.placeId)}`;
    case 'editPlace':
      return `editPlace:${s(inputs.placeId)}`;
    case 'alertChange':
      return `alertChange:${s(inputs.ruleId)}`;
    default:
      return null;
  }
}

/** Kinds whose merge keeps the older fields and lays the newer ones over them (`editPlace`, `alertChange`). */
export const FIELDS_MERGE: ReadonlySet<PendingKind> = new Set(['editPlace', 'alertChange']);

/** A stable rendering of inputs, to tell two identical taps apart from two events. */
export function sameInputs(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/** What a live function answered, as the runner classifies it. */
export type LiveResult =
  /** Done. For a signing kind, the id of the statement the server now holds. */
  | { status: 'done'; heldId?: string }
  /** The live gate refused only because this browser is behind the circle. */
  | { status: 'behind' }
  /** Somebody else already did it: done, with its own line when there is one (`code`: the server's, for the kind to word it). */
  | { status: 'already'; line?: LineRef; code?: string }
  /** No answer, a timeout, a 5xx or a 429: try again later. `sent`: it may have reached the server. */
  | { status: 'transient'; sent: boolean }
  /** Refused for good: dropped with its line (never the server's own text). */
  | { status: 'permanent'; line?: LineRef; code?: string; httpStatus?: number; quota?: QuotaError }
  /**
   * A person must decide again: the password, or a question about changed
   * keys. `seen` is what the question shows (kept, sealed, with the change),
   * so the answer binds exactly that.
   */
  | { status: 'needsPerson'; needs: NeedsPerson; seen?: Record<string, unknown> }
  /**
   * Couldn't run: the server refused it outright (a 403 or 404 at send), or
   * what the run needs isn't here now. Nothing was done. It waits, and the
   * next re-check decides from fresh, whole lists.
   */
  | { status: 'couldNotRun'; httpStatus?: number };

/**
 * What the runner hands the live function it calls: the change's id as the
 * request id, and for the signing kinds the hook that saves each statement id
 * before its request goes out. The live function reports how it ended in
 * `result`, and never queues anything itself.
 */
export interface RunContext {
  requestId: string;
  /**
   * Called right before the request leaves: resolves once the change is
   * durably marked as possibly gone out; throws when it can't be, and then
   * nothing may be sent (fail closed).
   */
  beforeRequest?: () => Promise<void>;
  /** Signing kinds: the same, saving the statement's id with it. Resolves once stored; throws when it cannot be. */
  beforeSend?: (statement: { id: string; subject?: string | null; expiresAt?: number }) => Promise<void>;
  /**
   * `promote`, `letIn`: the look found this change's admission already
   * stored (its id): `promote` only changes the role, `letIn` only records
   * this browser's choice.
   */
  admissionHeld?: string;
  result?: LiveResult;
}

/** What the re-check before a run decided. */
export type Recheck =
  | { status: 'run' }
  | { status: 'alreadyDone'; line?: LineRef }
  | { status: 'drop'; line?: LineRef }
  | { status: 'needsPerson'; needs: NeedsPerson; seen?: Record<string, unknown> };

/** A random UUID (v4), as the change's id and request id. */
export function newChangeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
