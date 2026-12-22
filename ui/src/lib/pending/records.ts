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
 * A waiting change as it is kept on this browser.
 *
 * `inputs`, `seen`, `signed` and `marks` are sealed with the account's
 * personal key, each under its own field label. The seal's associated data
 * binds the record's id, account, circle, kind, createdAt and expiresAt:
 * none of them can be edited in the browser profile, and `expiresAt` can't
 * be extended, without the record failing to open. A dropped change's
 * notice is sealed the same way, bound to its account, circle and
 * createdAt.
 *
 * `state`, `attempts`, `nextAttemptAt` and `lastOutcome` stay outside the
 * seal so the page can count and order changes before any key is open. None
 * of them can skip a check or bring a change back: every run re-checks, the
 * look for a lost answer depends only on the sealed `signed`, and a change
 * the sealed `marks` say has ended (parked) opens as parked whatever `state`
 * says.
 */

import {
  openWithPersonalKeyInUse,
  openWithPersonalKeys,
  sealWithPersonalKey,
  PENDING_CHANGE_SEAL,
  PENDING_NOTICE_SEAL,
  type EncryptedData,
  type PersonalSealBinding,
} from '../crypto';
import {
  PENDING_KINDS,
  type LineRef,
  type PendingChange,
  type PendingKind,
  type PendingNotice,
  type PendingState,
  type SignedId,
  type ChangeMarks,
} from './model';
import { storageKey, type StoredChange, type StoredNotice } from './storage';

/** The seal, injected so the runner's tests can count what is sealed. */
export interface Sealer {
  seal(domain: string, bind: PersonalSealBinding, plaintext: string): EncryptedData;
  open(domain: string, bind: PersonalSealBinding, sealed: EncryptedData): string | null;
  /** Opens only under the personal key in use (not a retired one); absent: every key counts as in use. */
  openInUse?(domain: string, bind: PersonalSealBinding, sealed: EncryptedData): string | null;
}

export const personalSealer: Sealer = {
  seal: (domain, bind, plaintext) => sealWithPersonalKey(domain, bind, plaintext),
  open: (domain, bind, sealed) => openWithPersonalKeys(domain, bind, sealed),
  openInUse: (domain, bind, sealed) => openWithPersonalKeyInUse(domain, bind, sealed),
};

type SealedField = 'inputs' | 'seen' | 'signed' | 'marks';

type Bound = Pick<PendingChange, 'id' | 'account' | 'circleId' | 'kind' | 'createdAt' | 'expiresAt'>;

function changeBinding(c: Bound, field: SealedField): PersonalSealBinding {
  return {
    account: c.account,
    id: c.id,
    extra: JSON.stringify(['change', c.circleId, c.kind, c.createdAt, c.expiresAt, field]),
  };
}

function noticeBinding(n: Pick<PendingNotice, 'id' | 'account' | 'circleId' | 'createdAt'>): PersonalSealBinding {
  return { account: n.account, id: n.id, extra: JSON.stringify(['notice', n.circleId, n.createdAt]) };
}

/** Seal one field. Throws when no personal key is in use here. */
export function sealField(sealer: Sealer, c: Bound, field: SealedField, value: unknown): EncryptedData {
  return sealer.seal(PENDING_CHANGE_SEAL, changeBinding(c, field), JSON.stringify(value ?? null));
}

