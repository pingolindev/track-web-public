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
import { MAX_PAGES, putOwnHead, readRefreshRecords } from './refreshFetch';

/**
 * The records read, against a server that is only asked, never trusted: a
 * reply that doesn't hold together is no answer.
 */

const C1 = 'c1c1c1c1-2222-4333-8444-555555555555';
const C2 = 'd2d2d2d2-2222-4333-8444-555555555555';
const U = 'aaaaaaaa-0000-4000-8000-00000000000a';
const wire = (b: number) => (b.toString(16).padStart(2, '0')).repeat(103 + 66 + 32);
const sig = (b: number) => (b.toString(16).padStart(2, '0')).repeat(64);
const head = { user_id: U, head: '01'.repeat(69), signature: sig(7) };
const rec = (v: number) => ({ version: v, record: wire(v), signature: sig(v) });
const ok = (data: unknown) => ({ success: true as const, data });

/** A scripted server: one reply per page, and the bodies it was sent. */
function server(pages: unknown[]) {
  const sent: Array<Record<string, number>> = [];
  const post = async (_url: string, body: unknown) => {
    sent.push({ ...(body as { since: Record<string, number> }).since });
    const next = pages.shift();
    return (next ?? { success: false, error: 'no more pages' }) as never;
  };
  return { post, sent };
}

