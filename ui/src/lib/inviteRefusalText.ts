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
 * The invite dialog's words for the invite route's refusals that carry a code
 * of their own, in this browser's language: the server's message is English
 * ("This email already has a pending invite"). Null for any other refusal:
 * the dialog shows what it has.
 */

import type { Translate } from './i18n/translate';

export function inviteRefusalText(
  t: Translate,
  code: string | undefined,
  names: { email: string; circle: string },
): string | null {
  switch (code) {
    // Past the inviter's allowance of invitation e-mails: the windows slide, so no day is named.
    case 'invite_limit_reached':
      return t('circles.inviteLimitReached');
    case 'invite_already_exists':
      return t('pending.alreadyInvited', names);
    case 'circle_already_member':
      return t('pending.alreadyMember', names);
    // The server refused the signed invitation, in words with key talk in them
    // ("Invalid membership statement: at_version is not this circle's current
    // key version"). The phones say it in their own words too.
    case 'invite_invalid_statement':
    case 'invite_lookup_changed':
      return t('pending.notDone', { what: t('pending.what.invite', { email: names.email }) });
    default:
      return null;
  }
}
