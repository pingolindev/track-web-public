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
 * Reading an ownership claim, and saying what it means to whoever is looking.
 *
 * A circle has one owner and no way to add a second. Only that person can delete
 * it, hand it on, or change roles, and our support has no tool for any of it
 * either, so an owner who dies, is suspended, or loses the mailbox behind their
 * account would freeze all three forever. An active admin can open a claim; the
 * owner is told at once and can refuse with one action; only silence for
 * fourteen days completes it.
 *
 * Wire facts:
 *   - `OwnershipClaimResponse` has no `rename_all`. The wire is snake_case:
 *     `claim_id`, `circle_id`, `claimant_user_id`, `status`, `requested_at`,
 *     `resolves_at`.
 *   - The GET returns `Option<..>` inside the envelope. "No live claim" is
 *     `"data": null`, not an absent key, and not `{}`.
 *   - The GET only ever returns `status == "pending"`. A refused claim vanishes,
 *     so "there is no claim now" must be rendered from your own action's
 *     success, never inferred from a poll that could equally be a failed fetch.
 *   - The notification carries `{claim_id, resolves_at}` and no claimant or
 *     circle name, so copy driven by it cannot say who is claiming.
 *
 * Pure and parameterised on `now`, locale and timezone, exactly like
 * track-android's `OwnershipClaimFormat` and track-ios's
 * `OwnershipClaimPresentation`, so the wording that matters is assertable.
 * The words come from the locale files (ownershipClaim.*) through `t`, which
 * defaults to English, the phones' copy: each paragraph is one whole sentence
 * per case, never glued from pieces, so every language can order it its own way.
 */

import { translate, type Translate } from './i18n/translate';

const english: Translate = (key, params) => translate('en', key, params);

/** The claim exactly as the server sends it, in snake_case (see above). */
export interface OwnershipClaim {
  claim_id?: string;
  circle_id?: string;
  claimant_user_id?: string;
  status?: string;
  requested_at?: string;
  resolves_at?: string;
}

/**
 * Who is reading. The owner is the only one who can refuse; the claimant is the
 * only one who can withdraw; every other member sees it and can do neither. The
 * GET is readable by any active member because a circle changing hands concerns
 * all of them.
 */
export type ClaimViewer = 'owner' | 'claimant' | 'member';

export interface ClaimPresentation {
  viewer: ClaimViewer;
  title: string;
  message: string;
  /** The deadline as a Date, or null when the server sent nothing usable. */
  deadline: Date | null;
  /** The deadline in the reader's own locale and timezone, or null. */
  deadlineText: string | null;
  /** Whole days left, floored at zero. Null when there is no deadline. */
  daysRemaining: number | null;
  showRefuse: boolean;
  showWithdraw: boolean;
}

/**
 * Parse an RFC3339 timestamp from the claim routes.
 *
 * Two spellings arrive from the same server. `resolves_at` is a chrono
 * `DateTime<Utc>`, whose serde impl uses `SecondsFormat::AutoSi`, which writes
 * no decimal point at all when the nanosecond part is zero. So `...:56Z` and
 * `...:56.123456Z` are both ordinary answers. Postgres stores microseconds,
 * which makes the whole-second case rare rather than impossible, and a failure
 * here would hide a deadline.
 *
 * Returns null rather than throwing. A claim whose deadline cannot be read must
 * still reach the owner with its refuse control, just without a date.
 */
export function parseClaimTimestamp(raw: unknown): Date | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Whole days from `now` to `deadline`, counted in local calendar days and
 * floored at zero.
 *
 * Calendar days, not hours: an hours-based count reads "0 days" for most of the
 * final day. Floored so the number never overstates the time left: with thirty
 * hours to go this says "1 day". Already past its deadline reports 0: the worker
 * settles on its own schedule, so "due now" is right and a negative count is
 * not.
 */
export function claimDaysRemaining(deadline: Date, now: Date): number {
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(deadline) - startOfDay(now)) / 86_400_000);
  return Math.max(0, days);
}

/**
 * The deadline written out for a human.
 *
 * In the reader's own timezone. The server's push renders this same instant
 * with `%-d %B %Y` in UTC and says so; an owner far enough east or west would
 * read a date a whole calendar day from when their circle actually changes
 * hands.
 */
export function formatClaimDeadline(deadline: Date, locale?: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(deadline);
  } catch {
    return deadline.toISOString();
  }
}

/** How soon: "14 days left" / "1 day left" / "Due today". */
export function claimUrgencyText(days: number, t: Translate = english): string {
  if (days <= 0) return t('ownershipClaim.dueToday');
  if (days === 1) return t('ownershipClaim.oneDayLeft');
  return t('ownershipClaim.daysLeft', { days });
}

/** The claimant's name to show, or '' for the sentences that name nobody. */
function askingName(claimantName: string | null | undefined): string {
  // An empty display name is what an unresolved roster entry looks like, and ""
  // reads as a missing word mid-sentence rather than as a name. Display names
  // come from the auth service, which answers a failure with an empty user list,
  // so a missing name is an ordinary case.
  return (claimantName ?? '').trim();
}

