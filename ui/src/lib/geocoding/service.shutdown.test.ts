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

import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The geocoder's database connection: one at a time; let go of when a delete or an upgrade waits on it (another tab's
 * sign-out, the forget route) or when the browser closes it; and at a sign-out (shutDown) let go of for good, with both
 * workers stopped, so the delete that follows waits on nothing and nothing is opened or written again on this page.
 */
type Options = { blocking?: () => void; terminated?: () => void; upgrade?: unknown };
const { opened, openDB } = vi.hoisted(() => {
  const opened: Array<{ options: Options; close: ReturnType<typeof vi.fn> }> = [];
  const openDB = vi.fn(async (_name: string, _version: number, options: Options) => {
    const close = vi.fn();
    opened.push({ options, close });
    // A list of well-known places kept from an earlier visit: opening it starts the landmark worker.
    const get = async (_store: string, key: string) => (key === 'landmarks-1' ? { data: new ArrayBuffer(8), version: 'x' } : undefined);
    return { close, get, put: async () => {}, delete: async () => {}, count: async () => 0, getAllKeys: async () => [] };
  });
  return { opened, openDB };
});
vi.mock('idb', () => ({ openDB }));
vi.mock('../../stores/config', () => ({ getGeocodingCdnUrl: () => 'https://cdn.test' }));

const workers: Array<{ terminate: ReturnType<typeof vi.fn> }> = [];
class FakeWorker {
  terminate = vi.fn();
  private listeners = new Set<(e: { data: unknown }) => void>();
  constructor() { workers.push(this); }
  addEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.add(fn); }
  removeEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.delete(fn); }
  postMessage(msg: { type: string; requestId?: string }) {
    const data = msg.type === 'initAbsurdSql' ? { type: 'absurdSqlReady' } : { type: 'error', message: msg.type, requestId: msg.requestId };
    queueMicrotask(() => { for (const fn of [...this.listeners]) fn({ data }); });
  }
}
vi.stubGlobal('Worker', FakeWorker);
vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });

type Service = typeof import('./service').geocodingService;
let service: Service;
beforeEach(async () => {
  opened.length = 0;
  openDB.mockClear();
  workers.length = 0;
  vi.resetModules();
  service = (await import('./service')).geocodingService;
});

describe('the database connection', () => {
  it('is opened once, however many ask at the same moment', async () => {
    await Promise.all([service.init(), service.init(), service.loadLandmarks(1, false)]);
    expect(openDB).toHaveBeenCalledTimes(1);
  });

  it('is let go of when a delete or an upgrade waits on it, and opened again on next use', async () => {
    await service.init();
    opened[0].options.blocking!();
    expect(opened[0].close).toHaveBeenCalledTimes(1);
    await service.loadLandmarks(1, false);
    expect(openDB).toHaveBeenCalledTimes(2);
  });

  it('closed by the browser, is not used again: the next use opens another', async () => {
    await service.init();
    opened[0].options.terminated!();
    await service.loadLandmarks(1, false);
    expect(openDB).toHaveBeenCalledTimes(2);
  });
});

describe('a sign-out (shutDown)', () => {
  it('lets go of the database and stops both workers, and nothing opens or starts again on this page', async () => {
    await service.init();
    await service.ensureTileAndNeighborsLoaded('9q8y').catch(() => {});
    await service.loadLandmarks(1, false);
    const started = workers.length;
    // The search worker and the landmark worker.
    expect(started).toBe(2);
    service.shutDown();
    expect(opened[0].close).toHaveBeenCalledTimes(1);
    expect(workers.every((w) => w.terminate.mock.calls.length === 1)).toBe(true);
    expect(service.isShutDown()).toBe(true);
    await service.init();
    expect(await service.loadLandmarks(1, true)).toBe(false);
    expect(await service.ensureTileLoaded('9q8y')).toBe(false);
    expect(await service.searchCities('berlin', 5, true)).toEqual([]);
    expect(openDB).toHaveBeenCalledTimes(1);
    expect(workers.length).toBe(started);
  });

  it('while the database was opening: the connection is closed as it arrives, not kept', async () => {
    let release!: () => void;
    openDB.mockImplementationOnce(async (_n: string, _v: number, options: Options) => {
      await new Promise<void>((r) => { release = r; });
      const close = vi.fn();
      opened.push({ options, close });
      return { close } as never;
    });
    const starting = service.init();
    service.shutDown();
    release();
    await starting;
    expect(opened[0].close).toHaveBeenCalledTimes(1);
    expect(await service.loadLandmarks(1, false)).toBe(false);
  });
});
