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

// The circle's member locations follow the open map's rhythm
// (lib/visibleRefresh): the real store's startPolling, with the network and
// crypto mocked as in locations.replayGuard.test.ts, a stand-in `document` for
// the tab's visibility, and fake timers. What is counted is requests to
// /locations/latest.

const CIRCLE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const { apiGetMock } = vi.hoisted(() => ({ apiGetMock: vi.fn() }));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  hasSessionKey: () => true,
  importSessionKey: () => {},
  decryptData: (_c: string, p: { ciphertext: string }) => p.ciphertext,
  decryptDataV2: (_c: string, p: { ciphertext: string }) => p.ciphertext,
  envelopeDecryptData: (_c: string, p: { ciphertext: string }) => p.ciphertext,
  decryptWithSessionKey: (_c: string, _id: string, p: { ciphertext: string }) => p.ciphertext,
  tryDecryptLocationV3: () => null,
  tryDecryptLocationV3WithSessionKey: () => null,
  tryEnvelopeDecryptLocationV3: () => null,
  openLocationPayload: (_c: string, p: { ciphertext: string }) => ({ json: p.ciphertext, keyVersion: 1, senderVerified: false }),
  decryptDataV2Opened: (_c: string, p: { ciphertext: string }) => ({ text: p.ciphertext, keyVersion: 1 }),
  isCurrentKeyVersion: () => true,
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

import { locationsStore } from './locations';

/** The tab, as far as the store can tell. */
const tab = {
  visibilityState: 'visible',
  listeners: new Set<() => void>(),
  addEventListener(_type: string, l: () => void) {
    this.listeners.add(l);
  },
  removeEventListener(_type: string, l: () => void) {
    this.listeners.delete(l);
  },
  become(state: 'visible' | 'hidden') {
    this.visibilityState = state;
    for (const l of [...this.listeners]) l();
  },
};

const latestCalls = () =>
  apiGetMock.mock.calls.filter(([url]) => String(url).endsWith(`/circles/${CIRCLE}/locations/latest`)).length;

describe('the member-location poll runs only while the tab is visible', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('document', tab);
    tab.visibilityState = 'visible';
    tab.listeners.clear();
    apiGetMock.mockReset();
    apiGetMock.mockResolvedValue({ success: true, data: { locations: [] } });
  });
  afterEach(() => {
    locationsStore.stopPolling();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('visible: at once, then every 30 s', () => {
    locationsStore.startPolling(CIRCLE);
    expect(latestCalls()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(latestCalls()).toBe(2);
    vi.advanceTimersByTime(30_000);
    expect(latestCalls()).toBe(3);
  });

  it('hidden: no request; visible again: one at once, then every 30 s', () => {
    tab.visibilityState = 'hidden';
    locationsStore.startPolling(CIRCLE);
    vi.advanceTimersByTime(5 * 60_000);
    expect(latestCalls()).toBe(0);
    tab.become('visible');
    expect(latestCalls()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(latestCalls()).toBe(2);
    tab.become('hidden');
    vi.advanceTimersByTime(5 * 60_000);
    expect(latestCalls()).toBe(2);
  });

  it('stopped: no more requests, and nothing left listening', () => {
    locationsStore.startPolling(CIRCLE);
    locationsStore.stopPolling();
    expect(tab.listeners.size).toBe(0);
    vi.advanceTimersByTime(5 * 60_000);
    tab.become('hidden');
    tab.become('visible');
    expect(latestCalls()).toBe(1);
  });
});