/**
 * What the owner reads. It has to say four things: what is being taken, by
 * whom, when, and what refusing does. It also says what ownership is, because
 * most owners have never had to think about it and could not otherwise judge
 * whether losing it matters.
 */
function ownerMessage(
  claimantName: string | null | undefined,
  deadlineText: string | null,
  daysRemaining: number | null,
  t: Translate,
): string {
  const name = askingName(claimantName);
  // Who asks, and what ownership is.
  const asked = name ? t('ownershipClaim.ownerAskedNamed', { name }) : t('ownershipClaim.ownerAskedUnnamed');
  // When it passes, and what survives the transfer. "You would become an
  // ordinary member" would be false: the settle worker moves the outgoing owner
  // to admin with can_rotate_keys (they are unreachable, not untrusted), and
  // overstating the loss would mislead somebody with a fourteen-day deadline.
  let passes: string;
  if (deadlineText && daysRemaining !== null) {
    const deadline = deadlineText;
    passes = daysRemaining === 0
      ? t('ownershipClaim.ownerPassesToday', { deadline })
      : daysRemaining === 1
        ? t('ownershipClaim.ownerPassesTomorrow', { deadline })
        : t('ownershipClaim.ownerPassesInDays', { deadline, days: daysRemaining });
  } else {
    passes = t('ownershipClaim.ownerPassesUndated');
  }
  // What refusing does.
  return [asked, passes, t('ownershipClaim.ownerRefusing')].join('\n\n');
}

function claimantMessage(deadlineText: string | null, t: Translate): string {
  return deadlineText
    ? t('ownershipClaim.claimantDated', { deadline: deadlineText })
    : t('ownershipClaim.claimantUndated');
}

function memberMessage(claimantName: string | null | undefined, deadlineText: string | null, t: Translate): string {
  const name = askingName(claimantName);
  if (name) {
    return deadlineText
      ? t('ownershipClaim.memberNamedDated', { name, deadline: deadlineText })
      : t('ownershipClaim.memberNamedUndated', { name });
  }
  return deadlineText
    ? t('ownershipClaim.memberUnnamedDated', { deadline: deadlineText })
    : t('ownershipClaim.memberUnnamedUndated');
}

/**
 * Build what to show, or null when there is nothing live.
 *
 * `viewerIsOwner` comes from the server's `is_owner` for this circle and is
 * checked first: the refuse control has to follow ownership, not a roster role
 * the client happens to have cached, which may be stale in a circle with an
 * absent owner.
 */
export function claimPresentation(opts: {
  claim: OwnershipClaim | null | undefined;
  viewerUserId?: string | null;
  viewerIsOwner: boolean;
  claimantName?: string | null;
  now?: Date;
  locale?: string;
  /** The words; English when omitted. */
  t?: Translate;
}): ClaimPresentation | null {
  const { claim, viewerUserId, viewerIsOwner, claimantName, locale } = opts;
  const t = opts.t ?? english;
  // Only `pending` is live. The GET never returns anything else, but a
  // notification-driven refetch races the settle worker, and a completed claim
  // must not render as one somebody can still refuse.
  if (!claim || claim.status !== 'pending') return null;

  const now = opts.now ?? new Date();
  const deadline = parseClaimTimestamp(claim.resolves_at);
  const deadlineText = deadline ? formatClaimDeadline(deadline, locale) : null;
  const daysRemaining = deadline ? claimDaysRemaining(deadline, now) : null;

  let viewer: ClaimViewer;
  if (viewerIsOwner) viewer = 'owner';
  else if (viewerUserId && claim.claimant_user_id && viewerUserId === claim.claimant_user_id) viewer = 'claimant';
  else viewer = 'member';

  const title =
    viewer === 'owner'
      ? t('ownershipClaim.titleOwner')
      : viewer === 'claimant'
        ? t('ownershipClaim.titleClaimant')
        : t('ownershipClaim.titleMember');

  const message =
    viewer === 'owner'
      ? ownerMessage(claimantName, deadlineText, daysRemaining, t)
      : viewer === 'claimant'
        ? claimantMessage(deadlineText, t)
        : memberMessage(claimantName, deadlineText, t);

  return {
    viewer,
    title,
    message,
    deadline,
    deadlineText,
    daysRemaining,
    showRefuse: viewer === 'owner',
    showWithdraw: viewer === 'claimant',
  };
}

/**
 * What went wrong, in words the reader can act on.
 *
 * In two cases nothing went wrong: the claim is already gone, or somebody
 * else got there first. Both read as failures to a caller.
 */
export function claimErrorMessage(
  status: number,
  errorCode?: string | null,
  fallback?: string | null,
  t: Translate = english,
): string {
  if (errorCode === 'circle_ownership_claim_exists' || status === 409) {
    return t('ownershipClaim.errorExists');
  }
  if (status === 403) {
    return t('ownershipClaim.errorNotAdmin');
  }
  if (status === 404) {
    return t('ownershipClaim.errorGone');
  }
  return fallback || t('ownershipClaim.errorGeneric');
}
