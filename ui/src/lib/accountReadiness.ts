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
 * This account's Track readiness as /auth/me last gave it: what every active session of the
 * account reads. Bit 8 means each of them opens a seal alone, so this account's own copies may
 * go as the seal alone.
 */
import { READS_SEAL_ALONE } from './sealAlone';

let trackReads = 0;

/** Set from /auth/me's `pq_reads.track` (stores/auth); 0 when it has none. */
export function noteAccountTrackReads(reads: unknown): void {
  trackReads = typeof reads === 'number' && Number.isInteger(reads) && reads >= 0 ? reads : 0;
}

/**
 * Whether every session of this account reads a seal alone: as /auth/me says, or by the
 * account's own post-quantum-only statement kept in this browser (`accountHeldToPairs`), which
 * no later answer takes back.
 */
export function accountReadsSealAlone(): boolean {
  return accountHeldToPairs() || (trackReads & READS_SEAL_ALONE) !== 0;
}

let heldToPairs: () => boolean = () => false;

/** stores/auth hands over how to ask what this browser has kept for the signed-in account. */
export function setAccountHeldToPairs(reader: () => boolean): void {
  heldToPairs = reader;
}

/**
 * Whether this account is held to pairs by its own post-quantum-only statement, kept in this
 * browser. Then every copy it writes is a seal signed by both halves or nothing, its own copies
 * are seals alone, and this browser's writer switches turn nothing off (lib/pqWriters). Read
 * each time it is asked, so a statement kept a moment ago counts. A reader that fails counts as
 * held: "cannot say" never writes a classical copy.
 */
export function accountHeldToPairs(): boolean {
  try {
    return heldToPairs();
  } catch {
    return true;
  }
}

/**
 * This account's own post-quantum-only statement for Track as /auth/me last served it: its two
 * signatures, base64. Only the hand-over from /auth/me to the check that verifies and keeps it
 * (lib/crypto keepOwnPqOnly): what was kept lives in lib/pqOnlyKept, and an answer without one
 * takes nothing back from there.
 */
let ownPqOnly: { signatureB64: string; mldsaSignatureB64: string } | null = null;

/** Set from /auth/me's `pq_only.track` (stores/auth); none when the answer has none that reads. */
export function noteAccountPqOnly(served: unknown): void {
  const v = served as { signature?: unknown; mldsa_signature?: unknown } | null | undefined;
  ownPqOnly = v && typeof v.signature === 'string' && v.signature.length > 0
    && typeof v.mldsa_signature === 'string' && v.mldsa_signature.length > 0
    ? { signatureB64: v.signature, mldsaSignatureB64: v.mldsa_signature }
    : null;
}

/** The statement /auth/me last served for this account, to verify and keep, or null. */
export function accountPqOnlyServed(): { signatureB64: string; mldsaSignatureB64: string } | null {
  return ownPqOnly;
}

/** This account's Track readiness as /auth/me last gave it (the bits themselves). */
export function accountTrackReads(): number {
  return trackReads;
}

/**
 * Whether /auth/me last said this account is opted in to publishing its post-quantum-only
 * statement (`pq_only_publish`). Only `true` is yes; an answer without the field, or with
 * anything else in it, is no.
 */
let publishAsked = false;

/** Set from /auth/me's `pq_only_publish` (stores/auth). */
export function noteAccountPqOnlyPublish(served: unknown): void {
  publishAsked = served === true;
}

export function accountPqOnlyPublishAsked(): boolean {
  return publishAsked;
}
