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
 * After "Couldn't turn on notifications just now. Track will try again by
 * itself." (permission granted, the subscription failed), the page does try
 * again by itself: on the next 'online' or focus, until one works or
 * permission is withdrawn. Driven through the real
 * `retryPushSubscriptionLater` with an event target.
 */

const load = async () => {
  vi.resetModules();
  return import('./webpush');
};

let target: EventTarget;
let calls: number;
let answers: boolean[];
let granted: NotificationPermission | null;

const deps = () => ({
  target,
  permission: () => granted,
  ensure: async () => {
    calls++;
    const next = answers.shift();
    if (next === undefined) throw new Error('down');
    return next;
  },
});
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  target = new EventTarget();
  calls = 0;
  answers = [];
  granted = 'granted';
});

describe('the push subscription tries again by itself', () => {
  it('back online: tries; once it works, stops listening', async () => {
    const { retryPushSubscriptionLater } = await load();
    answers = [true];
    retryPushSubscriptionLater(deps());
    expect(calls).toBe(0);
    target.dispatchEvent(new Event('online'));
    await settle();
    expect(calls).toBe(1);
    target.dispatchEvent(new Event('online'));
    target.dispatchEvent(new Event('focus'));
    await settle();
    expect(calls).toBe(1);
  });

  it('focus too; a try that fails or throws leaves the next event to try again', async () => {
    const { retryPushSubscriptionLater } = await load();
    answers = [false];
    retryPushSubscriptionLater(deps());
    target.dispatchEvent(new Event('focus'));
    await settle();
    expect(calls).toBe(1);
    // answers is empty now: this try throws.
    target.dispatchEvent(new Event('online'));
    await settle();
    expect(calls).toBe(2);
    answers = [true];
    target.dispatchEvent(new Event('focus'));
    await settle();
    expect(calls).toBe(3);
    target.dispatchEvent(new Event('focus'));
    await settle();
    expect(calls).toBe(3);
  });

  it('permission withdrawn: stops without trying', async () => {
    const { retryPushSubscriptionLater } = await load();
    retryPushSubscriptionLater(deps());
    granted = 'denied';
    target.dispatchEvent(new Event('online'));
    await settle();
    granted = 'granted';
    answers = [true];
    target.dispatchEvent(new Event('online'));
    await settle();
    expect(calls).toBe(0);
  });

  it('one try at a time, and one retry per page', async () => {
    const { retryPushSubscriptionLater } = await load();
    let release: (ok: boolean) => void = () => {};
    let n = 0;
    const slow = { ...deps(), ensure: () => { n++; return new Promise<boolean>((r) => { release = r; }); } };
    const stop = retryPushSubscriptionLater(slow);
    expect(retryPushSubscriptionLater(slow)).toBe(stop);
    target.dispatchEvent(new Event('online'));
    target.dispatchEvent(new Event('focus'));
    await settle();
    expect(n).toBe(1);
    release(true);
    await settle();
    target.dispatchEvent(new Event('online'));
    await settle();
    expect(n).toBe(1);
  });
});
