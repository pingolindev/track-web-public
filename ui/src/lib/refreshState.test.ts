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
import {
  circlesWithRecordState,
  forgetRecordState,
  MAX_KEPT_CHAINS,
  readRecordState,
  recordStateBad,
  recordStateLatchedMark,
  recordStateLeft,
  recordStateReadable,
  resetUnreadableRecordState,
  writeRecordState,
  type StoredChain,
} from './refreshState';

/**
 * The record state (the SDK's `~rrh`/`~rra`/`~rrm`/`~rrv`): per user, per
 * circle, what the import decided, kept across loads, written back only when
 * the write reads back, and read only when it holds together.
 */

const ME = 'aaaaaaaa-0000-4000-8000-00000000000a';
const OTHER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const CIRCLE = 'c1c1c1c1-2222-4333-8444-555555555555';

/** An in-memory localStorage, as deliveryApprovals.test.ts installs one. */
function installStorage(opts: { refuseWrites?: boolean } = {}): Map<string, string> {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => {
      if (opts.refuseWrites) throw new Error('QuotaExceededError');
      backing.set(k, String(v));
    },
  };
  return backing;
}

beforeEach(() => {
  installStorage();
  vi.restoreAllMocks();
});

const h = (b: string) => b.repeat(32);
/** A kept pass-over: its record's chain value and what it counted. */
const pass = (chain: string, removals: string[] = [], roles: Record<string, string> = {}) =>
  ({ chain, removals, roles }) as unknown as NonNullable<StoredChain['passed']>[string];

function state(over: Partial<StoredChain> = {}): StoredChain {
  return {
    head: { version: 4, chain: h('ab'), digest: h('ac') },
    sealing: 4,
    forked: false,
    anchor: { v0: 3, anchor: 2, digest: h('ad'), tag: h('ae') },
    facts: { [h('cd')]: { version: 4, state: 'included', role: 'owner', commitment: h('ef'), lastIncluded: 4, departureMayCount: true } },
    history: { '3': { chain: h('01'), signer: h('cd') }, '4': { chain: h('ab'), signer: h('cd') } },
    ...over,
  };
}

