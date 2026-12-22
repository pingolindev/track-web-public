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

import { describe, it, expect, vi, afterEach } from 'vitest';
import { join } from 'path';
import { premiumRechecker, PREMIUM_LIMIT_GAP_MS, PREMIUM_RECHECK_GAP_MS } from './premiumRecheck';
import { apiFetch, apiGet, onPaymentRequired } from './apiClient';
import { readCode } from './readCode.fixture';

/**
 * The page reads premium again after the sign-in's own read. Otherwise, after
 * an upgrade in the portal, Track would say "Free" and keep premium controls
 * locked until a reload.
 */

describe('when the plan is read again', () => {
  it('the tab coming back into view: at most once a minute (the sign-in read counts)', () => {
    let t = 1_000_000;
    const read = vi.fn();
    const r = premiumRechecker(read, () => t);
    r.onVisible();
    expect(read).not.toHaveBeenCalled();
    t += PREMIUM_RECHECK_GAP_MS;
    r.onVisible();
    r.onVisible();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a plan limit (402): read at once, then not again for a few seconds; a visit just after it adds nothing', () => {
    let t = 1_000_000;
    const read = vi.fn();
    const r = premiumRechecker(read, () => t);
    r.onLimit();
    r.onLimit();
    expect(read).toHaveBeenCalledTimes(1);
    t += PREMIUM_LIMIT_GAP_MS;
    r.onLimit();
    expect(read).toHaveBeenCalledTimes(2);
    t += 1000;
    r.onVisible();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('the API client tells of a plan limit', () => {
  afterEach(() => {
    onPaymentRequired(null);
    vi.unstubAllGlobals();
  });
  const res = (status: number) => new Response(JSON.stringify({ success: status < 400, error: 'Place limit reached (2).', error_code: 'quota_places_exceeded' }), {
    status, headers: { 'content-type': 'application/json' },
  });

  it('on a 402, from apiRequest and apiFetch alike; not on other answers', async () => {
    const told = vi.fn();
    onPaymentRequired(told);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(402)));
    await apiGet('/api/v1/places');
    await apiFetch('/api/v1/places');
    expect(told).toHaveBeenCalledTimes(2);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(200)));
    await apiGet('/api/v1/places');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(403)));
    await apiGet('/api/v1/places');
    expect(told).toHaveBeenCalledTimes(2);
  });

  it('main.tsx wires it: a 402, the tab coming back, the window gaining focus (source)', () => {
    const main = readCode(join(__dirname, '..', 'main.tsx'));
    expect(main).toContain('if (authStore.isAuthenticated()) void authStore.refreshPremiumStatus();');
    expect(main).toMatch(/^onPaymentRequired\(\(\) => premium\.onLimit\(\)\);$/m);
    expect(main).toContain("if (document.visibilityState === 'visible') premium.onVisible();");
    expect(main).toMatch(/^window\.addEventListener\('focus', \(\) => premium\.onVisible\(\)\);$/m);
  });
});
