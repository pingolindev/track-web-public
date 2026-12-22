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

import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { readCode } from './readCode.fixture';

/**
 * Drives `public/sw.js`'s `pushsubscriptionchange` handler directly.
 *
 * That handler is the only thing that re-registers a
 * browser after its push service rotates keys, so it has
 * to encode the new keys as `/api/v1/push/subscribe`
 * takes them ("must be base64url (RFC 8291)"; `btoa()`
 * gives standard base64, with `+`, `/` and `=`, and a
 * 400), and has to look at the response.
 *
 * On a refusal the browser must not keep its subscription object: with no server
 * row behind it, web push for that browser would be over, silently.
 *
 * A real `pushManager.subscribe()` cannot run in headless Chromium (no GCM
 * backend), so this loads the real service worker into a VM and fires the real
 * handler.
 */

/** Bytes chosen so standard base64 of them contains `+` and `/`. */
const AWKWARD = [0xfb, 0xff, 0xbf];
const p256dhBytes = Array.from({ length: 65 }, (_, i) => AWKWARD[i % 3]);
const authBytes = Array.from({ length: 16 }, (_, i) => AWKWARD[i % 3]);

interface SubscribeCall {
  url: string;
  body: { endpoint: string; keys: { p256dh: string; auth: string }; user_agent: string };
}

interface Run {
  subscribeCalls: SubscribeCall[];
  unsubscribeCalls: number;
  errors: string[];
}

/**
 * Load sw.js and fire `pushsubscriptionchange`.
 *
 * `subscribeStatus` is what `/api/v1/push/subscribe` answers: 201 when it takes
 * the key, 400 when it refuses it.
 */
async function resubscribe(subscribeStatus: number): Promise<Run> {
  const source = readCode(resolve(__dirname, '../../public/sw.js'));
  const listeners: Record<string, (event: unknown) => void> = {};
  const run: Run = { subscribeCalls: [], unsubscribeCalls: 0, errors: [] };

  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/rotated-endpoint',
    getKey: (name: string) =>
      Uint8Array.from(name === 'p256dh' ? p256dhBytes : authBytes).buffer,
    unsubscribe: () => {
      run.unsubscribeCalls += 1;
      return Promise.resolve(true);
    },
  };

  const fetchStub = (url: string, init?: { body?: string }) => {
    if (url.includes('vapid-public-key')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' } }),
      });
    }
    if (url.includes('/push/subscribe')) {
      run.subscribeCalls.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return Promise.resolve({ ok: subscribeStatus < 400, status: subscribeStatus });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  const self: Record<string, unknown> = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners[type] = fn;
    },
    registration: {
      showNotification: () => Promise.resolve(),
      pushManager: { subscribe: () => Promise.resolve(subscription) },
    },
    skipWaiting: () => {},
    clients: { claim: () => {}, matchAll: () => Promise.resolve([]) },
    location: { origin: 'https://track.pingolindev.com' },
  };

  const context = vm.createContext({
    self,
    clients: self.clients,
    console: {
      warn: () => {},
      error: (...a: unknown[]) => run.errors.push(a.join(' ')),
    },
    fetch: fetchStub,
    navigator: { userAgent: 'Mozilla/5.0 (test)' },
    btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
    Intl,
    Date,
    URL,
    isNaN,
  });
  vm.runInContext(source, context);

  const waits: Promise<unknown>[] = [];
  listeners.pushsubscriptionchange({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
  await Promise.all(waits);

  return run;
}

describe('sw.js re-subscribes in a form the server accepts', () => {
  it('sends base64url keys, not the standard base64 the server rejects', async () => {
    const run = await resubscribe(201);

    expect(run.subscribeCalls).toHaveLength(1);
    const { p256dh, auth } = run.subscribeCalls[0].body.keys;

    // The three characters `validate_subscription_key` refuses outright.
    for (const [field, value] of Object.entries({ p256dh, auth })) {
      expect(value, `${field} must not contain +`).not.toContain('+');
      expect(value, `${field} must not contain /`).not.toContain('/');
      expect(value, `${field} must not be padded`).not.toContain('=');
    }

    // Not merely "no forbidden characters" but the right bytes, in
    // base64url. A key that is clean but wrong decodes to the wrong point
    // and fails at message-build time instead, which looks identical from
    // here.
    expect(p256dh).toBe(Buffer.from(p256dhBytes).toString('base64url'));
    expect(auth).toBe(Buffer.from(authBytes).toString('base64url'));

    // Negative control: those bytes really do produce the forbidden characters
    // under `btoa()`, so the assertions above can fail.
    expect(Buffer.from(p256dhBytes).toString('base64')).toMatch(/[+/=]/);
  });

  it('does not report success when the server refused', async () => {
    const run = await resubscribe(400);

    expect(run.errors.join('\n')).toContain('Failed to re-subscribe');
  });

  it('drops the subscription the server refused, so the app rebuilds it', async () => {
    // Left in place, `getSubscription()` keeps handing back a live-looking
    // object that no server row matches, and a rejected re-subscription would
    // last.
    const run = await resubscribe(400);
    expect(run.unsubscribeCalls).toBe(1);
  });

  it('keeps the subscription the server accepted', async () => {
    const run = await resubscribe(201);
    expect(run.unsubscribeCalls).toBe(0);
    expect(run.errors).toEqual([]);
  });
});
