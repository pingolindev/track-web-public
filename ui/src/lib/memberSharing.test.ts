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
import { translate, type Translate } from './i18n/translate';
import {
  KEEP_MARKER_WHILE_NOT_SHARING,
  SHARING_ON,
  applySharingStatuses,
  effectiveSharing,
  formatPausedUntil,
  ownSharingText,
  sharingDetailText,
  sharingRowText,
  sharingStatusFromPrivacy,
  sharingStatusFromRoster,
  sharingStatusesFromRoster,
  showsLiveMarker,
  withoutPositionIfNotSharing,
  type SharingMember,
  type SharingStatus,
} from './memberSharing';

/**
 * Why a member's location is not updating. The roster fixtures below are the
 * members endpoint's JSON as the server writes it (snake_case,
 * `sharing_paused_until` as null rather than absent, the time as chrono's
 * `to_rfc3339()` writes a Postgres timestamp: "+00:00", microseconds;
 * track-backend routes/circles.rs `CircleMemberResponse`), not this app's own
 * types, which would agree with any spelling of the field.
 */

const t: Translate = (key, params) => translate('en', key, params);
/** Intl may put a narrow no-break space before AM/PM; compare as plain spaces. */
const plain = (s: string | null) => s?.replace(/\s/g, ' ') ?? null;
const en12 = { locale: 'en', hour12: true };
const en24 = { locale: 'en', hour12: false };

// Local times, so the expectations hold in any time zone the suite runs in.
const NOW = new Date(2026, 9, 14, 9, 30); // Wed 14 Oct, 9:30
const TODAY_5PM = new Date(2026, 9, 14, 17, 0);
const NEXT_TUE_5PM = new Date(2026, 9, 20, 17, 0);

const A = '0f0f0f0f-1111-4222-8333-444455556666';
const B = 'abcdef12-3456-4789-abcd-ef0123456789';
const C = '12345678-9abc-4def-8123-456789abcdef';
const OLD = '99999999-8888-4777-8666-555544443333';

/** One page of GET /circles/{id}/members, verbatim server shape (fields trimmed). */
const SERVER_PAGE = `{
  "success": true,
  "data": {
    "items": [
      {"user_id": "${A}", "role": "owner", "can_see_history": true, "can_see_realtime": true,
       "status": "active", "location_sharing": "on", "sharing_paused_until": null},
      {"user_id": "${B.toUpperCase()}", "role": "member", "can_see_history": true, "can_see_realtime": true,
       "status": "active", "location_sharing": "paused", "sharing_paused_until": "2026-10-21T11:30:00.123456+00:00"},
      {"user_id": "${C}", "role": "member", "can_see_history": true, "can_see_realtime": true,
       "status": "active", "location_sharing": "off", "sharing_paused_until": null},
      {"user_id": "${OLD}", "role": "member", "can_see_history": true, "can_see_realtime": true,
       "status": "active"}
    ],
    "has_more": false
  }
}`;

