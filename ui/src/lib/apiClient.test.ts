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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { apiFetch, isTransientFailure, refreshSession, withRetries } from './apiClient';

/**
 * `apiFetch` is `fetch` plus the one-shot refresh-and-retry of
 * `apiRequest`.
 *
 * Auth mints an auth-only token (`aud: ["auth"]`) until an
 * account is both email-verified and approved, and
 * upgrades the audience on the next `/auth/refresh`. Calls
 * through `apiRequest` heal themselves on the resulting
 * 401. A bare `fetch` does not, so on an account that
 * signed in before its email was verified it would get a
 * 401 forever while the rest of the app recovers.
 */
describe('apiFetch', () => {
  const REFRESH = '/api/v1/auth/refresh';

  beforeEach(() => {
    vi.restoreAllMocks();
    // postRefresh skips the network when another tab refreshed recently, which
    // would make the retry look like it happened without one.
    try { localStorage.clear(); } catch { /* not available */ }
  });

  const res = (status: number) => new Response(JSON.stringify({ ok: status < 400 }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

  it('returns the response untouched when it is not a 401', async () => {
    const fetchMock = vi.fn().mockResolvedValue(res(200));
    vi.stubGlobal('fetch', fetchMock);

    const r = await apiFetch('/api/v1/circles');
    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes and retries ONCE on a 401, and returns the retry', async () => {
    // The second attempt carries the upgraded audience.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(res(401))   // original call
      .mockResolvedValueOnce(res(200))   // the refresh
      .mockResolvedValueOnce(res(200));  // the retry
    vi.stubGlobal('fetch', fetchMock);

    const r = await apiFetch('/api/v1/circles');
    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1][0])).toContain('/auth/refresh');
  });

  it('gives up after ONE retry rather than looping', async () => {
    // A token that is still refused after a refresh is not going to be fixed by
    // refreshing again, and a loop here would hammer auth on every page load.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(res(401))
      .mockResolvedValueOnce(res(200))
      .mockResolvedValueOnce(res(401));
    vi.stubGlobal('fetch', fetchMock);

    const r = await apiFetch('/api/v1/circles');
    expect(r.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns the original 401 when the refresh itself fails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(res(401))
      .mockResolvedValueOnce(res(401));  // refresh refused
    vi.stubGlobal('fetch', fetchMock);

    const r = await apiFetch('/api/v1/circles');
    expect(r.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never recurses on the refresh endpoint itself', async () => {
    // Refreshing in response to a failed refresh is an infinite loop.
    const fetchMock = vi.fn().mockResolvedValue(res(401));
    vi.stubGlobal('fetch', fetchMock);

    const r = await apiFetch(REFRESH, { method: 'POST' });
    expect(r.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends credentials by default, so the session cookie rides along', async () => {
    // Callers need not pass `credentials: 'include'` by hand.
    const fetchMock = vi.fn().mockResolvedValue(res(200));
    vi.stubGlobal('fetch', fetchMock);

    await apiFetch('/api/v1/circles');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: 'include' });
  });

  it('lets an explicit init override the defaults', async () => {
    const fetchMock = vi.fn().mockResolvedValue(res(200));
    vi.stubGlobal('fetch', fetchMock);

    await apiFetch('/api/v1/circles', { method: 'POST' });
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', credentials: 'include' });
  });
});

/**
 * A refresh skips when this browser refreshed under a minute ago: the shared
 * cookie is taken to be fresh. A forced refresh is for a cookie the server has
 * just refused, so it never skips. That happens when the account page, framed
 * for the key handoff, refreshes the session as it loads and is removed before
 * that reply lands.
 */
describe('refreshSession — forced', () => {
  const stored = new Map<string, string>();

  beforeEach(() => {
    stored.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
      removeItem: (k: string) => void stored.delete(k),
      clear: () => stored.clear(),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('skips right after a refresh — unless forced', async () => {
    stored.set('track:last-session-refresh', String(Date.now()));
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await refreshSession()).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await refreshSession({ force: true })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/auth/refresh');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', credentials: 'include' });
  });

  it('says when the server refuses it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401 })));
    expect(await refreshSession({ force: true })).toBe(false);
  });
});

/**
 * The app repeats a failed call by itself instead of asking the person to
 * "try again", but only a failure repeating can fix. A 4xx is the server's
 * answer about this request; asking again gets the same answer, and for a
 * write it would mean doing it twice for nothing.
 */
describe('withRetries', () => {
  const fail = (status?: number) => ({ success: false as const, error: 'nope', status });
  const ok = { success: true as const, data: 'done' };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('knows which failures are worth repeating', () => {
    expect(isTransientFailure(fail(undefined))).toBe(true); // network, timeout
    expect(isTransientFailure(fail(0))).toBe(true);
    expect(isTransientFailure(fail(429))).toBe(true);
    expect(isTransientFailure(fail(500))).toBe(true);
    expect(isTransientFailure(fail(503))).toBe(true);
    expect(isTransientFailure(fail(400))).toBe(false);
    expect(isTransientFailure(fail(403))).toBe(false);
    expect(isTransientFailure(fail(409))).toBe(false);
    expect(isTransientFailure(ok)).toBe(false);
  });

  it('repeats a server failure after 1 s, 3 s and 8 s, and stops at the first success', async () => {
    vi.useFakeTimers();
    const call = vi.fn()
      .mockResolvedValueOnce(fail(503))
      .mockResolvedValueOnce(fail(undefined))
      .mockResolvedValueOnce(ok);
    const result = withRetries(call);

    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(call).toHaveBeenCalledTimes(3);

    await expect(result).resolves.toEqual(ok);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("does not repeat the server's answer about the request itself", async () => {
    const call = vi.fn().mockResolvedValue(fail(409));
    await expect(withRetries(call, [1, 1, 1])).resolves.toEqual(fail(409));
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('gives up after the last delay and returns the last answer, for the caller to say so', async () => {
    const call = vi.fn()
      .mockResolvedValueOnce(fail(502))
      .mockResolvedValueOnce(fail(503))
      .mockResolvedValueOnce(fail(504))
      .mockResolvedValueOnce(fail(undefined));
    await expect(withRetries(call, [1, 1, 1])).resolves.toEqual(fail(undefined));
    expect(call).toHaveBeenCalledTimes(4);
  });
});
