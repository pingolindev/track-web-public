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
import { apiGet, endRequests, formatApiError, __resumeRequestsForTests } from './apiClient';
import { setAppWords } from './i18n/appWords';
import { translate, type Translate } from './i18n/translate';

/**
 * apiClient's own words for a failure the server did not word itself: in the
 * app's language, read when the failure happens. The server's own text still
 * goes through as it came.
 */
const german: Translate = (key, params) => translate('de', key, params);
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe("apiClient's own failures, in the app's language", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setAppWords(german);
  });
  afterEach(() => {
    setAppWords(null);
    __resumeRequestsForTests();
    vi.unstubAllGlobals();
  });

  it('a non-JSON failure says its status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('down', { status: 503 })));
    const r = await apiGet('/api/v1/circles');
    expect(r.success).toBe(false);
    expect(!r.success && r.error).toBe(translate('de', 'common.requestFailedStatus', { status: 503 }));
  });

  it('a JSON failure with no text of its own says its status; with text, the text', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(500, {})));
    const r = await apiGet('/api/v1/circles');
    expect(!r.success && r.error).toBe(translate('de', 'common.requestFailedStatus', { status: 500 }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(400, { error: 'Nope' })));
    const own = await apiGet('/api/v1/circles');
    expect(!own.success && own.error).toBe('Nope');
  });

  it('an answer that says it failed, without saying why', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(200, { success: false })));
    const r = await apiGet('/api/v1/circles');
    expect(!r.success && r.error).toBe(translate('de', 'common.requestFailed'));
  });

  it('a timeout, and a failure that is no Error at all', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort));
    const timedOut = await apiGet('/api/v1/circles');
    expect(!timedOut.success && timedOut.error).toBe(translate('de', 'common.requestTimedOut'));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue('offline'));
    const network = await apiGet('/api/v1/circles');
    expect(!network.success && network.error).toBe(translate('de', 'common.networkError'));
  });

  it('a page whose session ended here', async () => {
    endRequests();
    const r = await apiGet('/api/v1/circles');
    expect(!r.success && r.error).toBe(translate('de', 'common.signedOut'));
  });

  it('an error of no known shape', () => {
    expect(formatApiError(42)).toBe(translate('de', 'common.unexpectedError'));
  });

  it('English until the app installs its words', async () => {
    setAppWords(null);
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort));
    const r = await apiGet('/api/v1/circles');
    expect(!r.success && r.error).toBe('Request timed out');
  });
});
