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

import { describe, it, expect, vi } from 'vitest';
import {
  buildWantedSections,
  fetchAllExportPages,
  MAX_EXPORT_PAGES,
  PAGED_SECTIONS,
  SINGLETON_SECTIONS,
  type ExportToggles,
} from './exportPaging';

/**
 * The export is read in pages. Every section is capped server-side, so one
 * request for an account over a cap would download a short file that looks
 * complete. These tests are about the paging loop, and the ways it can go wrong:
 * duplicating a finished section, spinning on one that cannot advance, and
 * paging with half a cursor.
 */

const ALL = {
  devices: true, circles: true, places: true, check_ins: true, locations: true,
};
const NONE = {
  devices: false, circles: false, places: false, check_ins: false, locations: false,
};

/** Metadata with every has_more false unless named. */
const meta = (more: Record<string, boolean> = {}) => ({
  format_version: '1.1',
  devices_has_more: false,
  circles_has_more: false,
  places_has_more: false,
  check_ins_has_more: false,
  locations_has_more: false,
  ...more,
});

const place = (n: number) => ({ id: `p${n}`, created_day_bucket: 1000 - n });

describe('export paging', () => {
  it('fetches a single page when nothing reports more', async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      metadata: meta(),
      places: [place(1)],
    });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true },
    });

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(r.merged.places).toHaveLength(1);
    expect(r.truncated).toBe(false);
    expect(r.counts.places).toBe(1);
  });

  it('keeps paging a section until the server stops reporting more', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ metadata: meta({ places_has_more: true }), places: [place(1), place(2)] })
      .mockResolvedValueOnce({ metadata: meta({ places_has_more: true }), places: [place(3)] })
      .mockResolvedValueOnce({ metadata: meta(), places: [place(4)] });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true },
    });

    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(r.merged.places.map((p: any) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(r.truncated).toBe(false);
  });

  it('sends BOTH halves of the cursor, taken from the last row of the previous page', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ metadata: meta({ places_has_more: true }), places: [place(1), place(2)] })
      .mockResolvedValueOnce({ metadata: meta(), places: [] });

    await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true },
    });

    const first: URLSearchParams = fetchPage.mock.calls[0][0];
    expect(first.get('cursor_place_id')).toBeNull(); // first page has no cursor

    // A cursor keyed on the sort key alone skips every row sharing that key, so
    // the id must travel with it. It must be the last row, not the first.
    const second: URLSearchParams = fetchPage.mock.calls[1][0];
    expect(second.get('cursor_place_id')).toBe('p2');
    expect(second.get('cursor_place_created_bucket')).toBe(String(place(2).created_day_bucket));
  });

  it('stops requesting a section that is finished, so it cannot be re-served and duplicated', async () => {
    const fetchPage = vi.fn()
      // devices finish on page 1; places keep going.
      .mockResolvedValueOnce({
        metadata: meta({ places_has_more: true }),
        devices: [{ id: 'd1', created_at_ms: 5 }],
        places: [place(1)],
      })
      .mockResolvedValueOnce({ metadata: meta(), places: [place(2)] });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, devices: true, places: true },
    });

    const second: URLSearchParams = fetchPage.mock.calls[1][0];
    expect(second.get('include_devices')).toBe('false');
    expect(second.get('include_places')).toBe('true');
    // One device in, one device out.
    expect(r.merged.devices).toHaveLength(1);
  });

  it('ends a section on an empty page even while the flag still claims more', async () => {
    // The cursor is read from the last row received, so an empty page cannot
    // advance it. Following the flag here would loop forever.
    const fetchPage = vi.fn().mockResolvedValue({
      metadata: meta({ places_has_more: true }),
      places: [],
    });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true },
    });

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(r.truncated).toBe(false);
    expect(r.merged.places).toEqual([]);
  });

  it('gives up at the page cap and marks the result INCOMPLETE rather than spinning', async () => {
    // A server that always claims more and always returns a row: the loop can
    // never terminate on its own, so the cap must, and must say so.
    let n = 0;
    const fetchPage = vi.fn().mockImplementation(async () => ({
      metadata: meta({ places_has_more: true }),
      places: [place(++n)],
    }));

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true },
    });

    expect(fetchPage).toHaveBeenCalledTimes(MAX_EXPORT_PAGES);
    expect(r.truncated).toBe(true);
  });

  it('never requests a section the user excluded, and reports it as null not zero', async () => {
    const fetchPage = vi.fn().mockResolvedValue({ metadata: meta(), places: [place(1)] });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true },
    });

    const first: URLSearchParams = fetchPage.mock.calls[0][0];
    expect(first.get('include_locations')).toBe('false');
    // null = "not asked for", 0 = "asked for, none found". A file that reported
    // 0 for an excluded section would read as "you have no locations".
    expect(r.counts.locations).toBeNull();
    expect(r.merged.locations).toBeUndefined();
  });

  it('paces independent sections separately rather than to the slowest', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({
        metadata: meta({ places_has_more: true, locations_has_more: true }),
        places: [place(1)],
        locations: [{ day_bucket: 9, inserted_at_ms: 1, row_key: 'a' }],
      })
      // places done, locations still going
      .mockResolvedValueOnce({
        metadata: meta({ locations_has_more: true }),
        places: [place(2)],
        locations: [{ day_bucket: 8, inserted_at_ms: 2, row_key: 'b' }],
      })
      .mockResolvedValueOnce({
        metadata: meta(),
        locations: [{ day_bucket: 7, inserted_at_ms: 3, row_key: 'c' }],
      });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...ALL, devices: false, circles: false, check_ins: false },
    });

    expect(r.merged.places).toHaveLength(2);
    expect(r.merged.locations).toHaveLength(3);
    const third: URLSearchParams = fetchPage.mock.calls[2][0];
    expect(third.get('include_places')).toBe('false');
    expect(third.get('cursor_row_key')).toBe('b');
  });

  it('reports progress as it goes', async () => {
    const onProgress = vi.fn();
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ metadata: meta({ places_has_more: true }), places: [place(1), place(2)] })
      .mockResolvedValueOnce({ metadata: meta(), places: [place(3)] });

    await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true }, onProgress,
    });

    expect(onProgress.mock.calls.map(c => c[0])).toEqual([
      { pages: 1, records: 2 },
      { pages: 2, records: 3 },
    ]);
  });

  it('takes a singleton section once and never asks for it again', async () => {
    // `preferences` is one row per user in each of two tables, so it arrives
    // whole. Re-requesting it on every page would refetch the same object N
    // times for nothing.
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({
        metadata: meta({ places_has_more: true }),
        places: [place(1)],
        preferences: { notifications: { push_enabled: true } },
      })
      .mockResolvedValueOnce({ metadata: meta(), places: [place(2)] });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true, preferences: true },
    });

    expect((fetchPage.mock.calls[0][0] as URLSearchParams).get('include_preferences')).toBe('true');
    expect((fetchPage.mock.calls[1][0] as URLSearchParams).get('include_preferences')).toBe('false');
    expect(r.merged.preferences).toEqual({ notifications: { push_enabled: true } });
  });

  it('fetches once for a singleton even when no paged section was asked for', async () => {
    // Otherwise "just give me my preferences" fetches nothing at all.
    const fetchPage = vi.fn().mockResolvedValue({
      metadata: meta(), preferences: { notifications: { push_enabled: false } },
    });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, preferences: true },
    });

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(r.merged.preferences).toEqual({ notifications: { push_enabled: false } });
    expect(r.truncated).toBe(false);
  });

  it('pages the config sections like any other', async () => {
    const alert = (n: number) => ({ id: `a${n}`, created_at_ms: 1000 - n });
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ metadata: meta({ alerts_has_more: true }), alerts: [alert(1)] })
      .mockResolvedValueOnce({ metadata: meta(), alerts: [alert(2)] });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, alerts: true },
    });

    expect(r.merged.alerts).toHaveLength(2);
    const second: URLSearchParams = fetchPage.mock.calls[1][0];
    // created_at_ms exists on the row for this: a day bucket is too coarse
    // to page on.
    expect(second.get('cursor_alert_created_at_ms')).toBe(String(alert(1).created_at_ms));
    expect(second.get('cursor_alert_id')).toBe('a1');
  });

  it('pages privacy on the circle id alone, which is already a total order', async () => {
    const row = (id: string) => ({ circle_id: id });
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ metadata: meta({ privacy_has_more: true }), privacy: [row('c1')] })
      .mockResolvedValueOnce({ metadata: meta(), privacy: [row('c2')] });

    await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, privacy: true },
    });

    expect((fetchPage.mock.calls[1][0] as URLSearchParams).get('cursor_privacy_circle_id')).toBe('c1');
  });

  it('does not fetch at all when every section is excluded', async () => {
    const fetchPage = vi.fn();
    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE },
    });
    expect(fetchPage).not.toHaveBeenCalled();
    expect(r.pages).toBe(0);
    expect(r.truncated).toBe(false);
  });

  /**
   * The five sections added in format 1.3: the profile, invitations, alerts
   * that fired, which places reach which circles, and registered push browsers.
   * Without them an export would answer an access request with a subset of what
   * is held.
   *
   * place_shares has no id column, its primary key is (place_id, circle_id),
   * and so its cursor is two ids and no timestamp. Half of it would silently
   * skip every share tied on the same place.
   */
  it('pages the sections added in 1.3, each on its own cursor', async () => {
    const share = (p: number, c: number) => ({ place_id: `pl${p}`, circle_id: `ci${c}` });

    const fetchPage = vi.fn()
      .mockResolvedValueOnce({
        metadata: meta({ place_shares_has_more: true, alert_events_has_more: true }),
        place_shares: [share(1, 1), share(1, 2)],
        alert_events: [{ id: 'e1', triggered_at_ms: 500 }],
      })
      .mockResolvedValueOnce({
        metadata: meta(),
        place_shares: [share(2, 1)],
        alert_events: [{ id: 'e2', triggered_at_ms: 400 }],
      });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0,
      endDayBucket: 10,
      wanted: { ...NONE, place_shares: true, alert_events: true },
    });

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(r.merged.place_shares).toHaveLength(3);
    expect(r.merged.alert_events).toHaveLength(2);

    // Both halves of the composite key, resuming after the last row received.
    const second = fetchPage.mock.calls[1][0] as URLSearchParams;
    expect(second.get('cursor_place_share_place_id')).toBe('pl1');
    expect(second.get('cursor_place_share_circle_id')).toBe('ci2');
    expect(second.get('cursor_alert_event_triggered_at_ms')).toBe('500');
    expect(second.get('cursor_alert_event_id')).toBe('e1');
  });

  it('carries the profile as a singleton, not a paged list', async () => {
    // user_profiles is keyed by user_id alone, so like `preferences` it cannot
    // be truncated and must never be re-requested with a cursor.
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({
        metadata: meta({ circle_invites_has_more: true }),
        profile: { display_name: 'Ada', marker_color: '#f0f' },
        circle_invites: [{ id: 'i1', created_at_ms: 900 }],
      })
      .mockResolvedValueOnce({
        metadata: meta(),
        circle_invites: [{ id: 'i2', created_at_ms: 800 }],
      });

    const r = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10,
      wanted: { ...NONE, profile: true, circle_invites: true },
    });

    expect(r.merged.profile).toEqual({ display_name: 'Ada', marker_color: '#f0f' });
    expect(r.merged.circle_invites).toHaveLength(2);
    // A singleton is not an array and must not have been concatenated.
    expect(Array.isArray(r.merged.profile)).toBe(false);
  });
});

