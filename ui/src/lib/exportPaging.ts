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

/**
 * Paging for `GET /api/v1/export`.
 *
 * The server pages every section and reports, per
 *   section, whether more remains. A client that makes one
 *   request and writes whatever comes back produces a short
 *   file that looks complete for an account over any cap,
 *   and nobody finds out until they restore it. The loop
 *   that follows the flags lives here, apart from the
 *   export dialog, where it can be tested against a fake
 *   server.
 *
 * The rules that are easy to get wrong, and what goes wrong:
 *   - A section that reports no more data is not requested again. Asked again,
 *     it re-serves its first page every round, duplicating into the result.
 *   - An empty page ends a section even if the flag still says more. The cursor
 *     comes from the last row received, so a page with no rows cannot advance
 *     it, and believing the flag there is an infinite loop.
 *   - Cursors are (sort key, id) pairs. Half a cursor silently skips rows tied
 *     on the sort key, which is why every section sends both halves.
 */

/** One independently-paged section of the export response. */
export interface PagedSection {
  /** Key of the array in the response body. */
  key: string;
  /** Query parameter that includes/excludes this section. */
  include: string;
  /** Metadata flag saying more rows remain for this section. */
  hasMore: string;
  /** Cursor params that resume this section after `last`. */
  cursor: (last: any) => Record<string, string>;
}

export const PAGED_SECTIONS: PagedSection[] = [
  {
    key: 'devices',
    include: 'include_devices',
    hasMore: 'devices_has_more',
    // `day_bucket` is too coarse to page on (a day holds many rows), so the
    // server added `created_at_ms` for this cursor specifically.
    cursor: (last) => ({
      cursor_device_created_at_ms: String(last.created_at_ms),
      cursor_device_id: String(last.id),
    }),
  },
  {
    key: 'circles',
    include: 'include_circles',
    hasMore: 'circles_has_more',
    cursor: (last) => ({
      // The server orders a NULL join bucket as 0. Mirror that here or the
      // cursor and the ORDER BY disagree and rows are skipped.
      cursor_circle_joined_bucket: String(last.joined_day_bucket ?? 0),
      cursor_circle_id: String(last.circle_id),
    }),
  },
  {
    key: 'places',
    include: 'include_places',
    hasMore: 'places_has_more',
    cursor: (last) => ({
      cursor_place_created_bucket: String(last.created_day_bucket),
      cursor_place_id: String(last.id),
    }),
  },
  {
    key: 'check_ins',
    include: 'include_check_ins',
    hasMore: 'check_ins_has_more',
    cursor: (last) => ({
      cursor_check_in_bucket: String(last.created_day_bucket),
      cursor_check_in_id: String(last.id),
    }),
  },
  {
    key: 'locations',
    include: 'include_locations',
    hasMore: 'locations_has_more',
    cursor: (last) => ({
      cursor_day_bucket: String(last.day_bucket),
      cursor_inserted_at_ms: String(last.inserted_at_ms),
      cursor_row_key: String(last.row_key),
    }),
  },
  // Configuration: what a restore puts back. The sections
  // above are mostly history. In the export since format
  // 1.2.
  {
    key: 'alerts',
    include: 'include_alerts',
    hasMore: 'alerts_has_more',
    // Keyed on created_at_ms, which the row carries for this: the day bucket
    // beside it is far too coarse to page on.
    cursor: (last) => ({
      cursor_alert_created_at_ms: String(last.created_at_ms ?? 0),
      cursor_alert_id: String(last.id),
    }),
  },
  {
    key: 'alert_rules',
    include: 'include_alert_rules',
    hasMore: 'alert_rules_has_more',
    cursor: (last) => ({
      cursor_alert_rule_created_at_ms: String(last.created_at_ms ?? 0),
      cursor_alert_rule_id: String(last.id),
    }),
  },
  {
    key: 'inactivity_alerts',
    include: 'include_inactivity_alerts',
    hasMore: 'inactivity_alerts_has_more',
    cursor: (last) => ({
      cursor_inactivity_created_at_ms: String(last.created_at_ms ?? 0),
      cursor_inactivity_id: String(last.id),
    }),
  },
  {
    key: 'privacy',
    include: 'include_privacy',
    hasMore: 'privacy_has_more',
    // One row per (user, circle), so the circle id alone is a total order.
    // No other section goes without a tiebreaker.
    cursor: (last) => ({ cursor_privacy_circle_id: String(last.circle_id) }),
  },
  {
    key: 'circle_invites',
    include: 'include_circle_invites',
    hasMore: 'circle_invites_has_more',
    cursor: (last) => ({
      cursor_invite_created_at_ms: String(last.created_at_ms),
      cursor_invite_id: String(last.id),
    }),
  },
  {
    key: 'alert_events',
    include: 'include_alert_events',
    hasMore: 'alert_events_has_more',
    cursor: (last) => ({
      cursor_alert_event_triggered_at_ms: String(last.triggered_at_ms),
      cursor_alert_event_id: String(last.id),
    }),
  },
  {
    key: 'place_shares',
    include: 'include_place_shares',
    hasMore: 'place_shares_has_more',
    // The only section whose cursor is two ids and no timestamp: place_shares
    // has no id column, and (place_id, circle_id) IS its primary key.
    cursor: (last) => ({
      cursor_place_share_place_id: String(last.place_id),
      cursor_place_share_circle_id: String(last.circle_id),
    }),
  },
  {
    key: 'boundary_events',
    include: 'include_boundary_events',
    hasMore: 'boundary_events_has_more',
    cursor: (last) => ({
      cursor_boundary_event_occurred_at_ms: String(last.occurred_at_ms),
      cursor_boundary_event_id: String(last.id),
    }),
  },
  // Format 1.5. Without an entry here a section is fetched once and silently
  // cut off at the first page.
  {
    key: 'destinations',
    include: 'include_destinations',
    hasMore: 'destinations_has_more',
    cursor: (last) => ({
      cursor_destination_created_at_ms: String(last.created_at_ms),
      cursor_destination_id: String(last.id),
    }),
  },
  {
    key: 'circle_notifications',
    include: 'include_circle_notifications',
    hasMore: 'circle_notifications_has_more',
    cursor: (last) => ({
      cursor_circle_notification_created_at_ms: String(last.created_at_ms),
      cursor_circle_notification_id: String(last.id),
    }),
  },
  {
    key: 'notification_history',
    include: 'include_notification_history',
    hasMore: 'notification_history_has_more',
    cursor: (last) => ({
      cursor_notification_created_at_ms: String(last.created_at_ms),
      cursor_notification_id: String(last.id),
    }),
  },
  {
    key: 'circle_activity',
    include: 'include_circle_activity',
    hasMore: 'circle_activity_has_more',
    cursor: (last) => ({
      cursor_circle_activity_created_at_ms: String(last.created_at_ms),
      cursor_circle_activity_id: String(last.id),
    }),
  },
  {
    key: 'web_push_subscriptions',
    include: 'include_web_push_subscriptions',
    hasMore: 'web_push_subscriptions_has_more',
    cursor: (last) => ({
      cursor_web_push_created_at_ms: String(last.created_at_ms),
      cursor_web_push_id: String(last.id),
    }),
  },
  // Format 1.9: "Blocked people", the addresses whose owners may not invite
  // you to a circle. The one section the server serves only when it is asked
  // for (an app from before it could not page it), so `include_blocked_people`
  // has to say `true` in so many words. The loop below does: it names every
  // registered section's flag in every request.
  {
    key: 'blocked_people',
    include: 'include_blocked_people',
    hasMore: 'blocked_people_has_more',
    cursor: (last) => ({
      cursor_blocked_person_created_at_ms: String(last.created_at_ms),
      cursor_blocked_person_id: String(last.id),
    }),
  },
];

