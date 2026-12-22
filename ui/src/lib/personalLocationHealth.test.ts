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
import { memberTrailIsRedundant, livePositionJoinsTrail,
  chooseSelfReading,
  personalPanelState,
  followOwnReading,
  LIVE_WINDOW_MS,
  type CircleReading,
  type PersonalLocationHealth,
  type Reading,
} from './personalLocationHealth';

/**
 * Without these rules "Your Location" shows an hours-old timestamp as though
 * it were the phone's latest report, while the same user's circle-member row,
 * the same position decrypted with the circle key instead of the self key, is
 * minutes old.
 *
 * Two invariants, which pull in opposite directions:
 *   1. never present an unconfirmed reading as a current one;
 *   2. never claim we cannot show a position while one is sitting decrypted in
 *      the member list.
 */

/**
 * Every health state: `satisfies` makes a missing one a tsc error rather than a
 * narrower sweep below. The last test in this file is the only check that a
 * state's i18n keys exist, so a state left out of this list would have its copy
 * checked by nothing.
 */
const ALL = Object.keys({
  'ok': true,
  'no-key': true,
  'unreachable': true,
  'undecryptable': true,
  'previous-key': true,
  'key-refused': true,
  'empty': true,
} satisfies Record<PersonalLocationHealth, true>) as PersonalLocationHealth[];
const BROKEN = ALL.filter((h) => h !== 'ok');

const PERSONAL: Reading = { lat: 1, lng: 2, timestamp: new Date('2026-08-18T00:17:00Z') };
const CIRCLE: CircleReading = {
  lat: 3, lng: 4, timestamp: new Date('2026-08-18T07:15:00Z'),
  circleName: 'Family', approximate: false,
};

/** Resolve a dotted i18n key against en.json, or undefined. */
function lookup(key: string): unknown {
  return key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object'
      ? (node as Record<string, unknown>)[part]
      : undefined),
    en,
  );
}

describe('chooseSelfReading', () => {
  it('uses the personal copy when the poll confirmed it', () => {
    // `now` pinned a minute after the fix: this case is about the source, and
    // the fixture date would otherwise read as aged against the wall clock.
    const now = PERSONAL.timestamp.getTime() + 60_000;
    const choice = chooseSelfReading({ personal: PERSONAL, health: 'ok', circle: CIRCLE, now });
    expect(choice).toEqual({
      reading: PERSONAL, source: 'personal', stale: false, aged: false, approximate: false,
    });
  });

  it('prefers a confirmed circle reading over an unconfirmed personal one', () => {
    // The personal copy is hours old and cannot be refreshed, while the
    // circle copy decrypted on this very poll.
    for (const health of BROKEN) {
      const choice = chooseSelfReading({ personal: PERSONAL, health, circle: CIRCLE });
      expect(choice?.source, health).toBe('circle');
      expect(choice?.reading.timestamp, health).toBe(CIRCLE.timestamp);
      expect(choice?.stale, health).toBe(false);
    }
  });

  it('never renders a bare timestamp when only an unconfirmed personal copy is left', () => {
    for (const health of BROKEN) {
      const choice = chooseSelfReading({ personal: PERSONAL, health, circle: null });
      expect(choice?.source, health).toBe('personal');
      expect(choice?.stale, health).toBe(true);
    }
  });

  it('carries the circle name and the coarsening flag through', () => {
    const blurred: CircleReading = { ...CIRCLE, approximate: true };
    const choice = chooseSelfReading({ personal: null, health: 'undecryptable', circle: blurred });
    expect(choice?.approximate).toBe(true);
    expect(choice?.circleName).toBe('Family');
  });

  it('is null when there is nothing to show', () => {
    expect(chooseSelfReading({ personal: null, health: 'empty', circle: null })).toBeNull();
  });
});