/**
 * A section that is registered here but not asked for is invisible: the loop
 * sends `include_<section>=false`, the server honours it, and the file is still
 * stamped `is_complete: true`. The sections added in format 1.5 (destinations,
 * circle_notifications, notification_history and circle_activity) could go
 * missing that way.
 *
 * The map is built from the registry, so these test the property that prevents
 * the omission rather than those four names.
 */
/**
 * "Blocked people" (format 1.9). The server serves this section only when
 * asked for: an app from before it does not know its cursor, and a section it
 * cannot page must not be able to make its export read as incomplete. So
 * unlike every other section, leaving the flag out is not "yes". The request
 * has to say `include_blocked_people=true`.
 */
describe('the blocked people section', () => {
  const section = PAGED_SECTIONS.find(s => s.key === 'blocked_people');

  it('is registered, with the flag, the has-more flag and the cursor the server reads', () => {
    expect(section).toBeDefined();
    expect(section!.include).toBe('include_blocked_people');
    expect(section!.hasMore).toBe('blocked_people_has_more');
    expect(section!.cursor({ id: 'row-9', created_at_ms: 1759824000123, blocked_email: 'sam@example.test' })).toEqual({
      cursor_blocked_person_created_at_ms: '1759824000123',
      cursor_blocked_person_id: 'row-9',
    });
  });

  it('is asked for in so many words, on every request while it has more to give', async () => {
    const a = { id: 'a', created_at_ms: 30, blocked_email: 'a@example.test' };
    const b = { id: 'b', created_at_ms: 20, blocked_email: 'b@example.test' };
    const c = { id: 'c', created_at_ms: 10, blocked_email: 'c@example.test' };
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ metadata: meta({ blocked_people_has_more: true }), blocked_people: [a, b] })
      .mockResolvedValueOnce({ metadata: meta(), blocked_people: [c] });

    const result = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10,
      wanted: buildWantedSections(NONE),
    });

    const first: URLSearchParams = fetchPage.mock.calls[0][0];
    expect(first.get('include_blocked_people')).toBe('true');
    expect(first.get('cursor_blocked_person_id')).toBeNull();
    const second: URLSearchParams = fetchPage.mock.calls[1][0];
    expect(second.get('include_blocked_people')).toBe('true');
    // The cursor is the last row of the page before: its time and its id, both.
    expect(second.get('cursor_blocked_person_created_at_ms')).toBe('20');
    expect(second.get('cursor_blocked_person_id')).toBe('b');
    expect(result.merged.blocked_people).toEqual([a, b, c]);
    expect(result.counts.blocked_people).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it('a list of nobody is an empty section in the file, not a missing one', async () => {
    const fetchPage = vi.fn().mockResolvedValueOnce({ metadata: meta(), blocked_people: [] });
    const result = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10,
      wanted: { ...NONE, blocked_people: true },
    });
    expect(result.merged.blocked_people).toEqual([]);
    expect(result.counts.blocked_people).toBe(0);
  });
});

