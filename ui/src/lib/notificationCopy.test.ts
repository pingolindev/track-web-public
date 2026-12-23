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

import { describe, it, expect } from 'vitest';
import en from './i18n/locales/en.json';
import { translate, type Translate } from './i18n/translate';
import { checkInKind, notificationCopy, placeAlertIsArrival, rowTime, type NotificationRow } from './notificationCopy';

// Names in notifications: the bell's and the toasts' words per row type.
//
// The rows below are the server's own, word for word (title, body, metadata keys), so a
// server wording change that would stop a row being recognised shows up here:
// - place_alert: "Member arrived at a place" or "Member left a place", no body,
//   {place_alert_id, place_id, target_user_id, event_type_hash}.
// - check_in: 'Check-in' and a body (an older row's: "A circle member checked
//   in (<type>)").
// - member_joined, circle_ownership_claim, circle_ownership_transferred,
//   sos_alert and sos_resolved.

const t: Translate = (key, params) => translate('en', key, params);

const CIRCLE = '33333333-3333-3333-3333-333333333333';
const MAYA = '22222222-2222-2222-2222-222222222222';

const row = (notificationType: string, title: string, body: string | undefined, metadata: Record<string, unknown> = {}): NotificationRow => ({
  id: 'n1',
  circleId: CIRCLE,
  notificationType,
  title,
  body,
  metadata,
});

const arrival = row('place_alert', 'Member arrived at a place', undefined, {
  place_alert_id: '99999999-9999-9999-9999-999999999999',
  place_id: '77777777-7777-7777-7777-777777777777',
  target_user_id: MAYA,
  event_type_hash: 'abc',
});
const departure = { ...arrival, title: 'Member left a place' };

