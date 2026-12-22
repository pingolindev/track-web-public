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

// The post-quantum-only publisher as the app wires it. The rules are lib/pqOnlyPublish's (their
// own tests); here: what is asked of the servers, in which order, for whom, and that an account
// nobody opted in sends nothing at all.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const ME = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CIRCLE = 'aaaaaaaa-0000-4000-8000-000000000002';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  user: { id: '11111111-1111-4111-8111-111111111111' } as { id: string } | null,
  asked: true,
  reads: 1 | 4 | 8 | 32,
  served: null as { signatureB64: string; mldsaSignatureB64: string } | null,
  held: false,
  root: true,
  reread: true,
  /** What /auth/me serves at the next re-read (a statement another device published meanwhile). */
  servedAtReread: null as { signatureB64: string; mldsaSignatureB64: string } | null,
  heads: 'paired' as 'paired' | 'not-yet',
  unpaired: [] as Array<{ statement: string; signature: string }>,
  halves: [] as Array<Array<{ statement: string; signature_mldsa: string }>>,
  put: 'stored' as 'stored' | 'refused' | 'failed',
  listOk: true,
}));

vi.mock('../lib/apiClient', () => ({
  isApiSuccess: (r: { success: boolean }) => r.success === true,
  apiGet: vi.fn(async (url: string) => {
    h.calls.push(`GET ${url}`);
    return h.listOk ? { success: true, data: { statements: [...h.unpaired], more: false } } : { success: false, status: 503, error: 'down' };
  }),
  apiPut: vi.fn(async (url: string, body: { halves: Array<{ statement: string; signature_mldsa: string }> }) => {
    h.calls.push(`PUT ${url}`);
    h.halves.push(body.halves);
    h.unpaired = h.unpaired.filter((st) => !body.halves.some((x) => x.statement === st.statement));
    return { success: true, data: { added: body.halves.length } };
  }),
}));

vi.mock('../lib/accountReadiness', () => ({
  accountPqOnlyPublishAsked: () => h.asked,
  accountTrackReads: () => h.reads,
  accountPqOnlyServed: () => h.served,
  accountHeldToPairs: () => h.held,
}));

vi.mock('../lib/crypto', async (original) => ({
  ...(await original<typeof import('../lib/crypto')>()),
  ensureMlDsa: vi.fn(async () => {}),
  hasPqRoot: () => h.root,
  hasAuthoritativeSigningKey: () => true,
  // Every statement "verifies" here: who it names is the store's own check.
  ownStatementHalf: vi.fn((statementHex: string) => `half-of-${statementHex.slice(0, 8)}`),
  signOwnPqOnlyStatement: vi.fn(async () => {
    h.calls.push('sign');
    return { signatureB64: 'c2ln', mldsaSignatureB64: 'aGFsZg==' };
  }),
}));

vi.mock('../lib/refreshRecords', () => ({
  ownHeadsPaired: vi.fn(async () => {
    h.calls.push('heads');
    return h.heads;
  }),
}));

vi.mock('./auth', () => ({
  authStore: {
    user: () => h.user,
    rereadOwnPqOnly: vi.fn(async () => {
      h.calls.push('reread');
      if (h.reread && h.servedAtReread) h.served = h.servedAtReread;
      return h.reread;
    }),
    putOwnPqOnly: vi.fn(async (signed: { signatureB64: string }) => {
      h.calls.push(`put ${signed.signatureB64}`);
      return h.put;
    }),
  },
}));

import { encodeStatement } from '../lib/membershipStatement';
import { publishPqOnlyAfterImport, resetPqOnlyPublisher } from './pqOnlyPublisher';

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
/** An admission signed (so the bytes say) by `signer`. */
const statementOf = (signer: string, id: string) => toHex(encodeStatement({
  kind: 3, circleId: CIRCLE, statementId: id, signerUserId: signer, issuedAt: 1_800_000_000, expiresAt: 0, atVersion: 1,
  subjectUserId: BOB, subjectSharingKeyHex: '11'.repeat(32), subjectSigningKeyHex: '22'.repeat(32),
} as Parameters<typeof encodeStatement>[0]));
const MINE = statementOf(ME, '44444444-4444-4444-8444-444444444444');
const BOBS = statementOf(BOB, '55555555-5555-4555-8555-555555555555');

