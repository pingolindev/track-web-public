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
 * The browser's own place-alert notification is worded through the evaluator's
 * context: App.tsx passes the app's language (lib/i18n/translateNow), and with
 * none set it stays English. Observed where `show` lands without a granted
 * Notification permission: the toast.
 */

const { places, alerts, toast } = vi.hoisted(() => ({
  places: [{ id: 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee', lat: 51.5, lng: -0.12, radiusMeters: 100, name: 'Home' }],
  alerts: [{
    id: 'alert-1', placeId: 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee', userId: 'x', circleId: null, targetUserId: null,
    alertOnArrival: true, alertOnDeparture: true, activeDays: null, activeStartTime: null, activeEndTime: null,
    isOvernight: false, notifyPush: true, notifyEmail: false, notifySms: false, isRecurring: true, isActive: true,
    expiresAt: null, dayBucket: 0,
  }],
  toast: vi.fn(),
}));

vi.mock('./places', () => ({ placesStore: { places: () => places } }));
vi.mock('./placeAlerts', () => ({ placeAlertsStore: { alerts: () => alerts } }));
vi.mock('./notifications', () => ({ notificationsStore: { showToast: toast } }));

import { configureEvaluator, evaluateSelfLocation } from './placeAlertEvaluator';
import { clearLedger } from '../lib/placeAlertLedger';
import { translate } from '../lib/i18n/translate';

const ME = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const inside = { latitude: 51.5, longitude: -0.12, accuracyMeters: 5 };
const outside = { latitude: 51.6, longitude: -0.12, accuracyMeters: 5 };

beforeEach(() => {
  clearLedger();
  toast.mockClear();
});

const arriveHome = () => {
  const now = Date.now();
  evaluateSelfLocation({ ...outside, timestamp: now - 10_000 });
  evaluateSelfLocation({ ...inside, timestamp: now });
};

describe('the notification is in the reader\'s language', () => {
  it('English when no words were configured', () => {
    configureEvaluator({ currentUserId: () => ME, t: undefined });
    arriveHome();
    expect(toast).toHaveBeenCalledTimes(1);
    const [title, body] = toast.mock.calls[0];
    expect(title).toBe('Arrival');
    expect(body.startsWith('You arrived at Home · ')).toBe(true);
  });

  for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
    it(`${lang}: the title and the reader's own arrival, from the configured words`, () => {
      configureEvaluator({ currentUserId: () => ME, t: (key, params) => translate(lang, key, params) });
      arriveHome();
      expect(toast).toHaveBeenCalledTimes(1);
      const [title, body] = toast.mock.calls[0];
      expect(title).toBe(translate(lang, 'namedNotifications.arrivalTitle'));
      expect(body.startsWith(`${translate(lang, 'namedNotifications.youArrived', { place: 'Home' })} · `)).toBe(true);
    });
  }
});
