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
 * The words a waiting change shows, as i18n keys under `pending.`. The
 * phones' lines name the device; on the web that is always "browser", so it
 * is written into each line.
 *
 * {what} is the line's own subject ("{email}'s invitation", "This alert", …),
 * one per kind, translated first and then put into the line.
 */

import type { QuotaError } from '../apiClient';
import { mayHaveGoneOut, type LineRef, type PendingChange, type PendingKind } from './model';

/** What a line about a change reads: always its kind and inputs, and its marks and age limit when it has them. */
type Lined = Pick<PendingChange, 'kind' | 'inputs'> & Partial<Pick<PendingChange, 'signed' | 'marks' | 'expiresAt'>>;

/** What a change's inputs carry for its lines: names as they were when it was queued. */
export interface Labels {
  circle?: string;
  email?: string;
  name?: string;
  place?: string;
}

type Ref = { key: string; params?: Record<string, string | number> };

export function labelsOf(c: Pick<PendingChange, 'inputs'>): Labels {
  const l = (c.inputs as { labels?: unknown }).labels;
  if (!l || typeof l !== 'object') return {};
  const s = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const r = l as Record<string, unknown>;
  return { circle: s(r.circle), email: s(r.email), name: s(r.name), place: s(r.place) };
}

const WHAT: Record<PendingKind, string> = {
  invite: 'invite',
  promote: 'promote',
  letIn: 'letIn',
  renew: 'renew',
  destination: 'destination',
  arrived: 'arrived',
  sharePlace: 'sharePlace',
  editPlace: 'editPlace',
  placeAlert: 'alert',
  circlePlaceAlert: 'alert',
  batteryAlert: 'alert',
  inactivityAlert: 'alert',
  alertChange: 'alertChange',
};

function names(c: Pick<PendingChange, 'inputs'>): Record<string, string> {
  const l = labelsOf(c);
  return { email: l.email ?? '', name: l.name ?? '', place: l.place ?? '', circle: l.circle ?? '' };
}

/** {what}, as a sentence starts; `lower` for the middle of one. */
export function what(c: Pick<PendingChange, 'kind' | 'inputs'>, lower = false): Ref {
  return { key: `pending.${lower ? 'whatLower' : 'what'}.${WHAT[c.kind]}`, params: names(c) };
}

/**
 * A place share that may already have gone out is never sent again: it is
 * only found shared, or dropped with its line. Its card says that, and not
 * "will be shared".
 */
function maybeSentShare(c: Omit<Lined, 'inputs'>): boolean {
  return c.kind === 'sharePlace' && mayHaveGoneOut({ signed: c.signed ?? [], marks: c.marks ?? {} });
}

/**
 * The kinds whose change, past its age limit and maybe sent, is kept for a
 * look (`seesOwnLanding`), but the place share, whose card says it already
 * (above): what the translations of their line were made for.
 */
const KEPT_FOR_A_LOOK: ReadonlySet<PendingKind> = new Set([
  'arrived', 'editPlace', 'placeAlert', 'circlePlaceAlert', 'batteryAlert', 'inactivityAlert', 'alertChange',
]);

/**
 * Past its limit such a change is never sent again, only looked at, so its
 * card doesn't say "will be … as soon as this browser catches up" or "It goes
 * out…": the browser doesn't know yet, and finds out.
 */
function keptForALook(c: Omit<Lined, 'inputs'>, now: number): boolean {
  return KEPT_FOR_A_LOOK.has(c.kind) && c.expiresAt !== undefined && now >= c.expiresAt
    && mayHaveGoneOut({ signed: c.signed ?? [], marks: c.marks ?? {} });
}

