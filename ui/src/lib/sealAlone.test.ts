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

// Seals alone: a copy goes as the seal alone only with a whole seal and for a recipient who reads
// one; the switch follows the writers' and can be turned off.

import { describe, it, expect, beforeEach } from 'vitest';
import { copyFields, ruledCopyFields, sealWireFields, READS_SEAL_ALONE } from './sealAlone';
import { pqSealAloneWritersEnabled, pqSealWritersEnabled } from './pqWriters';
import { setAccountHeldToPairs } from './accountReadiness';
import { readCode } from './readCode.fixture';

function installStorage() {
  const m = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  };
}

beforeEach(() => installStorage());

describe('a copy as the seal alone', () => {
  const classical = { encrypted_circle_key: { nonce: 'n', ciphertext: 'c' }, ephemeral_public_key: 'e', wrap_signature: 's' };
  const seal = { pq_wrap: 'aa', pq_wrap_signature: 'bb' };

  it('leaves the classical wrap out only for a reader of seals alone with a whole seal', () => {
    expect(copyFields(classical, seal, true)).toEqual(seal);
    expect(copyFields(classical, seal, false)).toEqual({ ...classical, ...seal });
    expect(copyFields(classical, {}, true)).toEqual(classical);
    expect(copyFields(classical, { pq_wrap: 'aa' }, true)).toEqual({ ...classical, pq_wrap: 'aa' });
    expect(READS_SEAL_ALONE).toBe(8);
  });

  it("keeps the seal signature's ML-DSA half with the seal, alone or beside the wrap", () => {
    const pair = { ...seal, pq_wrap_signature_mldsa: 'cc' };
    expect(copyFields(classical, pair, true)).toEqual(pair);
    expect(copyFields(classical, pair, false)).toEqual({ ...classical, ...pair });
    expect(sealWireFields({ pqWrapHex: 'aa', pqWrapSignatureHex: 'bb', pqWrapSignatureMldsaHex: 'cc' })).toEqual(pair);
    expect(sealWireFields({ pqWrapHex: 'aa', pqWrapSignatureHex: 'bb' })).toEqual(seal);
    expect(sealWireFields(null)).toEqual({});
  });

  // The writers' rule, for a recipient held to seals and for an account
  // held to pairs.
  describe('under the rule for accounts that are post-quantum only', () => {
    const pair = { ...seal, pq_wrap_signature_mldsa: 'cc' };
    const nobody = { alone: false, recipientHeld: false, senderHeld: false };

    it('goes as before when neither end is held', () => {
      expect(ruledCopyFields(classical, seal, nobody)).toEqual({ ...classical, ...seal });
      expect(ruledCopyFields(classical, seal, { ...nobody, alone: true })).toEqual(seal);
      expect(ruledCopyFields(classical, {}, { ...nobody, alone: true })).toEqual(classical);
    });

    it('goes to a recipient held to seals as the seal alone, and not at all without a whole seal', () => {
      const held = { ...nobody, recipientHeld: true };
      expect(ruledCopyFields(classical, seal, held)).toEqual(seal);
      expect(ruledCopyFields(classical, pair, held)).toEqual(pair);
      // Never the classical wrap in its place, whatever readiness said.
      for (const none of [{}, { pq_wrap: 'aa' }, { pq_wrap_signature: 'bb' }]) {
        expect(ruledCopyFields(classical, none, held), JSON.stringify(none)).toBeNull();
        expect(ruledCopyFields(classical, none, { ...held, alone: true }), JSON.stringify(none)).toBeNull();
      }
    });

    it('comes from a sender held to pairs with a seal only when both halves sign it', () => {
      const held = { ...nobody, senderHeld: true };
      // For a member who is not held to seals the classical wrap still goes, for their older
      // apps, with the paired seal beside it; alone for a reader of seals alone.
      expect(ruledCopyFields(classical, pair, held)).toEqual({ ...classical, ...pair });
      expect(ruledCopyFields(classical, pair, { ...held, alone: true })).toEqual(pair);
      // A seal with its Ed25519 half alone is not this account's word: it is left out.
      expect(ruledCopyFields(classical, seal, held)).toEqual(classical);
      expect(ruledCopyFields(classical, seal, { ...held, alone: true })).toEqual(classical);
      expect(ruledCopyFields(classical, {}, held)).toEqual(classical);
      // To an account held to seals (its own copy too): the paired seal alone, or nothing.
      expect(ruledCopyFields(classical, pair, { ...held, recipientHeld: true })).toEqual(pair);
      expect(ruledCopyFields(classical, seal, { ...held, recipientHeld: true })).toBeNull();
      expect(ruledCopyFields(classical, {}, { ...held, recipientHeld: true })).toBeNull();
    });
  });

  it('is written everywhere, whatever the switches say, once this account is held to pairs', () => {
    localStorage.setItem('pq-seal-writers', 'false');
    localStorage.setItem('pq-seal-alone-writers', 'false');
    expect(pqSealWritersEnabled()).toBe(false);
    expect(pqSealAloneWritersEnabled()).toBe(false);
    try {
      setAccountHeldToPairs(() => true);
      expect(pqSealWritersEnabled()).toBe(true);
      expect(pqSealAloneWritersEnabled()).toBe(true);
    } finally {
      setAccountHeldToPairs(() => false);
    }
    expect(pqSealWritersEnabled()).toBe(false);
  });

  it('is written only where seals are, and can be turned off there', () => {
    localStorage.setItem('pq-seal-writers', 'true');
    expect(pqSealAloneWritersEnabled()).toBe(true);
    localStorage.setItem('pq-seal-alone-writers', 'false');
    expect(pqSealAloneWritersEnabled()).toBe(false);
    localStorage.setItem('pq-seal-alone-writers', 'true');
    localStorage.setItem('pq-seal-writers', 'false');
    expect(pqSealAloneWritersEnabled()).toBe(false);
  });
});

