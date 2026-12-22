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
 * Why a member's location is not updating, as the members list says it
 * (`location_sharing` / `sharing_paused_until` on GET /circles/{id}/members).
 *
 * A member who switched real-time sharing off, or paused, stops reaching
 * everyone else's map. The others are told why, rather than being left with a
 * frozen last marker or nothing at all.
 *
 * Every surface that shows a member's location reads it from here, so the
 * sidebar row, the privacy dialog's roster, the member's note and the map's
 * markers cannot disagree.
 */

import type { Translate } from './i18n/translate';
import { canonicalIdOrNull, sameId } from './canonicalId';

export type LocationSharing = 'on' | 'paused' | 'off';

export interface SharingStatus {
  sharing: LocationSharing;
  /** End of a timed pause; null for "on", "off" and a pause with no end. */
  pausedUntil: Date | null;
  /**
   * Their location history is hidden from this circle (the roster's
   * `history_sharing: "off"`, or your own "Share location history" switch).
   * Set only when true: absent, as from an older server, means shown.
   */
  historyOff?: true;
  /**
   * A minor who hasn't shared their location with you in this circle (the roster's
   * `location_hidden_from_you`). The server sends none of their positions, so the row says why
   * instead. Set only when true.
   */
  hiddenFromYou?: true;
  /**
   * You, as the minor, haven't shared your location with them here (`your_location_hidden`): the "Sees your
   * location" switch on their row is off. Set only when true.
   */
  yourLocationHidden?: true;
  /**
   * Where their location history starts for this circle when it starts at a moment of their own: a
   * minor who turned it on (the roster's `history_shown_from`). Kept exactly as sent, so that a
   * value that is not an instant still hides every point (lib/historyShownFrom). Set only when sent
   * and not null.
   */
  historyShownFrom?: unknown;
}

/** What an older server (no fields) and a member with no privacy row both mean. */
export const SHARING_ON: SharingStatus = { sharing: 'on', pausedUntil: null };

/**
 * Whether a member who is not sharing keeps their last position, and so a
 * marker (grey, the marker builder's colour for a fix that is not live).
 * This is the one switch for it.
 */
export const KEEP_MARKER_WHILE_NOT_SHARING = false;

/** The fields as the server sends them (snake_case), on any roster row. */
export interface RosterSharingFields {
  location_sharing?: unknown;
  sharing_paused_until?: unknown;
  /** "on" | "off"; absent from an older server, which means "on". */
  history_sharing?: unknown;
  /** A minor's choice: true or absent. */
  location_hidden_from_you?: unknown;
  your_location_hidden?: unknown;
  /** The moment a minor turned history on: `YYYY-MM-DDTHH:MM:SS.sssZ`, or absent. */
  history_shown_from?: unknown;
}

