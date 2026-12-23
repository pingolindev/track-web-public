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
 * What the bell and the toasts say for a notification row, with names.
 *
 * The server writes generic rows ("Member arrived at a place", "A circle
 * member has checked in."), because it cannot read a name. This browser can:
 * the people come from the rosters it confirmed and opened
 * (`circlesStore.memberName`, every circle), the places from the places it
 * opened, the circle names from the circles it opened. The row metadata only
 * says which person and place, by id or as a sealed blob.
 *
 * Pure: the names are looked up elsewhere (`notificationFacts.ts`) and handed
 * in as `NamedFacts`. Without them, or for a type with nothing to name, the
 * server's own words are kept. Never "SOS" in what a person reads.
 */
import type { Translate } from './i18n/translate';

/** A row as the notifications store holds it. */
export interface NotificationRow {
  id: string;
  circleId?: string;
  notificationType: string;
  title: string;
  body?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The names a row's copy may use, each null when this browser can't name it
 * (then the copy says "A member" / "a place"). Only the facts a type uses are
 * looked up.
 */
export interface NamedFacts {
  person?: string | null;
  /** Whom `person` names (a canonical id), so a later roster pass can name an unnamed row. */
  personId?: string | null;
  /** The row is about the reader: "You", not their own name. */
  isSelf?: boolean;
  place?: string | null;
  circle?: string | null;
  /**
   * Who closed a "needs attention" alert (`sos_resolved` rows' `closed_by`),
   * named as `person` is; `closerId` null when the row doesn't say (an older
   * row): the copy then keeps the generic words.
   */
  closer?: string | null;
  closerId?: string | null;
  closerIsSelf?: boolean;
  /**
   * How many others responded to the same alert before this row's person
   * (`earlierResponders`, from the bell's own rows): "{name} and {n} others
   * are responding". Absent or 0: "{name} is responding".
   */
  othersResponding?: number;
  /**
   * When a place alert's crossing happened (epoch milliseconds), from the time
   * sealed in its row. Null: the row has one and it didn't open here. Absent:
   * the row has none.
   */
  crossedAt?: number | null;
}

export interface NotificationCopy {
  title: string;
  body?: string;
}

/** The types this file names. Everything else keeps the server's words. */
export const NAMED_TYPES = new Set([
  'place_alert',
  'check_in',
  'member_joined',
  'circle_ownership_claim',
  'circle_ownership_transferred',
  'sos_alert',
  'sos_acknowledged',
  'sos_resolved',
]);

/** A place-alert row's direction, from the server's title ("Member arrived at a place" / "Member left a place"). */
export function placeAlertIsArrival(row: NotificationRow): boolean | null {
  const title = row.title.toLowerCase();
  if (title.includes('arrived')) return true;
  if (title.includes('left')) return false;
  return null;
}

/**
 * A check-in row's kind. The server's body names it: the `check_in_body`
 * sentences, or an older row's "… checked in (emergency_ok)".
 */
export function checkInKind(row: NotificationRow): 'general' | 'safe_arrival' | 'emergency_ok' {
  const body = (row.body ?? '').toLowerCase();
  if (body.includes('safely') || body.includes('safe_arrival')) return 'safe_arrival';
  if (body.includes('they are ok') || body.includes('emergency_ok')) return 'emergency_ok';
  return 'general';
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** A deadline the viewer reads in their own zone and locale, or null. */
function deadline(value: unknown): string | null {
  const text = str(value);
  if (!text) return null;
  const when = new Date(text);
  if (Number.isNaN(when.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(when);
}

/** The server's member_joined sentence for a newcomer shown the circle from when they joined */
export const JOIN_FROM_NOW = 'They can see its locations from now on.';

/** How late a crossing's report may be: the phones drop one after two hours, and an hour is left over. */
const LATEST_REPORT_MS = 3 * 60 * 60 * 1000;

/**
 * The time `row` shows. A place alert's is when the person crossed: a phone
 * that was offline reports late, and `createdAt` is when the server was told.
 * It counts only when it can be true: a phone's clock can be wrong, nobody
 * crosses after the server was told, and the phones drop a report that waited
 * longer than `LATEST_REPORT_MS`. Otherwise, where this browser doesn't have
 * that time, and for every other row, `createdAt`. Only what is shown: the
 * list stays in the server's order.
 */
export function rowTime(row: NotificationRow & { createdAt: string }, facts: NamedFacts | undefined): Date {
  const crossedAt = row.notificationType === 'place_alert' ? facts?.crossedAt : null;
  const toldAt = new Date(row.createdAt);
  const late = crossedAt ? toldAt.getTime() - crossedAt : -1;
  return crossedAt && late >= 0 && late <= LATEST_REPORT_MS ? new Date(crossedAt) : toldAt;
}

/**
 * The words for `row`. `facts` undefined: not looked up (yet), the server's
 * words. A fact that is null: looked up, and this browser can't name it.
 */
export function notificationCopy(t: Translate, row: NotificationRow, facts: NamedFacts | undefined): NotificationCopy {
  const server: NotificationCopy = { title: row.title, body: row.body };
  if (!facts || !NAMED_TYPES.has(row.notificationType)) return server;
  const named = facts.isSelf ? t('namedNotifications.you') : facts.person || null;
  const person = named || t('namedNotifications.aMember');
  const place = facts.place || t('namedNotifications.aPlace');
  const circle = facts.circle || null;

  switch (row.notificationType) {
    case 'place_alert': {
      const arrival = placeAlertIsArrival(row);
      if (arrival === null) return server;
      // A "Just me" alert is about the reader: "You" is not a {person}, whose verb
      // would not agree in de, es or fr ("Du ist … angekommen"), so it has its own
      // sentences.
      if (facts.isSelf) {
        return arrival
          ? { title: t('namedNotifications.arrivalTitle'), body: t('namedNotifications.youArrived', { place }) }
          : { title: t('namedNotifications.departureTitle'), body: t('namedNotifications.youLeft', { place }) };
      }
      return arrival
        ? { title: t('namedNotifications.arrivalTitle'), body: t('namedNotifications.arrived', { person, place }) }
        : { title: t('namedNotifications.departureTitle'), body: t('namedNotifications.left', { person, place }) };
    }
    case 'check_in': {
      const kind = checkInKind(row);
      const at = facts.place ?? null;
      const body = kind === 'safe_arrival'
        ? (at ? t('namedNotifications.checkedInSafelyAt', { person, place: at }) : t('namedNotifications.checkedInSafely', { person }))
        : kind === 'emergency_ok'
          ? t('namedNotifications.confirmedOk', { person })
          : (at ? t('namedNotifications.checkedInAt', { person, place: at }) : t('namedNotifications.checkedIn', { person }));
      return { title: row.title, body };
    }
    case 'member_joined': {
      // What the server said they are shown: the circle from now on, or its past too. A row
      // from before says the past, which they were shown then.
      const fromNow = row.body?.includes(JOIN_FROM_NOW) === true;
      return {
        title: row.title,
        body: circle
          ? t(fromNow ? 'namedNotifications.joinedCircleFromNow' : 'namedNotifications.joinedCircle', { person, circle })
          : t(fromNow ? 'namedNotifications.joinedYourCircleFromNow' : 'namedNotifications.joinedYourCircle', { person }),
      };
    }
    case 'circle_ownership_claim': {
      if (!named || facts.isSelf) return server;
      const when = deadline(row.metadata?.resolves_at);
      const asked = circle
        ? t('namedNotifications.claimAsked', { person, circle })
        : t('namedNotifications.claimAskedYourCircle', { person });
      return {
        title: row.title,
        body: [asked, when ? t('namedNotifications.claimDeadline', { when }) : null, t('namedNotifications.claimRefuse')]
          .filter(Boolean)
          .join(' '),
      };
    }
    case 'circle_ownership_transferred': {
      const which = circle ?? t('namedNotifications.thisCircle');
      if (facts.isSelf) return { title: row.title, body: t('namedNotifications.transferredToYou', { circle: which }) };
      if (!named) return server;
      // The former owner's row says so ("You did not respond…"); everyone else's doesn't.
      const fromYou = (row.body ?? '').startsWith('You did not respond');
      return {
        title: row.title,
        body: fromYou
          ? t('namedNotifications.transferredFromYou', { person, circle: which })
          : t('namedNotifications.transferred', { person, circle: which }),
      };
    }
    case 'sos_alert':
      return {
        title: t('namedNotifications.needsAttention', { person }),
        body: circle
          ? t('namedNotifications.askedToCheckIn', { circle })
          : t('namedNotifications.askedToCheck'),
      };
    case 'sos_acknowledged': {
      // Only the person who asked gets this row: who is responding, by
      // `acknowledged_by`. A row from before the server said who keeps its
      // words; one it can't name says "Someone".
      if (!facts.personId || facts.isSelf) return server;
      const who = facts.person || t('namedNotifications.someone');
      const others = facts.othersResponding ?? 0;
      return {
        title: others <= 0
          ? t('namedNotifications.responding', { person: who })
          : others === 1
            ? t('namedNotifications.respondingWithOne', { person: who })
            : t('namedNotifications.respondingWithOthers', { person: who, n: others }),
        // Named, the body says who too; otherwise the server's own (as on the phones).
        body: facts.person ? t('namedNotifications.respondingBody', { person: facts.person }) : row.body,
      };
    }
    case 'sos_resolved':
      // The person who asked: who closed it, by `closed_by`. Only the asker's
      // row says, and only when someone else closed it; the closer gets no row,
      // so an asker who closed it themselves gets none either.
      if (facts.isSelf && facts.closerId && !facts.closerIsSelf) {
        return { title: row.title, body: t('namedNotifications.closedTheAlert', { person: facts.closer || t('namedNotifications.someone') }) };
      }
      return named && !facts.isSelf
        ? { title: row.title, body: t('namedNotifications.attentionOver', { person }) }
        : server;
    default:
      return server;
  }
}
