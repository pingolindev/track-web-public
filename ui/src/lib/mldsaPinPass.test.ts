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
import { pinListedMldsaKeys, MLDSA_ASK_INTERVAL_MS, type ListedMlDsaKey, type MlDsaPinPassDeps } from './mldsaPinPass';
import type { MlDsaPinState } from './crypto';

/**
 * The ML-DSA pin pass: asks for statements only when a member just pinned has no ML-DSA key
 * yet, at most hourly per circle; pins only the members it was given; reports a changed key
 * and a refusal without failing; a list it can't read waits for the next pass.
 */
const C = 'c1c1e0ab-0000-4000-8000-000000000001';
const BOB = 'b0b0b0b0-aaaa-4bbb-8ccc-dddddddddddd';
const CAROL = 'ca501ca5-0000-4000-8000-00000000ca51';
const DAN = 'da400000-0000-4000-8000-0000000000d4';

const listed = (user_id: string, extra: Partial<ListedMlDsaKey> = {}): ListedMlDsaKey => ({
  user_id, sharing_public_key: 'aa'.repeat(32), signing_public_key: 'bb'.repeat(32), kem_public_key: 'cc',
  mldsa_public_key: 'dd', pq_keys_signature: 'ee', pq_keys_mldsa_signature: 'ff', ...extra,
});

function deps(over: Partial<MlDsaPinPassDeps> & { states?: Record<string, MlDsaPinState | Error>; pinned?: Set<string> } = {}) {
  let t = 1_000_000;
  const calls: string[] = [];
  const fetched: string[] = [];
  const d: MlDsaPinPassDeps & { calls: string[]; fetched: string[]; advance: (ms: number) => void } = {
    fetchListed: async (circleId) => { fetched.push(circleId); return [listed(BOB), listed(CAROL.toUpperCase()), listed(DAN, { mldsa_public_key: undefined })]; },
    pinnedKey: (_c, uid) => (over.pinned?.has(uid) ? 'pinned' : null),
    pin: async (_c, uid) => {
      calls.push(uid);
      const s = over.states?.[uid] ?? 'NewPinning';
      if (s instanceof Error) throw s;
      return s;
    },
    canonical: (id) => (/^[0-9a-f-]{36}$/i.test(id) ? id.toLowerCase() : null),
    now: () => t,
    asked: new Map(),
    ...over,
    calls, fetched, advance: (ms) => { t += ms; },
  };
  return d;
}

describe('the ML-DSA pin pass', () => {
  it('pins the members it was given, by canonical id, and only those listed with a whole statement', async () => {
    const d = deps({ states: { [CAROL]: 'Matched' } });
    const r = await pinListedMldsaKeys(C, [BOB, CAROL, DAN], d);
    expect(r).toMatchObject({ asked: true, pinned: [BOB], matched: [CAROL], changed: [], refused: [] });
    expect(d.calls).toEqual([BOB, CAROL]);
  });

  it('asks nothing when everyone has a key pinned, and at most hourly per circle', async () => {
    const all = deps({ pinned: new Set([BOB, CAROL]) });
    expect((await pinListedMldsaKeys(C, [BOB, CAROL], all)).asked).toBe(false);
    expect(all.fetched).toEqual([]);

    const d = deps();
    await pinListedMldsaKeys(C, [BOB], d);
    expect((await pinListedMldsaKeys(C, [BOB], d)).asked).toBe(false);
    d.advance(MLDSA_ASK_INTERVAL_MS);
    expect((await pinListedMldsaKeys(C, [BOB], d)).asked).toBe(true);
    expect(d.fetched).toHaveLength(2);
  });

  it('reports a changed key and a refusal without failing, and a list it cannot read waits', async () => {
    const d = deps({ states: { [BOB]: 'Changed', [CAROL]: new Error('does not verify') } });
    const r = await pinListedMldsaKeys(C, [BOB, CAROL], d);
    expect(r.changed).toEqual([BOB]);
    expect(r.refused).toEqual([CAROL]);
    const offline = deps({ fetchListed: async () => { throw new Error('offline'); } });
    const o = await pinListedMldsaKeys(C, [BOB], offline);
    expect(o).toMatchObject({ asked: true, pinned: [], refused: [] });
  });
});

/**
 * The same pass keeps members' post-quantum-only statements. The roster's word is the reason to
 * ask; the statement is kept only through `keep` (crypto keepMemberPqOnly), after the member's
 * ML-DSA key is pinned; a member with a statement kept, or with an entry that does not read, is
 * not asked about; nothing is ever unkept.
 */
