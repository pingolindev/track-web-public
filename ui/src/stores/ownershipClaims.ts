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
 * Live ownership claims, per circle.
 *
 * An owner can refuse a claim from the browser, as on both phones.
 *
 * The rule for this store:
 *   a refused or withdrawn claim vanishes, as the GET only ever returns a claim
 *   whose status is `pending`. So "there is no claim" is rendered from the
 *   success of your own refuse/withdraw, never from a poll: a fetch that failed
 *   returns nothing too, and treating that as "gone" would tell an owner the
 *   countdown had stopped when it had not. `clear()` is called on a 200, and
 *   only on a 200.
 *
 *   The inverse holds for a failed action: re-read the claim afterwards, because
 *   the usual reason a refusal fails is that the world moved on (already
 *   refused, already withdrawn, already settled) and the screen has to catch up.
 */
import { createSignal } from 'solid-js';
import { apiGet, apiPost, apiDelete, isApiSuccess } from '../lib/apiClient';
import { claimErrorMessage, type OwnershipClaim } from '../lib/ownershipClaim';
import { translateNow } from '../lib/i18n/translateNow';

/** circleId -> the live claim, or null for "asked, and there is none". */
const [claims, setClaims] = createSignal<Record<string, OwnershipClaim | null>>({});
const [busy, setBusy] = createSignal<Record<string, boolean>>({});

/** What a failed action came back with; `error()` words it. */
interface ClaimFailure {
  status: number;
  errorCode?: string | null;
  fallback?: string | null;
}
const [failure, setError] = createSignal<ClaimFailure | null>(null);

/**
 * The last failure, in the reader's language. Worded when read rather than when
 * it happened, so switching language rewords an error already on screen.
 */
const error = (): string | null => {
  const f = failure();
  return f ? claimErrorMessage(f.status, f.errorCode, f.fallback, translateNow) : null;
};

function put(circleId: string, claim: OwnershipClaim | null) {
  setClaims((c) => ({ ...c, [circleId]: claim }));
}

function setBusyFor(circleId: string, value: boolean) {
  setBusy((b) => ({ ...b, [circleId]: value }));
}

/**
 * The claim on a circle, or null when there is none.
 *
 * `undefined` means "not asked yet" and is deliberately distinct from `null`:
 * the difference is between a panel that has nothing to say and one that knows
 * there is nothing to say.
 */
function claimFor(circleId: string): OwnershipClaim | null | undefined {
  return claims()[circleId];
}

/**
 * Read the live claim.
 *
 * `data: null` is the server's way of saying "no live claim": the response is
 * `Option<..>` inside the envelope, so success with a null payload is the normal
 * empty answer and not a parse failure.
 *
 * A failed fetch leaves whatever was there alone. Overwriting it with null on a
 * network error would erase a live claim from the screen, which is the one
 * direction this must never be wrong in.
 */
async function refresh(circleId: string): Promise<void> {
  const res = await apiGet<OwnershipClaim | null>(`/api/v1/circles/${circleId}/claim-ownership`);
  if (!isApiSuccess(res)) return;
  put(circleId, res.data ?? null);
}

/** Ask to take over a circle. Admin-only, and the server is what decides that. */
async function open(circleId: string): Promise<boolean> {
  setBusyFor(circleId, true);
  setError(null);
  try {
    const res = await apiPost<OwnershipClaim>(`/api/v1/circles/${circleId}/claim-ownership`, {});
    if (isApiSuccess(res)) {
      put(circleId, res.data ?? null);
      return true;
    }
    setError({ status: res.status ?? 0, errorCode: res.errorCode, fallback: res.error });
    // 409 means somebody else's claim is live and we do not have it on screen.
    await refresh(circleId);
    return false;
  } finally {
    setBusyFor(circleId, false);
  }
}

/**
 * The owner's veto. One action, permanent, and the countdown stops.
 *
 * Never swallowed: a refusal that did not land leaves the clock running against
 * somebody who believes they stopped it.
 */
async function refuse(circleId: string): Promise<boolean> {
  setBusyFor(circleId, true);
  setError(null);
  try {
    const res = await apiPost(`/api/v1/circles/${circleId}/claim-ownership/refuse`, {});
    if (isApiSuccess(res)) {
      put(circleId, null); // from the 200, not from a poll
      return true;
    }
    setError({ status: res.status ?? 0, errorCode: res.errorCode, fallback: res.error });
    await refresh(circleId);
    return false;
  } finally {
    setBusyFor(circleId, false);
  }
}

/** The claimant taking it back. Same posture as refuse. */
async function withdraw(circleId: string): Promise<boolean> {
  setBusyFor(circleId, true);
  setError(null);
  try {
    const res = await apiDelete(`/api/v1/circles/${circleId}/claim-ownership`);
    if (isApiSuccess(res)) {
      put(circleId, null);
      return true;
    }
    setError({ status: res.status ?? 0, errorCode: res.errorCode, fallback: res.error });
    await refresh(circleId);
    return false;
  } finally {
    setBusyFor(circleId, false);
  }
}

function isBusy(circleId: string): boolean {
  return busy()[circleId] === true;
}

function clearError() {
  setError(null);
}

/** Test seam: drop everything this store remembers. */
function reset() {
  setClaims({});
  setBusy({});
  setError(null);
}

export const ownershipClaimsStore = {
  claimFor,
  refresh,
  open,
  refuse,
  withdraw,
  isBusy,
  error,
  clearError,
  reset,
};