describe('reading the members list', () => {
  it('decodes the server JSON: on, a timed pause, off, and a row from an older server', () => {
    const rows = JSON.parse(SERVER_PAGE).data.items;
    const statuses = sharingStatusesFromRoster(rows);
    expect(statuses.get(A)).toEqual({ sharing: 'on', pausedUntil: null });
    // Keyed by the canonical spelling, whatever case the server used.
    // A week ahead of NOW in every time zone the suite may run in.
    expect(statuses.get(B)).toEqual({ sharing: 'paused', pausedUntil: new Date('2026-10-21T11:30:00.123Z') });
    expect(statuses.get(C)).toEqual({ sharing: 'off', pausedUntil: null });
    // No keys at all (an older server): sharing as normal, no change.
    expect(statuses.get(OLD)).toEqual(SHARING_ON);
  });

  it('a pause with no end, and anything it does not recognise', () => {
    // Without fractions, and with a "Z", it reads the same.
    for (const end of ['2026-10-14T11:30:00+00:00', '2026-10-14T11:30:00Z']) {
      expect(sharingStatusFromRoster({ location_sharing: 'paused', sharing_paused_until: end }), end)
        .toEqual({ sharing: 'paused', pausedUntil: new Date('2026-10-14T11:30:00Z') });
    }
    expect(sharingStatusFromRoster({ location_sharing: 'paused', sharing_paused_until: null }))
      .toEqual({ sharing: 'paused', pausedUntil: null });
    expect(sharingStatusFromRoster({ location_sharing: 'paused', sharing_paused_until: 'not a time' }))
      .toEqual({ sharing: 'paused', pausedUntil: null });
    for (const odd of ['ON', 'approximate', '', 1, true, null, undefined]) {
      expect(sharingStatusFromRoster({ location_sharing: odd }), String(odd)).toEqual(SHARING_ON);
    }
    // A row whose id is no UUID names nobody.
    expect(sharingStatusesFromRoster([{ user_id: 'bob', location_sharing: 'off' }]).size).toBe(0);
  });

  it('history_sharing "off" is carried with whatever location_sharing says; anything else is shown', () => {
    expect(sharingStatusFromRoster({ location_sharing: 'on', history_sharing: 'off' }))
      .toEqual({ sharing: 'on', pausedUntil: null, historyOff: true });
    expect(sharingStatusFromRoster({ location_sharing: 'off', history_sharing: 'off' }))
      .toEqual({ sharing: 'off', pausedUntil: null, historyOff: true });
    expect(sharingStatusFromRoster({ location_sharing: 'paused', sharing_paused_until: null, history_sharing: 'off' }))
      .toEqual({ sharing: 'paused', pausedUntil: null, historyOff: true });
    for (const odd of ['on', 'OFF', '', 0, false, null, undefined]) {
      expect(sharingStatusFromRoster({ location_sharing: 'on', history_sharing: odd }).historyOff, String(odd)).toBeUndefined();
    }
    // The shared "on" status is never changed in place.
    expect(SHARING_ON).toEqual({ sharing: 'on', pausedUntil: null });
    expect(SHARING_ON.historyOff).toBeUndefined();
  });
});

describe('the status as of now', () => {
  it('a pause whose end has passed is on, the instant itself included', () => {
    const until = (d: Date): SharingStatus => ({ sharing: 'paused', pausedUntil: d });
    expect(effectiveSharing(until(TODAY_5PM), NOW)).toBe('paused');
    expect(effectiveSharing(until(NOW), NOW)).toBe('on');
    expect(effectiveSharing(until(new Date(NOW.getTime() - 60_000)), NOW)).toBe('on');
    expect(effectiveSharing({ sharing: 'paused', pausedUntil: null }, NOW)).toBe('paused');
    expect(effectiveSharing({ sharing: 'off', pausedUntil: null }, NOW)).toBe('off');
    expect(effectiveSharing(undefined, NOW)).toBe('on');
  });

  it('no marker while not sharing, unless the switch keeps one', () => {
    expect(KEEP_MARKER_WHILE_NOT_SHARING).toBe(false);
    expect(showsLiveMarker({ sharing: 'off', pausedUntil: null }, NOW)).toBe(false);
    expect(showsLiveMarker({ sharing: 'paused', pausedUntil: null }, NOW)).toBe(false);
    expect(showsLiveMarker(SHARING_ON, NOW)).toBe(true);
    expect(showsLiveMarker(undefined, NOW)).toBe(true);
  });
});

