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
 * Post-quantum, seals alone: `?seal_alone=1` for a tab that holds the account root, else ''. The
 * server then serves a copy that is an X-Wing seal with no classical wrap beside it, which
 * storeCircleKey opens; without the root such a copy could not be opened, so it is not asked for.
 */
import * as crypto from './crypto';

export function sealAloneQuery(): string {
  try {
    return crypto.hasPqRoot() ? '?seal_alone=1' : '';
  } catch {
    // A crypto module without the root's state (a test's stand-in): ask for nothing new.
    return '';
  }
}

/** Track readiness bit 8 (auth `TRACK_XWING_ALONE`): every session of the account reads a seal alone. */
export const READS_SEAL_ALONE = 8;

/** A seal's fields in a request: the seal, its signature and that signature's ML-DSA half. */
export interface SealFields {
  pq_wrap?: string;
  pq_wrap_signature?: string;
  pq_wrap_signature_mldsa?: string;
}

/** A sealed copy as a request's fields; none without a seal. The ML-DSA half goes only when made. */
export function sealWireFields(
  sealed: { pqWrapHex: string; pqWrapSignatureHex: string; pqWrapSignatureMldsaHex?: string } | null | undefined,
): SealFields {
  if (!sealed) return {};
  return {
    pq_wrap: sealed.pqWrapHex,
    pq_wrap_signature: sealed.pqWrapSignatureHex,
    ...(sealed.pqWrapSignatureMldsaHex ? { pq_wrap_signature_mldsa: sealed.pqWrapSignatureMldsaHex } : {}),
  };
}

/**
 * One copy's fields in a request: the classical wrap with the seal beside it, or the seal alone
 * when `alone` holds (the recipient reads seals alone and this page writes them) and there is a
 * whole seal. Without a seal the classical wrap always goes. The seal's ML-DSA half goes with
 * the seal either way.
 */
export function copyFields<C extends object>(
  classical: C,
  seal: SealFields,
  alone: boolean,
): Partial<C> & SealFields {
  if (alone && seal.pq_wrap && seal.pq_wrap_signature) {
    return {
      pq_wrap: seal.pq_wrap,
      pq_wrap_signature: seal.pq_wrap_signature,
      ...(seal.pq_wrap_signature_mldsa ? { pq_wrap_signature_mldsa: seal.pq_wrap_signature_mldsa } : {}),
    } as Partial<C> & SealFields;
  }
  return { ...classical, ...seal };
}

/** Who a copy's two ends are, for the writers' rule. */
export interface CopyEnds {
  /** The recipient reads seals alone, and this page writes them. */
  alone: boolean;
  /** The recipient is held to seals: its post-quantum-only statement is kept here, the store
   *  cannot say, or the list just served says so. */
  recipientHeld: boolean;
  /** This account is held to pairs: its own statement is kept here. */
  senderHeld: boolean;
}

/**
 * One copy's fields under the writers' rule, or null for no copy:
 *
 *  - from an account held to pairs a seal goes only signed by both halves: one with its Ed25519
 *    half alone is left out, as if it could not be made;
 *  - to an account held to seals the copy is the seal alone, and without a seal there is none;
 *  - otherwise as `copyFields` has it: the seal alone for a reader of seals alone, else
 *    the classical wrap with the seal beside it. An account held to pairs still writes
 *    that wrap for a member who is not held to seals: their older apps read nothing else,
 *    and readers that hold this account to its word take the key from the seal.
 *
 * Null means the copy is not written at all: its member is named pending in a rotation, a
 * delivery is not made, an invitation goes out without a copy. A classical wrap never stands in
 * for a seal to an account held to seals.
 */
export function ruledCopyFields<C extends object>(
  classical: C,
  seal: SealFields,
  ends: CopyEnds,
): (Partial<C> & SealFields) | null {
  const whole = !!seal.pq_wrap && !!seal.pq_wrap_signature && (!ends.senderHeld || !!seal.pq_wrap_signature_mldsa);
  const sealed: SealFields = whole ? seal : {};
  if (ends.recipientHeld) return whole ? copyFields(classical, sealed, true) : null;
  return copyFields(classical, sealed, ends.alone);
}

