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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * This browser's device id is kept per account: the next account signed in
 * here registers a device of its own, never the previous account's. The one
 * id an older build kept for the whole browser is taken up only by the
 * account it was kept for.
 */

const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';
const BROWSER_WIDE = 'pingolin.track.web_device_id';

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
  };
}

describe('the web device id, one per account', () => {
  let device: typeof import('./webDevice');
  let binding: typeof import('./accountBinding');
  let posted: Array<{ device_id: string }>;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal('localStorage', memoryStorage());
    posted = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}');
      posted.push(body);
      return { ok: true, status: 201, json: async () => ({ data: { id: body.device_id } }) } as unknown as Response;
    }));
    binding = await import('./accountBinding');
    device = await import('./webDevice');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('each account registers a device of its own, and reuses it', async () => {
    binding.holdAccount(A);
    const a = await device.registerWebDevice('https://push.example/a');
    expect(a).not.toBeNull();
    expect(device.getWebDeviceId(A)).toBe(a);
    expect(await device.registerWebDevice('https://push.example/a2')).toBe(a);
    binding.holdAccount(B);
    const b = await device.registerWebDevice('https://push.example/b');
    expect(b).not.toBe(a);
    expect(device.getWebDeviceId(B)).toBe(b);
    expect(device.getWebDeviceId(A.toUpperCase()), 'any spelling').toBe(a);
    expect(posted.map((p) => p.device_id)).toEqual([a, a, b]);
  });

  it('no account held: no device registered, none read', async () => {
    expect(await device.registerWebDevice('https://push.example/x')).toBeNull();
    expect(posted).toEqual([]);
    expect(device.getWebDeviceId()).toBeNull();
  });

  it('forgetting takes the account held\'s id only', async () => {
    binding.holdAccount(A);
    await device.registerWebDevice('https://push.example/a');
    binding.holdAccount(B);
    await device.registerWebDevice('https://push.example/b');
    device.forgetWebDevice();
    expect(device.getWebDeviceId(B)).toBeNull();
    expect(device.getWebDeviceId(A)).not.toBeNull();
  });

  it('an older build\'s one id: taken up by the account it was kept for (the same last account), dropped for any other', () => {
    localStorage.setItem(BROWSER_WIDE, 'old-id');
    device.takeUpBrowserWideDeviceId(A, true);
    expect(device.getWebDeviceId(A)).toBe('old-id');
    expect(localStorage.getItem(BROWSER_WIDE)).toBeNull();

    localStorage.setItem(BROWSER_WIDE, 'old-id-2');
    device.takeUpBrowserWideDeviceId(B, false);
    expect(device.getWebDeviceId(B)).toBeNull();
    expect(localStorage.getItem(BROWSER_WIDE)).toBeNull();

    // An id of the account's own is never replaced by it.
    localStorage.setItem(BROWSER_WIDE, 'old-id-3');
    device.takeUpBrowserWideDeviceId(A, true);
    expect(device.getWebDeviceId(A)).toBe('old-id');
    expect(localStorage.getItem(BROWSER_WIDE)).toBeNull();
  });
});
