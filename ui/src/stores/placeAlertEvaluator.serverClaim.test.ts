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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The same place crossing, notified twice.
//
// Web evaluates place alerts locally, from locations it decrypts, and the server
// evaluates shared places and sends a push. Both raise a notification for the
// one crossing. `claimServerPlaceCrossing` is the guard for that.
//
// The service worker can't simply call it, for two reasons:
//
//  1. The worker cannot read the answer. The ledger it would have to consult is
//     in-memory on purpose (`lib/placeAlertLedger.ts` refuses to persist rows
//     that say "member X was at place Y at 18:05"), and a worker cannot read
//     page memory. So it asks the page over a MessageChannel, which is
//     what `listenForServerCrossingClaims` answers.
//  2. The claim needs the place id and the member id, and the guard's
//     answer for "a notification I cannot identify" is always to show. Both
//     fields are on the web-push envelope.
//
// These cover the page's half: the reply, both arrival orders, and that nothing
// here can swallow an alert.

const { placesMock } = vi.hoisted(() => ({ placesMock: { places: () => [] } }));

vi.mock('./places', () => ({ placesStore: placesMock }));
vi.mock('./placeAlerts', () => ({ placeAlertsStore: { alerts: () => [] } }));
vi.mock('./notifications', () => ({ notificationsStore: { showToast: vi.fn() } }));

import { listenForServerCrossingClaims } from './placeAlertEvaluator';
import { claim, clearLedger, alreadySurfacedNearby } from '../lib/placeAlertLedger';
import { CROSS_PATH_DEDUPE_WINDOW_MS } from '../lib/placeAlertRules';

const PLACE = 'place-1';
const MEMBER = 'member-1';

/** The message the service worker posts, and a port that captures the reply. */
function ask(crossing: { placeId?: string; userId?: string; isArrival?: boolean }) {
  const replies: Array<{ show: boolean }> = [];
  const port = { postMessage: (v: { show: boolean }) => replies.push(v) };
  listener!({
    data: { type: 'place-alert-claim', crossing },
    ports: [port],
  } as unknown as MessageEvent);
  return replies;
}

let listener: ((event: MessageEvent) => void) | null = null;

beforeEach(() => {
  clearLedger();
  listener = null;
  vi.stubGlobal('navigator', {
    serviceWorker: {
      addEventListener: (type: string, fn: (event: MessageEvent) => void) => {
        if (type === 'message') listener = fn;
      },
    },
  });
  listenForServerCrossingClaims();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearLedger();
});

describe('the service worker asking whether a crossing was already shown', () => {
  it('registers a listener at all', () => {
    expect(listener, 'nothing is listening, so the SW always times out and always shows').not.toBeNull();
  });

  it('says do-not-show when the page already surfaced this crossing locally', () => {
    // The local evaluator surfaced it a moment ago.
    const now = Date.now();
    expect(claim({ placeId: PLACE, userId: MEMBER, transition: 'enter', crossedAt: now }, 'local', now, false)).toBe(true);

    const replies = ask({ placeId: PLACE, userId: MEMBER, isArrival: true });

    expect(replies, 'the SW is waiting on a reply; silence means it shows').toHaveLength(1);
    expect(
      replies[0].show,
      'the page already raised this crossing locally, so showing the server copy too is the ' +
        'duplicate notification claimServerPlaceCrossing exists to prevent',
    ).toBe(false);
  });

  it('says do-not-show when the page showed it a moment ago from an older position', () => {
    // The phone was offline, or the tab hidden: the crossing is ten minutes old, the notification is not.
    const now = Date.now();
    claim({ placeId: PLACE, userId: MEMBER, transition: 'enter', crossedAt: now - 10 * 60_000 }, 'local', now, false);
    expect(ask({ placeId: PLACE, userId: MEMBER, isArrival: true })[0].show).toBe(false);
  });

  it('says show when the page showed one like it longer ago: they came back', () => {
    const then = Date.now() - 10 * 60_000;
    claim({ placeId: PLACE, userId: MEMBER, transition: 'enter', crossedAt: then }, 'local', then, false);
    expect(ask({ placeId: PLACE, userId: MEMBER, isArrival: true })[0].show).toBe(true);
  });

  it('says show when the page only noted an old crossing without showing it', () => {
    const now = Date.now();
    claim({ placeId: PLACE, userId: MEMBER, transition: 'enter', crossedAt: now - 3 * 60 * 60_000 }, 'local', now, true);
    expect(ask({ placeId: PLACE, userId: MEMBER, isArrival: true })[0].show).toBe(true);
  });

  it('says show when nothing local has surfaced it', () => {
    expect(ask({ placeId: PLACE, userId: MEMBER, isArrival: true })[0].show).toBe(true);
  });

  it('claims the crossing when it allows it, so the local path cannot re-show it', () => {
    const replies = ask({ placeId: PLACE, userId: MEMBER, isArrival: true });
    expect(replies[0].show).toBe(true);

    // The guard has to hold in either arrival order: server first, then the
    // local evaluator reaching the matching location.
    expect(
      alreadySurfacedNearby(PLACE, MEMBER, 'enter', 'server', Date.now(), CROSS_PATH_DEDUPE_WINDOW_MS),
      'the server path was allowed to show but recorded nothing, so the local evaluator will ' +
        'raise the same crossing again a moment later',
    ).toBe(true);
  });

  it('does not let one direction suppress the other', () => {
    const now = Date.now();
    claim({ placeId: PLACE, userId: MEMBER, transition: 'enter', crossedAt: now }, 'local', now, false);

    expect(
      ask({ placeId: PLACE, userId: MEMBER, isArrival: false })[0].show,
      'an arrival was shown locally; a DEPARTURE is a different crossing and must still notify',
    ).toBe(true);
  });

  it('does not let one member suppress another', () => {
    const now = Date.now();
    claim({ placeId: PLACE, userId: MEMBER, transition: 'enter', crossedAt: now }, 'local', now, false);

    expect(
      ask({ placeId: PLACE, userId: 'member-2', isArrival: true })[0].show,
      'a circle-wide alert covers everybody; one member arriving must not suppress another',
    ).toBe(true);
  });

  it('shows a crossing it cannot identify rather than swallowing it', () => {
    for (const crossing of [
      { placeId: undefined, userId: MEMBER, isArrival: true },
      { placeId: PLACE, userId: undefined, isArrival: true },
      {},
    ]) {
      expect(
        ask(crossing)[0].show,
        'an unidentifiable crossing must be shown — a duplicate is recoverable, a swallowed ' +
          'place alert is not',
      ).toBe(true);
    }
  });

  it('ignores messages that are not claims, and claims with no reply port', () => {
    const replies: unknown[] = [];
    const port = { postMessage: (v: unknown) => replies.push(v) };
    listener!({ data: { type: 'something-else' }, ports: [port] } as unknown as MessageEvent);
    listener!({ data: null, ports: [port] } as unknown as MessageEvent);
    expect(replies).toHaveLength(0);

    // A claim with no port must not throw: the SW would still be waiting.
    expect(() =>
      listener!({ data: { type: 'place-alert-claim', crossing: {} }, ports: [] } as unknown as MessageEvent),
    ).not.toThrow();
  });
});
