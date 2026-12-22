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
import { join } from 'path';

/**
 * A member who turned real-time sharing off in a circle is served at their last
 * location, frozen, in `/latest`'s `last_known` (the same row as a `locations`
 * entry, plus `location_sharing: "off"`; omitted when empty). The web keeps it
 * only when it opens under the circle's current key, per circle, and never as a
 * live position, a "last seen" or alert input.
 *
 * The crypto is the stand-in of locations.rowRules.test.ts: a field's `nonce` names the version that
 * opens it (`v2`), its `ciphertext` carries the plaintext; this browser seals
 * under v2.
 */

const { apiGetMock, evaluator, sealing } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  sealing: { version: 2 },
  evaluator: {
    evaluateLocation: vi.fn(),
    evaluateSelfLocation: vi.fn(),
  },
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  hasSessionKey: () => true,
  importSessionKey: () => {},
  openLocationPayload: (_c: string, p: { nonce: string; ciphertext: string }) =>
    ({ json: p.ciphertext, keyVersion: Number(p.nonce.slice(1)), senderVerified: false }),
  decryptDataV2Opened: (_c: string, p: { nonce: string; ciphertext: string }) =>
    ({ text: p.ciphertext, keyVersion: Number(p.nonce.slice(1)) }),
  isCurrentKeyVersion: (_c: string, v: number) => v === sealing.version,
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

vi.mock('./placeAlertEvaluator', () => ({
  evaluateLocation: evaluator.evaluateLocation,
  evaluateSelfLocation: evaluator.evaluateSelfLocation,
  clearPlaceAlertState: () => {},
  signedInUserId: () => 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
}));

import { locationsStore } from './locations';
import { readCode } from '../lib/readCode.fixture';

const ME = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const A = 'cccccccc-3333-4333-8333-cccccccccccc';
const B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const CIRCLE = 'dddddddd-4444-4444-8444-dddddddddddd';
const OTHER = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
const SELF = '00000000-0000-0000-0000-000000000000';

const rowOf = (userId: string, lat: number, tsMs: number, v = 2) => ({
  user_id: userId,
  encrypted_payload: { nonce: `v${v}`, ciphertext: JSON.stringify({ lat, lng: lat, timestamp: tsMs }) },
});
/** One answer of /locations/latest, verbatim shape: `last_known` omitted when empty. */
const answer = (locations: ReturnType<typeof rowOf>[], lastKnown: ReturnType<typeof rowOf>[]) => ({
  success: true,
  data: lastKnown.length
    ? { locations, last_known: lastKnown.map((r) => ({ ...r, location_sharing: 'off' })) }
    : { locations },
});
const read = (circleId: string, locations: ReturnType<typeof rowOf>[], lastKnown: ReturnType<typeof rowOf>[]) => {
  apiGetMock.mockResolvedValueOnce(answer(locations, lastKnown));
  return locationsStore.fetchLatestLocations(circleId);
};
const frozen = (circleId: string, userId: string) => {
  const f = locationsStore.frozenLocation(circleId, userId);
  return f ? { lat: f.lat, ts: f.timestamp.getTime() } : null;
};

beforeEach(() => {
  sealing.version = 2;
  apiGetMock.mockReset();
  vi.clearAllMocks();
  locationsStore.clearLocations();
});

describe('a member\'s frozen last location', () => {
  it('is kept for the circle, beside the live ones, and is none of them', async () => {
    await read(CIRCLE, [rowOf(B, 5, 1000)], [rowOf(A, 10, 900)]);
    expect(frozen(CIRCLE, A)).toEqual({ lat: 10, ts: 900 });
    // Not a live position, not the guard's high-water, not alert input.
    expect(locationsStore.memberLocations().has(A)).toBe(false);
    expect(locationsStore.lastAcceptedLocation(CIRCLE, A)).toBeUndefined();
    expect(evaluator.evaluateLocation).toHaveBeenCalledTimes(1);
    expect(evaluator.evaluateLocation.mock.calls[0][0]).toBe(B);
    // The live one is unchanged by it.
    expect(locationsStore.memberLocations().get(B)?.lat).toBe(5);
    expect(frozen(CIRCLE, B)).toBeNull();
  });

  it('only under the circle\'s CURRENT key: after a rotation, none (v3.2)', async () => {
    await read(CIRCLE, [], [rowOf(A, 10, 900, 1)]);
    expect(frozen(CIRCLE, A)).toBeNull();
    await read(CIRCLE, [], [rowOf(A, 10, 900, 2)]);
    expect(frozen(CIRCLE, A)).toEqual({ lat: 10, ts: 900 });
    sealing.version = 3;
    await read(CIRCLE, [], [rowOf(A, 10, 900, 2)]);
    expect(frozen(CIRCLE, A)).toBeNull();
  });

  it('per circle: never shown for another circle, and another circle\'s read leaves it alone (v3.3)', async () => {
    await read(CIRCLE, [], [rowOf(A, 10, 900)]);
    expect(frozen(OTHER, A)).toBeNull();
    await read(OTHER, [rowOf(A, 20, 1000)], []);
    expect(frozen(CIRCLE, A)).toEqual({ lat: 10, ts: 900 });
    expect(frozen(OTHER, A)).toBeNull();
    // Asked for in any spelling.
    expect(frozen(CIRCLE.toUpperCase(), A.toUpperCase())).toEqual({ lat: 10, ts: 900 });
    expect(locationsStore.frozenIn(CIRCLE).size).toBe(1);
    expect(locationsStore.frozenIn(OTHER).size).toBe(0);
  });

  it('each read replaces the last: one with none clears it; a failed read is no news', async () => {
    await read(CIRCLE, [], [rowOf(A, 10, 900)]);
    apiGetMock.mockResolvedValueOnce({ success: false, error: 'x' });
    await locationsStore.fetchLatestLocations(CIRCLE);
    expect(frozen(CIRCLE, A), 'a failed read changes nothing').toEqual({ lat: 10, ts: 900 });
    await read(CIRCLE, [rowOf(A, 11, 1000)], []);
    expect(frozen(CIRCLE, A), 'back on: no frozen row any more').toBeNull();
  });

  it('shared as an area, it is drawn as one, as a live fix would be', async () => {
    apiGetMock.mockResolvedValueOnce({
      success: true,
      data: { locations: [], last_known: [{ ...rowOf(A, 10, 900), sharing_mode: 'approximate', approximate_radius_miles: 3, location_sharing: 'off' }] },
    });
    await locationsStore.fetchLatestLocations(CIRCLE);
    const r = locationsStore.frozenLocation(CIRCLE, A)?.areaRadiusMeters;
    expect(r == null ? r : Math.round((r / 1609.344) * 1000) / 1000).toBe(3.75);
    await read(CIRCLE, [], [rowOf(A, 10, 900)]);
    expect(locationsStore.frozenLocation(CIRCLE, A)?.areaRadiusMeters).toBeNull();
  });

  it('a row naming me is never mine to draw; the personal feed has none; sign-out forgets them', async () => {
    await read(CIRCLE, [], [rowOf(ME, 10, 900), rowOf(A, 12, 950)]);
    expect(frozen(CIRCLE, ME)).toBeNull();
    expect(frozen(CIRCLE, A)).toEqual({ lat: 12, ts: 950 });
    await locationsStore.noteFrozenRows(SELF, [rowOf(A, 13, 960)]);
    expect(locationsStore.frozenIn(SELF).size).toBe(0);
    locationsStore.clearLocations();
    expect(frozen(CIRCLE, A)).toBeNull();
  });
});

