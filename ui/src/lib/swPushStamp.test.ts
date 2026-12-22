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

import { describe, it, expect, beforeAll } from 'vitest';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { readCode } from './readCode.fixture';

/**
 * Drives `public/sw.js`'s push handler directly.
 *
 * A genuine `pushManager.subscribe()` cannot run in headless Chromium, which
 * fails with "Registration failed: permission denied" (no GCM backend). So
 * this loads the real service worker into a VM with a stub `self`, fires the
 * push handler, and asserts what it hands to showNotification. Everything
 * except the push service itself is exercised.
 *
 * What it guards: the stamp must reach place and destination alerts, must NOT
 * touch an SOS banner, and must never cost the user the notification when a
 * date fails to parse.
 */

type Notified = { title: string; options: Record<string, unknown> };

function loadServiceWorker() {
  const source = readCode(resolve(__dirname, '../../public/sw.js'));
  const listeners: Record<string, (event: unknown) => void> = {};
  const notified: Notified[] = [];

  const self: Record<string, unknown> = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners[type] = fn;
    },
    registration: {
      showNotification: (title: string, options: Record<string, unknown>) => {
        notified.push({ title, options });
        return Promise.resolve();
      },
    },
    skipWaiting: () => {},
    clients: { claim: () => {}, matchAll: () => Promise.resolve([]) },
    location: { origin: 'https://track.pingolindev.com' },
  };

  const context = vm.createContext({
    self,
    clients: self.clients,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Intl,
    Date,
    URL,
    isNaN,
  });
  vm.runInContext(source, context);

  return { listeners, notified };
}

/** Fire the push handler with a payload and return what it displayed. */
async function push(data: Record<string, unknown>): Promise<Notified> {
  const { listeners, notified } = loadServiceWorker();
  const waits: Promise<unknown>[] = [];
  listeners.push({
    data: { json: () => data, text: () => JSON.stringify(data) },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  });
  await Promise.all(waits);
  expect(notified).toHaveLength(1);
  return notified[0];
}

describe('service worker push stamping', () => {
  let sentAt: string;

  beforeAll(() => {
    sentAt = '2026-07-29T02:49:21Z';
  });

  it('stamps a place alert with a short date and time', async () => {
    const { options } = await push({
      title: 'Place Alert',
      body: 'Tap to view',
      alert_type: 'place_alert',
      sent_at: sentAt,
    });

    // Shape, not literal: rendering is locale dependent (d/M ordering, 24h).
    expect(options.body).toMatch(/^Tap to view · [\d./-]+, .*\d/);
  });

  it('stamps destination alerts too', async () => {
    for (const alert_type of ['destination_shared', 'destination_arrival', 'route_arrival']) {
      const { options } = await push({ title: 'x', body: 'Tap to view', alert_type, sent_at: sentAt });
      expect(options.body, alert_type).toMatch(/·/);
    }
  });

  it('leaves an SOS banner alone', async () => {
    // Sent a minute ago: an SOS older than a day is not shown at all (swSosAge.test.ts).
    const { options } = await push({
      title: 'SOS Alert!',
      body: 'Someone needs help',
      alert_type: 'sos',
      sent_at: new Date(Date.now() - 60_000).toISOString(),
    });

    expect(options.body).toBe('Someone needs help');
  });

  it('renders the SENT time, not the time the push was received', async () => {
    const a = await push({ body: 'Tap to view', alert_type: 'place_alert', sent_at: '2026-07-29T02:49:21Z' });
    const b = await push({ body: 'Tap to view', alert_type: 'place_alert', sent_at: '2026-07-28T02:49:21Z' });

    // A day apart in the payload must render differently; if the handler
    // ignored sent_at and used Date.now(), both would be identical.
    expect(a.options.body).not.toBe(b.options.body);
  });

  it('falls back to receipt time when sent_at is absent', async () => {
    const { options } = await push({ body: 'Tap to view', alert_type: 'place_alert' });
    expect(options.body).toMatch(/^Tap to view · /);
  });

  it('still shows the notification when sent_at is garbage', async () => {
    const { options } = await push({
      body: 'Tap to view',
      alert_type: 'place_alert',
      sent_at: 'not-a-date',
    });

    // Never cost the user the notification over a timestamp.
    expect(options.body).toMatch(/^Tap to view/);
  });
});
