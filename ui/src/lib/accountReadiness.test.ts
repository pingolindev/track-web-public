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

import { describe, it, expect } from 'vitest';
import {
  accountHeldToPairs, accountPqOnlyServed, accountReadsSealAlone, noteAccountPqOnly, noteAccountTrackReads, setAccountHeldToPairs,
} from './accountReadiness';

/**
 * What /auth/me last said about this account: its Track readiness, and its own post-quantum-only
 * statement to verify and keep. Only a statement with both signatures is handed on.
 */
describe('what /auth/me said about the account', () => {
  it('hands on a statement with both signatures, and nothing otherwise', () => {
    expect(accountPqOnlyServed()).toBeNull();
    noteAccountPqOnly({ signature: 'c2ln', mldsa_signature: 'bWxkc2E=' });
    expect(accountPqOnlyServed()).toEqual({ signatureB64: 'c2ln', mldsaSignatureB64: 'bWxkc2E=' });
    for (const partial of [undefined, null, {}, { signature: 'c2ln' }, { mldsa_signature: 'bWxkc2E=' }, { signature: '', mldsa_signature: 'x' },
      { signature: 1, mldsa_signature: 2 }, 'c2ln', []]) {
      noteAccountPqOnly(partial);
      expect(accountPqOnlyServed(), JSON.stringify(partial)).toBeNull();
    }
  });

  it('reads seals alone only when every session does', () => {
    noteAccountTrackReads(13);
    expect(accountReadsSealAlone()).toBe(true);
    noteAccountTrackReads(5);
    expect(accountReadsSealAlone()).toBe(false);
  });

  // The writers' rule: what this browser has kept for its own account.
  it('is held to pairs by what the browser has kept, asked each time, whatever /auth/me says', () => {
    expect(accountHeldToPairs()).toBe(false);
    let kept = false;
    try {
      setAccountHeldToPairs(() => kept);
      noteAccountTrackReads(5);
      expect(accountHeldToPairs()).toBe(false);
      expect(accountReadsSealAlone()).toBe(false);
      kept = true;
      expect(accountHeldToPairs()).toBe(true);
      // Its own statement says every session reads seals alone; a later answer takes nothing back.
      expect(accountReadsSealAlone()).toBe(true);
      noteAccountTrackReads(0);
      expect(accountReadsSealAlone()).toBe(true);
      // "Cannot say" is held: it never writes a classical copy.
      setAccountHeldToPairs(() => { throw new Error('storage'); });
      expect(accountHeldToPairs()).toBe(true);
    } finally {
      setAccountHeldToPairs(() => false);
    }
    expect(accountHeldToPairs()).toBe(false);
  });
});