describe('record state', () => {
  it('is nothing until something is recorded, and per user', () => {
    expect(readRecordState(ME, CIRCLE)).toBeNull();
    expect(writeRecordState(ME, CIRCLE, state())).toBe(true);
    expect(readRecordState(ME, CIRCLE.toUpperCase())).toEqual(state());
    expect(readRecordState(OTHER, CIRCLE), 'another account on this browser reads its own').toBeNull();
    expect(readRecordState(undefined, CIRCLE)).toBeNull();
    expect(circlesWithRecordState(ME)).toEqual([CIRCLE]);
    // A latched circle with nothing accepted yet is an entry too.
    const latched = state({ head: null, sealing: 0, anchor: null, facts: {}, history: {} });
    expect(writeRecordState(ME, CIRCLE, latched)).toBe(true);
    expect(readRecordState(ME, CIRCLE)).toEqual(latched);
  });

  it('keeps this browser\'s last 100 chain values, dropping the oldest', () => {
    const history: StoredChain['history'] = {};
    for (let v = 1; v <= MAX_KEPT_CHAINS + 5; v++) history[String(v)] = { chain: v.toString(16).padStart(64, '0'), signer: h('11') };
    writeRecordState(ME, CIRCLE, state({ history }));
    const kept = Object.keys(readRecordState(ME, CIRCLE)!.history).map(Number).sort((a, b) => a - b);
    expect(kept.length).toBe(MAX_KEPT_CHAINS);
    expect(kept[0]).toBe(6);
    expect(kept[kept.length - 1]).toBe(MAX_KEPT_CHAINS + 5);
  });

  it('a write that does not hold is not recorded, and says so', () => {
    installStorage({ refuseWrites: true });
    expect(writeRecordState(ME, CIRCLE, state())).toBe(false);
    expect(readRecordState(ME, CIRCLE)).toBeNull();
    // A write that "succeeds" but reads back as something else doesn't hold either.
    const backing = installStorage();
    const real = localStorage.setItem;
    localStorage.setItem = (k: string, v: string) => { real(k, v); backing.set(k, '{}'); };
    expect(writeRecordState(ME, CIRCLE, state())).toBe(false);
  });

  it('an entry that does not hold together is not read at all', () => {
    const put = (entry: unknown) => localStorage.setItem(`pingolin.circle_refresh_records.${ME}`, JSON.stringify({ [CIRCLE]: entry }));
    const broken: Array<[string, unknown]> = [
      ['head version', state({ head: { version: 0, chain: h('ab'), digest: h('ac') } })],
      ['head chain', { ...state(), head: { version: 4, chain: 'ab', digest: h('ac') } }],
      ['head digest missing', { ...state(), head: { version: 4, chain: h('ab') } }],
      ['sealing', { ...state(), sealing: null }],
      ['forked', { ...state(), forked: 'yes' }],
      ['anchor neither V0 nor V0 - 1', state({ anchor: { v0: 5, anchor: 3, digest: h('ad'), tag: h('ae') } })],
      ['anchor tag', { ...state(), anchor: { v0: 3, anchor: 3, digest: h('ad') } }],
      ['a head without its anchor', state({ anchor: null })],
      ['fact code', state({ facts: { cd: state().facts[h('cd')] } })],
      ['fact state', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], state: 'gone' } } }],
      ['fact role', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], role: 'boss' } } }],
      ['fact version', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], version: 0 } } }],
      ['fact floor', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], lastIncluded: -1 } } }],
      ['fact departure flag', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], departureMayCount: 1 } } }],
      ['fact inclusion', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], inclusion: 'ef' } } }],
      ['fact last naming', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], lastNamedNotPending: -1 } } }],
      ['fact kept keys', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], vouched: { sharing: h('11'), signing: 'ab' } } } }],
      ['fact kept keys, one missing', { ...state(), facts: { [h('cd')]: { ...state().facts[h('cd')], vouched: { sharing: h('11') } } } }],
      ['history version', { ...state(), history: { '03': { chain: h('01'), signer: h('cd') } } }],
      ['history value', { ...state(), history: { '3': { chain: h('01') } } }],
      ['a wait that is no version', { ...state(), waiting: { '05': h('aa') } }],
      ['a wait with no chain value', { ...state(), waiting: { '5': null } }],
      ['a wait on a chain value that is no hash', { ...state(), waiting: { '5': 'aa' } }],
      ['waits that are a number', { ...state(), waiting: 5 }],
      ['no wait in the waits', { ...state(), waiting: {} }],
      ['a wait at the head', state({ waiting: { '4': h('aa') } })],
      ['a wait below the head, beside one above', state({ waiting: { '2': h('aa'), '5': h('bb') } })],
      ['a pass-over that is no version', { ...state(), passed: { '05': pass(h('aa')) } }],
      ['a pass-over on a chain value that is no hash', { ...state(), passed: { '5': pass('aa') } }],
      ['a pass-over that is only its chain value', { ...state(), passed: { '5': h('aa') } }],
      ['a pass-over whose removals aren\'t a list', { ...state(), passed: { '5': { ...pass(h('aa')), removals: h('cd') } } }],
      ['a pass-over removal that is no code', { ...state(), passed: { '5': pass(h('aa'), ['cd']) } }],
      ['a pass-over role on no code', { ...state(), passed: { '5': pass(h('aa'), [], { cd: 'admin' }) } }],
      ['a pass-over role that is no role', { ...state(), passed: { '5': pass(h('aa'), [], { [h('cd')]: 'boss' }) } }],
      ['a pass-over with no roles', { ...state(), passed: { '5': { chain: h('aa'), removals: [] } } }],
      ['pass-overs that are a number', { ...state(), passed: 5 }],
      ['no pass-over in the pass-overs', { ...state(), passed: {} }],
      ['a pass-over at the head', state({ passed: { '4': pass(h('aa')) } })],
      ['a pass-over below the head, beside one above', state({ passed: { '2': pass(h('aa')), '5': pass(h('bb')) } })],
      ['not an object', [state()]],
    ];
    for (const [what, entry] of broken) {
      put(entry);
      expect(readRecordState(ME, CIRCLE), what).toBeNull();
    }
    put(state());
    expect(readRecordState(ME, CIRCLE), 'the control reads').toEqual(state());
    // The fields for a standing inclusion read when present (a fact kept before them reads
    // without: the control above).
    const withBoth = state({ facts: { [h('cd')]: { ...state().facts[h('cd')], inclusion: null, lastNamedNotPending: 3 } } });
    put(withBoth);
    expect(readRecordState(ME, CIRCLE)).toEqual(withBoth);
    put(state({ facts: { [h('cd')]: { ...state().facts[h('cd')], inclusion: h('ef') } } }));
    expect(readRecordState(ME, CIRCLE)).not.toBeNull();
    // The keys kept with an inclusion read when present.
    const withKeys = state({ facts: { [h('cd')]: { ...state().facts[h('cd')], vouched: { sharing: h('11'), signing: h('12') } } } });
    put(withKeys);
    expect(readRecordState(ME, CIRCLE)).toEqual(withKeys);
    // The waits, above the head (or with no head yet), each on a record named by its chain value.
    put(state({ waiting: { '5': h('aa'), '7': h('bb') } }));
    expect(readRecordState(ME, CIRCLE)).toEqual(state({ waiting: { '5': h('aa'), '7': h('bb') } }));
    const noHead = state({ head: null, sealing: 0, anchor: null, facts: {}, history: {}, waiting: { '1': h('aa') } });
    put(noHead);
    expect(readRecordState(ME, CIRCLE)).toEqual(noHead);
    // The versions passed over above the head, each named by its record's chain value, with what it
    // counted.
    const passed = { '5': pass(h('aa'), [h('cd')], { [h('ce')]: 'admin' }) };
    put(state({ passed, waiting: { '7': h('bb') } }));
    expect(readRecordState(ME, CIRCLE)).toEqual(state({ passed, waiting: { '7': h('bb') } }));
    localStorage.setItem(`pingolin.circle_refresh_records.${ME}`, '{not json');
    expect(readRecordState(ME, CIRCLE)).toBeNull();
  });

  it('a circle this user left is forgotten; others stay', () => {
    const second = 'd2d2d2d2-2222-4333-8444-555555555555';
    writeRecordState(ME, CIRCLE, state({ sealing: 2 }));
    writeRecordState(ME, second, state({ sealing: 7 }));
    forgetRecordState(ME, CIRCLE);
    expect(readRecordState(ME, CIRCLE)).toBeNull();
    expect(readRecordState(ME, second)?.sealing).toBe(7);
  });

  it('a circle that had records keeps a LATCHED mark, and a second leave that doesn\'t say so never drops the latch', () => {
    const KEY = `pingolin.circle_refresh_records.${ME}`;
    forgetRecordState(ME, CIRCLE, { latched: true });
    expect(JSON.parse(localStorage.getItem(KEY)!)[CIRCLE]).toEqual({ left: true, latched: true });
    expect(recordStateLatchedMark(ME, CIRCLE)).toBe(true);
    expect(recordStateLeft(ME, CIRCLE), 'a leave mark all the same').toBe(true);
    forgetRecordState(ME, CIRCLE);
    expect(JSON.parse(localStorage.getItem(KEY)!)[CIRCLE]).toEqual({ left: true, latched: true });
    const never = 'e3e3e3e3-2222-4333-8444-555555555555';
    forgetRecordState(ME, never);
    expect(recordStateLatchedMark(ME, never)).toBe(false);
    expect(recordStateLeft(ME, never)).toBe(true);
  });

  it('the leave stays marked, for this user, until a state is kept for the circle again (a re-join)', () => {
    writeRecordState(ME, CIRCLE, state({ forked: true }));
    expect(recordStateLeft(ME, CIRCLE)).toBe(false);
    forgetRecordState(ME, CIRCLE.toUpperCase());
    expect(readRecordState(ME, CIRCLE), 'nothing kept').toBeNull();
    expect(recordStateLeft(ME, CIRCLE)).toBe(true);
    expect(recordStateLeft(OTHER, CIRCLE), 'per user').toBe(false);
    expect(recordStateLeft(undefined, CIRCLE)).toBe(false);
    expect(circlesWithRecordState(ME), 'a circle left is not one with records').toEqual([]);
    // A circle never kept is marked too: its leave wins as well.
    const never = 'e3e3e3e3-2222-4333-8444-555555555555';
    forgetRecordState(ME, never);
    expect(recordStateLeft(ME, never)).toBe(true);
    // A re-join keeps a state again: the mark is gone.
    expect(writeRecordState(ME, CIRCLE, state())).toBe(true);
    expect(recordStateLeft(ME, CIRCLE)).toBe(false);
    expect(circlesWithRecordState(ME)).toEqual([CIRCLE]);
  });
});