describe('notificationCopy', () => {
  it("keeps the server's words until the names are looked up, and for types it doesn't name", () => {
    expect(notificationCopy(t, arrival, undefined)).toEqual({ title: 'Member arrived at a place', body: undefined });
    const invite = row('circle_invite', 'Circle invitation', 'You have been invited to join a circle');
    expect(notificationCopy(t, invite, { person: 'Maya' })).toEqual({ title: 'Circle invitation', body: 'You have been invited to join a circle' });
    // An older "responding" row (no acknowledged_by, so no id looked up): the server's words.
    const acknowledged = row('sos_acknowledged', 'Someone is responding', 'A circle member acknowledged your request to check on you', { sos_id: 'x', circle_id: CIRCLE });
    expect(notificationCopy(t, acknowledged, { person: null, personId: null, circle: 'Family' })).toEqual({ title: 'Someone is responding', body: acknowledged.body });
  });

  it('place alerts: who, which way, and where', () => {
    expect(notificationCopy(t, arrival, { person: 'Maya', place: 'Home' })).toEqual({ title: 'Arrival', body: 'Maya arrived at Home' });
    expect(notificationCopy(t, departure, { person: 'Maya', place: 'Home' })).toEqual({ title: 'Departure', body: 'Maya left Home' });
    // Looked up, and not nameable here: generic, never blank.
    expect(notificationCopy(t, arrival, { person: null, place: null })).toEqual({ title: 'Arrival', body: 'A member arrived at a place' });
    // About the reader (an alert on themselves).
    expect(notificationCopy(t, departure, { isSelf: true, personId: MAYA, place: 'Work' }).body).toBe('You left Work');
    expect(notificationCopy(t, arrival, { isSelf: true, personId: MAYA, place: 'Work' }).body).toBe('You arrived at Work');
  });

  it('a place alert about the reader has its own sentences, never "You" put in for a {person} (German "Du ist …")', () => {
    const asked: string[] = [];
    const tk: Translate = (key, params) => { asked.push(key); return translate('en', key, params); };
    notificationCopy(tk, arrival, { isSelf: true, personId: MAYA, place: 'Work' });
    notificationCopy(tk, departure, { isSelf: true, personId: MAYA, place: 'Work' });
    expect(asked).toContain('namedNotifications.youArrived');
    expect(asked).toContain('namedNotifications.youLeft');
    expect(asked).not.toContain('namedNotifications.arrived');
    expect(asked).not.toContain('namedNotifications.left');
    expect(en.namedNotifications.youArrived).toBe('You arrived at {place}');
    expect(en.namedNotifications.youLeft).toBe('You left {place}');
    // A title the copy can't place keeps the server's words.
    expect(notificationCopy(t, { ...arrival, title: 'Something else' }, { person: 'Maya' }).title).toBe('Something else');
  });

  it('check-ins: the kind from the server body, today\'s sentences and the older "(type)" rows', () => {
    const base = (body: string) => row('check_in', 'Check-in', body, {
      check_in_id: '12121212-1212-1212-1212-121212121212',
      encrypted_user_id: 'ab'.repeat(40),
      user_id_nonce: 'cd'.repeat(24),
    });
    expect(notificationCopy(t, base('A circle member has checked in.'), { person: 'Maya' }).body).toBe('Maya checked in.');
    expect(notificationCopy(t, base('A circle member has checked in.'), { person: 'Maya', place: 'Gym' }).body).toBe('Maya checked in at Gym.');
    expect(notificationCopy(t, base('A circle member has checked in safely.'), { person: 'Maya' }).body).toBe('Maya checked in safely.');
    expect(notificationCopy(t, base('A circle member has checked in safely.'), { person: 'Maya', place: 'Home' }).body).toBe('Maya arrived safely at Home.');
    expect(notificationCopy(t, base('A circle member has confirmed they are OK.'), { person: 'Maya' }).body).toBe('Maya confirmed they are OK.');
    expect(notificationCopy(t, base('A circle member checked in (emergency_ok)'), { person: 'Maya' }).body).toBe('Maya confirmed they are OK.');
    expect(notificationCopy(t, base('A circle member checked in (safe_arrival)'), { person: null }).body).toBe('A member checked in safely.');
    expect(notificationCopy(t, base('A circle member has checked in.'), { person: 'Maya' }).title).toBe('Check-in');
  });

  it('member joined: who, and into which circle', () => {
    const joined = row('member_joined', 'New circle member', 'Someone joined a circle you are in. They can see its location history.', {
      needs_key_rotation: false, needs_delivery: false, send_location: true, joined_user_id: MAYA,
    });
    expect(notificationCopy(t, joined, { person: 'Maya', circle: 'Family' })).toEqual({
      title: 'New circle member',
      body: 'Maya joined Family. They can see its location history.',
    });
    expect(notificationCopy(t, joined, { person: null, circle: null }).body).toBe('A member joined your circle. They can see its location history.');
  });

  it('member joined from now on: the server\'s second sentence, named', () => {
    const joined = row('member_joined', 'New circle member', 'Someone joined a circle you are in. They can see its locations from now on.', {
      needs_key_rotation: false, needs_delivery: false, send_location: true, joined_user_id: MAYA,
    });
    expect(notificationCopy(t, joined, { person: 'Maya', circle: 'Family' }).body).toBe('Maya joined Family. They can see its locations from now on.');
    expect(notificationCopy(t, joined, { person: null, circle: null }).body).toBe('A member joined your circle. They can see its locations from now on.');
  });

  it('ownership: the claimant and the new owner by name, the deadline in the reader\'s own time', () => {
    const claim = row('circle_ownership_claim', 'Someone asked to take over your circle',
      'An admin has asked to take over this circle. If you do nothing it transfers to them on Friday 17 October 14:00 UTC. Open Pingolin to refuse.',
      { claim_id: '13131313-1313-1313-1313-131313131313', resolves_at: '2026-10-17T14:00:00+00:00' });
    const named = notificationCopy(t, claim, { person: 'Maya', circle: 'Family' });
    expect(named.title).toBe('Someone asked to take over your circle');
    expect(named.body).toMatch(/^Maya has asked to take over Family\. If you do nothing, it transfers to them on .+\. Open the circle to refuse\.$/);
    // Without the claimant's name the server's sentence stands (it says "An admin").
    expect(notificationCopy(t, claim, { person: null, circle: 'Family' }).body).toBe(claim.body);

    const transferredOthers = row('circle_ownership_transferred', 'Circle ownership changed',
      'This circle has a new owner. The previous owner did not respond to a request to take it over.',
      { claim_id: 'c', new_owner_id: MAYA });
    const transferredFormer = { ...transferredOthers, body: 'You did not respond to the request, so this circle has been transferred to an admin.' };
    expect(notificationCopy(t, transferredOthers, { person: 'Maya', circle: 'Family' }).body)
      .toBe('Family has a new owner: Maya. The previous owner did not respond to a request to take it over.');
    expect(notificationCopy(t, transferredFormer, { person: 'Maya', circle: 'Family' }).body)
      .toBe('You did not respond to the request, so Family has been transferred to Maya.');
    // The new owner gets the row too: about themselves.
    expect(notificationCopy(t, transferredOthers, { isSelf: true, personId: MAYA, circle: 'Family' }).body)
      .toBe('You are now the owner of Family. The previous owner did not respond to a request to take it over.');
    expect(notificationCopy(t, transferredOthers, { person: null, circle: 'Family' }).body).toBe(transferredOthers.body);
  });

  it('needs attention: who asked, and in which circle; the resolved row names who asked', () => {
    const raised = row('sos_alert', 'Someone needs attention', 'A circle member asked their circle to check on them', { sos_id: 'abc', circle_id: CIRCLE });
    expect(notificationCopy(t, raised, { person: 'Maya', circle: 'Family' })).toEqual({
      title: 'Maya needs attention',
      body: 'Asked their circle to check on them in Family',
    });
    expect(notificationCopy(t, raised, { person: null, circle: null })).toEqual({
      title: 'A member needs attention',
      body: 'Asked their circle to check on them',
    });
    const resolved = row('sos_resolved', 'Alert resolved', 'A circle member marked the request to check on them resolved', { sos_id: 'abc', circle_id: CIRCLE });
    expect(notificationCopy(t, resolved, { person: 'Maya' }).body).toBe('The request to check on Maya was marked resolved.');
    expect(notificationCopy(t, resolved, { person: null }).body).toBe(resolved.body);
  });

  // The person who asked sees who is responding and who closed it. Rows as the server writes them:
  // 'Someone is responding' / 'Alert resolved', metadata ids only. The words match the phones':
  // the body names them too, or is the server's own.
  it('responding: "{name} is responding", "Someone" for one this browser can\'t name', () => {
    const responding = row('sos_acknowledged', 'Someone is responding', 'A circle member acknowledged your request to check on you', {
      sos_id: 'abc', circle_id: CIRCLE, acknowledged_by: MAYA,
    });
    expect(notificationCopy(t, responding, { person: 'Maya', personId: MAYA, circle: 'Family' })).toEqual({
      title: 'Maya is responding',
      body: 'Maya acknowledged your request to check on you',
    });
    expect(notificationCopy(t, responding, { person: null, personId: MAYA })).toEqual({
      title: 'Someone is responding',
      body: 'A circle member acknowledged your request to check on you',
    });
    expect(en.namedNotifications.someone).toBe('Someone');
  });

  it('others before them on the same alert: "{name} and {n} others are responding" ("other" for one)', () => {
    const responding = row('sos_acknowledged', 'Someone is responding', 'A circle member acknowledged your request to check on you', {
      sos_id: 'abc', circle_id: CIRCLE, acknowledged_by: MAYA,
    });
    expect(notificationCopy(t, responding, { person: 'Maya', personId: MAYA, othersResponding: 1 }).title).toBe('Maya and 1 other are responding');
    expect(notificationCopy(t, responding, { person: 'Maya', personId: MAYA, othersResponding: 3 }).title).toBe('Maya and 3 others are responding');
    expect(notificationCopy(t, responding, { person: null, personId: MAYA, othersResponding: 2 }).title).toBe('Someone and 2 others are responding');
  });

  it('closed: the person who asked reads "{name} closed the alert"; everyone else what decision 5 says', () => {
    const BEN = '55555555-5555-5555-5555-555555555555';
    // Only the asker's row carries closed_by, and only when someone else (an
    // admin or owner) closed it.
    const asked = row('sos_resolved', 'Alert resolved', 'A circle member marked the request to check on them resolved', {
      sos_id: 'abc', circle_id: CIRCLE, closed_by: BEN,
    });
    expect(notificationCopy(t, asked, { isSelf: true, personId: MAYA, closer: 'Ben', closerId: BEN })).toEqual({
      title: 'Alert resolved',
      body: 'Ben closed the alert',
    });
    expect(notificationCopy(t, asked, { isSelf: true, personId: MAYA, closer: null, closerId: BEN }).body).toBe('Someone closed the alert');
    // An older row for the asker (no closed_by): the server's words.
    const older = row('sos_resolved', 'Alert resolved', 'A circle member marked the request to check on them resolved', { sos_id: 'abc', circle_id: CIRCLE });
    expect(notificationCopy(t, older, { isSelf: true, personId: MAYA, closer: null, closerId: null }).body).toBe(older.body);
    // Another member's row ({sos_id, circle_id}) keeps the server's
    // words.
    expect(notificationCopy(t, older, { person: 'Maya', personId: MAYA, closer: null, closerId: null }).body).toBe('The request to check on Maya was marked resolved.');
  });

  it('reads the direction and the check-in kind from the rows themselves', () => {
    expect(placeAlertIsArrival(arrival)).toBe(true);
    expect(placeAlertIsArrival(departure)).toBe(false);
    expect(placeAlertIsArrival({ ...arrival, title: 'Visit' })).toBeNull();
    expect(checkInKind(row('check_in', 'Check-in', undefined))).toBe('general');
  });

  it('never says "SOS", and never talks about keys, in anything it can show', () => {
    const shown = [
      ...Object.values(en.namedNotifications),
      ...Object.values(en.needsAttention),
    ];
    for (const text of shown) {
      expect(text, `"${text}"`).not.toMatch(/\bSOS\b/i);
      expect(text, `"${text}"`).not.toMatch(/\bkeys?\b|encrypt|decrypt/i);
    }
  });
});

