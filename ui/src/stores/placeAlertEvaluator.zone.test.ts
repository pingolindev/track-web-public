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
 * Privacy zones: while a member is in one of their zones, their circles get the
 * zone's center. A place larger than the zone can contain that center while the
 * member is really outside the place, so the jump to the center would read as an
 * arrival. A fix the sender marked `zone_locked` changes no place state at all;
 * the member's state stays what it was until a fix from outside the zone.
 */

const TOWN = 'cccccccc-3333-4333-8333-cccccccccccc';
const { places, alerts } = vi.hoisted(() => ({
  places: [{ id: 'cccccccc-3333-4333-8333-cccccccccccc', lat: 51.5, lng: -0.12, radiusMeters: 2000, name: 'Town' }],
  alerts: [{
    id: 'alert-town', placeId: 'cccccccc-3333-4333-8333-cccccccccccc', userId: 'x', circleId: null, targetUserId: null,
    alertOnArrival: true, alertOnDeparture: true, activeDays: null, activeStartTime: null, activeEndTime: null,
    isOvernight: false, notifyPush: false, notifyEmail: false, notifySms: false, isRecurring: true, isActive: true,
    expiresAt: null, dayBucket: 0,
  }],
}));

vi.mock('./places', () => ({ placesStore: { places: () => places } }));
vi.mock('./placeAlerts', () => ({ placeAlertsStore: { alerts: () => alerts } }));
vi.mock('./notifications', () => ({ notificationsStore: { showToast: vi.fn() } }));

import { configureEvaluator, evaluateLocation } from './placeAlertEvaluator';
import { clearLedger, memberState } from '../lib/placeAlertLedger';

const ME = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const MEMBER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
/** Metres east of Town's center, on its latitude. */
const east = (m: number) => ({ latitude: 51.5, longitude: -0.12 + m / (111_320 * Math.cos((51.5 * Math.PI) / 180)) });

beforeEach(() => {
  clearLedger();
  configureEvaluator({ currentUserId: () => ME });
});

describe('a fix moved to a privacy zone\'s center changes no place state', () => {
  it('the jump to a zone center inside a larger place is no arrival, and leaving the zone outside it is no departure', () => {
    // Outside Town, exactly.
    evaluateLocation(MEMBER, { ...east(3000), timestamp: 1000, accuracyMeters: 8 });
    expect(memberState(TOWN, MEMBER)).toMatchObject({ isInside: false, lastLocationAt: 1000 });

    // In a 500 m zone whose center is 1.5 km from Town's center (inside Town).
    evaluateLocation(MEMBER, { ...east(1500), timestamp: 2000, accuracyMeters: 500, zoneLocked: true });
    evaluateLocation(MEMBER, { ...east(1500), timestamp: 3000, accuracyMeters: 500, zoneLocked: true });
    expect(memberState(TOWN, MEMBER)).toMatchObject({ isInside: false, lastLocationAt: 1000 });

    // Out of the zone on the far side, still outside Town: nothing to say.
    evaluateLocation(MEMBER, { ...east(2300), timestamp: 4000, accuracyMeters: 8 });
    expect(memberState(TOWN, MEMBER)).toMatchObject({ isInside: false, lastLocationAt: 4000 });

    // A real arrival still arrives.
    evaluateLocation(MEMBER, { ...east(500), timestamp: 5000, accuracyMeters: 8 });
    expect(memberState(TOWN, MEMBER)).toMatchObject({ isInside: true, lastLocationAt: 5000 });
  });

  it('without the mark the same fix reads as an arrival (what the mark is for)', () => {
    evaluateLocation(MEMBER, { ...east(3000), timestamp: 1000, accuracyMeters: 8 });
    evaluateLocation(MEMBER, { ...east(1500), timestamp: 2000, accuracyMeters: 500 });
    expect(memberState(TOWN, MEMBER)).toMatchObject({ isInside: true, lastLocationAt: 2000 });
  });
});
