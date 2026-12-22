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

/**
 * A browser subscription is not evidence that the server can reach it.
 *
 * track-backend deactivates a web-push subscription after three failed sends,
 * and a timeout counts (`send_web_push_to_user`). Nothing about that reaches the
 * browser: `pushManager.getSubscription()` keeps returning the same live-looking
 * object. So `ensurePushSubscription` re-POSTs `/api/v1/push/subscribe` even
 * when it finds one: that is the only thing that sets `is_active = TRUE,
 * failed_count = 0` (routes/web_push.rs). Otherwise a laptop asleep through
 * three alerts would lose web push until notifications were toggled off and on.
 *
 * These drive the real `ensurePushSubscription` against a stubbed
 * ServiceWorkerRegistration.
 */

interface Harness {
  subscribeCalls: { endpoint: string; keys: { p256dh: string; auth: string } }[];
  unsubscribeCalls: number;
  freshSubscribeCalls: number;
}

/** Bytes whose standard base64 contains `+` and `/`, which the server rejects. */
const AWKWARD = [0xfb, 0xff, 0xbf];
const keyBytes = (len: number) => Uint8Array.from({ length: len }, (_, i) => AWKWARD[i % 3]);

/**
 * Install the globals `webpush.ts` reaches for, with an existing subscription
 * already present, and return a freshly imported module plus what it did.
 *
 * `serverAccepts` is what `/api/v1/push/subscribe` answers.
 */
async function withExistingSubscription(serverAccepts: boolean) {
  const state: Harness = { subscribeCalls: [], unsubscribeCalls: 0, freshSubscribeCalls: 0 };

  const makeSubscription = (endpoint: string) => ({
    endpoint,
    getKey: (name: string) => keyBytes(name === 'p256dh' ? 65 : 16).buffer,
    unsubscribe: () => {
      state.unsubscribeCalls += 1;
      return Promise.resolve(true);
    },
  });

  const existing = makeSubscription('https://fcm.googleapis.com/fcm/send/existing');

  const registration = {
    pushManager: {
      getSubscription: () => Promise.resolve(existing),
      subscribe: () => {
        state.freshSubscribeCalls += 1;
        return Promise.resolve(makeSubscription('https://fcm.googleapis.com/fcm/send/fresh'));
      },
    },
  };

  vi.stubGlobal('navigator', {
    serviceWorker: { register: () => Promise.resolve(registration) },
    userAgent: 'Mozilla/5.0 (test)',
  });
  vi.stubGlobal('window', { PushManager: function () {}, Notification: { permission: 'granted' } });
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: () => Promise.resolve('granted') });
  vi.stubGlobal('fetch', (url: string, init?: { body?: string }) => {
    if (String(url).includes('vapid-public-key')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: { public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' } }),
      });
    }
    if (String(url).includes('/push/subscribe')) {
      state.subscribeCalls.push(JSON.parse(init?.body ?? '{}'));
      return Promise.resolve({
        ok: serverAccepts,
        status: serverAccepts ? 201 : 402,
        json: () => Promise.resolve({ error_code: 'premium_required_web_push' }),
      });
    }
    // registerWebDevice and anything else: succeed quietly.
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: {} }) });
  });

  // Fresh module: webpush.ts caches its ServiceWorkerRegistration and the VAPID
  // key at module scope, so a shared instance would leak one case into the next.
  vi.resetModules();
  const mod = await import('./webpush');
  return { mod, state };
}

describe('ensurePushSubscription revives a subscription the server deactivated', () => {
  beforeEach(() => {
    vi.stubGlobal('console', { ...console, log: () => {}, warn: () => {}, error: () => {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('re-POSTs a subscription this browser already holds', async () => {
    const { mod, state } = await withExistingSubscription(true);

    await expect(mod.ensurePushSubscription()).resolves.toBe(true);

    // The upsert is idempotent and it is the only thing that can set
    // is_active = TRUE, failed_count = 0 on a row the server gave up on.
    expect(state.subscribeCalls).toHaveLength(1);
    expect(state.subscribeCalls[0].endpoint).toBe(
      'https://fcm.googleapis.com/fcm/send/existing'
    );

    // Nothing was thrown away: the subscription the browser holds is fine, it
    // is the server's row that needed reviving.
    expect(state.unsubscribeCalls).toBe(0);
    expect(state.freshSubscribeCalls).toBe(0);
  });

  it('sends base64url keys, which is what the server accepts', async () => {
    const { mod, state } = await withExistingSubscription(true);
    await mod.ensurePushSubscription();

    const { p256dh, auth } = state.subscribeCalls[0].keys;
    for (const [field, value] of Object.entries({ p256dh, auth })) {
      expect(value, `${field} must be base64url`).not.toMatch(/[+/=]/);
    }
    expect(p256dh).toBe(Buffer.from(keyBytes(65)).toString('base64url'));
  });

  it('rebuilds the subscription when the server refuses the stored one', async () => {
    const { mod, state } = await withExistingSubscription(false);

    // Refused twice (the resend and then subscribeToPush's own POST), so this
    // reports failure rather than a subscription the server has no row for.
    await expect(mod.ensurePushSubscription()).resolves.toBe(false);

    expect(state.freshSubscribeCalls).toBe(1);
    // The stale one is dropped, and so is the fresh one the server also refused
    // (subscribeToPush rolls back a rejected subscription).
    expect(state.unsubscribeCalls).toBe(2);
  });
});