describe('rowTime: the time a row shows', () => {
  const told = '2026-12-22T17:44:00.123456Z';
  const toldAt = Date.parse(told);
  const HOUR = 3_600_000;
  const crossedAt = toldAt - HOUR;
  const shown = (at: number) => rowTime({ ...departure, createdAt: told }, { person: 'Maya', crossedAt: at }).getTime();

  it('a crossing told late shows when it happened, up to three hours back', () => {
    for (const at of [toldAt, crossedAt, toldAt - 3 * HOUR]) expect(shown(at)).toBe(at);
  });

  it('a time after the server was told, or more than three hours before, is a wrong clock: when the server was told', () => {
    for (const at of [toldAt + 1, toldAt + 48 * HOUR, toldAt - 3 * HOUR - 1, 1]) expect(shown(at)).toBe(toldAt);
  });

  it('one whose time did not open, or is not looked up yet, shows when the server was told', () => {
    for (const facts of [undefined, { person: 'Maya' }, { person: 'Maya', crossedAt: null }]) {
      expect(rowTime({ ...departure, createdAt: told }, facts).getTime()).toBe(Date.parse(told));
    }
  });

  it('a row about anything else shows when the server wrote it', () => {
    const checkIn = row('check_in', 'Check-in', 'A circle member has checked in.');
    expect(rowTime({ ...checkIn, createdAt: told }, { person: 'Maya', crossedAt }).getTime()).toBe(Date.parse(told));
  });
});
