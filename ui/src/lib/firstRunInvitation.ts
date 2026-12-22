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
 * What the Circles panel says to someone with no circle yet.
 *
 * An empty list alone doesn't mean "Get started: Create a circle for your
 * group". The list may still be loading, which takes many seconds on a slow
 * connection, and a newcomer who signed up because they were invited would
 * make a circle of their own and leave the invitation to expire.
 *
 * In order: while the first list read is under way, "Loading your circles…";
 * with invitations waiting, the invitation itself and a button that opens it;
 * otherwise the guide, translated.
 */
import type { Translate } from './i18n/translate';

export type EmptyCirclesView =
  | { kind: 'loading'; line: string }
  | { kind: 'invited'; line: string; button: string }
  | { kind: 'guide'; title: string; steps: string[] };

/** The fields of a received invitation this needs; names only as this browser can read them. */
export interface WaitingInvitation {
  inviterDisplayName?: string;
  circleName?: string;
}

export function emptyCirclesView(t: Translate, listKnown: boolean, invites: readonly WaitingInvitation[]): EmptyCirclesView {
  if (!listKnown) return { kind: 'loading', line: t('circles.loadingCircles') };
  if (invites.length > 1) {
    return { kind: 'invited', line: t('circles.invitationsWaiting', { n: invites.length }), button: t('circles.seeInvitations') };
  }
  if (invites.length === 1) {
    const name = invites[0].inviterDisplayName?.trim() || '';
    const circle = invites[0].circleName?.trim() || '';
    const line = name && circle
      ? t('circles.invitedYouToCircle', { name, circle })
      : circle
        ? t('circles.invitedYouToNamedCircle', { circle })
        : name
          ? t('circles.invitedYouToACircle', { name })
          : t('circles.invitedYou');
    return { kind: 'invited', line, button: t('circles.seeInvitation') };
  }
  return {
    kind: 'guide',
    title: t('circles.getStarted'),
    steps: [t('circles.getStartedCreate'), t('circles.getStartedInvite'), t('circles.getStartedShare')],
  };
}