describe('personalPanelState', () => {
  it('says nothing at all when the poll succeeded', () => {
    expect(personalPanelState('ok', true)).toEqual({
      noticeKey: null, hintKey: null, severity: 'none',
    });
  });

  it('is an error when we genuinely cannot show the user their position', () => {
    const state = personalPanelState('undecryptable', false, false);
    expect(state.severity).toBe('error');
    expect(state.noticeKey).toBe('sidebar.personalUndecryptable');
  });

  it('demotes to a warning once a circle reading is standing in', () => {
    // With a position on screen, "can't read your own location" reads as false
    // to anyone looking at their own member row. What is actually broken is the
    // personal record, so the copy has to change with the situation.
    const state = personalPanelState('undecryptable', true, true);
    expect(state.severity).toBe('warning');
    expect(state.noticeKey).toBe('sidebar.personalFallback');
    expect(state.noticeKey).not.toBe('sidebar.personalUndecryptable');
  });

  it('still reports a broken self key even when a fallback is covering it', () => {
    // Silence would be wrong: personal history and places stay broken, and only
    // the phone can repair the key.
    for (const health of ['undecryptable', 'no-key', 'key-refused'] as const) {
      expect(personalPanelState(health, true, true).noticeKey, health).not.toBeNull();
    }
  });

  it('waits, without an error, while the newest fix predates the personal key in use', () => {
    // A seal-alone replacement or a reset replaced the personal key and the phone has not
    // sealed a fix under the new one yet: that fix is history, nothing is broken.
    for (const fellBack of [false, true]) {
      const state = personalPanelState('previous-key', false, fellBack);
      expect(state.severity).toBe('warning');
      expect(state.noticeKey).toBe('sidebar.personalAwaitingPhone');
      expect(state.hintKey).toBeNull();
    }
  });

  it('tells a user whose key the server refused what is actually wrong', () => {
    // `409 key_self_key_in_use`: their personal key exists and works, this
    // browser just does not have it. The server refusing to replace the key is
    // what keeps the history readable, and the only thing that helps is the
    // device holding it re-publishing.
    const state = personalPanelState('key-refused', false, false);
    expect(state.severity).toBe('error');
    expect(state.noticeKey).toBe('sidebar.personalKeyRefused');
    expect(state.hintKey).toBe('sidebar.personalKeyRefusedHint');

    // Not 'no-key''s copy. That hint says to sign out and back in, which cannot
    // produce a key the server has refused to let this browser mint: it would
    // send the user round a loop that never terminates.
    expect(state.hintKey).not.toBe(personalPanelState('no-key', false, false).hintKey);
  });

  it('falls back to the shared line for a refused key once a circle covers it', () => {
    // Same situation as 'undecryptable' from the user's side, so deliberately
    // the same words rather than a second vocabulary for one condition.
    const state = personalPanelState('key-refused', true, true);
    expect(state.severity).toBe('warning');
    expect(state).toEqual(personalPanelState('undecryptable', true, true));
  });

  it('stays quiet about a transient failure with nothing to mislabel', () => {
    expect(personalPanelState('unreachable', false).noticeKey).toBeNull();
    expect(personalPanelState('empty', false).noticeKey).toBeNull();
    // A circle reading is current, so there is nothing to warn about either.
    expect(personalPanelState('unreachable', true, true).noticeKey).toBeNull();
  });

  it('warns when an unconfirmed reading is the only thing on screen', () => {
    for (const health of ['unreachable', 'empty'] as const) {
      const state = personalPanelState(health, true, false);
      expect(state.severity, health).toBe('warning');
      expect(state.noticeKey, health).toBe('sidebar.personalNotUpdating');
    }
  });

  /**
   * `t()` returns the key itself when a translation is missing
   * (i18n/index.tsx), so a typo here ships the literal
   * `sidebar.personalFallback` to the user. translationKeys.test.ts scans for
   * `t('literal')` call sites and cannot see these: they are data, resolved at
   * render time.
   */
  it('emits only keys that exist in en.json', () => {
    const keys = new Set<string>(['sidebar.personalLastRead', 'sidebar.personalVia',
      'sidebar.personalFallbackApprox']);
    for (const health of ALL) {
      for (const hasFix of [true, false]) {
        for (const fellBack of [true, false]) {
          for (const aged of [true, false]) {
            const { noticeKey, hintKey } = personalPanelState(health, hasFix, fellBack, aged);
            if (noticeKey) keys.add(noticeKey);
            if (hintKey) keys.add(hintKey);
          }
        }
      }
    }
    for (const key of keys) {
      expect(typeof lookup(key), key).toBe('string');
    }
  });
});

