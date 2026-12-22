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
 * The entry. `/forget-account` runs on its own, before and instead of the
 * app: no sign-in check, no request, no app module whose loading writes
 * storage or registers anything. Every other path loads the app, with its
 * two early hints first. The hints are here and not in index.html, which
 * every path is served: there, the route's page would make a request of its
 * own.
 */

/** A resource hint for the app, added before it loads. */
function hint(rel: 'preconnect' | 'preload', href: string, as?: string): void {
  const link = document.createElement('link');
  link.rel = rel;
  link.href = href;
  if (as) link.as = as;
  // `crossorigin` is needed: without it Chrome refuses to reuse the preload
  // ("request credentials mode does not match") and you get two /api/config
  // requests instead of one. Against a same-origin endpoint with no CORS
  // headers, bare and use-credentials both double-fetch, anonymous is reused.
  link.crossOrigin = 'anonymous';
  document.head.appendChild(link);
}

if (window.location.pathname === '/forget-account') {
  void import('./forgetAccountRoute').then((route) => route.runForgetAccount());
} else {
  // Tiles/styles/sprites/glyphs host. The browser can't discover it until
  // /api/config resolves, which waits on the app evaluating; that cost ~200 ms
  // of DNS+TCP+TLS on the path to first tile. See stores/config.ts.
  hint('preconnect', 'https://pmtiles.pingolin.com');
  // /api/config gates the whole map chain: the style URL comes from it, and its
  // fetch sits at module scope in stores/config.ts, so it can't even start
  // until the app has downloaded AND evaluated. This starts it beside that.
  hint('preload', '/api/config', 'fetch');
  void import('./main');
}
