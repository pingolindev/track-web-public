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

// Post-quantum writers: the switch, and the three request builders that carry a seal beside
// the classical wrap (stores/circles.ts has no seam for them, so their shape is read).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { pqReadsToReport, pqSealWritersEnabled, sendPqReads, WRITES_PAIRS } from './pqWriters';
import { readCode } from './readCode.fixture';

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  } as Storage;
}

afterEach(() => vi.unstubAllGlobals());

describe('the writers switch', () => {
  it('is on for the product site and the dev site alike', () => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('location', { hostname: 'track.pingolindev.com' });
    expect(pqSealWritersEnabled()).toBe(true);
    vi.stubGlobal('location', { hostname: 'track.pingolin.com' });
    expect(pqSealWritersEnabled()).toBe(true);
  });

  it('is off in a browser whose pq-seal-writers says false', () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('location', { hostname: 'track.pingolin.com' });
    storage.setItem('pq-seal-writers', 'false');
    expect(pqSealWritersEnabled()).toBe(false);
    storage.setItem('pq-seal-writers', 'true');
    expect(pqSealWritersEnabled()).toBe(true);
  });});

describe('the readiness a tab with the root reports', () => {
  it('adds bit 32 where the page writes seals, each then with its ML-DSA half', () => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('location', { hostname: 'track.pingolindev.com' });
    expect(WRITES_PAIRS).toBe(32);
    expect(pqReadsToReport()).toBe(1 | 4 | 8 | 32);
  });

  it('reports 1 | 4 | 8 only where writers are off', () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('location', { hostname: 'track.pingolin.com' });
    storage.setItem('pq-seal-writers', 'false');
    expect(pqReadsToReport()).toBe(13);
    storage.removeItem('pq-seal-writers');
    expect(pqReadsToReport()).toBe(13 | 32);
  });
});

describe('the requests that carry a seal', () => {
  const store = readCode(join(__dirname, '..', 'stores', 'circles.ts'));
  const after = (marker: string, length = 1600) => {
    const at = store.indexOf(marker);
    expect(at).toBeGreaterThan(-1);
    return store.slice(at, at + length);
  };

  // Each copy is made of the classical wrap and the member's seal, and goes on the wire as the
  // writers' rule gives it (lib/sealAlone ruledCopyFields): the seal beside the wrap, alone for
  // a reader of seals alone or a member held to seals, or not at all.
  it('a delivery, an eject and a rotation hand the wrap and the seal to the rule, and send what it gives', () => {
    const delivery = after('const copy = memberCopy(', 700);
    expect(delivery).toContain('sealFields(kems, circleId, circleId, device.me, d.userId, d.keys, device.activeVersion, DOMAIN_CIRCLE_MEMBER_WRAP),\n          kems, circleId, device.me, d.userId,');
    expect(after('/members/${d.userId}/access`, {', 200)).toContain('key_version: device.activeVersion,\n          ...copy,');
    // A member the rule gives no copy is not delivered to.
    expect(delivery).toContain('if (!copy) {');

    const recorded = after('const wraps = built.wrapTo.flatMap((w) => {', 2200);
    expect(recorded).toContain('const pq = sealFields(kems, tempCircleId, circleId, senderUserId, w.userId, keys, built.version, DOMAIN_ROTATION_MEMBER_WRAP);');
    expect(recorded.match(/pq, kems, circleId, senderUserId, w\.userId,/g)?.length).toBe(2);
    // No copy for this account stops the change; no copy for a member leaves them pending.
    expect(recorded).toContain('if (self !== null && canonicalIdOrNull(w.userId) === self) throw new Error(WAITING_TO_SYNC);');
    expect(store).toContain('member_wraps: wraps.map((w) => ({ user_id: w.userId, ...w.eject })),');
    expect(store).toContain('member_keys: wraps.map((w) => ({ user_id: w.userId, ...w.rotate })),');

    const refresh = after('memberKeysOut = plan.wrap.flatMap((w) => {', 1400);
    expect(refresh).toContain('sealFields(kems, creationData.tempCircleId, circleId, senderUserId, w.userId, w.keys, newVersion, DOMAIN_ROTATION_MEMBER_WRAP),\n          kems, circleId, senderUserId, w.userId,');
    expect(refresh).toContain('sealless.push(w.userId);');
    expect(store).toContain('pending_members: [...plan.pending, ...sealless],');

    expect(store.match(/inviteCopyRuled\(body, (q\.)?circleId, me, recipient\);/g)?.length).toBe(2);
  });
});

describe('sendPqReads', () => {
  it('puts the bits for this session and reads the answer, so the request does not stay open', async () => {
    let answer: Response | undefined;
    const fetchImpl = vi.fn(async () => {
      answer = new Response(JSON.stringify({ success: true, data: null }), { status: 200 });
      return answer;
    });
    await sendPqReads('/api/v1', 1 | 4 | 8 | 32, fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/auth/session/pq-reads');
    expect(init.method).toBe('PUT');
    expect(init.credentials).toBe('include');
    expect(JSON.parse(String(init.body))).toEqual({ reads: 45, client: 'web' });
    expect(answer?.bodyUsed).toBe(true);
  });
});
