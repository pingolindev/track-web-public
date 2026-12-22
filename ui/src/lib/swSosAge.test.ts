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
 * The web's SOS relay in `public/sw.js`.
 *
 * The browser never opens an SOS; it shows the server's
 * generic notice, under two rules:
 * - an SOS sent more than 24 h ago (the phones' MAX_SOS_ALARM_AGE) is not
 *   shown, since a push service delivers to an offline browser for weeks and
 *   would raise a must-dismiss emergency long over. Only a `sent_at` that
 *   parses can drop one;
 * - an SOS carries no actions. The web shows no location
 *   and acknowledges nothing, so "View Location" and
 *   "Acknowledge" would promise what a click can't do.
 *
 * Same harness as swPushStamp.test.ts: the real service worker in a VM with a
 * stub `self`, the push handler fired directly.
 */

type Notified = { title: string; options: Record<string, unknown> };

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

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

/** Fire the push handler with a payload and return every notification it showed. */
async function push(data: Record<string, unknown>): Promise<Notified[]> {
  const { listeners, notified } = loadServiceWorker();
  const waits: Promise<unknown>[] = [];
  listeners.push({
    data: { json: () => data, text: () => JSON.stringify(data) },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  });
  await Promise.all(waits);
  return notified;
}

const sentAgo = (ms: number) => new Date(Date.now() - ms).toISOString();
const sos = (alert_type: string, extra: Record<string, unknown> = {}) => ({
  title: 'Alert',
  body: 'Tap to view details',
  alert_type,
  alert_id: '6f1c2b4e-8a3d-4c5e-9f7a-0b1c2d3e4f5a',
  circle_id: '0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a',
  ...extra,
});

describe('the web relays an SOS for a day, never longer', () => {
  for (const type of ['sos', 'emergency']) {
    it(`${type}: sent 24 h less a minute ago, it is shown, must be dismissed, and offers no actions`, async () => {
      const shown = await push(sos(type, { sent_at: sentAgo(24 * HOUR - MINUTE) }));
      expect(shown).toHaveLength(1);
      expect(shown[0].options.requireInteraction).toBe(true);
      expect(shown[0].options.actions).toEqual([]);
      expect(shown[0].options.tag).toBe(`${type}-6f1c2b4e-8a3d-4c5e-9f7a-0b1c2d3e4f5a`);
    });

    it(`${type}: sent 24 h and a minute ago, it is not shown`, async () => {
      expect(await push(sos(type, { sent_at: sentAgo(24 * HOUR + MINUTE) }))).toHaveLength(0);
    });
  }

  it('an SOS with no sent_at, or one that does not parse, is shown: never lost over a timestamp', async () => {
    expect(await push(sos('sos'))).toHaveLength(1);
    expect(await push(sos('sos', { sent_at: 'not-a-date' }))).toHaveLength(1);
  });

  it('an SOS stamped in the future is shown', async () => {
    expect(await push(sos('sos', { sent_at: sentAgo(-2 * HOUR) }))).toHaveLength(1);
  });

  it('only an SOS is bounded: a place alert sent two days ago is still shown', async () => {
    const shown = await push({ title: 'Place Alert', body: 'Tap to view', alert_type: 'place_alert', sent_at: sentAgo(48 * HOUR) });
    expect(shown).toHaveLength(1);
  });

  it('the other types keep their actions', async () => {
    const [inactivity] = await push({ title: 'x', body: 'y', alert_type: 'inactivity', sent_at: sentAgo(MINUTE) });
    expect((inactivity.options.actions as unknown[]).length).toBeGreaterThan(0);
  });
});