describe('the records read', () => {
  it('one page: every circle, its records oldest first, and its members\' heads', async () => {
    const s = server([ok({ circles: [{ circle_id: C1, records: [rec(2), rec(3)], heads: [head], complete: true }, { circle_id: C2, records: [], heads: [], complete: true }], more: false })]);
    const r = await readRefreshRecords({ [C1]: 1 }, s.post);
    expect(s.sent).toEqual([{ [C1]: 1 }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const c1 = r.circles.find((c) => c.circleId === C1)!;
    expect(c1.records.map((x) => x.version)).toEqual([2, 3]);
    expect(c1.records[0].wire.length).toBe(103 + 66 + 32);
    expect(c1.heads.map((h) => h.userId)).toEqual([U]);
    expect(r.circles.find((c) => c.circleId === C2)!.records).toEqual([]);
  });

  it('pages continue with the same map, each circle raised to the last version it got', async () => {
    const s = server([
      ok({ circles: [{ circle_id: C1, records: [rec(1), rec(2)], heads: [], complete: false }, { circle_id: C2, records: [], heads: [], complete: false }], more: true }),
      ok({ circles: [{ circle_id: C1, records: [rec(3)], heads: [head], complete: true }, { circle_id: C2, records: [rec(1)], heads: [], complete: true }], more: false }),
    ]);
    const r = await readRefreshRecords({}, s.post);
    expect(s.sent).toEqual([{}, { [C1]: 2 }]);
    expect(r.ok && r.circles.find((c) => c.circleId === C1)!.records.map((x) => x.version)).toEqual([1, 2, 3]);
    expect(r.ok && r.circles.find((c) => c.circleId === C2)!.records.map((x) => x.version)).toEqual([1]);
  });

  it('a circle complete on an earlier page comes again with its heads: the newest page\'s stand', async () => {
    const other = { ...head, user_id: 'bbbbbbbb-0000-4000-8000-00000000000b' };
    const s = server([
      ok({ circles: [{ circle_id: C1, records: [rec(1)], heads: [head], complete: true }, { circle_id: C2, records: [rec(1)], heads: [], complete: false }], more: true }),
      ok({ circles: [{ circle_id: C1, records: [], heads: [other], complete: true }, { circle_id: C2, records: [rec(2)], heads: [], complete: true }], more: false }),
    ]);
    const r = await readRefreshRecords({}, s.post);
    expect(r.ok && r.circles.find((c) => c.circleId === C1)!.heads.map((h) => h.userId)).toEqual([other.user_id]);
  });

  it('is no answer when the reply doesn\'t hold together', async () => {
    const cases: Array<[string, unknown[]]> = [
      ['refused', [{ success: false, error: 'x', status: 503 }]],
      ['a version at or below since', [ok({ circles: [{ circle_id: C1, records: [rec(1)], heads: [], complete: true }], more: false })]],
      ['versions out of order', [ok({ circles: [{ circle_id: C1, records: [rec(3), rec(2)], heads: [], complete: true }], more: false })]],
      ['a version twice', [ok({ circles: [{ circle_id: C1, records: [rec(2), rec(2)], heads: [], complete: true }], more: false })]],
      ['not hex', [ok({ circles: [{ circle_id: C1, records: [{ version: 2, record: 'zz', signature: sig(1) }], heads: [], complete: true }], more: false })]],
      ['a short signature', [ok({ circles: [{ circle_id: C1, records: [{ version: 2, record: wire(2), signature: '00'.repeat(63) }], heads: [], complete: true }], more: false })]],
      ['a head of 68 bytes', [ok({ circles: [{ circle_id: C1, records: [], heads: [{ ...head, head: '01'.repeat(68) }], complete: true }], more: false })]],
      ['heads on an incomplete circle', [
        ok({ circles: [{ circle_id: C1, records: [rec(2)], heads: [head], complete: false }], more: true }),
        ok({ circles: [{ circle_id: C1, records: [rec(3)], heads: [head], complete: true }], more: false }),
      ]],
      ['a last page with an incomplete circle', [ok({ circles: [{ circle_id: C1, records: [], heads: [], complete: false }], more: false })]],
      ['a circle id that is not one', [ok({ circles: [{ circle_id: 'x', records: [], heads: [], complete: true }], more: false })]],
    ];
    for (const [what, pages] of cases) {
      const r = await readRefreshRecords({ [C1]: 1 }, server(pages).post);
      expect(r.ok, what).toBe(false);
    }
  });

  it('a head\'s user id is kept in its canonical spelling, whatever the server sends; one that isn\'t a UUID is no answer', async () => {
    for (const spelling of [U.toUpperCase(), U.replace(/-/g, ''), U.toUpperCase().replace(/-/g, '')]) {
      const s = server([ok({ circles: [{ circle_id: C1, records: [rec(2)], heads: [{ ...head, user_id: spelling }], complete: true }], more: false })]);
      const r = await readRefreshRecords({ [C1]: 1 }, s.post);
      expect(r.ok, spelling).toBe(true);
      if (!r.ok) return;
      expect(r.circles[0].heads.map((h) => h.userId), spelling).toEqual([U]);
    }
    const bad = server([ok({ circles: [{ circle_id: C1, records: [rec(2)], heads: [{ ...head, user_id: 'not-a-uuid' }], complete: true }], more: false })]);
    expect((await readRefreshRecords({ [C1]: 1 }, bad.post)).ok).toBe(false);
  });

  it('an entry naming the personal key\'s slot as a circle is dropped, and the rest of the reply taken: the server lists only the account\'s circles', async () => {
    const NIL = '00000000-0000-0000-0000-000000000000';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const spelling of [NIL, NIL.toUpperCase()]) {
        const s = server([ok({ circles: [{ circle_id: spelling, records: [rec(1)], heads: [head], complete: true }, { circle_id: C1, records: [rec(2)], heads: [head], complete: true }], more: false })]);
        const r = await readRefreshRecords({ [C1]: 1 }, s.post);
        expect(r.ok, spelling).toBe(true);
        if (!r.ok) return;
        expect(r.circles.map((c) => c.circleId), spelling).toEqual([C1]);
      }
      expect(warn).toHaveBeenCalledWith('[refresh] the records read named the personal key\'s slot as a circle: that entry is dropped');
    } finally {
      warn.mockRestore();
    }
  });

  it('a page that says more but moves nothing ends the read at once: a server loop is no answer', async () => {
    let asked = 0;
    const post = async () => {
      asked++;
      return ok({ circles: [{ circle_id: C1, records: [], heads: [], complete: false }], more: true }) as never;
    };
    expect((await readRefreshRecords({}, post)).ok).toBe(false);
    expect(asked).toBe(1);
  });

  it('follows at most MAX_PAGES pages', async () => {
    let v = 0;
    const post = async () => ok({ circles: [{ circle_id: C1, records: [rec(++v)], heads: [], complete: false }], more: true }) as never;
    const r = await readRefreshRecords({}, post);
    expect(r.ok).toBe(false);
    expect(v).toBe(MAX_PAGES);
  });
});