/** The line in place, with "Waiting to sync". The web adds the open-tab line after it (`waitingSaysTabOpen`). */
export function waitingLine(c: Lined, now: number = Date.now()): LineRef {
  const params = names(c);
  if (maybeSentShare(c)) return { key: 'pending.waiting.sharePlaceMaybeSent', params };
  if (keptForALook(c, now)) return { key: 'pending.waiting.maybeSent', params, refs: { whatLower: what(c, true) } };
  switch (c.kind) {
    case 'destination':
      return { key: params.name ? 'pending.waiting.destinationNamed' : 'pending.waiting.destination', params };
    case 'placeAlert':
    case 'circlePlaceAlert':
    case 'batteryAlert':
    case 'inactivityAlert':
      return { key: 'pending.waiting.newAlert', params };
    case 'invite':
    case 'renew':
      // Kept because the address couldn't be checked.
      return { key: `pending.waiting.${c.kind}${c.inputs.waitsFor === 'check' ? 'Check' : ''}`, params };
    default:
      return { key: `pending.waiting.${c.kind}`, params };
  }
}

/**
 * Whether "It goes out while Track is open in this browser." follows the
 * waiting line: not for a maybe-sent place share, nor a change kept past its
 * limit for a look, whose lines already say what happens while Track is open,
 * and for which "it goes out" isn't true.
 */
export function waitingSaysTabOpen(c: Omit<Lined, 'inputs'>, now: number = Date.now()): boolean {
  return !maybeSentShare(c) && !keptForALook(c, now);
}

type C = Pick<PendingChange, 'kind' | 'inputs'>;
const withWhat = (key: string, c: C, params: Record<string, string | number> = {}): LineRef => ({
  key,
  params: { ...names(c), ...params },
  refs: { what: what(c) },
});

export const lines = {
  /** Past its age limit. */
  tooOld: (c: C) => withWhat('pending.tooOld', c),
  /**
   * Past its age limit, for one that may have gone out and was never found
   * out: at its limit, of a kind that can't look (`renew`, `destination`); or
   * kept for a look past its limit and still unanswered at `lookedForUntil`.
   */
  tooOldMayHaveGone: (c: C) => withWhat('pending.tooOldMayHaveGone', c),
  /** Somebody else already did it. */
  alreadyMember: (c: C) => ({ key: 'pending.alreadyMember', params: names(c) }),
  alreadyInvited: (c: C) => ({ key: 'pending.alreadyInvited', params: names(c) }),
  alreadyLetIn: (c: C) => ({ key: 'pending.alreadyLetIn', params: names(c) }),
  alreadyShared: (c: C) => ({ key: 'pending.alreadyShared', params: names(c) }),
  /** The member left. An invitation keeps no name: its {name} is the address. */
  memberLeft: (c: C) => withWhat('pending.memberLeft', c, { name: names(c).name || names(c).email }),
  /** The invitation it was about has ended. */
  invitationEnded: (c: C) => ({ key: 'pending.invitationEnded', params: names(c) }),
  /** What it was about was deleted. */
  placeDeleted: (c: C) => withWhat('pending.deletedPlace', c),
  destinationDeleted: (c: C) => withWhat('pending.deletedDestination', c),
  alertDeleted: (c: C) => withWhat('pending.deletedAlert', c),
  /** The place was changed meanwhile. */
  placeChangedMeanwhile: (c: C) => ({ key: 'pending.placeChangedMeanwhile', params: names(c) }),
  /** The same for an alert. */
  alertChangedMeanwhile: (c: C) => ({ key: 'pending.alertChangedMeanwhile', params: names(c) }),
  /** This account may no longer do it. */
  notOwnerOrAdmin: (c: C) => withWhat('pending.notOwnerOrAdmin', c),
  /** A limit, when the refusal says which one; otherwise `notDone`. */
  limitReached: (c: C, quota?: QuotaError): LineRef => {
    const things = quota ? LIMIT_THINGS[quota.resource] : undefined;
    if (!quota || !quota.is_count_limit || !things || !Number.isFinite(quota.limit)) return lines.notDone(c);
    return { ...withWhat('pending.limitReached', c, { n: quota.limit }), refs: { what: what(c), things: { key: things } } };
  },
  /** An invitation past the inviter's allowance of invitation e-mails; no day is named, the windows slide. */
  inviteLimitReached: (c: C) => withWhat('pending.inviteLimitReached', c),
  /** The circle is gone, or this account left it. */
  circleGone: (c: C) => withWhat('pending.circleGone', c),
  /** The person's keys keep changing. */
  keepsChanging: (c: C): LineRef => ({ key: `pending.keepsChanging.${c.kind}`, params: names(c) }),
  /** A stored change that doesn't open. */
  unreadable: (): LineRef => ({ key: 'pending.unreadable' }),
  /** It wasn't done, with no reason to give. */
  notDone: (c: C) => withWhat('pending.notDone', c),
  /** Cancelled too late: it had gone out. */
  alreadyWentOut: (c: C) => withWhat('pending.alreadyWentOut', c),
  /** Cancelled, but it may have gone out. */
  cancelledMayHaveGone: (c: C): LineRef => ({ key: 'pending.cancelledMayHaveGone', params: names(c), refs: { what: what(c, true) } }),
};

