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
 * The invitations this browser's person answered the late-joiner question
 * about ("Let them in" or "Not now"), per account and circle, and the
 * invitations of questions that closed (the member became eligible, or they
 * left the list). Each is asked about once. An answer covers the invitation
 * and every spare of it (lib/lateJoiner `sameInvitation`). Kept in
 * localStorage, so a reload asks nothing again (track-android
 * LateJoinerAnswers, iOS keeps them likewise).
 *
 * Ids and times only: the statement id, its signer, the person it invites (an
 * account id, or the address of an address invitation) and when it was signed.
 * Answers that can't be read are none at all, and then nothing is asked: a
 * question already answered must never come back because storage failed.
 */
import { idKey } from './canonicalId';
import type { LateJoinerInvitation } from './lateJoiner';

/** `<prefix>.<account id>` in localStorage (lib/localState PER_ACCOUNT_PREFIXES). */
export const LATE_JOINER_ANSWERS_PREFIX = 'pingolin.late_joiner_answers';

interface Kept {
  id: string;
  signer: string;
  person: string;
  issuedAt: number;
}

const key = (account: string): string => `${LATE_JOINER_ANSWERS_PREFIX}.${idKey(account)}`;

const isKept = (v: unknown): v is Kept => {
  const k = v as Kept;
  return !!k && typeof k === 'object'
    && typeof k.id === 'string' && k.id.length > 0
    && typeof k.signer === 'string' && k.signer.length > 0
    && typeof k.person === 'string' && k.person.length > 0
    && typeof k.issuedAt === 'number' && Number.isFinite(k.issuedAt);
};

/** Every circle's answers as stored; null when they can't be read (no storage, a parse error, another shape). */
function readAll(storage: Storage | null, account: string): Record<string, Kept[]> | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(key(account));
  } catch {
    return null;
  }
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; circles?: unknown };
    if (parsed?.v !== 1 || !parsed.circles || typeof parsed.circles !== 'object' || Array.isArray(parsed.circles)) return null;
    const out: Record<string, Kept[]> = {};
    for (const [circle, list] of Object.entries(parsed.circles as Record<string, unknown>)) {
      if (!Array.isArray(list) || !list.every(isKept)) return null;
      out[circle] = list;
    }
    return out;
  } catch {
    return null;
  }
}

/** The invitations answered for `circleId` on this account; null when they can't be read (nothing is asked then). */
export function lateJoinerAnswered(storage: Storage | null, account: string, circleId: string): LateJoinerInvitation[] | null {
  const all = readAll(storage, account);
  if (!all) return null;
  return (all[idKey(circleId)] ?? []).map((k) => ({ statementId: k.id, signerUserId: k.signer, person: k.person, issuedAt: k.issuedAt }));
}

/**
 * Keep `invitation` as answered for `circleId`: written before this returns,
 * and read back. False when it didn't land, or the answers can't be read now
 * (nothing is written over them).
 */
export function keepLateJoinerAnswer(storage: Storage | null, account: string, circleId: string, invitation: LateJoinerInvitation): boolean {
  const all = readAll(storage, account);
  if (!all || !storage) return false;
  const circle = idKey(circleId);
  const entry: Kept = {
    id: invitation.statementId.trim().toLowerCase(),
    signer: idKey(invitation.signerUserId),
    person: invitation.person.trim().toLowerCase(),
    issuedAt: invitation.issuedAt,
  };
  const list = all[circle] ?? [];
  if (!list.some((k) => k.id === entry.id)) all[circle] = [...list, entry];
  try {
    storage.setItem(key(account), JSON.stringify({ v: 1, circles: all }));
  } catch {
    return false;
  }
  return (lateJoinerAnswered(storage, account, circleId) ?? []).some((k) => k.statementId === entry.id);
}
