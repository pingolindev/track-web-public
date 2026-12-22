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

// The retired personal copies the server keeps are read once a page, after the key import, and
// handed to crypto `keepRetiredPersonalCopies` newest first (crypto.sealAlone.test.ts tests what it
// keeps). Read again only while this browser could not check them, and after a sign-out reset.

import { describe, it, expect, beforeEach, vi } from 'vitest';

const { apiFetchMock, keepMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn(), keepMock: vi.fn() }));

vi.mock('./apiClient', () => ({ apiFetch: apiFetchMock }));
vi.mock('./selfKeyPublish', () => ({ publishNewSelfKey: vi.fn() }));
vi.mock('./crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
  CircleKeyRefusedError: class CircleKeyRefusedError extends Error {},
  ensureMlDsa: vi.fn(async () => {}),
  keepRetiredPersonalCopies: keepMock,
}));

import { readRetiredPersonalCopies, resetCircleKeyHeal } from './circleKeyHeal';

const ME = '11111111-1111-1111-1111-111111111111';
const SELF = '00000000-0000-0000-0000-000000000000';
const copy = (tag: string, retiredAt: string) => ({
  circle_id: SELF, key_version: 1, pq_wrap: tag.repeat(1193), pq_wrap_signature: tag.repeat(64), user_pseudonym: tag.repeat(32), retired_at: retiredAt,
});
const served = (rows: unknown[]) =>
  apiFetchMock.mockImplementation(async () => new Response(JSON.stringify({ success: true, data: rows }), { status: 200 }));

beforeEach(() => {
  apiFetchMock.mockReset();
  keepMock.mockReset();
  resetCircleKeyHeal();
  (globalThis as { localStorage?: Storage }).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage;
});

describe('reading the retired personal copies', () => {
  it('hands them over newest first, once a page', async () => {
    served([copy('aa', '2026-12-01T10:00:00Z'), copy('bb', '2026-12-05T10:00:00Z')]);
    keepMock.mockReturnValue(2);
    await readRetiredPersonalCopies(ME);
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(String(apiFetchMock.mock.calls[0][0])).toMatch(/^\/api\/v1\/users\/me\/self-key\/retired/);
    const [who, copies] = keepMock.mock.calls[0];
    expect(who).toBe(ME);
    expect(copies.map((c: { pqWrapHex: string }) => c.pqWrapHex.slice(0, 2))).toEqual(['bb', 'aa']);

    await readRetiredPersonalCopies(ME);
    expect(apiFetchMock, 'not again on the next import').toHaveBeenCalledTimes(1);
    resetCircleKeyHeal();
    await readRetiredPersonalCopies(ME);
    expect(apiFetchMock, 'again after a sign-out reset').toHaveBeenCalledTimes(2);
  });

  it('asks again while the copies could not be checked, or the read failed', async () => {
    served([copy('aa', '2026-12-01T10:00:00Z')]);
    keepMock.mockReturnValue(null);
    await readRetiredPersonalCopies(ME);
    keepMock.mockReturnValue(0);
    await readRetiredPersonalCopies(ME);
    await readRetiredPersonalCopies(ME);
    expect(apiFetchMock).toHaveBeenCalledTimes(2);

    resetCircleKeyHeal();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async () => new Response('{}', { status: 503 }));
    await readRetiredPersonalCopies(ME);
    served([]);
    await readRetiredPersonalCopies(ME);
    await readRetiredPersonalCopies(ME);
    expect(apiFetchMock, 'a failed read is retried, none retired is final').toHaveBeenCalledTimes(2);
    expect(keepMock).toHaveBeenCalledTimes(2);
  });
});
