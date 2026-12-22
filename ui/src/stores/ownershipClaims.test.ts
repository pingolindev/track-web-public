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

import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The store tells "there is no claim" apart from "I could not find out".
 *
 * A refused or withdrawn claim vanishes: the GET only ever returns a claim
 * whose status is pending. So a failed fetch and a genuinely-empty circle look
 * identical on the wire, and reading either as "gone" would tell an owner the
 * fourteen-day countdown had stopped when it had not.
 */

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiDelete = vi.fn();

vi.mock('../lib/apiClient', () => ({
  apiGet: (...a: any[]) => apiGet(...a),
  apiPost: (...a: any[]) => apiPost(...a),
  apiDelete: (...a: any[]) => apiDelete(...a),
  isApiSuccess: (r: any) => r?.success === true,
}));

// The store words its errors in the reader's language (lib/i18n/translateNow),
// which loads the preferences store, and that loads the theme store, which marks
// <html> light or dark as it loads: give it an <html> to mark.
vi.stubGlobal('document', { documentElement: { classList: { add: () => {}, remove: () => {} } } });

const { ownershipClaimsStore } = await import('./ownershipClaims');

const CIRCLE = 'circle-1';
const claim = { claim_id: 'c1', circle_id: CIRCLE, claimant_user_id: 'u2', status: 'pending', resolves_at: '2026-09-05T12:00:00Z' };
const ok = (data: unknown) => ({ success: true, data });
const fail = (status: number, extra: Record<string, unknown> = {}) =>
  ({ success: false, status, error: 'nope', ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  ownershipClaimsStore.reset();
});

describe('reading a claim', () => {
  it('has no opinion until it has asked', () => {
    // undefined, not null: "nothing to say" is not the same as "there is none".
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toBeUndefined();
  });

  it('reads data:null as no live claim', async () => {
    // An option inside the envelope: success with a null payload is the
    // normal empty answer, not a parse failure and not an absent key.
    apiGet.mockResolvedValue(ok(null));
    await ownershipClaimsStore.refresh(CIRCLE);
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toBeNull();
  });

  it('keeps the claim it already had when the fetch FAILS', async () => {
    apiGet.mockResolvedValue(ok(claim));
    await ownershipClaimsStore.refresh(CIRCLE);

    apiGet.mockResolvedValue(fail(500));
    await ownershipClaimsStore.refresh(CIRCLE);

    // Erasing a live claim on a network error is the one direction this must
    // never be wrong in: the owner would see no countdown to stop.
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toEqual(claim);
  });
});

describe('the owner refusing', () => {
  it('clears the claim from the 200, not from a poll', async () => {
    apiGet.mockResolvedValue(ok(claim));
    await ownershipClaimsStore.refresh(CIRCLE);

    apiPost.mockResolvedValue(ok(null));
    const done = await ownershipClaimsStore.refuse(CIRCLE);

    expect(done).toBe(true);
    expect(apiPost).toHaveBeenCalledWith(`/api/v1/circles/${CIRCLE}/claim-ownership/refuse`, {});
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toBeNull();
  });

  it('keeps the claim on screen when the refusal did NOT land', async () => {
    apiGet.mockResolvedValue(ok(claim));
    await ownershipClaimsStore.refresh(CIRCLE);

    // The refetch that follows a failure fails too. If the claim survives here
    // it can only be because it was never cleared. With the refetch succeeding,
    // a store that optimistically cleared first would look identical to one
    // that did not, and this test would prove nothing.
    apiPost.mockResolvedValue(fail(500));
    apiGet.mockResolvedValue(fail(500));
    const done = await ownershipClaimsStore.refuse(CIRCLE);

    expect(done).toBe(false);
    // A refusal that did not land leaves the clock running against somebody who
    // believes they stopped it. The claim must still be there, and it must say so.
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toEqual(claim);
    expect(ownershipClaimsStore.error()).toBeTruthy();
  });

  it('re-reads after a failure, because the usual cause is the world moving on', async () => {
    apiGet.mockResolvedValue(ok(claim));
    await ownershipClaimsStore.refresh(CIRCLE);
    apiGet.mockClear();

    // Already refused elsewhere: the 404 is not really a failure, and the
    // refetch is what corrects the screen.
    apiPost.mockResolvedValue(fail(404));
    apiGet.mockResolvedValue(ok(null));
    await ownershipClaimsStore.refuse(CIRCLE);

    expect(apiGet).toHaveBeenCalled();
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toBeNull();
    expect(ownershipClaimsStore.error()).toMatch(/no longer a request/i);
  });
});

describe('opening and withdrawing', () => {
  it('stores the claim the POST returns', async () => {
    apiPost.mockResolvedValue(ok(claim));
    const done = await ownershipClaimsStore.open(CIRCLE);
    expect(done).toBe(true);
    expect(apiPost).toHaveBeenCalledWith(`/api/v1/circles/${CIRCLE}/claim-ownership`, {});
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toEqual(claim);
  });

  it('picks up the OTHER admin’s claim after a 409', async () => {
    // A duplicate means somebody else's claim is live and we do not have it on
    // screen. Showing only an error would leave the user staring at a button
    // for a thing that has already happened.
    apiPost.mockResolvedValue(fail(409, { errorCode: 'circle_ownership_claim_exists' }));
    apiGet.mockResolvedValue(ok(claim));

    const done = await ownershipClaimsStore.open(CIRCLE);

    expect(done).toBe(false);
    expect(ownershipClaimsStore.error()).toMatch(/already asked/i);
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toEqual(claim);
  });

  it('withdraws with a DELETE and clears from the 200', async () => {
    apiGet.mockResolvedValue(ok(claim));
    await ownershipClaimsStore.refresh(CIRCLE);

    apiDelete.mockResolvedValue(ok(null));
    const done = await ownershipClaimsStore.withdraw(CIRCLE);

    expect(done).toBe(true);
    expect(apiDelete).toHaveBeenCalledWith(`/api/v1/circles/${CIRCLE}/claim-ownership`);
    expect(ownershipClaimsStore.claimFor(CIRCLE)).toBeNull();
  });

  it('explains an admin-only refusal rather than showing a bare 403', async () => {
    apiPost.mockResolvedValue(fail(403));
    apiGet.mockResolvedValue(ok(null));
    await ownershipClaimsStore.open(CIRCLE);
    expect(ownershipClaimsStore.error()).toMatch(/only an admin/i);
  });
});

describe('claims are per circle', () => {
  it('does not leak one circle’s claim onto another', async () => {
    apiGet.mockResolvedValue(ok(claim));
    await ownershipClaimsStore.refresh(CIRCLE);
    expect(ownershipClaimsStore.claimFor('circle-2')).toBeUndefined();
  });
});

describe('the error, in the reader\'s language', () => {
  it('is worded when read, so a language switch rewords one already on screen', async () => {
    const { preferencesStore } = await import('./preferences');
    apiPost.mockResolvedValue(fail(404));
    apiGet.mockResolvedValue(ok(null));
    await ownershipClaimsStore.refuse(CIRCLE);
    expect(ownershipClaimsStore.error()).toBe('There is no longer a request to take over this circle.');
    try {
      preferencesStore.setLocale('de');
      expect(ownershipClaimsStore.error()).toBe('Es gibt keine Anfrage mehr, diesen Kreis zu übernehmen.');
    } finally {
      preferencesStore.setLocale('en');
    }
    // The server's own words, when it sent some, are passed on as they are.
    apiPost.mockResolvedValue(fail(500));
    await ownershipClaimsStore.refuse(CIRCLE);
    expect(ownershipClaimsStore.error()).toBe('nope');
  });
});