/**
 * Every member's, invitee's and creator's copy the circles store writes goes through the rule
 * (`ruledCopyFields`), read from its source: a new writer that reached for `copyFields` would
 * write a classical wrap to an account held to seals.
 */
describe('the circles store writes copies only through the rule', () => {
  it('never composes a copy with copyFields itself', async () => {
    const { readFileSync } = await import('node:fs');
    const store = readCode(new URL('../stores/circles.ts', import.meta.url));
    expect(store).not.toMatch(/\bcopyFields\(/);
    expect(store.match(/\bruledCopyFields\(/g)?.length).toBe(3); // members, invitations, the creator's own
    expect(store.match(/\bmemberCopy\(/g)?.length).toBe(4); // delivery, the recorded change (both routes), the refresh
    expect(store.match(/\binviteCopyRuled\(body, /g)?.length).toBe(2); // an invitation and its renewal
    // The classical fields go on the wire nowhere else in a member's or invitee's copy.
    expect(store).not.toMatch(/readsAlone\(kems, [a-z.]+userId\),\s*\)/);
  });
  // The servers' switch holds both ends, and tells a writer per recipient. A member the list
  // says `no_classical_copy` for is held to seals exactly as one it says `pq_only` for, whether
  // the statement is theirs or this account's own.
  it("takes the server's word that a classical copy would be refused, as it takes pq_only", async () => {
    const { readFileSync } = await import('node:fs');
    const store = readCode(new URL('../stores/circles.ts', import.meta.url));
    expect(store).toContain('return listed?.pq_only === true || listed?.no_classical_copy === true || memberHeldToSeals(circleId, userId);');
    expect(store).toContain('recipient?.pqOnly === true || recipient?.noClassicalCopy === true');
    expect(store).toContain('noClassicalCopy: response.data.no_classical_copy === true,');
    // A member with no X-Wing key is kept in the list for that word: no copy, never a wrap.
    expect(store).toContain('list.filter((m) => (m.kem_public_key && m.kem_key_signature) || m.no_classical_copy === true)');
    // The rule itself: held to seals is the seal alone, or no copy, whatever the sender is.
    const seal = { pq_wrap: 'aa', pq_wrap_signature: 'bb', pq_wrap_signature_mldsa: 'cc' };
    const wrap = { encrypted_key: { nonce: 'n', ciphertext: 'c' }, ephemeral_public_key: 'e', wrap_signature: 's' };
    for (const senderHeld of [false, true]) {
      const whole = ruledCopyFields(wrap, seal, { alone: false, recipientHeld: true, senderHeld });
      expect(whole && 'encrypted_key' in whole, 'no classical wrap').toBe(false);
      expect(whole?.pq_wrap).toBe('aa');
      expect(ruledCopyFields(wrap, {}, { alone: false, recipientHeld: true, senderHeld }), 'no seal: no copy').toBeNull();
    }
  });
});