/** The whole record, sealed. Throws when no personal key is in use here: then a change can't be kept. */
export function sealChange(sealer: Sealer, c: PendingChange): StoredChange {
  return {
    key: storageKey(c.account, c.id),
    id: c.id,
    account: c.account,
    circleId: c.circleId,
    kind: c.kind,
    createdAt: c.createdAt,
    expiresAt: c.expiresAt,
    state: c.state,
    attemptId: c.attemptId,
    startedAt: c.startedAt,
    needs: c.needs,
    attempts: c.attempts,
    nextAttemptAt: c.nextAttemptAt,
    lastOutcome: c.lastOutcome,
    inputs: sealField(sealer, c, 'inputs', c.inputs),
    seen: sealField(sealer, c, 'seen', c.seen),
    signed: sealField(sealer, c, 'signed', c.signed),
    marks: sealField(sealer, c, 'marks', c.marks),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const STATES: readonly PendingState[] = ['waiting', 'running', 'needsPerson', 'cancelling', 'settling', 'unreadable'];

/** A statement id as the web keeps them: a lower-case hyphenated UUID. */
const STATEMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isSignedList(v: unknown): v is SignedId[] {
  return Array.isArray(v) && v.every((s) => isObject(s) && typeof s.id === 'string' && STATEMENT_ID.test(s.id) && typeof s.at === 'number');
}

function openField(sealer: Sealer, s: StoredChange, field: SealedField, inUseOnly = false): unknown | undefined {
  const sealed = s[field];
  if (!isObject(sealed) || typeof sealed.nonce !== 'string' || typeof sealed.ciphertext !== 'string') return undefined;
  if (inUseOnly && !sealer.openInUse) return undefined;
  const bind = changeBinding(s, field);
  const plain = inUseOnly ? sealer.openInUse!(PENDING_CHANGE_SEAL, bind, sealed) : sealer.open(PENDING_CHANGE_SEAL, bind, sealed);
  if (plain === null) return undefined;
  try {
    return JSON.parse(plain);
  } catch {
    return undefined;
  }
}

function isMarks(v: unknown): v is ChangeMarks {
  if (!isObject(v)) return false;
  if (v.sent !== undefined && typeof v.sent !== 'boolean') return false;
  if (v.end !== undefined) {
    const e = v.end;
    if (!isObject(e) || !['done', 'dropped', 'already', 'cancelled'].includes(String(e.how))) return false;
  }
  return true;
}

/**
 * Whether every field opens under the personal key in use. A change sealed
 * under a key since retired (an adoption moved this account to another one)
 * opens now, from the key chain, but not after the page reloads: it is sealed
 * again under the key in use while the old one is still here.
 */
export function sealedUnderKeyInUse(sealer: Sealer, s: StoredChange): boolean {
  if (!sealer.openInUse) return true;
  return (['inputs', 'seen', 'signed', 'marks'] as const).every((f) => openField(sealer, s, f, true) !== undefined);
}

/**
 * Open a stored change, or null when it doesn't open: edited, sealed under a
 * personal key this browser no longer holds, or not a record at all. The
 * caller deletes such a record without running it.
 */
export function openChange(sealer: Sealer, s: StoredChange): PendingChange | null {
  if (!isObject(s) || typeof s.id !== 'string' || typeof s.account !== 'string' || typeof s.circleId !== 'string') return null;
  if (!PENDING_KINDS.includes(s.kind as PendingKind)) return null;
  if (!Number.isSafeInteger(s.createdAt) || !Number.isSafeInteger(s.expiresAt)) return null;
  if (s.key !== storageKey(s.account, s.id)) return null;
  const inputs = openField(sealer, s, 'inputs');
  const seen = openField(sealer, s, 'seen');
  const signed = openField(sealer, s, 'signed');
  const marks = openField(sealer, s, 'marks');
  if (!isObject(inputs) || !isObject(seen) || !isSignedList(signed) || !isMarks(marks)) return null;
  // A change that ended while its look couldn't run stays parked, whatever
  // the unsealed state says: it never runs again.
  const state: PendingState = marks.end
    ? (marks.end.how === 'cancelled' ? 'cancelling' : 'settling')
    : STATES.includes(s.state) && s.state !== 'cancelling' && s.state !== 'settling' ? s.state : 'waiting';
  return {
    id: s.id,
    account: s.account,
    circleId: s.circleId,
    kind: s.kind,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    state,
    attemptId: s.attemptId,
    startedAt: s.startedAt,
    needs: s.needs === 'password' || s.needs === 'question' ? s.needs : undefined,
    attempts: Number.isFinite(s.attempts) ? s.attempts : 0,
    nextAttemptAt: Number.isFinite(s.nextAttemptAt) ? s.nextAttemptAt : 0,
    lastOutcome: s.lastOutcome,
    inputs,
    seen,
    signed,
    marks,
  };
}

export function sealNotice(sealer: Sealer, n: PendingNotice): StoredNotice {
  return {
    key: storageKey(n.account, n.id),
    id: n.id,
    account: n.account,
    circleId: n.circleId,
    createdAt: n.createdAt,
    line: sealer.seal(PENDING_NOTICE_SEAL, noticeBinding(n), JSON.stringify(n.line)),
  };
}

export function openNotice(sealer: Sealer, s: StoredNotice): PendingNotice | null {
  if (!isObject(s) || typeof s.id !== 'string' || typeof s.account !== 'string' || typeof s.circleId !== 'string') return null;
  if (!Number.isSafeInteger(s.createdAt) || s.key !== storageKey(s.account, s.id)) return null;
  if (!isObject(s.line)) return null;
  const plain = sealer.open(PENDING_NOTICE_SEAL, noticeBinding(s), s.line as unknown as EncryptedData);
  if (plain === null) return null;
  try {
    const line = JSON.parse(plain) as LineRef;
    if (!isObject(line) || typeof line.key !== 'string') return null;
    return { id: s.id, account: s.account, circleId: s.circleId, createdAt: s.createdAt, line };
  } catch {
    return null;
  }
}
