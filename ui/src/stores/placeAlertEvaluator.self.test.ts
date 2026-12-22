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
 * A member's fix naming this account is never evaluated (what the circle's
 * rows say about me, any co-member could have written), while the personal
 * feed's (evaluateSelfLocation) is. The decoder drops such rows first; this
 * is the second guard on the same input. Observed through the per-(place,
 * member) state an evaluation primes.
 */

const PLACE = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
const { places, alerts } = vi.hoisted(() => ({
  places: [{ id: 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee', lat: 51.5, lng: -0.12, radiusMeters: 100, name: 'Home' }],
  alerts: [{
    id: 'alert-1', placeId: 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee', userId: 'x', circleId: null, targetUserId: null,
    alertOnArrival: true, alertOnDeparture: true, activeDays: null, activeStartTime: null, activeEndTime: null,
    isOvernight: false, notifyPush: false, notifyEmail: false, notifySms: false, isRecurring: true, isActive: true,
    expiresAt: null, dayBucket: 0,
  }],
}));

vi.mock('./places', () => ({ placesStore: { places: () => places } }));
vi.mock('./placeAlerts', () => ({ placeAlertsStore: { alerts: () => alerts } }));
vi.mock('./notifications', () => ({ notificationsStore: { showToast: vi.fn() } }));

import { configureEvaluator, evaluateLocation, evaluateSelfLocation, signedInUserId } from './placeAlertEvaluator';
import { clearLedger, memberState } from '../lib/placeAlertLedger';

const ME = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const MEMBER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const at = { latitude: 51.5, longitude: -0.12, accuracyMeters: 5 };

beforeEach(() => {
  clearLedger();
  configureEvaluator({ currentUserId: () => ME });
});

describe('the evaluator never takes a member fix naming me', () => {
  it('a member fix naming me, in any spelling, evaluates nothing; a member\'s own does', () => {
    evaluateLocation(ME, { ...at, timestamp: 1000 });
    evaluateLocation(ME.toUpperCase(), { ...at, timestamp: 1001 });
    expect(memberState(PLACE, ME)).toBeNull();
    evaluateLocation(MEMBER, { ...at, timestamp: 1000 });
    expect(memberState(PLACE, MEMBER)).not.toBeNull();
  });

  it('the personal feed\'s fix (evaluateSelfLocation) is evaluated as me', () => {
    evaluateSelfLocation({ ...at, timestamp: 2000 });
    expect(memberState(PLACE, ME)).toMatchObject({ isInside: true, lastLocationAt: 2000 });
    expect(signedInUserId()).toBe(ME);
  });
});