/**
 * Sections that are a single object rather than a paged list. Fetched with the
 * first page and never continued: each underlying table is keyed by user_id
 * alone, so there is exactly one row and it cannot be truncated.
 *
 * `avatar` (format 1.10) is the account's own photo, served only when asked
 * for (`include_avatar=true`), like the blocked people. There is none to serve
 * for an account without a photo, so a section that didn't come with the first
 * page isn't asked for again.
 */
export const SINGLETON_SECTIONS = ['preferences', 'profile', 'avatar'] as const;

/**
 * Stop rather than spin. The loop terminates on the server's own flags; this
 * bound only catches a server that keeps claiming more without advancing.
 * Hitting it marks the result incomplete, so a cut-off export is never taken
 * for a whole one.
 */
/** The sections a user can turn off in the export dialog. */
export interface ExportToggles {
  devices: boolean;
  circles: boolean;
  places: boolean;
  check_ins: boolean;
  locations: boolean;
}

/**
 * Which sections to ask for, built from the registry above rather than from a
 * hand-written list.
 *
 * A second, hand-written list would have to agree with the registry, and nothing
 * would check that it does. A section missing from it is sent as
 * `include_…=false`, so it stays out of the file while the file is still stamped
 * `is_complete: true`. That would be a gap in an export that has to answer an
 * access request.
 *
 * Building the map from `PAGED_SECTIONS` + `SINGLETON_SECTIONS` makes the next
 * section travel by being registered. Everything defaults to on: the toggles
 * the user has are applied over the top. The configuration sections are tiny
 * next to the history ones, are the part a restore can put back, and are part
 * of the record of what the service holds about the user, which an export
 * answering an access request must include.
 */
