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
 * A page trusts, and falls back to, the account portal of its own
 * environment, never the other one.
 *
 * The two environments hold different accounts, and a prod user signed into dev
 * has nothing on screen to say so. A prod page whose /api/config fetch fails
 * (backend restart, 5xx, timeout) must not send its user to the dev portal to log
 * in, and a tampered config on prod must not pass the allow-list by naming a dev
 * host. So `isAllowedPingolinOrigin` accepts one family per page, and the
 * fallback in stores/auth.ts is derived from the page's hostname, not a
 * compile-time constant.
 *
 * Every function here takes the page hostname as a parameter (defaulting to
 * `location.hostname`) so the prod/dev split can be asserted.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  accountOriginForHost,
  defaultAuthUiUrl,
  isAllowedPingolinOrigin,
  pingolinFamilyOf,
  trustedFamilyForPage,
} from './origins';

const PROD_PAGE = 'track.pingolin.com';
const DEV_PAGE = 'track.pingolindev.com';
const PROD_PORTAL = 'https://account.pingolin.com';
const DEV_PORTAL = 'https://account.pingolindev.com';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('pingolinFamilyOf', () => {
  it('names the base domain for the apex and any subdomain', () => {
    expect(pingolinFamilyOf('pingolin.com')).toBe('pingolin.com');
    expect(pingolinFamilyOf('account.pingolin.com')).toBe('pingolin.com');
    expect(pingolinFamilyOf('TRACK.PINGOLIN.COM')).toBe('pingolin.com');
    expect(pingolinFamilyOf('pingolindev.com')).toBe('pingolindev.com');
    expect(pingolinFamilyOf('account.pingolindev.com')).toBe('pingolindev.com');
  });

  it('is a dotted-suffix match, so lookalikes belong to no family', () => {
    expect(pingolinFamilyOf('notpingolin.com')).toBeNull();
    expect(pingolinFamilyOf('pingolin.com.evil.example')).toBeNull();
    expect(pingolinFamilyOf('pingolindev.com.evil.example')).toBeNull();
    expect(pingolinFamilyOf('localhost')).toBeNull();
    expect(pingolinFamilyOf('')).toBeNull();
  });
});

describe('accountOriginForHost — the fallback is derived from the page, not compiled in', () => {
  it('a prod page falls back to the PROD portal', () => {
    expect(accountOriginForHost(PROD_PAGE)).toBe(PROD_PORTAL);
  });

  it('a dev page falls back to the dev portal', () => {
    expect(accountOriginForHost(DEV_PAGE)).toBe(DEV_PORTAL);
  });

  it('localhost keeps the dev portal (what local development signs into)', () => {
    expect(accountOriginForHost('localhost')).toBe(DEV_PORTAL);
    expect(accountOriginForHost('127.0.0.1')).toBe(DEV_PORTAL);
  });

  it('defaultAuthUiUrl reads the page hostname', () => {
    vi.stubGlobal('location', { hostname: PROD_PAGE });
    expect(defaultAuthUiUrl()).toBe(PROD_PORTAL);
    vi.stubGlobal('location', { hostname: DEV_PAGE });
    expect(defaultAuthUiUrl()).toBe(DEV_PORTAL);
  });
});

describe('isAllowedPingolinOrigin on a PROD page', () => {
  it('accepts the prod portal and other prod hosts', () => {
    expect(isAllowedPingolinOrigin(PROD_PORTAL, PROD_PAGE)).toBe(true);
    expect(isAllowedPingolinOrigin('https://account.pingolin.com/login?x=1', PROD_PAGE)).toBe(true);
    expect(isAllowedPingolinOrigin('https://pingolin.com', PROD_PAGE)).toBe(true);
  });

  it('REJECTS the dev portal — a prod user must never be sent to dev to log in', () => {
    expect(isAllowedPingolinOrigin(DEV_PORTAL, PROD_PAGE)).toBe(false);
    expect(isAllowedPingolinOrigin('https://pingolindev.com', PROD_PAGE)).toBe(false);
  });

  it('rejects non-https, lookalikes and garbage', () => {
    expect(isAllowedPingolinOrigin('http://account.pingolin.com', PROD_PAGE)).toBe(false);
    expect(isAllowedPingolinOrigin('https://account.pingolin.com.evil.example', PROD_PAGE)).toBe(false);
    expect(isAllowedPingolinOrigin('https://notpingolin.com', PROD_PAGE)).toBe(false);
    expect(isAllowedPingolinOrigin('null', PROD_PAGE)).toBe(false);
    expect(isAllowedPingolinOrigin('', PROD_PAGE)).toBe(false);
  });
});

describe('isAllowedPingolinOrigin on a DEV page', () => {
  it('accepts the dev portal', () => {
    expect(isAllowedPingolinOrigin(DEV_PORTAL, DEV_PAGE)).toBe(true);
  });

  it('rejects the prod portal — the split is symmetric', () => {
    expect(isAllowedPingolinOrigin(PROD_PORTAL, DEV_PAGE)).toBe(false);
  });
});

describe('the page hostname defaults to location.hostname', () => {
  it('so the same configured value is judged by where the page is served from', () => {
    vi.stubGlobal('location', { hostname: PROD_PAGE });
    expect(isAllowedPingolinOrigin(DEV_PORTAL)).toBe(false);
    expect(isAllowedPingolinOrigin(PROD_PORTAL)).toBe(true);
    vi.stubGlobal('location', { hostname: DEV_PAGE });
    expect(isAllowedPingolinOrigin(DEV_PORTAL)).toBe(true);
    expect(isAllowedPingolinOrigin(PROD_PORTAL)).toBe(false);
  });

  it('trusts nothing when there is no page at all', () => {
    expect(trustedFamilyForPage(null)).toBeNull();
    expect(isAllowedPingolinOrigin(PROD_PORTAL, null)).toBe(false);
  });
});

describe('loopback', () => {
  it('in a DEV build a localhost page is a dev-family page and loopback origins are trusted', () => {
    vi.stubEnv('DEV', true);
    expect(trustedFamilyForPage('localhost')).toBe('pingolindev.com');
    expect(isAllowedPingolinOrigin(DEV_PORTAL, 'localhost')).toBe(true);
    expect(isAllowedPingolinOrigin(PROD_PORTAL, 'localhost')).toBe(false);
    expect(isAllowedPingolinOrigin('http://localhost:5173', PROD_PAGE)).toBe(true);
  });

  it('in a PROD build loopback is nothing: no family, no trusted origin', () => {
    vi.stubEnv('DEV', false);
    expect(trustedFamilyForPage('localhost')).toBeNull();
    expect(isAllowedPingolinOrigin(DEV_PORTAL, 'localhost')).toBe(false);
    expect(isAllowedPingolinOrigin('http://localhost:5173', PROD_PAGE)).toBe(false);
    expect(isAllowedPingolinOrigin('https://127.0.0.1', PROD_PAGE)).toBe(false);
    // and the prod/dev split itself does not depend on the build flag
    expect(isAllowedPingolinOrigin(PROD_PORTAL, PROD_PAGE)).toBe(true);
    expect(isAllowedPingolinOrigin(DEV_PORTAL, PROD_PAGE)).toBe(false);
  });
});
