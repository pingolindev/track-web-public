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

// Canonical Pingolin origin allowlist (mirrors auth/account/src/lib/origins.ts).
//
// Single source of truth for "is this a trusted Pingolin origin?" in track-ui.
// Used to validate the server-provided auth-UI URL before we navigate the whole
// page to it (login/logout redirects in stores/auth.ts): a tampered /api/config
// could otherwise bounce users to a phishing portal.
//
// Rule: an HTTPS origin in the same Pingolin family the page itself is served
// from: `pingolin.com` or any subdomain of it on a prod host, `pingolindev.com`
// or any subdomain of it on a dev host. A prod page never trusts a dev origin,
// and a dev page never trusts a prod one: the two environments hold different
// accounts, so a prod user sent to the dev portal is signed into the wrong site
// with nothing on screen to say so.
//
// Loopback (localhost/127.0.0.1) is a dev-family page and a trusted origin in
// DEV builds only, so local development keeps talking to the dev portal.

/** The Pingolin base domains, one per environment. */
export const PINGOLIN_FAMILIES = ['pingolin.com', 'pingolindev.com'] as const;
export type PingolinFamily = (typeof PINGOLIN_FAMILIES)[number];

/** The dev account portal: what a page with no Pingolin hostname (loopback,
 *  unit tests) falls back to. Never used for a real Pingolin host. */
const DEV_ACCOUNT_ORIGIN = 'https://account.pingolindev.com';

export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * The Pingolin family a hostname belongs to (the base domain itself or any
 * subdomain of it), or null for anything else. Suffix-checked with the dot, so
 * `notpingolin.com` and `pingolin.com.evil.example` are both null.
 */
export function pingolinFamilyOf(hostname: string): PingolinFamily | null {
  const h = hostname.toLowerCase();
  for (const family of PINGOLIN_FAMILIES) {
    if (h === family || h.endsWith(`.${family}`)) return family;
  }
  return null;
}

/** The hostname this page is served from, or null outside a browser (tests). */
function currentHostname(): string | null {
  const loc = (globalThis as { location?: { hostname?: unknown } }).location;
  return loc && typeof loc.hostname === 'string' ? loc.hostname : null;
}

/**
 * The family a page served from `pageHostname` may trust: its own. A loopback
 * page (the vite dev server) counts as a dev-family page in DEV builds; in a
 * prod build it is no family at all, so nothing is trusted there.
 */
export function trustedFamilyForPage(pageHostname: string | null): PingolinFamily | null {
  if (pageHostname === null) return null;
  const own = pingolinFamilyOf(pageHostname);
  if (own) return own;
  if (import.meta.env.DEV && isLoopbackHost(pageHostname)) return 'pingolindev.com';
  return null;
}

/**
 * Is `origin` one this page may navigate to? `pageHostname` defaults to the
 * page's own hostname and is a parameter so the prod/dev split is testable.
 */
export function isAllowedPingolinOrigin(
  origin: string,
  pageHostname: string | null = currentHostname(),
): boolean {
  try {
    // `origin` may be a serialized origin ("https://account.pingolindev.com") or
    // any absolute URL; new URL() throws on the opaque "null" origin and other
    // non-URLs, which all fall through to false.
    const u = new URL(origin);
    // Loopback is trusted only in dev builds. In prod `import.meta.env.DEV` is
    // false, so localhost falls through to the https + family checks below
    // (and is rejected).
    if (import.meta.env.DEV && isLoopbackHost(u.hostname)) return true; // dev only
    if (u.protocol !== 'https:') return false;
    const trusted = trustedFamilyForPage(pageHostname);
    return trusted !== null && pingolinFamilyOf(u.hostname) === trusted;
  } catch {
    return false;
  }
}

/**
 * The account portal origin for a track-ui hostname: the sibling `account.`
 * host in the same environment: `track.pingolin.com` → `account.pingolin.com`,
 * `track.pingolindev.com` → `account.pingolindev.com`. Same rule as note-ui's
 * `accountOriginForHost`. Loopback keeps the dev portal, which is what local
 * development signs into.
 *
 * Pure and exported so that the prod/dev mapping can be tested.
 */
export function accountOriginForHost(hostname: string): string {
  if (isLoopbackHost(hostname)) return DEV_ACCOUNT_ORIGIN;
  const labels = hostname.split('.');
  labels[0] = 'account';
  return `https://${labels.join('.')}`;
}

/**
 * The auth-UI base URL to use when the runtime config is missing or not
 * allow-listed: derived from the page's own hostname, never compiled in.
 * Outside a browser (unit tests under the node environment) there is no
 * hostname to derive from; track-ui is a browser-only SPA, so that value is
 * only ever unused.
 */
export function defaultAuthUiUrl(): string {
  const host = currentHostname();
  return host === null ? DEV_ACCOUNT_ORIGIN : accountOriginForHost(host);
}
