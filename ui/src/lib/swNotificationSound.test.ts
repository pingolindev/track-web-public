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
 * The service worker's sounds (public/sw.js): a follow-up to "Notify my circle" never sounds, the
 * alarm always does, and a kind this browser muted shows without a sound. The mute is read from
 * IndexedDB, here a small stand-in. Same harness as swSosAge.test.ts.
 */

type Notified = { title: string; options: Record<string, unknown> };

/** A stand-in for IndexedDB holding one record (or nothing), as the page writes it. */
function fakeIndexedDb(record: unknown, opened: string[]) {
  return {
    open: (name: string) => {
      opened.push(name);
      const request: Record<string, unknown> = {};
      setTimeout(() => {
        request.result = {
          objectStoreNames: { contains: () => true },
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const got: Record<string, unknown> = {};
                setTimeout(() => {
                  got.result = record;
                  (got.onsuccess as () => void)?.();
                });
                return got;
              },
            }),
          }),
          close: () => {},
        };
        (request.onsuccess as () => void)?.();
      });
      return request;
    },
  };
}

async function push(data: Record<string, unknown>, indexedDB?: unknown): Promise<Notified[]> {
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
    indexedDB,
  };
  const context = vm.createContext({
    self, clients: self.clients, console: { log: () => {}, warn: () => {}, error: () => {} }, Intl, Date, URL, isNaN,
    setTimeout,
  });
  vm.runInContext(source, context);
  const waits: Promise<unknown>[] = [];
  listeners.push({
    data: { json: () => data, text: () => JSON.stringify(data) },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  });
  await Promise.all(waits);
  return notified;
}

const alert = (alert_type: string) => ({
  title: 'Alert', body: 'Tap to view', alert_type, alert_id: '6f1c2b4e-8a3d-4c5e-9f7a-0b1c2d3e4f5a',
  circle_id: '0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a',
});

describe('service worker: sounds', () => {
  it('the follow-ups to "Notify my circle" never sound, as on the phones', async () => {
    for (const type of ['sos_acknowledged', 'sos_resolved']) {
      const [shown] = await push(alert(type));
      expect(shown.options.silent, type).toBe(true);
    }
  });

  it('a kind this browser muted shows without a sound; another kind sounds', async () => {
    const opened: string[] = [];
    const idb = fakeIndexedDb({ v: 1, muted: ['place_alert', 'check_in'] }, opened);
    expect((await push(alert('place_alert_enter'), idb))[0].options.silent).toBe(true);
    expect((await push(alert('check_in'), idb))[0].options.silent).toBe(true);
    expect((await push(alert('destination_arrival'), idb))[0].options.silent).toBeUndefined();
    expect(opened.every((name) => name === 'track-notification-sounds')).toBe(true);
  });

  it('the alarm sounds whatever is stored', async () => {
    const idb = fakeIndexedDb({ v: 1, muted: ['sos', 'place_alert'] }, []);
    for (const type of ['sos', 'emergency']) {
      const [shown] = await push(alert(type), idb);
      expect(shown.options.silent, type).toBeUndefined();
    }
  });

  it('nothing stored, a record of another version, or no IndexedDB: every kind sounds', async () => {
    expect((await push(alert('place_alert_enter'), fakeIndexedDb(undefined, [])))[0].options.silent).toBeUndefined();
    expect((await push(alert('place_alert_enter'), fakeIndexedDb({ v: 2, muted: ['place_alert'] }, [])))[0]
      .options.silent).toBeUndefined();
    expect((await push(alert('place_alert_enter')))[0].options.silent).toBeUndefined();
  });
});