describe('kept text that can\'t be read is never written over', () => {
  const KEY = `pingolin.circle_refresh_records.${ME}`;
  const second = 'd2d2d2d2-2222-4333-8444-555555555555';
  const UNREADABLE: Array<[string, string]> = [
    ['garbled', '{"c1c1c1c1-2222-4333-8444-555555555555": {"head": nul'],
    ['empty text', ''],
    ['an array', JSON.stringify([state()])],
    ['a string', JSON.stringify('state')],
    ['a number', '42'],
    ['null', 'null'],
  ];

  it('garbled text, or a top level that isn\'t an object: every write path leaves the stored text byte for byte', () => {
    for (const [what, text] of UNREADABLE) {
      localStorage.setItem(KEY, text);
      expect(recordStateReadable(ME), what).toBe(false);
      expect(readRecordState(ME, CIRCLE), what).toBeNull();
      expect(recordStateBad(ME, CIRCLE), what).toBe(false);
      expect(recordStateLeft(ME, CIRCLE), what).toBe(false);
      expect(circlesWithRecordState(ME), what).toEqual([]);
      expect(writeRecordState(ME, CIRCLE, state()), what).toBe(false);
      expect(writeRecordState(ME, second, state()), what).toBe(false);
      forgetRecordState(ME, CIRCLE);
      forgetRecordState(ME, second);
      expect(localStorage.getItem(KEY), what).toBe(text);
    }
  });

  it('a read that throws: nothing written, nothing replaced at sign-in; read again once it answers', () => {
    const backing = installStorage();
    const text = JSON.stringify({ [CIRCLE]: state() });
    backing.set(KEY, text);
    const real = localStorage.getItem;
    localStorage.getItem = () => { throw new Error('SecurityError'); };
    expect(recordStateReadable(ME)).toBe(false);
    expect(writeRecordState(ME, second, state())).toBe(false);
    forgetRecordState(ME, CIRCLE);
    expect(resetUnreadableRecordState(ME), 'a throw is only tried again').toBe(false);
    localStorage.getItem = real;
    expect(backing.get(KEY)).toBe(text);
    expect(readRecordState(ME, CIRCLE)).toEqual(state());
  });

  it('logged once per account, however often it is read', () => {
    const quiet = 'ffffffff-0000-4000-8000-00000000000f';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(`pingolin.circle_refresh_records.${quiet}`, '{not json');
    for (let i = 0; i < 3; i++) {
      readRecordState(quiet, CIRCLE);
      writeRecordState(quiet, CIRCLE, state());
    }
    expect(warn.mock.calls.filter(([line]) => String(line).startsWith('[store]'))).toHaveLength(1);
  });

  it('the first sign-in after a sign-out here: text that still doesn\'t decode is replaced (a fresh profile\'s state); in readable text only the bad entries go, the rest byte for byte', () => {
    localStorage.setItem(KEY, '{not json');
    expect(resetUnreadableRecordState(ME)).toBe(true);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(recordStateReadable(ME)).toBe(true);
    expect(writeRecordState(ME, CIRCLE, state())).toBe(true);
    const third = 'e3e3e3e3-2222-4333-8444-555555555555';
    const good = { [CIRCLE]: state(), [third]: { left: true } };
    localStorage.setItem(KEY, JSON.stringify({ ...good, [second]: { ...state(), sealing: 'x' } }));
    expect(resetUnreadableRecordState(ME)).toBe(true);
    expect(localStorage.getItem(KEY)).toBe(JSON.stringify(good));
    expect(recordStateBad(ME, second)).toBe(false);
    expect(readRecordState(ME, second), 'that circle reads as on first sight').toBeNull();
    // Nothing bad left: nothing replaced.
    expect(resetUnreadableRecordState(ME)).toBe(false);
    expect(localStorage.getItem(KEY)).toBe(JSON.stringify(good));
  });
});

