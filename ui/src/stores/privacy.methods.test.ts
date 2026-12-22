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

import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The privacy endpoints and the verbs they are registered under.
 *
 * The server registers these as: .route("/api/v1/privacy/circles/{circle_id}",
 *   put(...update_privacy_settings))
 *   .route("/api/v1/privacy/circles/{circle_id}/bubble",  post(routes::privacy::enable_bubble))
 *   .route("/api/v1/privacy/circles/{circle_id}/pause",   post(routes::privacy::pause_sharing))
 *   .route("/api/v1/privacy/circles/{circle_id}/resume",  post(routes::privacy::resume_sharing))
 *
 * axum answers a known path with an unknown method as 405, so a PUT to the last
 * three would never set approximate position or a pause. A modal that ignored
 * the returned `{success}` would then report a privacy protection that is not
 * in effect.
 *
 * These assertions are about the verb, which is the part a type-checker cannot
 * see: `apiPut` and `apiPost` have identical signatures.
 */

const { apiGetMock, apiPutMock, apiPostMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
  apiPostMock: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPut: apiPutMock,
  apiPost: apiPostMock,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

import { privacyStore } from './privacy';

const CIRCLE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

/** Every URL sent with a given verb. */
const urlsFor = (mock: typeof apiPutMock) => mock.mock.calls.map((c) => String(c[0]));

describe('privacy store uses the verb each route is registered under', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    apiPutMock.mockReset();
    apiPostMock.mockReset();
    apiGetMock.mockResolvedValue({ success: true, data: {} });
    apiPutMock.mockResolvedValue({ success: true, data: {} });
    apiPostMock.mockResolvedValue({ success: true, data: {} });
  });

  it('blurs with NO expiry, so the position cannot lapse back to exact', async () => {
    await privacyStore.setBubbleMode(CIRCLE, true, 2);

    // Deliberately not /bubble: `duration_hours` is required there and capped
    // at 720, so every blur it sets carries a deadline, and when the deadline
    // passes the position silently returns to exact with nothing shown to the
    // user. The settings route can write approximate_until = null.
    const body = apiPutMock.mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(body.sharing_mode).toBe('approximate');
    expect(body.approximate_radius_miles).toBe(2);
    expect(body.approximate_until ?? null, 'a blur with a deadline lapses silently').toBeNull();
  });

  it('POSTs /pause with an absolute resume_at, not a duration', async () => {
    const before = Date.now();
    await privacyStore.pauseSharing(CIRCLE, 60);

    const call = apiPostMock.mock.calls.find((c) => String(c[0]).endsWith('/pause'));
    expect(call, 'a PUT here is a 405 and sharing never pauses').toBeTruthy();

    // `duration_minutes` is not a field of PauseSharingRequest. serde drops
    // unknown fields rather than rejecting them, so such a body parses to
    // resume_at = None, and a paused row with a NULL paused_until never
    // satisfies the auto-resume predicate. A 60-minute pause would be
    // permanent.
    const body = call![1] as { resume_at?: string; duration_minutes?: number };
    expect(body.duration_minutes).toBeUndefined();
    expect(body.resume_at, 'without this the pause never lifts').toBeTruthy();

    const resumeAt = new Date(body.resume_at!).getTime();
    expect(resumeAt).toBeGreaterThanOrEqual(before + 59 * 60_000);
    expect(resumeAt).toBeLessThanOrEqual(Date.now() + 61 * 60_000);
  });

  it('resumes through POST /resume — not /pause, and not a PUT of exact', async () => {
    await privacyStore.resumeSharing(CIRCLE);

    // The server's own rule ends the pause in the mode held before it. A PUT
    // of sharing_mode 'exact' would bring every pause on approximate back
    // exact. And /pause only ever pauses: POSTing it to resume would set
    // sharing_mode='paused', paused_until=NULL, a pause with no end.
    expect(urlsFor(apiPostMock)).toEqual([`/api/v1/privacy/circles/${CIRCLE}/resume`]);
    expect(apiPutMock).not.toHaveBeenCalled();
  });

  it('a failed resume is reported, with no fallback to the PUT', async () => {
    apiPostMock.mockResolvedValueOnce({ success: false, error: 'Not Found' });
    const result = await privacyStore.resumeSharing(CIRCLE);

    // An older server has no /resume. Falling back to a PUT of 'exact' would
    // quietly bring back exact and hide that.
    expect(result.success).toBe(false);
    expect(apiPutMock).not.toHaveBeenCalled();
  });

  it('turns approximate position OFF through the settings route', async () => {
    await privacyStore.setBubbleMode(CIRCLE, false);

    // enable_bubble has no off switch: it writes sharing_mode='approximate'
    // unconditionally and never reads an `enabled` field, so an `{enabled:
    // false}` would turn blurring on.
    expect(urlsFor(apiPostMock))
      .not.toContain(`/api/v1/privacy/circles/${CIRCLE}/bubble`);
    const put = apiPutMock.mock.calls.find((c) => String(c[0]).endsWith(CIRCLE));
    expect((put![1] as { sharing_mode?: string }).sharing_mode).toBe('exact');
  });

  it('sends the radius in MILES, under the field the server reads', async () => {
    await privacyStore.setBubbleMode(CIRCLE, true, 5);

    const body = apiPutMock.mock.calls.at(-1)![1] as Record<string, unknown>;
    // The column is `approximate_radius_miles`. The value is in miles
    // everywhere; the server has no `radius_km`.
    expect(body.approximate_radius_miles).toBe(5);
    expect(body.radius_km).toBeUndefined();
    expect(body.duration_minutes).toBeUndefined();
  });

  it('clamps the radius into the server\'s 1-25 mile range', async () => {
    await privacyStore.setBubbleMode(CIRCLE, true, 400);
    const body = apiPutMock.mock.calls.at(-1)![1] as { approximate_radius_miles?: number };
    expect(body.approximate_radius_miles).toBe(25);
  });

  it('never uses /bubble at all', async () => {
    await privacyStore.setBubbleMode(CIRCLE, true, 3);
    await privacyStore.setBubbleMode(CIRCLE, false);

    expect(urlsFor(apiPostMock).filter((u) => u.endsWith('/bubble'))).toHaveLength(0);
  });

  it('never sends undefined for a field the server requires', async () => {
    // A partial merges over what we hold. A plain spread would put `undefined`
    // back, serde would refuse the body, and axum would answer 422 having
    // changed nothing, a restore from an export included.
    await privacyStore.updateSettings(CIRCLE, { shareHistory: false });

    const body = apiPutMock.mock.calls.at(-1)![1] as Record<string, unknown>;
    for (const required of ['sharing_mode', 'share_realtime', 'share_history', 'share_battery']) {
      expect(body[required], `${required} is a non-Option field on the server`).toBeDefined();
    }
    expect(body.share_history).toBe(false);
  });

  it('still PUTs the settings route, which IS a PUT', async () => {
    // The positive control: the settings route takes PUT, not POST.
    await privacyStore.updateSettings(CIRCLE, { shareHistory: false });

    expect(urlsFor(apiPutMock)).toContain(`/api/v1/privacy/circles/${CIRCLE}`);
    expect(urlsFor(apiPostMock)).not.toContain(`/api/v1/privacy/circles/${CIRCLE}`);
  });

  it('reports failure to the caller instead of swallowing it', async () => {
    // What the modal needs in order to put its switch back.
    apiPutMock.mockResolvedValue({ success: false, error: 'Method Not Allowed' });

    const result = await privacyStore.setBubbleMode(CIRCLE, true, 2);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Method Not Allowed');

    // And the pause path, which still has a POST of its own.
    apiPostMock.mockResolvedValue({ success: false, error: 'nope' });
    expect((await privacyStore.pauseSharing(CIRCLE, 30)).success).toBe(false);
  });

  it('an UNFETCHED circle reads as exact — why callers must prime first', async () => {
    // The store is only filled by fetchSettings. For a circle whose privacy
    // settings were not read this session, this read returns the defaults, so it
    // can't tell that someone has paused sharing. A caller that needs the true
    // posture fetches first.
    const NEVER_FETCHED = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    expect(privacyStore.getSettings(NEVER_FETCHED).sharingMode).toBe('exact');
    expect(privacyStore.isPaused(NEVER_FETCHED)).toBe(false);

    // Positive control: once primed from the server, the same read is truthful.
    apiGetMock.mockResolvedValue({
      success: true,
      data: { sharing_mode: 'paused', paused_until: new Date(Date.now() + 3_600_000).toISOString() },
    });
    await privacyStore.fetchSettings(NEVER_FETCHED);
    expect(privacyStore.isPaused(NEVER_FETCHED)).toBe(true);
  });

  it('treats a paused row with no deadline as paused, not as sharing', async () => {
    // The server's auto-resume predicate is `sharing_mode='paused' AND paused_until
    // IS NOT NULL AND paused_until <= NOW()`, so a NULL deadline never resumes and
    // the member is hidden forever. Reading it as "not paused" would say "sharing"
    // over an account no one can see.
    const INDEFINITE = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    apiGetMock.mockResolvedValue({
      success: true,
      data: { sharing_mode: 'paused', paused_until: null },
    });
    await privacyStore.fetchSettings(INDEFINITE);

    expect(privacyStore.isPaused(INDEFINITE)).toBe(true);
    expect(privacyStore.getRemainingPauseMinutes(INDEFINITE)).toBe(Infinity);
  });

  it('derives approximate from sharing_mode, not from a field the server never sends', async () => {
    const C = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    apiGetMock.mockResolvedValue({
      success: true,
      data: { sharing_mode: 'approximate', approximate_radius_miles: 7 },
    });
    const s = await privacyStore.fetchSettings(C);

    // PrivacySettingsResponse has no `bubble_enabled` and no `bubble_radius_km`.
    // Reading those would parse approximate as off every time, and the radius
    // as 1.
    expect(s?.bubbleEnabled).toBe(true);
    expect(s?.approximateRadiusMiles).toBe(7);
  });

  it('a missing privacy row is defaults, not an error', async () => {
    // GET 404s when no row exists, and the create/join paths write that row
    // best-effort. The read path treats a missing row as exact, so defaults are the
    // true answer, not a failure.
    const C = '99999999-9999-9999-9999-999999999999';
    // The server's own 404 for an absent row, with its exact words.
    apiGetMock.mockResolvedValue({ success: false, status: 404, error: 'Privacy settings not found for this circle' });

    const s = await privacyStore.fetchSettings(C);
    expect(s?.sharingMode).toBe('exact');
    expect(privacyStore.error()).toBeNull();
  });

  it('only the server\'s own 404 "no privacy row" seeds defaults: any other not-found is a failure (mirrors iOS isServersNoPrivacyRow)', async () => {
    const C = '77777777-7777-7777-7777-777777777777';
    // An ingress answering for a pod mid-restart: a 404 whose body is not the
    // server's own words. A loose /not found/i match would seed sharing-on
    // defaults over a posture that is really unknown.
    apiGetMock.mockResolvedValue({ success: false, status: 404, error: 'Request failed' });
    expect(await privacyStore.fetchSettings(C)).toBeNull();
    expect(privacyStore.error()).not.toBeNull();

    // The exact words without a 404 say nothing about the posture either.
    apiGetMock.mockResolvedValue({ success: false, status: 500, error: 'Privacy settings not found for this circle' });
    expect(await privacyStore.fetchSettings(C)).toBeNull();

    // Only the real no-row answer (404 and the server's words) is defaults.
    apiGetMock.mockResolvedValue({ success: false, status: 404, error: 'Privacy settings not found for this circle' });
    expect((await privacyStore.fetchSettings(C))?.sharingMode).toBe('exact');
  });

  it('a read that FAILED is null, never the defaults: they are not this person\'s settings', async () => {
    // Defaults must never be handed to the dialog as the user's settings: its
    // Save would then un-pause, un-blur and re-allow alerts after a 500 or a
    // dropped connection.
    const C = '88888888-8888-8888-8888-888888888888';
    apiGetMock.mockResolvedValue({ success: false, status: 500, error: 'Internal server error' });
    expect(await privacyStore.fetchSettings(C)).toBeNull();
    expect(privacyStore.error()).not.toBeNull();

    apiGetMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await privacyStore.fetchSettings(C)).toBeNull();

    // And a later read that answers is the server's word again.
    apiGetMock.mockResolvedValue({ success: true, data: { sharing_mode: 'paused', paused_until: null } });
    expect((await privacyStore.fetchSettings(C))?.sharingMode).toBe('paused');
  });
});
