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

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { getClientKeyFromServer } from './authHelpers';

/**
 * Telling "this blob will never exist" apart from "it isn't written yet".
 *
 * Both are an empty 200 on the wire, deliberately: a sibling origin can race the
 * account portal's write, so the absence of a ciphertext normally means "retry".
 * A permanent absence looks the same: the client would retry five times, then
 * fail minutes later with a message that names nothing.
 *
 * It goes permanently absent for a real reason: POST /auth/client-key is capped
 * at 20 writes per user per hour, and on 429 the portal could still redirect
 * with `#ck=…&cb=<id>` for a blob it had failed to store.
 *
 * The server sets `blob_missing` when a blob is asked for by name and is not
 * there. These tests pin the client half: surface that flag, and keep returning
 * null for the ordinary not-yet case, which is retried.
 */
describe('getClientKeyFromServer — blob_missing', () => {
  const okJson = (data: unknown) => ({
    ok: true,
    json: async () => ({ data }),
  }) as unknown as Response;

  afterEach(() => vi.unstubAllGlobals());

  /** The permanent case: say so, so the caller can stop retrying. */
  it('reports a named blob that does not exist', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okJson({ blob_missing: true })));
    const res = await getClientKeyFromServer('', 'deadbeefdeadbeefdeadbeefdeadbeef');
    expect(res).not.toBeNull();
    expect(res!.blob_missing).toBe(true);
    // Callers gate on the ciphertext, so this must still read as "no key".
    expect(res!.encrypted_private_key).toBeUndefined();
  });

  /**
   * The transient case stays as it is: an empty response with no flag is
   * null, which is what drives the retry.
   */
  it('still returns null when the ciphertext simply is not there yet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okJson({})));
    expect(await getClientKeyFromServer('', 'deadbeefdeadbeefdeadbeefdeadbeef')).toBeNull();
  });

  it('returns the ciphertext when the blob does exist', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okJson({
      encrypted_private_key: 'ct',
      encrypted_private_key_nonce: 'nonce',
    })));
    const res = await getClientKeyFromServer('', 'deadbeefdeadbeefdeadbeefdeadbeef');
    expect(res?.encrypted_private_key).toBe('ct');
    expect(res?.blob_missing).toBeUndefined();
  });

  /** A present blob must never be reported missing, even if the flag rides along. */
  it('prefers the ciphertext over a stray flag', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okJson({
      encrypted_private_key: 'ct',
      encrypted_private_key_nonce: 'nonce',
      blob_missing: true,
    })));
    const res = await getClientKeyFromServer('', 'deadbeefdeadbeefdeadbeefdeadbeef');
    expect(res?.encrypted_private_key).toBe('ct');
  });

  /** Network failure is not "missing": it must stay retryable. */
  it('treats a thrown fetch as retryable, not missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await getClientKeyFromServer('', 'deadbeefdeadbeefdeadbeefdeadbeef')).toBeNull();
  });

  /** A non-2xx is not "missing" either. */
  it('treats a non-ok response as retryable, not missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response));
    expect(await getClientKeyFromServer('', 'deadbeefdeadbeefdeadbeefdeadbeef')).toBeNull();
  });
});

/**
 * A key read refused because the session moved past this tab's token: the
 * account page, framed for the key handoff, refreshes the session as it
 * loads and is removed before that reply lands, so this tab keeps a token
 * the server has retired. The silent signing-key upgrade would then fall
 * back to asking for the password. So the read refreshes, even right after
 * this tab's own refresh, which an ordinary refresh would skip, and asks
 * once more.
 */
describe('getClientKeyFromServer — a refused token', () => {
  const BLOB = 'deadbeefdeadbeefdeadbeefdeadbeef';
  const stored = new Map<string, string>();
  const status = (s: number) => ({ ok: s >= 200 && s < 300, status: s, json: async () => ({}) }) as unknown as Response;
  const withKey = {
    ok: true,
    status: 200,
    json: async () => ({ data: {
      encrypted_private_key: 'ct', encrypted_private_key_nonce: 'nonce',
      encrypted_signing_private_key: 'sct', encrypted_signing_private_key_nonce: 'snonce',
    } }),
  } as unknown as Response;

  beforeEach(() => {
    stored.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
      removeItem: (k: string) => void stored.delete(k),
      clear: () => stored.clear(),
    });
    // This tab refreshed a moment ago.
    stored.set('track:last-session-refresh', String(Date.now()));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('refreshes and reads once more', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(status(200)) // the refresh
      .mockResolvedValueOnce(withKey);
    vi.stubGlobal('fetch', fetchMock);
    const res = await getClientKeyFromServer('/api/v1', BLOB);
    expect(res?.encrypted_signing_private_key).toBe('sct');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1][0])).toContain('/auth/refresh');
    expect(String(fetchMock.mock.calls[2][0])).toBe(`/api/v1/auth/client-key?blob_id=${BLOB}`);
  });

  it('once only: refused again is no key', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(status(200))
      .mockResolvedValueOnce(status(401));
    vi.stubGlobal('fetch', fetchMock);
    expect(await getClientKeyFromServer('/api/v1', BLOB)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('no second read when the refresh is refused', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(status(401));
    vi.stubGlobal('fetch', fetchMock);
    expect(await getClientKeyFromServer('/api/v1', BLOB)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('anything but a refusal is not refreshed', async () => {
    const fetchMock = vi.fn().mockResolvedValue(status(500));
    vi.stubGlobal('fetch', fetchMock);
    expect(await getClientKeyFromServer('/api/v1', BLOB)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
