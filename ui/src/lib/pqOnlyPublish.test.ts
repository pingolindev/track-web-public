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

import { describe, expect, it, vi } from 'vitest';
import {
  HALVES_PER_REQUEST, publishWhenSwept, publishingSwitchOn, statementsPaired, toPublish,
  type ListedStatement, type PublishState, type Publisher, type StatementSweep,
} from './pqOnlyPublish';

/** An account that is opted in and ready, on the dev site, with its keys loaded and nothing published. */
const READY: PublishState = { site: true, asked: true, reads: 1 | 4 | 8 | 32, served: false, held: false, keys: true };

describe('who publishes the post-quantum-only statement', () => {
  it('only an account that is opted in, ready, with its keys, on a build that may, and not done yet', () => {
    expect(toPublish(READY)).toBe(true);
    const not: Array<[Partial<PublishState>, string]> = [
      [{ asked: false }, '/auth/me did not say so'],
      [{ site: false }, 'not the dev site'],
      [{ keys: false }, 'no root or no real signing key'],
      [{ served: true }, '/auth/me serves a statement already'],
      [{ held: true }, 'a statement is kept here (or the store cannot say)'],
      [{ reads: 1 | 4 | 8 }, 'a session does not write pairs'],
      [{ reads: 1 | 4 | 32 }, 'a session does not read a seal alone'],
      [{ reads: 0 }, 'no readiness served'],
    ];
    for (const [change, why] of not) expect(toPublish({ ...READY, ...change }), why).toBe(false);
  });

  it('the publishing switch is the dev site, and nothing that only looks like it', () => {
    for (const host of ['track.pingolindev.com', 'pingolindev.com', 'TRACK.PINGOLINDEV.COM']) expect(publishingSwitchOn(host), host).toBe(true);
    for (const host of ['track.pingolin.com', 'pingolin.com', 'localhost', 'pingolindev.com.example.org', 'notpingolindev.com', '', undefined]) {
      expect(publishingSwitchOn(host as string | undefined), String(host)).toBe(false);
    }
  });
});

/** A server that keeps halves: what it lists, what it was sent. `mine`: the statements this browser signs. */
function server(statements: string[], opts: { mine?: (s: string) => boolean; keeps?: (s: string) => boolean; pageSize?: number } = {}) {
  const unpaired = new Set(statements);
  const added: string[][] = [];
  const lists: number[] = [];
  const io: StatementSweep = {
    list: async () => {
      const all = [...unpaired];
      const page = all.slice(0, opts.pageSize ?? all.length);
      lists.push(page.length);
      return { statements: page.map((statementHex): ListedStatement => ({ statementHex, signatureHex: `sig-${statementHex}` })), more: page.length < all.length };
    },
    half: (st) => ((opts.mine ?? (() => true))(st.statementHex) ? `half-${st.statementHex}` : null),
    add: async (halves) => {
      added.push(halves.map((h) => h.statement));
      for (const h of halves) {
        expect(h.signature_mldsa).toBe(`half-${h.statement}`);
        if ((opts.keeps ?? (() => true))(h.statement)) unpaired.delete(h.statement);
      }
      return true;
    },
  };
  return { io, added, lists, left: () => [...unpaired] };
}

describe('the sweep: every statement of this account gains its half before it publishes', () => {
  it('nothing listed: through at once, with nothing sent', async () => {
    const s = server([]);
    expect(await statementsPaired(s.io)).toBe('paired');
    expect(s.added).toEqual([]);
    expect(s.lists).toEqual([0]);
  });

  it('each listed statement gets its half, and a fresh list with none left is what says "through"', async () => {
    const s = server(['a', 'b', 'c']);
    expect(await statementsPaired(s.io)).toBe('paired');
    expect(s.added).toEqual([['a', 'b', 'c']]);
    expect(s.lists, 'the list is read again after the halves went up').toEqual([3, 0]);
    expect(s.left()).toEqual([]);
  });

  it('more than a request carries go in several, and a list cut short is read on', async () => {
    const many = Array.from({ length: HALVES_PER_REQUEST * 2 + 5 }, (_, i) => `s${i}`);
    const s = server(many, { pageSize: HALVES_PER_REQUEST + 10 });
    expect(await statementsPaired(s.io)).toBe('paired');
    expect(s.added.map((a) => a.length)).toEqual([HALVES_PER_REQUEST, 10, HALVES_PER_REQUEST - 5]);
    expect(s.left()).toEqual([]);
  });

  it('a statement this browser does not sign is left alone and holds nothing up', async () => {
    const s = server(['mine', 'before-a-reset'], { mine: (st) => st === 'mine' });
    expect(await statementsPaired(s.io)).toBe('paired');
    expect(s.added).toEqual([['mine']]);
    expect(s.left()).toEqual(['before-a-reset']);
  });

  it('a list cut short that shows only statements left alone hides the rest: not through', async () => {
    const s = server(['old-1', 'old-2', 'mine'], { mine: (st) => st === 'mine', pageSize: 2 });
    expect(await statementsPaired(s.io)).toBe('not-yet');
    expect(s.added).toEqual([]);
  });

  it('not through when the list gives no answer, before or after the halves', async () => {
    expect(await statementsPaired({ list: async () => null, half: () => 'h', add: async () => true })).toBe('not-yet');
    let lists = 0;
    const answer = await statementsPaired({
      list: async () => (lists++ === 0 ? { statements: [{ statementHex: 'a', signatureHex: 's' }], more: false } : null),
      half: () => 'h',
      add: async () => true,
    });
    expect(answer).toBe('not-yet');
  });

  it('not through when the server does not take a request, or still lists a statement whose half went up', async () => {
    const refused = await statementsPaired({
      list: async () => ({ statements: [{ statementHex: 'a', signatureHex: 's' }], more: false }),
      half: () => 'h',
      add: async () => false,
    });
    expect(refused).toBe('not-yet');
    const s = server(['kept', 'dropped'], { keeps: (st) => st === 'kept' });
    expect(await statementsPaired(s.io)).toBe('not-yet');
    expect(s.added, 'its half is sent once, never again').toEqual([['kept', 'dropped']]);
    expect(s.left()).toEqual(['dropped']);
  });
});

