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

/**
 * The one row decoder (lib/locationRows): a row naming me is dropped before
 * its payload opens, a user id that is no UUID is dropped and counted, and a
 * row is current only when the payload, the sealed user id and the sealed
 * time it used all opened under the version this browser seals under.
 *
 * The crypto is a stand-in: a field's `nonce` names the version that "opens"
 * it (`v2`), its `ciphertext` carries the plaintext.
 */

const { crypto, sealing } = vi.hoisted(() => ({
  sealing: { version: 2 },
  crypto: {
    hasSessionKey: vi.fn((_c: string, _id: string) => true),
    openLocationPayload: vi.fn((_c: string, p: { nonce: string; ciphertext: string }) =>
      ({ json: p.ciphertext, keyVersion: Number(p.nonce.slice(1)), senderVerified: false })),
    decryptDataV2Opened: vi.fn((_c: string, p: { nonce: string; ciphertext: string }) =>
      ({ text: p.ciphertext, keyVersion: Number(p.nonce.slice(1)) })),
  },
}));

vi.mock('./crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  hasSessionKey: crypto.hasSessionKey,
  openLocationPayload: crypto.openLocationPayload,
  decryptDataV2Opened: crypto.decryptDataV2Opened,
  isCurrentKeyVersion: (_c: string, v: number) => v === sealing.version,
}));

import { decodeLocationRow, tallyLine, type LocationRow } from './locationRows';

const CIRCLE = '44444444-4444-4444-8444-444444444444';
const SELF = '00000000-0000-0000-0000-000000000000';
const ME = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const MEMBER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const noFetch = vi.fn(async () => undefined);

const fix = (extra: Record<string, unknown> = {}) => JSON.stringify({ lat: 51.5, lng: -0.12, ...extra });
const row = (over: Partial<LocationRow> & { v?: number } = {}): LocationRow => {
  const { v = 2, ...rest } = over;
  return { user_id: MEMBER, encrypted_payload: { nonce: `v${v}`, ciphertext: fix({ timestamp: 1790000000000 }) }, ...rest };
};

beforeEach(() => {
  sealing.version = 2;
  vi.clearAllMocks();
});

describe('one decoder for a location row', () => {
  it('a row naming ME, plain or sealed, in any spelling, is dropped BEFORE its payload opens', async () => {
    for (const spelling of [ME, ME.toUpperCase(), ME.replace(/-/g, '')]) {
      expect(await decodeLocationRow(CIRCLE, row({ user_id: spelling }), ME, noFetch), spelling).toEqual({ kind: 'drop', reason: 'me' });
    }
    const sealedMe = row({ user_id: undefined, encrypted_user_id: { nonce: 'v2', ciphertext: ME.toUpperCase() } });
    expect(await decodeLocationRow(CIRCLE, sealedMe, ME, noFetch)).toEqual({ kind: 'drop', reason: 'me' });
    // The plain id names someone else, the sealed one names me: still mine to drop.
    const both = row({ user_id: MEMBER, encrypted_user_id: { nonce: 'v2', ciphertext: ME } });
    expect(await decodeLocationRow(CIRCLE, both, ME, noFetch)).toEqual({ kind: 'drop', reason: 'me' });
    expect(crypto.openLocationPayload).not.toHaveBeenCalled();
  });

  it('a user id that is no UUID is dropped, never passed on as "some other member"', async () => {
    expect(await decodeLocationRow(CIRCLE, row({ user_id: 'someone' }), ME, noFetch)).toEqual({ kind: 'drop', reason: 'not-a-uuid' });
    expect(await decodeLocationRow(CIRCLE, row({ user_id: undefined }), ME, noFetch)).toEqual({ kind: 'drop', reason: 'no-user' });
    expect(crypto.openLocationPayload).not.toHaveBeenCalled();
  });

  it('the member goes on in its canonical spelling, bound for v3 by it', async () => {
    const r = await decodeLocationRow(CIRCLE, row({ user_id: MEMBER.toUpperCase() }), ME, noFetch);
    expect(r).toMatchObject({ kind: 'row', row: { userId: MEMBER, lat: 51.5, lng: -0.12, timestampMs: 1790000000000, timestampAuthenticated: true, current: true } });
    expect(crypto.openLocationPayload).toHaveBeenCalledWith(CIRCLE, expect.anything(), MEMBER);
  });

  it('current only when the payload opened under the version sealed under — never one below, never one above', async () => {
    const at = async (v: number) => {
      const r = await decodeLocationRow(CIRCLE, row({ v }), ME, noFetch);
      return r.kind === 'row' ? r.row.current : null;
    };
    expect(await at(2)).toBe(true);
    expect(await at(1)).toBe(false);
    expect(await at(3)).toBe(false);
  });

  it('a current payload with a sealed user id (no plain one) under an old version is history', async () => {
    const r = await decodeLocationRow(CIRCLE, row({ user_id: undefined, encrypted_user_id: { nonce: 'v1', ciphertext: MEMBER } }), ME, noFetch);
    expect(r).toMatchObject({ kind: 'row', row: { userId: MEMBER, current: false } });
    const ok = await decodeLocationRow(CIRCLE, row({ user_id: undefined, encrypted_user_id: { nonce: 'v2', ciphertext: MEMBER } }), ME, noFetch);
    expect(ok).toMatchObject({ kind: 'row', row: { current: true } });
  });

  it('a current payload with a SEALED time under an old version is history; the time in the payload is the payload\'s', async () => {
    const payload = { nonce: 'v2', ciphertext: fix() };
    const old = await decodeLocationRow(CIRCLE, { user_id: MEMBER, encrypted_payload: payload, encrypted_timestamp: { nonce: 'v1', ciphertext: '1790000000000' } }, ME, noFetch);
    expect(old).toMatchObject({ kind: 'row', row: { timestampMs: 1790000000000, timestampAuthenticated: true, current: false } });
    const cur = await decodeLocationRow(CIRCLE, { user_id: MEMBER, encrypted_payload: payload, encrypted_timestamp: { nonce: 'v2', ciphertext: '1790000000000' } }, ME, noFetch);
    expect(cur).toMatchObject({ kind: 'row', row: { current: true } });
    const none = await decodeLocationRow(CIRCLE, { user_id: MEMBER, encrypted_payload: payload }, ME, noFetch);
    expect(none).toMatchObject({ kind: 'row', row: { timestampAuthenticated: false, current: true } });
  });

  it('the personal feed: the account\'s own ("self"), never dropped as me, current by the personal key in use', async () => {
    const r = await decodeLocationRow(SELF, row({ user_id: ME }), ME, noFetch);
    expect(r).toMatchObject({ kind: 'row', row: { userId: 'self', current: true } });
    expect(crypto.openLocationPayload).toHaveBeenCalledWith(SELF, expect.anything(), null);
  });

  it('a "s:" row whose session key this circle doesn\'t hold asks for it first; nothing opens → unreadable', async () => {
    crypto.hasSessionKey.mockReturnValueOnce(false);
    const fetchKey = vi.fn(async () => undefined);
    const sRow = row({ encrypted_payload: { nonce: 'v2', ciphertext: fix(), key_id: 's:5e55e55e-0000-4000-8000-000000000001' } });
    await decodeLocationRow(CIRCLE, sRow, ME, fetchKey);
    expect(fetchKey).toHaveBeenCalledWith(CIRCLE, 's:5e55e55e-0000-4000-8000-000000000001');
    crypto.openLocationPayload.mockReturnValueOnce(null as never);
    expect(await decodeLocationRow(CIRCLE, row(), ME, noFetch)).toEqual({ kind: 'drop', reason: 'unreadable' });
  });

  it('a fix moved to a privacy zone\'s center says so (zone_locked); any other says not', async () => {
    const marked = await decodeLocationRow(CIRCLE, row({
      encrypted_payload: { nonce: 'v2', ciphertext: fix({ timestamp: 1790000000000, accuracy: 500, zone_locked: true }) },
    }), ME, noFetch);
    expect(marked).toMatchObject({ kind: 'row', row: { zoneLocked: true, accuracy: 500 } });
    const plain = await decodeLocationRow(CIRCLE, row(), ME, noFetch);
    expect(plain).toMatchObject({ kind: 'row', row: { zoneLocked: false } });
  });

  it('the tally logs counts only, never an id or a position', () => {
    const line = tallyLine('the circle poll', { notAUuid: 2, history: 3, future: 1 })!;
    expect(line).toContain('2 row(s) whose user id is no UUID');
    expect(line).toContain('3 row(s) opened only under a key version');
    expect(line).toContain('1 fix(es) timed beyond the clock skew');
    expect(line).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(tallyLine('the circle poll', { notAUuid: 0, history: 0, future: 0 })).toBeNull();
  });
});