/**
 * "You · 8/21/2026" under a green Live range, twelve days after the phone last
 * reported: the poll is healthy and the server does serve that fix as the
 * newest, so `stale` (unconfirmed) doesn't apply, but the row must not read as
 * current. Confirmed is not the same as current.
 */
describe('an old but confirmed reading', () => {
  const NOW = new Date('2026-09-02T12:00:00Z').getTime();
  const TWELVE_DAYS_AGO: Reading = { lat: 1, lng: 2, timestamp: new Date('2026-08-21T09:00:00Z') };
  const JUST_NOW: Reading = { lat: 1, lng: 2, timestamp: new Date(NOW - 60_000) };

  it('is aged once it is older than the live window', () => {
    const choice = chooseSelfReading({
      personal: TWELVE_DAYS_AGO, health: 'ok', circle: null, now: NOW, liveWindowMs: LIVE_WINDOW_MS,
    });
    expect(choice?.aged).toBe(true);
    // Still confirmed: this is not the unconfirmed/stale case and must not
    // borrow its wording about the poll failing.
    expect(choice?.stale).toBe(false);
  });

  it('is current inside the live window', () => {
    const choice = chooseSelfReading({
      personal: JUST_NOW, health: 'ok', circle: null, now: NOW, liveWindowMs: LIVE_WINDOW_MS,
    });
    expect(choice?.aged).toBe(false);
  });

  it('turns aged exactly at the window edge, not a moment before', () => {
    const edge: Reading = { lat: 1, lng: 2, timestamp: new Date(NOW - LIVE_WINDOW_MS) };
    const inside: Reading = { lat: 1, lng: 2, timestamp: new Date(NOW - LIVE_WINDOW_MS + 1) };
    expect(chooseSelfReading({ personal: edge, health: 'ok', circle: null, now: NOW })?.aged).toBe(true);
    expect(chooseSelfReading({ personal: inside, health: 'ok', circle: null, now: NOW })?.aged).toBe(false);
  });

  it('ages a circle fallback too — a confirmed old fix is still old', () => {
    const oldCircle: CircleReading = { ...TWELVE_DAYS_AGO, circleName: 'Family', approximate: false };
    const choice = chooseSelfReading({ personal: null, health: 'undecryptable', circle: oldCircle, now: NOW });
    expect(choice?.source).toBe('circle');
    expect(choice?.aged).toBe(true);
  });

  it('says "not updating" under a healthy poll whose newest fix is old', () => {
    const state = personalPanelState('ok', true, false, true);
    expect(state.severity).toBe('warning');
    expect(state.noticeKey).toBe('sidebar.personalNotUpdating');
  });

  it('stays quiet while the fix is current', () => {
    expect(personalPanelState('ok', true, false, false)).toEqual({
      noticeKey: null, hintKey: null, severity: 'none',
    });
  });
});

