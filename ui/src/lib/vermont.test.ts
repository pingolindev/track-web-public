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

import { describe, expect, it } from 'vitest';
import {
  checkVermont,
  forgetVermont,
  isVermontMinor,
  lastAnswer,
  regionUrl,
  setVermontReport,
  vermontReport,
} from './vermont';

/** An in-memory Storage. */
function memory(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, String(v)),
  };
}

function answering(vermont: unknown, counter: { n: number }, ok = true): typeof fetch {
  return (async () => {
    counter.n += 1;
    return new Response(JSON.stringify({ vermont }), { status: ok ? 200 : 503 });
  }) as unknown as typeof fetch;
}

describe('the region Worker for this site', () => {
  it('is prod for pingolin.com, dev for pingolindev.com, none elsewhere', () => {
    expect(regionUrl('track.pingolin.com')).toBe('https://region.pingolin.com/v1/vermont');
    expect(regionUrl('track.pingolindev.com')).toBe('https://region.pingolindev.com/v1/vermont');
    expect(regionUrl('localhost')).toBeNull();
    expect(regionUrl('pingolin.com.example.net')).toBeNull();
  });
});

describe('checkVermont', () => {
  const host = 'track.pingolindev.com';

  it('keeps the answer and asks at most every 30 minutes', async () => {
    const storage = memory();
    const calls = { n: 0 };
    expect(await checkVermont({ storage, host, now: 1_000, fetchImpl: answering(true, calls) })).toBe(true);
    expect(lastAnswer(storage)).toEqual({ vermont: true, checkedAt: 1_000 });
    expect(await checkVermont({ storage, host, now: 1_000 + 29 * 60_000, fetchImpl: answering(false, calls) })).toBe(true);
    expect(calls.n).toBe(1);
    expect(await checkVermont({ storage, host, now: 1_000 + 31 * 60_000, fetchImpl: answering(false, calls) })).toBe(false);
    expect(calls.n).toBe(2);
    expect(await checkVermont({ storage, host, now: 1_000 + 32 * 60_000, force: true, fetchImpl: answering(true, calls) })).toBe(true);
    expect(calls.n).toBe(3);
  });

  it("can't tell: the last answer stands; never known: not in Vermont", async () => {
    const storage = memory();
    const calls = { n: 0 };
    expect(await checkVermont({ storage, host, fetchImpl: answering(true, calls, false) })).toBe(false);
    await checkVermont({ storage, host, now: 0, fetchImpl: answering(true, calls) });
    const offline = (async () => {
      throw new TypeError('offline');
    }) as unknown as typeof fetch;
    expect(await checkVermont({ storage, host, now: 60 * 60_000, fetchImpl: offline })).toBe(true);
    expect(await checkVermont({ storage, host, now: 90 * 60_000, fetchImpl: answering('yes', calls) })).toBe(true);
    expect(await checkVermont({ storage, host: 'localhost', force: true, fetchImpl: answering(false, calls) })).toBe(true);
  });
});

describe('what a subscription carries', () => {
  it('is the last answer for a minor and nothing for anyone else', async () => {
    const storage = memory();
    setVermontReport(false, storage);
    expect(vermontReport()).toBeUndefined();
    setVermontReport(true, storage);
    expect(vermontReport()).toBe(false);
    await checkVermont({ storage, host: 'track.pingolin.com', fetchImpl: answering(true, { n: 0 }) });
    setVermontReport(true, storage);
    expect(vermontReport()).toBe(true);
    expect(isVermontMinor(true, storage)).toBe(true);
    expect(isVermontMinor(false, storage)).toBe(false);
    forgetVermont(storage);
    expect(lastAnswer(storage)).toBeNull();
    expect(isVermontMinor(true, storage)).toBe(false);
  });
});
