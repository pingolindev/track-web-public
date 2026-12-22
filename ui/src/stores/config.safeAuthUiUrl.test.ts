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
 * getSafeAuthUiUrl: the URL every login/logout redirect, the federation
 * iframe, the billing link and the security link navigate to.
 *
 * Two failure modes, both on a prod page:
 *   - /api/config fails (backend restart, 5xx, timeout): the store lands on
 *     `authUiUrl: null`, and a fixed fallback would send a prod user to the
 *     dev portal to log in.
 *   - /api/config names a dev host: an allow-list that takes both families
 *     would let the value pass and redirect there.
 * Both must resolve to the portal of the page's own environment.
 *
 * config.ts calls fetchConfig() at import time and memoises the promise, so
 * each case stubs fetch + location and imports a fresh module.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const PROD_PAGE = 'track.pingolin.com';
const DEV_PAGE = 'track.pingolindev.com';
const PROD_PORTAL = 'https://account.pingolin.com';
const DEV_PORTAL = 'https://account.pingolindev.com';

async function loadOn(hostname: string, fetchImpl: () => Promise<unknown>) {
  vi.resetModules();
  vi.stubGlobal('location', { hostname });
  vi.stubGlobal('fetch', vi.fn(fetchImpl));
  const mod = await import('./config');
  await mod.ensureConfigLoaded();
  return mod;
}

const configWith = (authUiUrl: string | null) => async () =>
  ({ ok: true, status: 200, json: async () => ({ authUiUrl }) }) as Response;
const configFails = async () => {
  throw new TypeError('Failed to fetch');
};
const config503 = async () => ({ ok: false, status: 503, json: async () => ({}) }) as Response;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getSafeAuthUiUrl on a PROD page', () => {
  it('uses the configured prod portal', async () => {
    const mod = await loadOn(PROD_PAGE, configWith(PROD_PORTAL));
    expect(mod.getSafeAuthUiUrl()).toBe(PROD_PORTAL);
    expect(mod.getBillingUrl()).toBe(`${PROD_PORTAL}/subscription`);
  });

  it('falls back to the PROD portal when the config fetch throws', async () => {
    const mod = await loadOn(PROD_PAGE, configFails);
    expect(mod.getAuthUiUrl()).toBe('');
    expect(mod.getSafeAuthUiUrl()).toBe(PROD_PORTAL);
    expect(mod.getBillingUrl()).toBe(`${PROD_PORTAL}/subscription`);
  });

  it('falls back to the PROD portal on a 5xx', async () => {
    const mod = await loadOn(PROD_PAGE, config503);
    expect(mod.getSafeAuthUiUrl()).toBe(PROD_PORTAL);
  });

  it('refuses a configured DEV portal and falls back to prod', async () => {
    const mod = await loadOn(PROD_PAGE, configWith(DEV_PORTAL));
    expect(mod.getAuthUiUrl()).toBe(DEV_PORTAL);
    expect(mod.getSafeAuthUiUrl()).toBe(PROD_PORTAL);
  });

  it('refuses a configured non-Pingolin host and falls back to prod', async () => {
    const mod = await loadOn(PROD_PAGE, configWith('https://account.pingolin.com.evil.example'));
    expect(mod.getSafeAuthUiUrl()).toBe(PROD_PORTAL);
  });
});

describe('getSafeAuthUiUrl on a DEV page', () => {
  it('uses the configured dev portal', async () => {
    const mod = await loadOn(DEV_PAGE, configWith(DEV_PORTAL));
    expect(mod.getSafeAuthUiUrl()).toBe(DEV_PORTAL);
  });

  it('falls back to the DEV portal when the config fetch fails', async () => {
    const mod = await loadOn(DEV_PAGE, configFails);
    expect(mod.getSafeAuthUiUrl()).toBe(DEV_PORTAL);
  });

  it('refuses a configured PROD portal and falls back to dev', async () => {
    const mod = await loadOn(DEV_PAGE, configWith(PROD_PORTAL));
    expect(mod.getSafeAuthUiUrl()).toBe(DEV_PORTAL);
  });
});
