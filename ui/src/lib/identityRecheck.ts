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
 * When this page looks again at the identities from before a password
 * reset: a restore done in the account page reaches a running page without
 * a reload.
 *
 * Two triggers ask (`request`): auth's nudge, which the service worker passes
 * on for a browser that allowed notifications, and the page becoming visible
 * while a circle here is still locked since a reset (the nudge is best effort,
 * and most tabs have no server channel at all). Whatever asks, and however
 * often:
 *  - at most one look every `windowMs` (3 minutes); the load at page start is
 *    not counted;
 *  - never two at once;
 *  - an ask that arrives while one runs, or inside the window, leaves one
 *    pending look for the end of the window, so a restore made just after the
 *    last look is still picked up, and a flood still costs one request per
 *    window.
 * `onOpened` runs only when something new opened.
 */
export interface IdentityRechecker {
  request(): void;
  /** Sign-out, or the page going away: nothing pending survives it. */
  reset(): void;
}

export function createIdentityRechecker(opts: {
  recheck: () => Promise<number>;
  onOpened: (count: number) => void;
  windowMs?: number;
  now?: () => number;
}): IdentityRechecker {
  const windowMs = opts.windowMs ?? 3 * 60_000;
  const now = opts.now ?? (() => Date.now());
  let lastAt: number | null = null;
  let running = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    running = true;
    lastAt = now();
    void opts.recheck()
      .then((count) => {
        if (count > 0) opts.onOpened(count);
      })
      .catch(() => {})
      .finally(() => {
        running = false;
        if (pending) {
          pending = false;
          request();
        }
      });
  };

  const request = () => {
    if (running) {
      pending = true;
      return;
    }
    const wait = lastAt === null ? 0 : lastAt + windowMs - now();
    if (wait <= 0) {
      run();
      return;
    }
    pending = true;
    if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        if (!pending) return;
        pending = false;
        request();
      }, wait);
    }
  };

  return {
    request,
    reset() {
      pending = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      lastAt = null;
    },
  };
}