describe('an entry that doesn\'t hold together stays as it is', () => {
  const KEY = `pingolin.circle_refresh_records.${ME}`;
  const second = 'd2d2d2d2-2222-4333-8444-555555555555';

  it('it is marked bad (not a state, not a leave), and written back as it was when another circle\'s state is kept', () => {
    const bad = { ...state(), forked: 'yes', extra: [1, { deep: true }] };
    localStorage.setItem(KEY, JSON.stringify({ [CIRCLE]: bad }));
    expect(readRecordState(ME, CIRCLE)).toBeNull();
    expect(recordStateBad(ME, CIRCLE)).toBe(true);
    expect(recordStateBad(ME, second), 'nothing kept').toBe(false);
    expect(writeRecordState(ME, second, state({ sealing: 7 }))).toBe(true);
    const stored = JSON.parse(localStorage.getItem(KEY)!);
    expect(JSON.stringify(stored[CIRCLE])).toBe(JSON.stringify(bad));
    expect(readRecordState(ME, second)?.sealing).toBe(7);
    expect(recordStateBad(ME, second)).toBe(false);
    // A leave is not a bad entry, and the account's own leave wins over one.
    forgetRecordState(ME, CIRCLE);
    expect(recordStateBad(ME, CIRCLE)).toBe(false);
    expect(recordStateLeft(ME, CIRCLE)).toBe(true);
  });
});