describe('livePositionJoinsTrail — the phantom journey', () => {
  const NOW = 1_700_000_000_000;
  const ago = (ms: number) => new Date(NOW - ms);
  const HOUR = 3_600_000;
  const base = { showingLive: true, hasCoordinates: true, now: NOW };

  it('joins a live fix that falls inside the window', () => {
    // The ordinary case: the member is moving, and the trail should run from
    // their last history point to where they are now.
    expect(livePositionJoinsTrail({
      ...base, liveTimestamp: ago(5 * 60_000), rangeStart: ago(24 * HOUR),
    })).toBe(true);
  });

  it('REFUSES a live fix older than the window — the reported bug', () => {
    // Viewing today while the member's circle copy stopped updating days ago.
    // Appending it would draw a straight line from today's trail to where
    // they were days back: a journey they never made, ending at no dot.
    expect(livePositionJoinsTrail({
      ...base, liveTimestamp: ago(72 * HOUR), rangeStart: ago(24 * HOUR),
    })).toBe(false);
  });

  it('refuses when there is no timestamp to place the fix in time', () => {
    // We cannot claim a fix continues the trail if we do not know when it is,
    // so there is no segment.
    expect(livePositionJoinsTrail({ ...base, liveTimestamp: null, rangeStart: ago(HOUR) }))
      .toBe(false);
    expect(livePositionJoinsTrail({ ...base, liveTimestamp: undefined, rangeStart: null }))
      .toBe(false);
  });

  it('refuses a fix from the future', () => {
    // Clock skew between a phone and this browser should not extend a trail
    // forwards past the end of the window.
    expect(livePositionJoinsTrail({
      ...base, liveTimestamp: new Date(NOW + HOUR), rangeStart: ago(24 * HOUR),
    })).toBe(false);
  });

  it('accepts any past fix when the window has no start', () => {
    // An open-ended range means "everything up to now", so age alone is not a
    // reason to refuse.
    expect(livePositionJoinsTrail({
      ...base, liveTimestamp: ago(500 * HOUR), rangeStart: null,
    })).toBe(true);
  });

  it('never joins when the range does not end at now', () => {
    // Looking at a past window: the current position is not part of it at all.
    expect(livePositionJoinsTrail({
      ...base, showingLive: false, liveTimestamp: ago(60_000), rangeStart: ago(HOUR),
    })).toBe(false);
  });

  it('never joins without coordinates', () => {
    expect(livePositionJoinsTrail({
      ...base, hasCoordinates: false, liveTimestamp: ago(60_000), rangeStart: ago(HOUR),
    })).toBe(false);
  });
});

describe('memberTrailIsRedundant — your own trail drawn twice', () => {
  const ME = 'user-me';
  const THEM = 'user-them';

  it('skips your member trail when the personal trail covers it', () => {
    // Without the skip, purple (circle copy, sparse) cuts across between the
    // vertices of green (personal copy, dense): the same journey, two sources.
    expect(memberTrailIsRedundant({
      memberId: ME, viewerId: ME, filterMemberId: null, personalHistoryCount: 40,
    })).toBe(true);
  });

  it('never skips anybody else', () => {
    // Other members have exactly one trail. Skipping one would take a real
    // person off the map, which is worse than drawing yours twice.
    expect(memberTrailIsRedundant({
      memberId: THEM, viewerId: ME, filterMemberId: null, personalHistoryCount: 40,
    })).toBe(false);
  });

  it('keeps your member trail when there is no personal history to replace it', () => {
    // Without a self key, or before the personal poll returns, the circle copy
    // is the only record of where you were.
    expect(memberTrailIsRedundant({
      memberId: ME, viewerId: ME, filterMemberId: null, personalHistoryCount: 0,
    })).toBe(false);
  });

  it('keeps it while viewing another member, where the personal trail is suppressed', () => {
    // "View their history" hides your green trail on purpose, so the member
    // copy is not redundant, though that filter also excludes you from the
    // list.
    expect(memberTrailIsRedundant({
      memberId: ME, viewerId: ME, filterMemberId: THEM, personalHistoryCount: 40,
    })).toBe(false);
  });

  it('still skips when the filter points at YOU', () => {
    // "View my history" keeps the personal trail, so the duplicate would come
    // straight back.
    expect(memberTrailIsRedundant({
      memberId: ME, viewerId: ME, filterMemberId: ME, personalHistoryCount: 40,
    })).toBe(true);
  });

  it('does nothing when the viewer is unknown', () => {
    expect(memberTrailIsRedundant({
      memberId: ME, viewerId: null, filterMemberId: null, personalHistoryCount: 40,
    })).toBe(false);
  });
});

/**
 * "You · 6m ago" in the panel must not sit over "Sam (you) · 23h ago" in the
 * member list of the same sidebar. My row is the personal reading and never a
 * circle row, and the circle poll drops every row naming me, so after the
 * roster is built only the personal feed can move it: on every reading, not
 * only at the rebuild.
 */