/**
 * {things} in `limitReached`, by the server's resource name. Literal
 * keys, as `lib/limits.ts` keeps them, so the key test sees every one.
 */
const LIMIT_THINGS: Record<string, string> = {
  places: 'limits.resource_places',
  members: 'limits.resource_members',
  place_alerts: 'limits.resource_place_alerts',
  destinations: 'limits.resource_destinations',
};

/** Every key this file can produce, for the locale test. */
export const PENDING_LINE_KEYS: readonly string[] = [
  ...['invite', 'inviteCheck', 'promote', 'letIn', 'renew', 'renewCheck', 'destination', 'destinationNamed', 'arrived', 'sharePlace', 'sharePlaceMaybeSent', 'editPlace', 'newAlert', 'alertChange', 'maybeSent']
    .map((k) => `pending.waiting.${k}`),
  ...Array.from(new Set(Object.values(WHAT))).flatMap((k) => [`pending.what.${k}`, `pending.whatLower.${k}`]),
  ...['invite', 'promote', 'letIn', 'renew'].map((k) => `pending.keepsChanging.${k}`),
  'pending.tooOld', 'pending.tooOldMayHaveGone', 'pending.alreadyMember', 'pending.alreadyInvited', 'pending.alreadyLetIn', 'pending.alreadyShared',
  'pending.memberLeft', 'pending.invitationEnded', 'pending.deletedPlace', 'pending.deletedDestination',
  'pending.deletedAlert', 'pending.placeChangedMeanwhile', 'pending.alertChangedMeanwhile', 'pending.notOwnerOrAdmin', 'pending.limitReached',
  'pending.inviteLimitReached', 'pending.circleGone', 'pending.unreadable', 'pending.notDone', 'pending.alreadyWentOut',
  'pending.cancelledMayHaveGone', 'pending.tabOpen', 'pending.sending', 'pending.cancelling',
  'pending.waitingForPassword', 'pending.count', 'pending.tooMany', 'pending.signOut', 'pending.removed',
  'pending.removedUnnamed',
];

/** Translate a line, its {what} and {things} first. */
export function renderLine(
  t: (key: string, params?: Record<string, string | number>) => string,
  line: LineRef,
  override: Record<string, string | number> = {},
): string {
  // A circle the page can't name is "this circle", as the phones say it, never
  // an empty slot (a change's label is '' once no placeholder is kept as a name).
  const named = (params: Record<string, string | number>) =>
    params.circle === '' ? { ...params, circle: t('circles.thisCircle') } : params;
  const refs: Record<string, string> = {};
  for (const [name, ref] of Object.entries(line.refs ?? {})) {
    refs[name] = t(ref.key, named({ ...ref.params, ...override }));
  }
  return t(line.key, named({ ...line.params, ...override, ...refs }));
}