/**
 * The account's own photo (format 1.10). Served only when asked for, like the
 * blocked people, and a single object: one request asks, whether or not there
 * is one to serve.
 */
describe('the photo section', () => {
  const photo = { avatar_id: 'a1', ciphertext: 'Y2lwaGVy', updated_at: '2026-11-24T10:00:00Z' };

  it('is asked for in so many words, with the first request alone', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ metadata: meta({ places_has_more: true }), places: [place(1)], avatar: photo })
      .mockResolvedValueOnce({ metadata: meta(), places: [place(2)] });
    const result = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: buildWantedSections({ ...NONE, places: true }),
    });
    expect(fetchPage.mock.calls.map(([params]) => (params as URLSearchParams).get('include_avatar'))).toEqual(['true', 'false']);
    expect(result.merged.avatar).toEqual(photo);
  });

  it('an account with none: asked once all the same, and no section in the file', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ metadata: meta({ places_has_more: true }), places: [place(1)] })
      .mockResolvedValueOnce({ metadata: meta(), places: [place(2)] });
    const result = await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true, avatar: true },
    });
    expect(fetchPage.mock.calls.map(([params]) => (params as URLSearchParams).get('include_avatar'))).toEqual(['true', 'false']);
    expect('avatar' in result.merged).toBe(false);
  });

  it('is never asked for when it isn\'t wanted', async () => {
    const fetchPage = vi.fn().mockResolvedValue({ metadata: meta(), places: [] });
    await fetchAllExportPages(fetchPage, { startDayBucket: 0, endDayBucket: 10, wanted: { ...NONE, places: true } });
    expect((fetchPage.mock.calls[0][0] as URLSearchParams).get('include_avatar')).toBe('false');
  });
});