describe('the map page draws it, and only there (source)', () => {
  const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
  const store = readCode(join(__dirname, 'locations.ts'));

  it('the store\'s rule: current key only, never through the live path', () => {
    const fn = store.slice(store.indexOf('const noteFrozenRows = async'), store.indexOf('const frozenIn = '));
    expect(fn).toContain("if (decoded.kind === 'drop' || !decoded.row.current) continue;");
    expect(fn).toContain('setFrozenLocations((prev) => new Map(prev).set(key, byMember));');
    expect(fn).not.toMatch(/acceptMemberLocation|evaluateLocation|setMemberLocations|lastAccepted/);
  });

  it('both readers of /latest note it', () => {
    expect(store).toContain('await noteFrozenRows(circleId, response.data.last_known);');
    expect(page).toContain('if (locationsOk && locationsData?.success) {\n        await locationsStore.noteFrozenRows(circleId, locationsData.data?.last_known);');
  });

  it('drawn for a member the roster says is off, in this circle, never over a held position, never mine', () => {
    const rule = page.slice(page.indexOf('const frozenFor = (m: Member)'), page.indexOf('const asDrawn ='));
    expect(rule).toContain('if (sameId(m.id, getCurrentUserId()) || m.lat !== undefined) return null;');
    expect(rule).toContain("if (effectiveSharing(m.sharing, new Date()) !== 'off') return null;");
    expect(rule).toContain('return circleId && membersCircleId() === circleId ? locationsStore.frozenLocation(circleId, m.id) : null;');
    // A copy for the marker and the panel alone: never put back into members().
    expect(page.split('asDrawn').length - 1).toBe(3);
    expect(page).toContain('const drawnMembers = members().map(asDrawn);');
    // A frozen location shared as an area shows nothing finer in the panel either.
    expect(page).toContain('return !!member && memberArea(asDrawn(member)) !== null;');
  });

  it('grey, still, and named for what it is; no live highlight; the panel knows', () => {
    expect(page).toContain('const locationIsLive = !member.frozen && isLocationLive(member.locationTimestamp);');
    expect(page).toContain("label: member.frozen\n            ? member.nameKnown\n              ? t('sharingStatus.detailOff', { name: member.name })\n              : t('sharingStatus.detailOffUnnamed')");
    expect(page).toContain("${member.frozen ? `<div style=\"color: #ddd; font-size: 12px;\">${escapeHtml(t('sharingStatus.off'))}</div>` : ''}");
    expect(page).toContain('if (!sharingOff) showHighlightedSegments({');
    const start = page.indexOf('const sharingOff = member.frozen;');
    const click = page.slice(start, page.indexOf("el.addEventListener('contextmenu'", start));
    expect(click.split('sharingOff,').length - 1).toBe(4);
  });

  it('the panel says why it stands still and when they shared it, above the address; no destination from it', () => {
    const panel = page.slice(page.indexOf('const frozen = sel.sharingOff && member ? frozenFor(member) : null;'), page.indexOf('<Show when={mapSearch.selectedLocation()?.name && !mapSearch.selectedLocation()?.memberName}>'));
    expect(panel).toContain("<div class=\"location-sharing-off\">\n                            {member.nameKnown ? t('sharingStatus.detailOff', { name: member.name }) : t('sharingStatus.detailOffUnnamed')}\n                          </div>");
    expect(panel).toContain("<div class=\"location-frozen-time\">{t('time.lastPing')} {formatRelativeTime(frozen.timestamp)}</div>");
    expect(page).toContain('<Show when={!loc?.sharingOff}>\n                          <button\n                            class="location-action-btn"\n                            onClick={() => {\n                              const loc = mapSearch.selectedLocation();\n                              if (loc) {\n                                setDestinationFromPlace({');
  });

  it('a read that changes them redraws, from the members effect', () => {
    expect(page).toContain("const _filter = historyFilterMemberId();\n    const _frozen = locationsStore.frozenIn(selectedCircle());");
  });
});