/**
 * The row's plain `sharing_mode` / `approximate_radius_miles` come out of the
 * decoder beside the point (lib/approximateLocation). Rows as the server
 * writes them (routes/locations.rs `LocationResponse`): the two fields are
 * skipped when None, `encrypted_user_id` / `encrypted_device_id` are null.
 */
describe('how the server says to show the member', () => {
  const wire = (extra: string): LocationRow => JSON.parse(
    `{"user_id":"${MEMBER}","encrypted_user_id":null,"encrypted_device_id":null,"day_bucket":20740,` +
    `"encrypted_payload":{"nonce":"v2","ciphertext":${JSON.stringify(fix({ timestamp: 1790000000000 }))},"key_id":"2"}${extra}}`,
  );
  const sharingOf = async (circle: string, extra: string) => {
    const r = await decodeLocationRow(circle, wire(extra), ME, noFetch);
    return r.kind === 'row' ? r.row.sharing : null;
  };

  it('"approximate" with a radius, "approximate" without one, "exact", and no field (an older server)', async () => {
    expect(await sharingOf(CIRCLE, ',"sharing_mode":"approximate","approximate_radius_miles":2,"allow_alerts_on_me":true'))
      .toEqual({ approximate: true, radiusMiles: 2 });
    expect(await sharingOf(CIRCLE, ',"sharing_mode":"approximate","allow_alerts_on_me":true'))
      .toEqual({ approximate: true, radiusMiles: null });
    expect(await sharingOf(CIRCLE, ',"sharing_mode":"exact","allow_alerts_on_me":true')).toEqual({ approximate: false });
    expect(await sharingOf(CIRCLE, '')).toEqual({ approximate: false });
  });

  it('the point itself is the one that arrived: never moved, never snapped again here', async () => {
    const r = await decodeLocationRow(CIRCLE, wire(',"sharing_mode":"approximate","approximate_radius_miles":2'), ME, noFetch);
    expect(r).toMatchObject({ kind: 'row', row: { userId: MEMBER, lat: 51.5, lng: -0.12, current: true } });
  });

  it('the personal feed is this account\'s own: always as sent, whatever the row says', async () => {
    expect(await sharingOf(SELF, ',"sharing_mode":"approximate","approximate_radius_miles":2')).toEqual({ approximate: false });
  });
});