describe('the pass keeps post-quantum-only statements', () => {
  const said = { pq_only_signature: '51', pq_only_mldsa_signature: '52' };

  function keeping(over: { kept?: Record<string, 'kept' | 'none' | 'unreadable'>; outcomes?: Record<string, string | Error>; pinned?: Set<string>;
    list?: ListedMlDsaKey[] } = {}) {
    const keeps: Array<{ uid: string; pinnedThen: boolean; served: { signatureHex: string; mldsaSignatureHex: string } }> = [];
    const pinnedNow = new Set(over.pinned ?? []);
    const d = deps({
      pinnedKey: (_c, uid) => (pinnedNow.has(uid) ? 'pinned' : null),
      fetchListed: async () => over.list ?? [listed(BOB, said), listed(CAROL), listed(DAN, said)],
      kept: (_c, uid) => over.kept?.[uid] ?? 'none',
      keep: async (_c, uid, served) => {
        keeps.push({ uid, pinnedThen: pinnedNow.has(uid), served });
        const outcome = over.outcomes?.[uid] ?? 'kept';
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    });
    const pin = d.pin;
    d.pin = async (c, uid, served) => { const state = await pin(c, uid, served); pinnedNow.add(uid); return state; };
    return Object.assign(d, { keeps });
  }

  it('asks when the roster names a member with nothing kept, even with every ML-DSA key pinned, and keeps what verifies', async () => {
    const d = keeping({ pinned: new Set([BOB, CAROL, DAN]) });
    const r = await pinListedMldsaKeys(C, [BOB, CAROL, DAN], d, [BOB]);
    expect(r.asked).toBe(true);
    // Bob was named; Dan is listed with a statement too and has none kept: both go through `keep`.
    expect(d.keeps.map((k) => k.uid)).toEqual([BOB, DAN]);
    expect(d.keeps[0].served).toEqual({ signatureHex: '51', mldsaSignatureHex: '52' });
    expect(r.keptOnly).toEqual([BOB, DAN]);
    expect(r.notKept).toEqual([]);
    expect(d.calls, 'nobody needed pinning').toEqual([]);
  });

  it('does not ask for a member whose statement is kept or whose entry does not read, nor for one the roster did not name', async () => {
    const pinned = new Set([BOB, CAROL]);
    for (const state of ['kept', 'unreadable'] as const) {
      const d = keeping({ pinned, kept: { [BOB]: state } });
      expect((await pinListedMldsaKeys(C, [BOB, CAROL], d, [BOB])).asked, state).toBe(false);
      expect(d.keeps).toEqual([]);
    }
    const d = keeping({ pinned });
    expect((await pinListedMldsaKeys(C, [BOB, CAROL], d, [])).asked).toBe(false);
    // Named, but not a member this pass was given (not confirmed here): no reason to ask.
    expect((await pinListedMldsaKeys(C, [CAROL], d, [BOB])).asked).toBe(false);
    expect(d.fetched).toEqual([]);
  });

  it('keeps only after the pin: a member whose ML-DSA key is pinned on this pass is kept on the same pass', async () => {
    const d = keeping();
    const r = await pinListedMldsaKeys(C, [BOB], d, [BOB]);
    expect(r.pinned).toEqual([BOB]);
    expect(d.keeps).toHaveLength(1);
    expect(d.keeps[0], 'the pin came first').toMatchObject({ uid: BOB, pinnedThen: true });
    expect(r.keptOnly).toEqual([BOB]);
  });

  it('keeps nothing for someone it was not given, a statement with one signature, or a member already kept or unreadable', async () => {
    const d = keeping({
      pinned: new Set([BOB, CAROL, DAN]), kept: { [DAN]: 'unreadable' },
      list: [listed(BOB, { pq_only_signature: '51' }), listed(CAROL, said), listed(DAN, said), listed('e0000000-0000-4000-8000-00000000000e', said)],
    });
    const r = await pinListedMldsaKeys(C, [BOB, CAROL, DAN], d, [CAROL]);
    expect(d.keeps.map((k) => k.uid)).toEqual([CAROL]);
    expect(r.keptOnly).toEqual([CAROL]);
  });

  it('reports a statement that was not kept without failing, and shares the hourly limit with the key pass', async () => {
    const d = keeping({ pinned: new Set([BOB, CAROL, DAN]), outcomes: { [BOB]: 'not-verified', [DAN]: new Error('storage') } });
    const r = await pinListedMldsaKeys(C, [BOB, CAROL, DAN], d, [BOB, DAN]);
    expect(r.keptOnly).toEqual([]);
    expect(r.notKept).toEqual([{ userId: BOB, outcome: 'not-verified' }, { userId: DAN, outcome: 'error' }]);
    // Still nothing kept, but asked a moment ago: not again within the hour.
    expect((await pinListedMldsaKeys(C, [BOB, CAROL, DAN], d, [BOB, DAN])).asked).toBe(false);
    d.advance(MLDSA_ASK_INTERVAL_MS);
    expect((await pinListedMldsaKeys(C, [BOB, CAROL, DAN], d, [BOB, DAN])).asked).toBe(true);
  });

  it('without the keep functions the pass is the key pass it was', async () => {
    const d = deps({ pinned: new Set([BOB]) });
    const r = await pinListedMldsaKeys(C, [BOB], d, [BOB]);
    expect(r).toMatchObject({ asked: false, keptOnly: [], notKept: [] });
  });
});
