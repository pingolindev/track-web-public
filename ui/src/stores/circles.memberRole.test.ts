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

// The trust records live in localStorage: an empty one here, as a fresh
// browser has (without one, every read is a read that threw, and nothing that
// depends on the records signs or delivers).
vi.hoisted(() => {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
});

// Promoting a member to admin is the one action that keeps a circle usable
// after its owner stops being reachable. On the server the promotion grants
// `can_rotate_keys` in the same statement, and rotation rights are what
// eject-and-rotate, /rotate-keys and revoke-access all gate on. So a circle
// with no admin has exactly one person who can remove anybody, and no way to
// appoint a second.
//
// Without a role control on the web, a circle run from a browser could not
// appoint an admin in advance, and a circle whose owner is gone has only the
// ownership-claim flow left.

const { apiGetMock, apiPutMock, SELF_ID, CIRCLE_ID, TARGET_ID } = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
  TARGET_ID: '44444444-4444-4444-4444-444444444444',
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: vi.fn(),
  apiPut: apiPutMock,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  // The store retries transient failures by itself; one try here.
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: SELF_ID }), keysLoaded: () => true },
}));

import { circlesStore } from './circles';

describe('updateMemberRole: delegating before the owner is unreachable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiGetMock.mockResolvedValue({ success: true, data: [] });
  });

  it('PUTs the role to the members role route', async () => {
    apiPutMock.mockResolvedValue({ success: true, data: null });

    const result = await circlesStore.updateMemberRole(CIRCLE_ID, TARGET_ID, 'admin');

    expect(result.success).toBe(true);
    expect(apiPutMock).toHaveBeenCalledWith(
      `/api/v1/circles/${CIRCLE_ID}/members/${TARGET_ID}/role`,
      { role: 'admin' },
    );
  });

  it('sends the exact role string the server checks', async () => {
    apiPutMock.mockResolvedValue({ success: true, data: null });

    await circlesStore.updateMemberRole(CIRCLE_ID, TARGET_ID, 'member');

    // The server writes `can_rotate_keys = ($3 = 'admin')`, so anything but
    // these two literals demotes instead of promoting.
    const [, body] = apiPutMock.mock.calls[0];
    expect(body).toEqual({ role: 'member' });
  });

  it('reports failure rather than claiming a promotion that did not happen', async () => {
    apiPutMock.mockResolvedValue({ success: false, error: 'Only the owner can change member roles' });

    const result = await circlesStore.updateMemberRole(CIRCLE_ID, TARGET_ID, 'admin');

    expect(result.success).toBe(false);
    expect(result.error).toContain('Only the owner');
  });

  it('refreshes the roster so the new role is visible without a reload', async () => {
    apiPutMock.mockResolvedValue({ success: true, data: null });

    await circlesStore.updateMemberRole(CIRCLE_ID, TARGET_ID, 'admin');

    // A promotion the user cannot see is one they will do twice.
    expect(apiGetMock).toHaveBeenCalled();
  });
});