describe('followOwnReading', () => {
  const MINE = '28f14760-0000-4000-8000-00000000000a';
  const THEIRS = '5b1f3f0e-0000-4000-8000-00000000000b';
  const NOW = Date.UTC(2026, 9, 6, 8, 0, 0);
  const minutesAgo = (m: number) => new Date(NOW - m * 60_000);
  const row = (id: string, at: Date | undefined, extra: Record<string, unknown> = {}) => ({
    id, name: id === MINE ? 'Sam' : 'Alex', isOnline: false, lat: at ? 1 : undefined, lng: at ? 2 : undefined,
    locationTimestamp: at, ...extra,
  });

  it('moves my row from the reading the rebuild took to the feed\'s newest one', () => {
    const rows = [row(MINE, minutesAgo(23 * 60)), row(THEIRS, minutesAgo(3), { isOnline: true })];
    const next = followOwnReading(rows, MINE, { lat: 51.5, lng: -0.1, timestamp: minutesAgo(6) }, NOW);
    expect(next).not.toBe(rows);
    expect(next[0].locationTimestamp?.getTime()).toBe(minutesAgo(6).getTime());
    expect([next[0].lat, next[0].lng]).toEqual([51.5, -0.1]);
    expect(next[0].isOnline).toBe(true);
    // Everything else about my row is kept.
    expect(next[0].name).toBe('Sam');
  });

  it('never touches anybody else\'s row', () => {
    const rows = [row(MINE, minutesAgo(600)), row(THEIRS, minutesAgo(3), { isOnline: true })];
    const next = followOwnReading(rows, MINE, { lat: 5, lng: 6, timestamp: minutesAgo(1) }, NOW);
    expect(next[1]).toBe(rows[1]);
  });

  it('hands back the SAME array when my row already carries the reading', () => {
    const at = minutesAgo(6);
    const rows = [row(MINE, at, { lat: 5, lng: 6, isOnline: true }), row(THEIRS, minutesAgo(3))];
    expect(followOwnReading(rows, MINE, { lat: 5, lng: 6, timestamp: new Date(at.getTime()) }, NOW)).toBe(rows);
  });

  it('gives my row a position when the rebuild ran before the feed had one', () => {
    const rows = [row(MINE, undefined)];
    const next = followOwnReading(rows, MINE, { lat: 5, lng: 6, timestamp: minutesAgo(2) }, NOW);
    expect([next[0].lat, next[0].lng, next[0].isOnline]).toEqual([5, 6, true]);
  });

  it('shows an old reading as old: outside the live window my dot is off', () => {
    const rows = [row(MINE, minutesAgo(2), { isOnline: true })];
    const edge = new Date(NOW - LIVE_WINDOW_MS);
    const next = followOwnReading(rows, MINE, { lat: 1, lng: 2, timestamp: edge }, NOW);
    expect(next[0].isOnline).toBe(false);
    expect(next[0].locationTimestamp?.getTime()).toBe(edge.getTime());
    const inside = followOwnReading(rows, MINE, { lat: 1, lng: 2, timestamp: new Date(NOW - LIVE_WINDOW_MS + 1) }, NOW);
    expect(inside[0].isOnline).toBe(true);
  });

  it('matches my id in any spelling, and nothing that is not a UUID', () => {
    const rows = [row(MINE, minutesAgo(600))];
    const reading = { lat: 5, lng: 6, timestamp: minutesAgo(1) };
    expect(followOwnReading(rows, MINE.toUpperCase(), reading, NOW)[0].lat).toBe(5);
    expect(followOwnReading([row('me', minutesAgo(600))], 'me', reading, NOW)[0].lat).toBe(1);
  });

  it('does nothing without a reading, without me, or when I am not in the list', () => {
    const rows = [row(THEIRS, minutesAgo(3))];
    const reading = { lat: 5, lng: 6, timestamp: minutesAgo(1) };
    expect(followOwnReading(rows, MINE, null, NOW)).toBe(rows);
    expect(followOwnReading(rows, null, reading, NOW)).toBe(rows);
    expect(followOwnReading(rows, MINE, reading, NOW)).toBe(rows);
    expect(followOwnReading([], MINE, reading, NOW)).toEqual([]);
  });
});
