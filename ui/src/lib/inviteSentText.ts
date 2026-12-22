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
 * What the invite dialog says once an invitation is made, by the server's
 * `delivery`. An invitee who has an account is pushed and listed, and e-mailed
 * only if they asked for invitation e-mails, which is off unless they turned
 * it on: "Invite sent to <address>" would send them to an empty mailbox.
 * Unknown or absent (an older server): that line.
 *
 * An account's line says the invitation went to their Track account, not that
 * they will see it: an invitee who blocked the inviter is told nothing, and the
 * server answers "notified" all the same, to keep the block private
 * (routes/circles.rs invitee_may_be_told).
 */
import type { Translate } from './i18n/translate';

export function inviteSentText(t: Translate, delivery: string | undefined, email: string): string {
  switch (delivery) {
    case 'notified':
      return t('circles.inviteSentInApp', { email });
    case 'emailed_no_account':
      return t('circles.inviteEmailedTo', { email });
    default:
      return t('circles.inviteSentTo', { email });
  }
}
