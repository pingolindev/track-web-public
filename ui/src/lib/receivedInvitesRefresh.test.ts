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

import { describe, it, expect, vi } from 'vitest';
import { INVITES_REREAD_GAP_MS, receivedInvitesRefresher } from './receivedInvitesRefresh';

/**
 * An invitation that arrives while Track web is open can be accepted there,
 * without a reload.
 */
describe('receivedInvitesRefresher', () => {
  const setup = () => {
    let clock = 1_000_000;
    const read = vi.fn(async () => []);
    const r = receivedInvitesRefresher(read, { now: () => clock });
    return { r, read, tick: (ms: number) => { clock += ms; } };
  };

  it('a new invitation row reads the invitations at once, each time', () => {
    const { r, read } = setup();
    r.onInvitationRow();
    r.onInvitationRow();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('coming back into view reads them, at most once per 30 s however often it happens', () => {
    const { r, read, tick } = setup();
    expect(INVITES_REREAD_GAP_MS).toBe(30_000);
    r.onVisible();
    r.onVisible();
    tick(29_999);
    r.onVisible();
    expect(read).toHaveBeenCalledTimes(1);
    tick(1);
    r.onVisible();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a read for a new row counts for the gap too: focus right after it reads nothing more', () => {
    const { r, read, tick } = setup();
    r.onInvitationRow();
    tick(5_000);
    r.onVisible();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a failing read is not an error and does not stop the next one', async () => {
    let clock = 0;
    const read = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
    const r = receivedInvitesRefresher(read, { now: () => clock });
    r.onVisible();
    await Promise.resolve();
    clock += INVITES_REREAD_GAP_MS;
    r.onVisible();
    expect(read).toHaveBeenCalledTimes(2);
    const throwing = receivedInvitesRefresher(() => { throw new Error('boom'); });
    expect(() => throwing.onInvitationRow()).not.toThrow();
  });
});
