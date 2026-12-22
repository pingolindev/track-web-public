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
 * How a low-battery or inactivity rule reaches anyone: push, and nothing
 * else.
 *
 * The server holds each rule, with who set it and whom it is about; the
 * subscriber's own phone judges it. An e-mail would tell the server each time
 * a rule fired, so none is sent, and the rule editor has no Email box.
 *
 * An older rule saved with e-mail only still notifies: the watched phone wakes
 * its watchers for push or e-mail, and theirs posts the alert. A server
 * migration turns such a rule into a push rule. Read the same way here: it
 * notifies, by push, and an editor opens it with Push on, so saving it (which
 * sends no e-mail choice) keeps it notifying even where the migration hasn't
 * run.
 */
export function rulePushes(rule: { notifyPush: boolean; notifyEmail: boolean }): boolean {
  return rule.notifyPush || rule.notifyEmail;
}