export function buildWantedSections(toggles: ExportToggles): Record<string, boolean> {
  const wanted: Record<string, boolean> = {};
  for (const section of PAGED_SECTIONS) {
    wanted[section.key] = true;
  }
  for (const key of SINGLETON_SECTIONS) {
    wanted[key] = true;
  }
  return { ...wanted, ...toggles };
}

export const MAX_EXPORT_PAGES = 500;

export interface ExportPagingResult {
  /** Merged sections, in the same shape a single response would have had. */
  merged: Record<string, any>;
  /** Metadata from the last page fetched. */
  metadata: any;
  pages: number;
  /** True when the page cap stopped us before the server said it was done. */
  truncated: boolean;
  /** Row count per requested section; null for sections not requested. */
  counts: Record<string, number | null>;
}

/**
 * Fetch every page of an export and merge it.
 *
 * `fetchPage` is injected so this is testable without a network, and so the
 * caller owns auth and error shaping. It receives the query params for one
 * request and must throw on failure.
 */
export async function fetchAllExportPages(
  fetchPage: (params: URLSearchParams) => Promise<any>,
  opts: {
    startDayBucket: number;
    endDayBucket: number;
    wanted: Record<string, boolean>;
    onProgress?: (p: { pages: number; records: number }) => void;
  },
): Promise<ExportPagingResult> {
  const outstanding = new Set(
    PAGED_SECTIONS.filter(s => opts.wanted[s.key]).map(s => s.key),
  );
  const accumulated: Record<string, any[]> = {};
  const singletons: Record<string, any> = {};
  let metadata: any = null;
  let pages = 0;
  let truncated = false;

  // Singletons need a request of their own when every paged section was
  // excluded: otherwise asking for preferences alone fetches nothing. Same
  // truthiness rule as the paged sections: absent means not wanted, so
  // "exclude everything" really does fetch nothing.
  const wantsSingleton = SINGLETON_SECTIONS.some(k => !!opts.wanted[k]);
  let forcedFirstPage = outstanding.size === 0 && wantsSingleton;

  while (outstanding.size > 0 || forcedFirstPage) {
    if (pages >= MAX_EXPORT_PAGES) {
      truncated = true;
      break;
    }
    pages++;
    forcedFirstPage = false;

    const params = new URLSearchParams();
    params.set('start_day_bucket', String(opts.startDayBucket));
    params.set('end_day_bucket', String(opts.endDayBucket));
    // Ask for singletons only on the first request; they arrive whole.
    for (const key of SINGLETON_SECTIONS) {
      params.set(`include_${key}`, String(!!opts.wanted[key] && pages === 1));
    }
    for (const section of PAGED_SECTIONS) {
      const active = outstanding.has(section.key);
      params.set(section.include, String(active));
      const rows = accumulated[section.key];
      if (active && rows && rows.length > 0) {
        for (const [k, v] of Object.entries(section.cursor(rows[rows.length - 1]))) {
          params.set(k, v);
        }
      }
    }

    const page = await fetchPage(params);
    metadata = page?.metadata ?? metadata;

    // Singletons arrive whole with the first page that asks for them. Taken
    // once and never re-requested: there is no second page to get.
    for (const key of SINGLETON_SECTIONS) {
      if (singletons[key] === undefined && page?.[key] !== undefined) {
        singletons[key] = page[key];
      }
    }

    for (const section of PAGED_SECTIONS) {
      if (!outstanding.has(section.key)) continue;
      const rows: any[] = page?.[section.key] ?? [];
      (accumulated[section.key] ??= []).push(...rows);
      if (!page?.metadata?.[section.hasMore] || rows.length === 0) {
        outstanding.delete(section.key);
      }
    }

    const records = Object.values(accumulated).reduce((n, r) => n + r.length, 0);
    opts.onProgress?.({ pages, records });
  }

  const merged: Record<string, any> = { metadata };
  const counts: Record<string, number | null> = {};
  for (const section of PAGED_SECTIONS) {
    if (opts.wanted[section.key]) {
      merged[section.key] = accumulated[section.key] ?? [];
      counts[section.key] = merged[section.key].length;
    } else {
      counts[section.key] = null;
    }
  }
  for (const key of SINGLETON_SECTIONS) {
    if (singletons[key] !== undefined) merged[key] = singletons[key];
  }

  return { merged, metadata, pages, truncated, counts };
}