describe('buildWantedSections', () => {
  const OFF: ExportToggles = {
    devices: false, circles: false, places: false, check_ins: false, locations: false,
  };

  it('asks for every section the paging registry knows about', () => {
    const wanted = buildWantedSections({
      devices: true, circles: true, places: true, check_ins: true, locations: true,
    });

    for (const section of PAGED_SECTIONS) {
      expect(wanted[section.key], `${section.key} would be excluded from the export`).toBe(true);
    }
    for (const key of SINGLETON_SECTIONS) {
      expect(wanted[key], `${key} would be excluded from the export`).toBe(true);
    }
  });

  it('leaves nothing to a hand-written list', () => {
    // Every key in the map came from the registry, so a section cannot be
    // requested that the loop does not know how to page either.
    const registered = new Set<string>([
      ...PAGED_SECTIONS.map(s => s.key),
      ...SINGLETON_SECTIONS,
    ]);
    for (const key of Object.keys(buildWantedSections(OFF))) {
      expect(registered.has(key), `${key} is requested but not registered`).toBe(true);
    }
  });

  it('honours the five toggles the user actually has', () => {
    const wanted = buildWantedSections({ ...OFF, places: true });

    expect(wanted.devices).toBe(false);
    expect(wanted.locations).toBe(false);
    expect(wanted.places).toBe(true);
    // Turning history off must not take the configuration sections with it:
    // they are what a restore puts back.
    expect(wanted.privacy).toBe(true);
    expect(wanted.preferences).toBe(true);
  });

  it('excludes a section the loop is told not to want', async () => {
    // Absent from `wanted` means the request explicitly says
    // include_<section>=false.
    const fetchPage = vi.fn().mockResolvedValueOnce({
      metadata: meta(),
      devices: [],
    });

    await fetchAllExportPages(fetchPage, {
      startDayBucket: 0, endDayBucket: 10,
      wanted: { ...NONE, devices: true },
    });

    const params: URLSearchParams = fetchPage.mock.calls[0][0];
    expect(params.get('include_devices')).toBe('true');
    expect(params.get('include_destinations')).toBe('false');
    expect(params.get('include_circle_notifications')).toBe('false');
    expect(params.get('include_notification_history')).toBe('false');
    expect(params.get('include_circle_activity')).toBe('false');
  });
});
