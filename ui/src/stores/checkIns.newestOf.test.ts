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

import { describe, it, expect, beforeEach, vi } from 'vitest';

// readNewestCheckInOf: the read behind the countdown on a check-in rule about
// yourself. It pages the circle's check-ins by cursor, takes the member's
// newest, and answers "not known" (never a time) when a page fails or a row in
// range doesn't open.

const { apiGetMock, CIRCLE_ID, ME, OTHER } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
  ME: '11111111-1111-1111-1111-111111111111',
  OTHER: '55555555-5555-5555-5555-555555555555',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

// A row's "ciphertext" is its plaintext; "bad" doesn't open.
vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  encryptDataV2: vi.fn(),
  encryptLocationV2: vi.fn(),
  decryptDataV2: (_keyId: string, blob: { ciphertext: string }) => {
    if (blob.ciphertext === 'bad') throw new Error('does not open');
    return blob.ciphertext;
  },
  deriveUserPseudonym: vi.fn(),
}));

vi.mock('../lib/circleKeyHeal', () => ({
  ensureCircleKey: vi.fn(),
  awaitCircleKey: vi.fn(),
  notOpenHere: () => '',
}));

vi.mock('./privacy', () => ({ privacyStore: { getSettings: () => null, isPaused: () => false } }));

import { checkInsStore } from './checkIns';

const DAY = 86_400_000;
const now = new Date(Date.UTC(2026, 10, 23, 12, 0));
const today = Math.floor(now.getTime() / DAY);

let seq = 0;
/** A server row: `user` and `at` are what open; 'bad' doesn't. */
const row = (user: string, at: number | 'bad', day = Math.floor((at === 'bad' ? now.getTime() : at) / DAY)) => ({
  id: `00000000-0000-0000-0000-${String(++seq).padStart(12, '0')}`,
  circle_id: CIRCLE_ID,
  place_id: null,
  encrypted_location: null,
  encrypted_message: null,
  check_in_type: 'general',
  encrypted_user_id: { nonce: 'n', ciphertext: user },
  encrypted_device_id: { nonce: 'n', ciphertext: 'device' },
  day_bucket: day,
  encrypted_timestamp: { nonce: 'n', ciphertext: at === 'bad' ? 'bad' : String(at) },
});
const page = (rows: unknown[]) => ({ success: true, data: rows });

describe('readNewestCheckInOf', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    seq = 0;
  });

  it('takes my newest check-in and leaves the store\'s lists alone', async () => {
    const mine = now.getTime() - 2 * 3_600_000;
    apiGetMock.mockResolvedValueOnce(page([row(OTHER, now.getTime()), row(ME, mine), row(ME, mine - 3_600_000)]));
    const read = await checkInsStore.readNewestCheckInOf(CIRCLE_ID, ME, new Date(now.getTime() - DAY), now);
    expect(read).toEqual({ ok: true, newest: new Date(mine) });
    expect(apiGetMock).toHaveBeenCalledTimes(1);
    expect(apiGetMock.mock.calls[0][0]).toBe(`/api/v1/circles/${CIRCLE_ID}/check-ins?limit=100`);
    expect(checkInsStore.circleCheckIns()).toEqual([]);
  });

  it('none since the arming: newest is null, and the arming counts', async () => {
    apiGetMock.mockResolvedValueOnce(page([row(OTHER, now.getTime())]));
    const read = await checkInsStore.readNewestCheckInOf(CIRCLE_ID, ME, new Date(now.getTime() - DAY), now);
    expect(read).toEqual({ ok: true, newest: null });
  });

  it('pages on from the last row while it is still on the arming\'s day and none of mine is found', async () => {
    const full = Array.from({ length: 100 }, () => row(OTHER, now.getTime()));
    const mine = now.getTime() - 26 * 3_600_000;
    apiGetMock
      .mockResolvedValueOnce(page(full))
      .mockResolvedValueOnce(page([row(ME, mine)]));
    const read = await checkInsStore.readNewestCheckInOf(CIRCLE_ID, ME, new Date((today - 3) * DAY), now);
    expect(read).toEqual({ ok: true, newest: new Date(mine) });
    const second = new URL(`https://x${apiGetMock.mock.calls[1][0]}`).searchParams;
    expect(second.get('cursor_day_bucket')).toBe(String(full[99].day_bucket));
    expect(second.get('cursor_id')).toBe(full[99].id);
  });

  it('a failed page, or a row in range that does not open, is "not known", never a time', async () => {
    apiGetMock.mockResolvedValueOnce({ success: false, error: 'nope' });
    expect(await checkInsStore.readNewestCheckInOf(CIRCLE_ID, ME, new Date(now.getTime() - DAY), now)).toEqual({ ok: false });
    apiGetMock.mockRejectedValueOnce(new Error('offline'));
    expect(await checkInsStore.readNewestCheckInOf(CIRCLE_ID, ME, new Date(now.getTime() - DAY), now)).toEqual({ ok: false });
    apiGetMock.mockResolvedValueOnce(page([row(ME, now.getTime() - 3_600_000), row('bad', now.getTime())]));
    expect(await checkInsStore.readNewestCheckInOf(CIRCLE_ID, ME, new Date(now.getTime() - DAY), now)).toEqual({ ok: false });
  });

  it('five full pages without an answer is "not known"', async () => {
    apiGetMock.mockImplementation(async () => page(Array.from({ length: 100 }, () => row(OTHER, now.getTime()))));
    expect(await checkInsStore.readNewestCheckInOf(CIRCLE_ID, ME, new Date((today - 3) * DAY), now)).toEqual({ ok: false });
    expect(apiGetMock).toHaveBeenCalledTimes(5);
  });
});

describe('readCircleCheckInsSince', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    seq = 0;
  });

  it('keeps what opens since the window\'s day, leaves out what doesn\'t open, and leaves the store\'s lists alone', async () => {
    apiGetMock.mockResolvedValueOnce(page([
      row(ME, now.getTime() - 3_600_000),
      row('bad', now.getTime()),
      row(OTHER, now.getTime() - 40 * DAY, today - 40),
    ]));
    const read = await checkInsStore.readCircleCheckInsSince(CIRCLE_ID, new Date(now.getTime() - 30 * DAY));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.rows.map((r) => r.userId)).toEqual([ME]);
    expect(checkInsStore.circleCheckIns()).toEqual([]);
  });

  it('pages on from the last row until a short page, a page before the window, or five pages', async () => {
    const full = () => Array.from({ length: 100 }, () => row(OTHER, now.getTime()));
    apiGetMock.mockResolvedValueOnce(page(full())).mockResolvedValueOnce(page([row(ME, now.getTime())]));
    const read = await checkInsStore.readCircleCheckInsSince(CIRCLE_ID, new Date(now.getTime() - 30 * DAY));
    expect(read.ok && read.rows.length).toBe(101);
    expect(new URL(`https://x${apiGetMock.mock.calls[1][0]}`).searchParams.get('cursor_day_bucket')).toBe(String(today));

    apiGetMock.mockReset();
    apiGetMock.mockImplementation(async () => page(full()));
    const capped = await checkInsStore.readCircleCheckInsSince(CIRCLE_ID, new Date(now.getTime() - 30 * DAY));
    expect(capped.ok && capped.rows.length).toBe(500);
    expect(apiGetMock).toHaveBeenCalledTimes(5);
  });

  it('a failed page fails the read', async () => {
    apiGetMock.mockResolvedValueOnce({ success: false, error: 'nope' });
    expect(await checkInsStore.readCircleCheckInsSince(CIRCLE_ID, new Date(now.getTime() - DAY))).toEqual({ ok: false });
  });
});
