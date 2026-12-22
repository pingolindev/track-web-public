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

// The personal copy, the browser's part: once every session of the account reads seals alone and
// this page writes them, a published copy that still has a classical wrap is replaced by a key
// sealed alone, and each retired copy with a classical wrap loses it, named by the wrap's sha256.
// The crypto is stood in for here (crypto.sealAlone.test.ts tests `personalCopySealAlonePlan`
// itself); what is tested is what is asked of the server, and when.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHash } from 'node:crypto';

const { apiFetchMock, publishMock, planMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  publishMock: vi.fn(),
  planMock: vi.fn(),
}));

vi.mock('./apiClient', () => ({ apiFetch: apiFetchMock }));
vi.mock('./selfKeyPublish', () => ({ publishNewSelfKey: publishMock }));
vi.mock('./crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
  CircleKeyRefusedError: class CircleKeyRefusedError extends Error {},
  selfKeyTakenOnTrust: vi.fn(() => false),
  hasAuthoritativeSigningKey: vi.fn(() => true),
  ensureMlDsa: vi.fn(async () => {}),
  hasPqRoot: vi.fn(() => true),
  personalCopySealAlonePlan: planMock,
}));

import { finishPersonalCopyAlone } from './circleKeyHeal';
import { noteAccountTrackReads } from './accountReadiness';

const ME = '11111111-1111-1111-1111-111111111111';
const SELF = '00000000-0000-0000-0000-000000000000';
const T0 = Date.UTC(2026, 11, 6);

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

const classical = (tag: string, seal = false) => ({
  circle_id: SELF,
  encrypted_circle_key: { nonce: tag.repeat(24), ciphertext: tag.repeat(48) },
  ephemeral_public_key: tag.repeat(32),
  key_version: 1,
  key_chain: [],
  wrap_signature: 'ab'.repeat(64),
  ...(seal ? { pq_wrap: '01'.repeat(1193), pq_wrap_signature: '02'.repeat(64) } : {}),
});
const sealAlone = { circle_id: SELF, key_version: 1, key_chain: [], pq_wrap: '03'.repeat(1193), pq_wrap_signature: '04'.repeat(64) };
const sha = (b: ReturnType<typeof classical>) =>
  createHash('sha256')
    .update(Buffer.concat([b.encrypted_circle_key.ciphertext, b.encrypted_circle_key.nonce, b.ephemeral_public_key].map((h) => Buffer.from(h, 'hex'))))
    .digest('hex');

const retiredKept = classical('aa', true);
const retiredBare = classical('bb');
const posted: Record<string, unknown>[] = [];

beforeEach(() => {
  installStorage();
  localStorage.setItem('pq-seal-writers', 'true');
  noteAccountTrackReads(1 | 4 | 8);
  posted.length = 0;
  publishMock.mockReset().mockResolvedValue({ status: 'published' });
  planMock.mockReset().mockImplementation((_me: string, copy: { encryptedKey: { ciphertext: string } }) =>
    copy.encryptedKey.ciphertext === retiredKept.encrypted_circle_key.ciphertext
      ? { kind: 'drop' }
      : { kind: 'seal', pqWrapHex: '05'.repeat(1193), pqWrapSignatureHex: '06'.repeat(64), pqWrapSignatureMldsaHex: '07'.repeat(3309) });
  apiFetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/v1/users/me/self-key/retired')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: [retiredKept, retiredBare, sealAlone] }) };
    }
    if (url === '/api/v1/users/me/self-key/seal-alone') {
      posted.push(JSON.parse(init!.body as string));
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    }
    throw new Error(`unexpected ${url}`);
  });
});

describe('the personal copy as seals alone', () => {
  it('nothing is asked while not every session reads a seal alone, or with the writers off', async () => {
    noteAccountTrackReads(1 | 4);
    expect(await finishPersonalCopyAlone(ME, classical('cc'))).toEqual({ rotated: false, retiredSealed: 0, retiredDropped: 0 });
    noteAccountTrackReads(1 | 4 | 8);
    localStorage.setItem('pq-seal-alone-writers', 'false');
    expect(await finishPersonalCopyAlone(ME, classical('cc'))).toEqual({ rotated: false, retiredSealed: 0, retiredDropped: 0 });
    expect(publishMock).not.toHaveBeenCalled();
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('replaces a published copy with a classical wrap, then drops the retired copies\' wraps by their sha256', async () => {
    expect(await finishPersonalCopyAlone(ME, classical('cc'), T0)).toEqual({ rotated: true, retiredSealed: 1, retiredDropped: 1 });
    expect(publishMock).toHaveBeenCalledWith(ME, { rotateForSealsAlone: true });
    expect(apiFetchMock.mock.calls[0][0]).toBe('/api/v1/users/me/self-key/retired?seal_alone=1');
    expect(posted).toEqual([
      { copy_sha256: sha(retiredKept) },
      { copy_sha256: sha(retiredBare), pq_wrap: '05'.repeat(1193), pq_wrap_signature: '06'.repeat(64), pq_wrap_signature_mldsa: '07'.repeat(3309) },
    ]);
    expect(planMock).toHaveBeenCalledTimes(2);
  });

  it('a published seal alone is not replaced; the retired copies are looked at every six hours, the rotation tried hourly', async () => {
    await finishPersonalCopyAlone(ME, sealAlone as unknown as ReturnType<typeof classical>, T0);
    expect(publishMock).not.toHaveBeenCalled();
    expect(posted).toHaveLength(2);

    posted.length = 0;
    apiFetchMock.mockClear();
    await finishPersonalCopyAlone(ME, sealAlone as unknown as ReturnType<typeof classical>, T0 + 5 * 3600_000);
    expect(apiFetchMock).not.toHaveBeenCalled();

    publishMock.mockResolvedValue({ status: 'failed' });
    await finishPersonalCopyAlone(ME, classical('cc'), T0 + 5 * 3600_000);
    expect(publishMock).toHaveBeenCalledTimes(1);
    await finishPersonalCopyAlone(ME, classical('cc'), T0 + 5 * 3600_000 + 60_000);
    expect(publishMock, 'once an hour').toHaveBeenCalledTimes(1);
    expect(apiFetchMock, 'a failed rotation does not hurry the retired pass').not.toHaveBeenCalled();
  });

  it('a copy the plan keeps is not sent, and a refused request counts for nothing', async () => {
    planMock.mockReturnValue(null);
    expect(await finishPersonalCopyAlone(ME, sealAlone as unknown as ReturnType<typeof classical>, T0)).toEqual({ rotated: false, retiredSealed: 0, retiredDropped: 0 });
    expect(posted).toHaveLength(0);
  });
});