describe('the words', () => {
  it('{time}: the time if the pause ends today, else the short weekday and the time', () => {
    expect(plain(formatPausedUntil(TODAY_5PM, NOW, en12))).toBe('5:00 PM');
    expect(plain(formatPausedUntil(TODAY_5PM, NOW, en24))).toBe('17:00');
    expect(plain(formatPausedUntil(NEXT_TUE_5PM, NOW, en12))).toBe('Tue 5:00 PM');
    // A locale Intl refuses still gives a time rather than throwing.
    expect(formatPausedUntil(TODAY_5PM, NOW, { locale: 'not_a_locale!', hour12: true })).toMatch(/5/);
  });

  it('the row line', () => {
    // History off alone leaves the row as it is: they still share where they are.
    expect(sharingRowText(t, { sharing: 'on', pausedUntil: null, historyOff: true }, NOW, en12)).toBeNull();
    expect(sharingRowText(t, { sharing: 'off', pausedUntil: null }, NOW, en12)).toBe('Location sharing off');
    expect(plain(sharingRowText(t, { sharing: 'paused', pausedUntil: TODAY_5PM }, NOW, en12))).toBe('Paused until 5:00 PM');
    expect(sharingRowText(t, { sharing: 'paused', pausedUntil: null }, NOW, en12)).toBe('Paused');
    expect(sharingRowText(t, SHARING_ON, NOW, en12)).toBeNull();
    expect(sharingRowText(t, undefined, NOW, en12)).toBeNull();
  });

  it('the sentence about the member', () => {
    expect(sharingDetailText(t, 'Ava', { sharing: 'off', pausedUntil: null }, NOW, en12))
      .toBe('Ava turned off location sharing in this circle.');
    expect(plain(sharingDetailText(t, 'Ava', { sharing: 'paused', pausedUntil: NEXT_TUE_5PM }, NOW, en12)))
      .toBe('Ava paused location sharing until Tue 5:00 PM.');
    expect(sharingDetailText(t, 'Ava', { sharing: 'paused', pausedUntil: null }, NOW, en12))
      .toBe('Ava paused location sharing.');
    expect(sharingDetailText(t, 'Ava', SHARING_ON, NOW, en12)).toBeNull();
    // History hidden, location shared; with both off, the location sentence.
    expect(sharingDetailText(t, 'Ava', { sharing: 'on', pausedUntil: null, historyOff: true }, NOW, en12))
      .toBe("Ava doesn't share their location history in this circle.");
    expect(sharingDetailText(t, 'Ava', { sharing: 'off', pausedUntil: null, historyOff: true }, NOW, en12))
      .toBe('Ava turned off location sharing in this circle.');
    // A pause that has ended leaves the history line.
    expect(sharingDetailText(t, 'Ava', { sharing: 'paused', pausedUntil: new Date(NOW.getTime() - 1), historyOff: true }, NOW, en12))
      .toBe("Ava doesn't share their location history in this circle.");
  });

  it('what you are told about your own sharing', () => {
    expect(ownSharingText(t, { sharing: 'off', pausedUntil: null }, NOW, en12))
      .toBe('Location sharing is off in this circle. Members see your history up to then and may still see the last location you shared, with “Location sharing off” next to your name.');
    // History off alone, and both off.
    expect(ownSharingText(t, { sharing: 'on', pausedUntil: null, historyOff: true }, NOW, en12))
      .toBe("Location history is off in this circle. Members see only where you are now. Track still keeps your history, and they'll see all of it if you turn it back on.");
    expect(ownSharingText(t, { sharing: 'off', pausedUntil: null, historyOff: true }, NOW, en12))
      .toBe('Location sharing and location history are off in this circle. Members see “Location sharing off” next to your name, and none of your locations.');
    // A pause says only the pause: it stops both.
    expect(ownSharingText(t, { sharing: 'paused', pausedUntil: null, historyOff: true }, NOW, en12))
      .toBe('Paused. Members see this next to your name.');
    expect(plain(ownSharingText(t, { sharing: 'paused', pausedUntil: TODAY_5PM }, NOW, en12)))
      .toBe('Paused until 5:00 PM. Members see this next to your name.');
    expect(ownSharingText(t, { sharing: 'paused', pausedUntil: null }, NOW, en12))
      .toBe('Paused. Members see this next to your name.');
    expect(ownSharingText(t, SHARING_ON, NOW, en12)).toBeNull();
  });

  it('a minor is told their history shows only from the moment they turn it on', () => {
    expect(ownSharingText(t, { sharing: 'on', pausedUntil: null, historyOff: true }, NOW, en12, true))
      .toBe('Location history is off in this circle. The people who see you see only where you are now. If you turn it on, they see your history only from that moment, not before.');
    // Every other line is the same for a minor.
    expect(ownSharingText(t, { sharing: 'off', pausedUntil: null, historyOff: true }, NOW, en12, true))
      .toBe(ownSharingText(t, { sharing: 'off', pausedUntil: null, historyOff: true }, NOW, en12));
    expect(ownSharingText(t, { sharing: 'paused', pausedUntil: null, historyOff: true }, NOW, en12, true))
      .toBe('Paused. Members see this next to your name.');
    expect(ownSharingText(t, SHARING_ON, NOW, en12, true)).toBeNull();
  });
});