const parseDate = (value: unknown): Date | null => {
  if (typeof value !== 'string') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Read the roster fields. Anything missing or unrecognised is "on" (no change). */
export function sharingStatusFromRoster(row: RosterSharingFields): SharingStatus {
  const status: SharingStatus =
    row.location_sharing === 'off'
      ? { sharing: 'off', pausedUntil: null }
      : row.location_sharing === 'paused'
        ? { sharing: 'paused', pausedUntil: parseDate(row.sharing_paused_until) }
        : SHARING_ON;
  let out: SharingStatus = row.history_sharing === 'off' ? { ...status, historyOff: true } : status;
  if (row.location_hidden_from_you === true) out = { ...out, hiddenFromYou: true };
  if (row.your_location_hidden === true) out = { ...out, yourLocationHidden: true };
  if (row.history_shown_from !== undefined && row.history_shown_from !== null) {
    out = { ...out, historyShownFrom: row.history_shown_from };
  }
  return out;
}

/** Each listed member's status, by canonical id; a row whose id is no UUID names nobody. */
export function sharingStatusesFromRoster(
  rows: ReadonlyArray<RosterSharingFields & { user_id?: unknown; id?: unknown }>,
): Map<string, SharingStatus> {
  const out = new Map<string, SharingStatus>();
  for (const row of rows) {
    const id = canonicalIdOrNull(row.user_id ?? row.id);
    if (id) out.set(id, sharingStatusFromRoster(row));
  }
  return out;
}

/**
 * The status as of `now`. A timed pause whose end has passed is "on": the
 * server says so on its next answer, and already serves the member's location
 * again, so the label must not outlive the pause until the roster is re-read.
 */
export function effectiveSharing(status: SharingStatus | undefined, now: Date): LocationSharing {
  if (!status || status.sharing === 'on') return 'on';
  if (status.sharing === 'paused' && status.pausedUntil && status.pausedUntil.getTime() <= now.getTime()) {
    return 'on';
  }
  return status.sharing;
}

/** Whether to hold (and so draw) this member's position. */
export function showsLiveMarker(status: SharingStatus | undefined, now: Date): boolean {
  // A minor who hasn't shared their location with you: no marker at all, not even the one a poll
  // brought before they chose, whatever KEEP_MARKER_WHILE_NOT_SHARING says.
  if (status?.hiddenFromYou) return false;
  return KEEP_MARKER_WHILE_NOT_SHARING || effectiveSharing(status, now) === 'on';
}

/** The fields of a map roster entry this module reads or clears. */
export interface SharingMember {
  id: string;
  lat?: number;
  lng?: number;
  locationTimestamp?: Date;
  isOnline: boolean;
  sharing?: SharingStatus;
}

/**
 * The member as the map should hold them: someone not sharing with this circle
 * has no position, not the last one a poll or a carry brought, which would
 * otherwise sit on the map, frozen, for as long as the pause lasts. My own entry
 * is never touched: it follows this browser's own reading, not the circle.
 * Returns the same object when nothing changes.
 */
export function withoutPositionIfNotSharing<M extends SharingMember>(m: M, me: string | null, now: Date): M {
  if (sameId(m.id, me) || showsLiveMarker(m.sharing, now)) return m;
  if (m.lat === undefined && m.lng === undefined && m.locationTimestamp === undefined && !m.isOnline) return m;
  return { ...m, lat: undefined, lng: undefined, locationTimestamp: undefined, isOnline: false };
}

const sameStatus = (a: SharingStatus | undefined, b: SharingStatus | undefined): boolean =>
  (a?.sharing ?? 'on') === (b?.sharing ?? 'on') &&
  (a?.pausedUntil?.getTime() ?? null) === (b?.pausedUntil?.getTime() ?? null) &&
  !!a?.historyOff === !!b?.historyOff;

/**
 * Freshly read statuses applied to the roster the map holds. A member missing
 * from `statuses` keeps the status they had; nobody is added. Returns the same
 * array when nothing changes, so an unchanged refresh re-renders nothing.
 */
export function applySharingStatuses<M extends SharingMember>(
  members: M[],
  statuses: Map<string, SharingStatus>,
  me: string | null,
  now: Date,
): M[] {
  let changed = false;
  const next = members.map((m) => {
    const id = canonicalIdOrNull(m.id);
    const fresh = id ? statuses.get(id) : undefined;
    const withStatus = fresh && !sameStatus(fresh, m.sharing) ? { ...m, sharing: fresh } : m;
    const out = withoutPositionIfNotSharing(withStatus, me, now);
    if (out !== m) changed = true;
    return out;
  });
  return changed ? next : members;
}

export interface TimeStyle {
  /** BCP 47 locale for Intl (the app's language). */
  locale: string;
  /** The user's 12h/24h preference. */
  hour12: boolean;
}

/** An Intl formatter in `locale`, or the browser's own if `locale` is not one Intl takes. */
const formatter = (locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
  try {
    return new Intl.DateTimeFormat(locale, options);
  } catch {
    return new Intl.DateTimeFormat(undefined, options);
  }
};

/**
 * `{time}` in the labels: the short time if the pause ends today ("5:00 PM"),
 * otherwise the short weekday and the time ("Tue 5:00 PM"), in the user's
 * locale and clock.
 */
export function formatPausedUntil(until: Date, now: Date, style: TimeStyle): string {
  const time = formatter(style.locale, { hour: 'numeric', minute: '2-digit', hour12: style.hour12 }).format(until);
  const sameDay =
    until.getFullYear() === now.getFullYear() &&
    until.getMonth() === now.getMonth() &&
    until.getDate() === now.getDate();
  if (sameDay) return time;
  return `${formatter(style.locale, { weekday: 'short' }).format(until)} ${time}`;
}

/**
 * The member's row line, in place of "last seen" / the address: "Location
 * sharing off", "Paused until {time}" or "Paused". null when they are sharing.
 */
export function sharingRowText(
  t: Translate,
  status: SharingStatus | undefined,
  now: Date,
  style: TimeStyle,
): string | null {
  // Before anything they set themselves: nothing of theirs reaches you at all.
  if (status?.hiddenFromYou) return t('sharingStatus.notSharingWithYou');
  switch (effectiveSharing(status, now)) {
    case 'off':
      return t('sharingStatus.off');
    case 'paused':
      return status?.pausedUntil
        ? t('sharingStatus.pausedUntil', { time: formatPausedUntil(status.pausedUntil, now, style) })
        : t('sharingStatus.paused');
    default:
      return null;
  }
}

/**
 * The sentence about the member, for where there is room for one. null when
 * they share everything. A member who shares where they are but not their
 * history is told apart here, not in the row line: their row still shows
 * where they are.
 */
export function sharingDetailText(
  t: Translate,
  name: string,
  status: SharingStatus | undefined,
  now: Date,
  style: TimeStyle,
): string | null {
  if (status?.hiddenFromYou) return t('sharingStatus.detailNotSharingWithYou', { name });
  switch (effectiveSharing(status, now)) {
    case 'off':
      return t('sharingStatus.detailOff', { name });
    case 'paused':
      return status?.pausedUntil
        ? t('sharingStatus.detailPausedUntil', { name, time: formatPausedUntil(status.pausedUntil, now, style) })
        : t('sharingStatus.detailPaused', { name });
    default:
      return status?.historyOff ? t('sharingStatus.detailHistoryOff', { name }) : null;
  }
}

/**
 * What the person is told about their own setting in this circle, and what the
 * others see. null while they share everything. A pause says only the pause:
 * it stops both. `minor`: the account is a minor's, whose history the circle
 * sees only from the moment they turn it on, so the history-off line doesn't
 * promise "all of it".
 */
export function ownSharingText(
  t: Translate,
  status: SharingStatus | undefined,
  now: Date,
  style: TimeStyle,
  minor = false,
): string | null {
  switch (effectiveSharing(status, now)) {
    case 'off':
      return t(status?.historyOff ? 'sharingStatus.ownBothOff' : 'sharingStatus.ownOff');
    case 'paused':
      return status?.pausedUntil
        ? t('sharingStatus.ownPausedUntil', { time: formatPausedUntil(status.pausedUntil, now, style) })
        : t('sharingStatus.ownPaused');
    default:
      return status?.historyOff ? t(minor ? 'sharingStatus.ownHistoryOffMinor' : 'sharingStatus.ownHistoryOff') : null;
  }
}

/**
 * The same status from the person's own saved privacy settings (the privacy
 * dialog reads those, not the roster): the server's members-list rule applied
 * to them, so the two can never describe one row differently.
 */
export function sharingStatusFromPrivacy(p: {
  shareRealtime: boolean;
  shareHistory: boolean;
  sharingMode: string;
  pausedUntil: string | null;
}): SharingStatus {
  const status: SharingStatus = !p.shareRealtime
    ? { sharing: 'off', pausedUntil: null }
    : p.sharingMode !== 'paused'
      ? SHARING_ON
      : { sharing: 'paused', pausedUntil: parseDate(p.pausedUntil) };
  return p.shareHistory ? status : { ...status, historyOff: true };
}