/** A publisher whose every step succeeds, recording the order of what it was asked. */
function publisher(over: Partial<Publisher> = {}, states: PublishState[] = []) {
  const calls: string[] = [];
  let asked = 0;
  const base: Publisher = {
    state: () => {
      calls.push('state');
      return states[Math.min(asked++, states.length - 1)] ?? READY;
    },
    headsPaired: async () => {
      calls.push('heads');
      return 'paired';
    },
    statementsPaired: async () => {
      calls.push('statements');
      return 'paired';
    },
    sign: async () => {
      calls.push('sign');
      return { signatureB64: 'sig', mldsaSignatureB64: 'half' };
    },
    put: async () => {
      calls.push('put');
      return 'stored';
    },
    readBack: async () => {
      calls.push('readBack');
    },
  };
  return { p: { ...base, ...over }, calls };
}

describe('sweep, then publish', () => {
  it('heads, then statements, then the statement; kept only from what /auth/me serves back', async () => {
    const { p, calls } = publisher();
    expect(await publishWhenSwept(p)).toBe('published');
    expect(calls).toEqual(['state', 'heads', 'state', 'statements', 'state', 'sign', 'put', 'readBack']);
  });

  it('an account that is not asked does nothing at all', async () => {
    const { p, calls } = publisher({}, [{ ...READY, asked: false }]);
    expect(await publishWhenSwept(p)).toBe('not-asked');
    expect(calls).toEqual(['state']);
  });

  it('a sweep that is not through publishes nothing: heads first, statements only after them', async () => {
    const heads = publisher({ headsPaired: async () => 'not-yet' });
    expect(await publishWhenSwept(heads.p)).toBe('sweeping');
    expect(heads.calls).toEqual(['state']);
    const statements = publisher({ statementsPaired: async () => 'not-yet' });
    expect(await publishWhenSwept(statements.p)).toBe('sweeping');
    expect(statements.calls).toEqual(['state', 'heads', 'state']);
  });

  it('what changed during the sweep counts: a statement served or kept meanwhile, or a sign-out, stops it before the next step', async () => {
    // After the heads: no statement of this account's gains a half once one is served.
    const afterHeads = publisher({}, [READY, { ...READY, served: true }]);
    expect(await publishWhenSwept(afterHeads.p)).toBe('not-asked');
    expect(afterHeads.calls).toEqual(['state', 'heads', 'state']);
    // After the statements: nothing is signed or sent.
    const afterStatements = publisher({}, [READY, READY, { ...READY, held: true }]);
    expect(await publishWhenSwept(afterStatements.p)).toBe('not-asked');
    expect(afterStatements.calls).toEqual(['state', 'heads', 'state', 'statements', 'state']);
  });

  it('a statement that cannot be signed, is refused or is not sent is not read back as published', async () => {
    const unsigned = publisher({ sign: async () => null });
    expect(await publishWhenSwept(unsigned.p)).toBe('failed');
    expect(unsigned.calls).not.toContain('put');
    for (const answer of ['refused', 'failed'] as const) {
      const { p, calls } = publisher({ put: async () => answer });
      expect(await publishWhenSwept(p)).toBe(answer);
      expect(calls).not.toContain('readBack');
    }
  });

  it('never throws: a step that does is a failed attempt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { p } = publisher({ headsPaired: async () => { throw new Error('offline'); } });
    expect(await publishWhenSwept(p)).toBe('failed');
    warn.mockRestore();
  });
});