describe('your own saved settings, by the members list rule', () => {
  it('off wins over a pause; a pause keeps its end; everything else is on', () => {
    const until = '2026-10-14T11:30:00Z';
    expect(sharingStatusFromPrivacy({ shareRealtime: false, shareHistory: true, sharingMode: 'paused', pausedUntil: until }))
      .toEqual({ sharing: 'off', pausedUntil: null });
    expect(sharingStatusFromPrivacy({ shareRealtime: true, shareHistory: true, sharingMode: 'paused', pausedUntil: until }))
      .toEqual({ sharing: 'paused', pausedUntil: new Date(until) });
    expect(sharingStatusFromPrivacy({ shareRealtime: true, shareHistory: true, sharingMode: 'paused', pausedUntil: null }))
      .toEqual({ sharing: 'paused', pausedUntil: null });
    expect(sharingStatusFromPrivacy({ shareRealtime: true, shareHistory: true, sharingMode: 'approximate', pausedUntil: null }))
      .toEqual(SHARING_ON);
  });

  it('the history switch, with either state of the location switch', () => {
    expect(sharingStatusFromPrivacy({ shareRealtime: true, shareHistory: false, sharingMode: 'exact', pausedUntil: null }))
      .toEqual({ sharing: 'on', pausedUntil: null, historyOff: true });
    expect(sharingStatusFromPrivacy({ shareRealtime: false, shareHistory: false, sharingMode: 'exact', pausedUntil: null }))
      .toEqual({ sharing: 'off', pausedUntil: null, historyOff: true });
    expect(SHARING_ON.historyOff).toBeUndefined();
  });
});

