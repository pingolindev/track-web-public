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
 * Where the person in a "needs attention" alert is, in words: the banner's
 * line and the map pin's label.
 *
 * - `askedAt`: the alert's own sealed time, when they asked.
 * - `fixAt`: the position's own time, when their phone took the fix. Older
 *   phones sealed the time they asked there, so an alert from one reads as
 *   taken when they asked.
 * - A fix within a minute of `askedAt` counts as taken when they asked;
 *   earlier is their last known location, later an update.
 * - No position at all: their phone is still sending it, or can't.
 *   Never a pin.
 * - A fix less sure than 100 m is an area of that radius, never a pin.
 *
 * Pure (no DOM, no store), so the rules are tested in node; the banner and
 * the map pass in `t` and the person's name.
 */
import type { Translate } from './i18n/translate';
import type { AttentionAlert } from '../stores/needsAttention';

/** A fix this close to the time they asked counts as taken then. */
export const SAME_TIME_MS = 60_000;
/** A fix less sure than this, in metres, is an area, never a pin, and says how sure it is. */
export const AREA_OVER_M = 100;

const FEET_PER_METER = 3.28084;
const METERS_PER_MILE = 1609.344;

/** "5:03 PM" today, else the short date and time, in the viewer's locale. */
export function askedAtLabel(at: number, now: Date = new Date()): string {
  const when = new Date(at);
  const today = when.toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(undefined, today
    ? { hour: 'numeric', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(when);
}

export type AttentionWhen = 'lastKnown' | 'whenAsked' | 'updated';

/** When the fix was taken, against when they asked. No fix time: when they asked. */
export function whenTaken(fixAt: number | null, askedAt: number | null): AttentionWhen {
  if (fixAt === null || askedAt === null) return 'whenAsked';
  if (fixAt < askedAt - SAME_TIME_MS) return 'lastKnown';
  if (fixAt > askedAt + SAME_TIME_MS) return 'updated';
  return 'whenAsked';
}

/** Miles where the viewer's locale measures in them (the US, Liberia, Myanmar); metres elsewhere. */
function measuresInMiles(locale?: string): boolean {
  try {
    const tag = locale ?? new Intl.NumberFormat().resolvedOptions().locale;
    const region = new Intl.Locale(tag).maximize().region;
    return region === 'US' || region === 'LR' || region === 'MM';
  } catch {
    return false;
  }
}

function inUnit(locale: string | undefined, unit: string, value: number, digits: number): string {
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: digits }).format(value);
}

/** A fix's accuracy as a rough distance: "350 m", "1.2 km", "800 ft", "0.3 mi", in the viewer's locale. */
export function aboutDistance(meters: number, locale?: string): string {
  if (measuresInMiles(locale)) {
    const miles = meters / METERS_PER_MILE;
    if (miles < 0.1) return inUnit(locale, 'foot', Math.round((meters * FEET_PER_METER) / 10) * 10, 0);
    return inUnit(locale, 'mile', miles < 10 ? Math.round(miles * 10) / 10 : Math.round(miles), 1);
  }
  const rounded = Math.round(meters / 10) * 10;
  if (rounded < 1000) return inUnit(locale, 'meter', rounded, 0);
  const km = meters / 1000;
  return inUnit(locale, 'kilometer', km < 10 ? Math.round(km * 10) / 10 : Math.round(km), 1);
}

type Where = Pick<AttentionAlert, 'point' | 'marker' | 'askedAt'>;

export interface AttentionArea {
  lng: number;
  lat: number;
  radiusMeters: number;
}

/**
 * The area the map draws instead of a pin, for a fix less sure than 100 m:
 * the fix's accuracy is its radius. A last known fix the raiser's phone
 * coarsened (a bubble) is never drawn as a pin. Null for a fix sure to 100 m,
 * or no fix.
 */
export function attentionArea(alert: Pick<AttentionAlert, 'point'>): AttentionArea | null {
  const p = alert.point;
  return p && p.accuracy !== null && p.accuracy > AREA_OVER_M ? { lng: p.lng, lat: p.lat, radiusMeters: p.accuracy } : null;
}

/** "Within about 350 m" for a fix drawn as an area; null otherwise. */
function withinLine(t: Translate, alert: Pick<AttentionAlert, 'point'>, locale?: string): string | null {
  const area = attentionArea(alert);
  return area ? t('needsAttention.withinAbout', { distance: aboutDistance(area.radiusMeters, locale) }) : null;
}

/** "Last known location · 4:50 PM" or "Location updated · 5:07 PM"; null for a fix taken when they asked. */
function takenLine(t: Translate, alert: Where, now: Date): string | null {
  const p = alert.point;
  if (!p || p.fixAt === null) return null;
  switch (whenTaken(p.fixAt, alert.askedAt)) {
    case 'lastKnown':
      return t('needsAttention.lastKnownAt', { time: askedAtLabel(p.fixAt, now) });
    case 'updated':
      return t('needsAttention.updatedAt', { time: askedAtLabel(p.fixAt, now) });
    default:
      return null;
  }
}

/**
 * The banner's line under "asked {time}": what the position is, or why there is
 * none. Null when there is nothing to add: a fix taken when they asked, and
 * sure to 100 m.
 */
export function attentionWhereLine(t: Translate, alert: Where, now: Date = new Date(), locale?: string): string | null {
  if (alert.marker === 'pending') return t('needsAttention.sendingLocation');
  if (alert.marker === 'unavail') return t('needsAttention.locationUnavailable');
  if (!alert.point) return null;
  const parts = [takenLine(t, alert, now), withinLine(t, alert, locale)].filter((s): s is string => !!s);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * The map's label for a point (on its pin, or in its area): who and why, when
 * the fix was taken (or when they asked, for one taken then), and how sure it
 * is when it is an area. Empty without a point.
 */
export function attentionPinLines(t: Translate, alert: Where, person: string, now: Date = new Date(), locale?: string): string[] {
  const p = alert.point;
  if (!p) return [];
  const taken = takenLine(t, alert, now)
    ?? (alert.askedAt !== null ? t('needsAttention.askedAt', { time: askedAtLabel(alert.askedAt, now) }) : null);
  return [t('namedNotifications.needsAttention', { person }), taken, withinLine(t, alert, locale)]
    .filter((s): s is string => !!s);
}