beforeEach(() => {
  Object.assign(h, {
    calls: [], user: { id: ME }, asked: true, reads: 1 | 4 | 8 | 32, served: null, held: false, root: true, reread: true,
    servedAtReread: null, heads: 'paired', unpaired: [], halves: [], put: 'stored', listOk: true,
  });
  resetPqOnlyPublisher();
  (globalThis as { location?: { hostname: string } }).location = { hostname: 'track.pingolindev.com' };
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe('the publisher, wired', () => {
  it('an account nobody opted in sends nothing, and is looked at again at the next import', async () => {
    h.asked = false;
    expect(await publishPqOnlyAfterImport()).toBe('not-asked');
    expect(h.calls).toEqual([]);
    // Opted in by the time of a later import in the same page load: it goes then.
    h.asked = true;
    expect(await publishPqOnlyAfterImport()).toBe('published');
  });

  it('nothing on the product site, whatever /auth/me says', async () => {
    (globalThis as { location?: { hostname: string } }).location = { hostname: 'track.pingolin.com' };
    expect(await publishPqOnlyAfterImport()).toBe('not-asked');
    expect(h.calls).toEqual([]);
  });

  it('heads, a fresh /auth/me, the halves of its own statements only, the statement, and what is served back', async () => {
    h.unpaired = [{ statement: MINE, signature: 'aa' }, { statement: BOBS, signature: 'bb' }];
    expect(await publishPqOnlyAfterImport()).toBe('published');
    expect(h.calls).toEqual([
      'heads',
      'reread',
      'GET /api/v1/circles/statements/unpaired',
      'PUT /api/v1/circles/statements/halves',
      'GET /api/v1/circles/statements/unpaired',
      'sign',
      'put c2ln',
      'reread',
    ]);
    // A statement that names another signer gains nothing from this page, whatever its signature.
    expect(h.halves).toEqual([[{ statement: MINE, signature_mldsa: `half-of-${MINE.slice(0, 8)}` }]]);
  });

  it('once a page load and account: a second import starts nothing', async () => {
    expect(await publishPqOnlyAfterImport()).toBe('published');
    h.calls.length = 0;
    expect(await publishPqOnlyAfterImport()).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it('no half goes up without a fresh answer from /auth/me', async () => {
    h.unpaired = [{ statement: MINE, signature: 'aa' }];
    h.reread = false;
    expect(await publishPqOnlyAfterImport()).toBe('sweeping');
    expect(h.calls).toEqual(['heads', 'reread']);
    expect(h.halves).toEqual([]);
  });

  it('no half goes up once /auth/me serves a statement of this account (another device published it)', async () => {
    h.unpaired = [{ statement: MINE, signature: 'aa' }];
    h.servedAtReread = { signatureB64: 'c2ln', mldsaSignatureB64: 'aGFsZg==' };
    expect(await publishPqOnlyAfterImport()).toBe('sweeping');
    expect(h.calls).toEqual(['heads', 'reread']);
    expect(h.halves).toEqual([]);
  });

  it('a list that gives no answer, or heads not paired yet, publishes nothing', async () => {
    h.listOk = false;
    expect(await publishPqOnlyAfterImport()).toBe('sweeping');
    expect(h.calls).toEqual(['heads', 'reread', 'GET /api/v1/circles/statements/unpaired']);
    resetPqOnlyPublisher();
    h.calls.length = 0;
    h.listOk = true;
    h.heads = 'not-yet';
    expect(await publishPqOnlyAfterImport()).toBe('sweeping');
    expect(h.calls).toEqual(['heads']);
  });

  it('a row of the list this page cannot read is no answer, not "none left"', async () => {
    h.unpaired = [{ statement: MINE, signature: 7 as unknown as string }];
    expect(await publishPqOnlyAfterImport()).toBe('sweeping');
    expect(h.calls).not.toContain('sign');
  });

  it('a refusal from auth is not read back as published', async () => {
    h.put = 'refused';
    expect(await publishPqOnlyAfterImport()).toBe('refused');
    expect(h.calls.filter((c) => c === 'reread')).toHaveLength(1);
  });

  it('nobody signed in: nothing', async () => {
    h.user = null;
    expect(await publishPqOnlyAfterImport()).toBeNull();
    expect(h.calls).toEqual([]);
  });
});