describe('the map holds no position for a member who is not sharing', () => {
  const at = (id: string, sharing?: SharingStatus): SharingMember => ({
    id, lat: 37.33, lng: -122.03, locationTimestamp: new Date(NOW.getTime() - 60_000), isOnline: true, sharing,
  });
  const OFF: SharingStatus = { sharing: 'off', pausedUntil: null };

  it('drops their position, never mine, and leaves a sharing member alone', () => {
    const cleared = withoutPositionIfNotSharing(at(B, OFF), A, NOW);
    expect(cleared).toMatchObject({ id: B, lat: undefined, lng: undefined, locationTimestamp: undefined, isOnline: false });
    // Me, in another spelling: my row follows my own reading.
    const mine = at(A, OFF);
    expect(withoutPositionIfNotSharing(mine, A.toUpperCase(), NOW)).toBe(mine);
    const sharing = at(C, SHARING_ON);
    expect(withoutPositionIfNotSharing(sharing, A, NOW)).toBe(sharing);
    // Already clear: the same object, so nothing re-renders.
    expect(withoutPositionIfNotSharing(cleared, A, NOW)).toBe(cleared);
  });

  it('a refresh applies new statuses, keeps the rest, adds nobody, and changes nothing when nothing changed', () => {
    const roster = [at(A, SHARING_ON), at(B, SHARING_ON), at(C, SHARING_ON)];
    const statuses = sharingStatusesFromRoster(JSON.parse(SERVER_PAGE).data.items);
    const next = applySharingStatuses(roster, statuses, A, NOW);
    expect(next).not.toBe(roster);
    expect(next.map((m) => m.id)).toEqual([A, B, C]);
    expect(next[0]).toBe(roster[0]);
    expect(next[1]).toMatchObject({ sharing: { sharing: 'paused' }, lat: undefined, isOnline: false });
    expect(next[2]).toMatchObject({ sharing: { sharing: 'off' }, lat: undefined, isOnline: false });
    expect(applySharingStatuses(next, statuses, A, NOW)).toBe(next);
    // A member the refresh did not list keeps what they had.
    const keep = [at(OLD, OFF)];
    expect(applySharingStatuses(keep, new Map(), A, NOW)[0]).toMatchObject({ sharing: OFF, lat: undefined });
  });

  it('a change of the history switch alone is a change, and keeps their position', () => {
    const roster = [at(B, SHARING_ON)];
    const next = applySharingStatuses(roster, new Map([[B, { sharing: 'on', pausedUntil: null, historyOff: true } as SharingStatus]]), A, NOW);
    expect(next).not.toBe(roster);
    expect(next[0]).toMatchObject({ sharing: { historyOff: true }, lat: 37.33, isOnline: true });
    // And back on.
    const back = applySharingStatuses(next, new Map([[B, SHARING_ON]]), A, NOW);
    expect(back).not.toBe(next);
    expect(back[0].sharing?.historyOff).toBeUndefined();
  });

  it('when the pause ends, nothing is cleared any more', () => {
    const ended: SharingStatus = { sharing: 'paused', pausedUntil: new Date(NOW.getTime() - 1) };
    const m = at(B, ended);
    expect(withoutPositionIfNotSharing(m, A, NOW)).toBe(m);
  });
});

/**
 * A minor's choice: the roster's `location_hidden_from_you` and `your_location_hidden`, true or
 * absent, as track-backend `CircleMemberResponse` writes them.
 */
describe('a minor who has not shared their location with you', () => {
  it('reads the two flags, and nothing when they are absent', () => {
    const both = sharingStatusFromRoster({ location_sharing: 'on', location_hidden_from_you: true, your_location_hidden: true });
    expect(both.hiddenFromYou).toBe(true);
    expect(both.yourLocationHidden).toBe(true);
    const neither = sharingStatusFromRoster({ location_sharing: 'on' });
    expect(neither.hiddenFromYou).toBeUndefined();
    expect(neither.yourLocationHidden).toBeUndefined();
    expect(sharingStatusFromRoster({ location_hidden_from_you: 'yes' }).hiddenFromYou).toBeUndefined();
  });

  it('says why on their row and in their sentence, before anything they set themselves', () => {
    const hidden = sharingStatusFromRoster({ location_sharing: 'paused', location_hidden_from_you: true });
    expect(sharingRowText(t, hidden, NOW, en12)).toBe('Not sharing with you yet');
    expect(sharingDetailText(t, 'Sam', hidden, NOW, en12)).toBe("Sam hasn't shared their location with you yet.");
  });

  it('keeps no marker of theirs, not even an old one', () => {
    const hidden = sharingStatusFromRoster({ location_sharing: 'on', location_hidden_from_you: true });
    expect(showsLiveMarker(hidden, NOW)).toBe(false);
    const m: SharingMember = { id: 'b0000000-0000-4000-8000-000000000002', lat: 1, lng: 2, locationTimestamp: NOW, isOnline: true, sharing: hidden };
    const held = withoutPositionIfNotSharing(m, 'a0000000-0000-4000-8000-000000000001', NOW);
    expect(held.lat).toBeUndefined();
    expect(held.isOnline).toBe(false);
  });

  it('changes nothing for you about yourself', () => {
    const mine = sharingStatusFromRoster({ location_sharing: 'on', your_location_hidden: true });
    expect(sharingRowText(t, mine, NOW, en12)).toBeNull();
    expect(showsLiveMarker(mine, NOW)).toBe(true);
  });
});
