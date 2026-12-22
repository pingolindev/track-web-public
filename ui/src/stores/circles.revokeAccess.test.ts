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

// The no-rotation removal. Eject-and-rotate can refuse: it needs a fresh wrap
// for every remaining member, and a member whose key cannot be resolved, or
// whose safety number is unverified, makes that impossible. This is the way
// left to remove somebody then.
//
// Two things are pinned here:
//
//  1. It must POST to the revoke-access route, not to DELETE
//     /circles/:id/members/:userId, which answers 410 Gone.
//
//  2. It must pass the server's warning back to the caller untouched. Every
//     client has to tell the user the same thing: the member is gone from the
//     circle, but the key they hold still opens whatever they already
//     downloaded. Our own words could turn that into "they no longer have
//     access", which is false.

const {
  apiGetMock,
  apiPostMock,
  apiDeleteMock,
  SELF_ID,
  CIRCLE_ID,
  TARGET_ID,
  SERVER_WARNING,
} = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
  TARGET_ID: '44444444-4444-4444-4444-444444444444',
  SERVER_WARNING:
    "They can no longer reach this circle, but the circle's key was not changed, so anything " +
    'they already downloaded stays readable to them. Rotate the circle’s keys when you can.',
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  // Hoisted with the rest: vi.mock's factory runs before any top-level
  // declaration in this file, so a plain `const` here is not there yet.
  apiDeleteMock: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  apiPut: vi.fn(),
  apiDelete: apiDeleteMock,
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

describe('revokeAccess: removing somebody when the circle cannot be re-keyed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Both refreshes the store runs after a successful revoke.
    apiGetMock.mockResolvedValue({ success: true, data: [] });
  });

  it('POSTs to revoke-access and never touches the retired DELETE route', async () => {
    apiPostMock.mockResolvedValue({ success: true, data: { warning: SERVER_WARNING } });

    const result = await circlesStore.revokeAccess(CIRCLE_ID, TARGET_ID);

    expect(result.success).toBe(true);
    expect(apiPostMock).toHaveBeenCalledWith(
      `/api/v1/circles/${CIRCLE_ID}/members/${TARGET_ID}/revoke-access`,
      {},
    );
    // The 410 route removes nobody.
    expect(apiDeleteMock).not.toHaveBeenCalled();
  });

  it("returns the server's warning verbatim rather than a paraphrase", async () => {
    apiPostMock.mockResolvedValue({ success: true, data: { warning: SERVER_WARNING } });

    const result = await circlesStore.revokeAccess(CIRCLE_ID, TARGET_ID);

    expect(result.warning).toBe(SERVER_WARNING);
    expect(result.warning).toContain('already downloaded stays readable');
  });

  it('reports failure instead of claiming a removal that did not happen', async () => {
    apiPostMock.mockResolvedValue({ success: false, error: 'Circle not found' });

    const result = await circlesStore.revokeAccess(CIRCLE_ID, TARGET_ID);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Circle not found');
    expect(result.warning).toBeUndefined();
  });

  it('does not invent a warning when the server sends none', async () => {
    apiPostMock.mockResolvedValue({ success: true, data: {} });

    const result = await circlesStore.revokeAccess(CIRCLE_ID, TARGET_ID);

    expect(result.success).toBe(true);
    // Better to show nothing than words we made up about what a member can
    // still read.
    expect(result.warning).toBeUndefined();
  });
});