describe('publishing this account\'s head', () => {
  const headBytes = Uint8Array.from({ length: 69 }, (_, i) => i);
  const signature = new Uint8Array(64).fill(0xab);

  it('PUTs the head and its signature as hex to the circle\'s head; true once the server answered, stored or not', async () => {
    const sent: Array<[string, unknown]> = [];
    const put = async (url: string, body: unknown) => {
      sent.push([url, body]);
      return ok({ stored: sent.length === 1 }) as never;
    };
    expect(await putOwnHead(C1, headBytes, signature, put)).toBe(true);
    expect(await putOwnHead(C1, headBytes, signature, put), 'the server keeps a newer or this very head').toBe(true);
    expect(sent[0]).toEqual([`/api/v1/circles/${C1}/head`, { head: Buffer.from(headBytes).toString('hex'), signature: 'ab'.repeat(64) }]);
  });

  it('false on a refusal or no answer: the next import tries again', async () => {
    const refused = async () => ({ success: false, status: 400, errorCode: 'key_refresh_head_invalid', error: 'x' }) as never;
    const offline = async () => ({ success: false, error: 'Network error' }) as never;
    expect(await putOwnHead(C1, headBytes, signature, refused)).toBe(false);
    expect(await putOwnHead(C1, headBytes, signature, offline)).toBe(false);
  });
});

describe('ML-DSA halves in the records read and the head put', () => {
  const half = (b: number) => (b.toString(16).padStart(2, '0')).repeat(3309);
  it('takes a record\'s and a head\'s half of 3309 bytes, and refuses the read for any other', async () => {
    const page = (r: object, h: object) => ok({ circles: [{ circle_id: C1, records: [{ ...rec(2), ...r }], heads: [{ ...head, ...h }], complete: true }], more: false });
    const r = await readRefreshRecords({ [C1]: 1 }, server([page({ signature_mldsa: half(9) }, { signature_mldsa: half(8) })]).post);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.circles[0].records[0].signatureMldsa?.length).toBe(3309);
    expect(r.circles[0].heads[0].signatureMldsa?.[0]).toBe(8);
    const none = await readRefreshRecords({ [C1]: 1 }, server([page({}, {})]).post);
    expect(none.ok && none.circles[0].records[0].signatureMldsa).toBe(undefined);
    for (const bad of ['09'.repeat(3308), 'zz'.repeat(3309)]) {
      expect((await readRefreshRecords({ [C1]: 1 }, server([page({ signature_mldsa: bad }, {})]).post)).ok).toBe(false);
      expect((await readRefreshRecords({ [C1]: 1 }, server([page({}, { signature_mldsa: bad })]).post)).ok).toBe(false);
    }
  });

  it('puts a head with its half when it has one', async () => {
    const bodies: unknown[] = [];
    const put = async (_url: string, body: unknown) => {
      bodies.push(body);
      return { success: true as const, data: { stored: true } } as never;
    };
    await putOwnHead(C1, new Uint8Array(69).fill(1), new Uint8Array(64).fill(2), put, new Uint8Array(3309).fill(3));
    await putOwnHead(C1, new Uint8Array(69).fill(1), new Uint8Array(64).fill(2), put);
    expect((bodies[0] as { signature_mldsa?: string }).signature_mldsa).toBe('03'.repeat(3309));
    expect(bodies[1]).not.toHaveProperty('signature_mldsa');
  });
});
