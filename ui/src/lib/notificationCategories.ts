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
 * The rows of the notification-preferences modal, and which of them are actually
 * preferences.
 *
 * The emergency row is not a switch. The emergency family is `Undeniable` in the
 * server's preference gate
 * (`crates/track-backend/src/services/notification_prefs.rs`). It bypasses the
 * global switch, quiet hours and every per-category opt-out, and it is checked
 * before the preferences are loaded, so it cannot even be silenced by a failed
 * query. `sos_resolved` is undeniable for the same reason: an alarm nobody can
 * silence, paired with an all-clear they can, would leave a permanent "someone
 * needs attention" marker with nothing able to clear it.
 *
 * So `sos_push` and `sos_email` govern nothing, and a row bound to them would be
 * a switch a worried user could turn off, believing they had, while the alerts
 * kept arriving. That is worse than no switch: it teaches someone that the
 * emergency channel is theirs to configure.
 *
 * The row is kept and locked rather than deleted. Someone who goes looking for
 * that switch should learn why it is not there instead of finding a silent gap,
 * and a gap invites a later change that "restores" it by making emergencies
 * deniable.
 *
 * A locked category is modelled as one with no server keys at all, so there is
 * nothing for the modal to write. That is also how `buildPreferencesUpdate` knows
 * what to leave out of the PUT: recording a belief the server ignores is worse
 * than showing no switch.
 *
 * A module rather than JSX in the modal, so that it can be tested, and in the
 * same shape as track-android's `NotificationCategories.kt` so the two can be
 * read against each other.
 *
 * This family is "Circle notifications", and the product says "notify my
 * circle", never "SOS". The server column keeps its old `sos_` name; that is a
 * wire detail and stays out of the UI.
 */

import { translate, type Translate } from './i18n/translate';
import type { SoundKind } from './notificationSounds';

/** The words of the rows; English unless the caller passes its own `t`. */
const english: Translate = (key, params) => translate('en', key, params);

export interface NotificationCategory {
  /** The row's name on its own, in English: what code and tests know the row by. */
  label: string;
  /** The row's name as shown, without any lock wording (notificationPrefs.category_*). */
  labelKey: string;
  /** What the e-mail column says on a row that has no e-mail (notificationPrefs.noEmail_*). */
  noEmailKey?: string;
  /** Server column for the push opt-out. `null` means there is nothing to opt out of. */
  pushKey: string | null;
  /** Server column for the email opt-out. `null` means the category has no email channel. */
  emailKey: string | null;
  /** The kind whose sound this row turns on or off in this browser (notificationSounds.ts); "sos" always sounds. */
  soundKind: SoundKind;
}

/**
 * Shown above the category grid, so the reason is on screen before the user goes
 * hunting for the missing switch rather than only after they fail to find it.
 * Same wording as track-android's `LOCKED_NOTE`: a promise about delivery, not
 * about rescue, and never "emergency" (notificationPrefs.lockedNote).
 */
export function lockedNote(t: Translate = english): string {
  return t('notificationPrefs.lockedNote');
}

/**
 * The e-mail column's lock says something else: when someone asks for
 * attention, the server e-mails every member with an address and reads no
 * preference to do it (track-backend routes/sos.rs, `SELECT user_id, email
 * FROM user_profiles WHERE user_id = ANY($1) AND email IS NOT NULL`). Same
 * wording as track-android's `EMAIL_LOCKED_NOTE` (notificationPrefs.emailLockedNote).
 */
export function emailLockedNote(t: Translate = english): string {
  return t('notificationPrefs.emailLockedNote');
}

/**
 * Every row, in display order.
 *
 * "Destinations" covers both `destination_shared` and `destination_arrival`,
 * which share one server-side opt-out, and has no email column. "Check-ins" is
 * push-only too: nothing sends a check-in by email, so there is no
 * `check_in_email` column to offer.
 *
 * "Alert rules" (low battery, inactivity) is push-only too: the server holds
 * each rule, but the subscriber's own phone judges it, and an e-mail would tell
 * the server each time one fired, so none is sent. Its `safety_alert_email`
 * column is not offered or written (the server sets it false itself).
 */
export const NOTIFICATION_CATEGORIES: NotificationCategory[] = [
  { label: 'Circle invites', labelKey: 'notificationPrefs.category_circleInvites', pushKey: 'circle_invite_push', emailKey: 'circle_invite_email', soundKind: 'circle_invite' },
  { label: 'Member joined', labelKey: 'notificationPrefs.category_memberJoined', pushKey: 'member_joined_push', emailKey: 'member_joined_email', soundKind: 'member_joined' },
  { label: 'Place alerts', labelKey: 'notificationPrefs.category_placeAlerts', pushKey: 'place_alert_push', emailKey: 'place_alert_email', soundKind: 'place_alert' },
  { label: 'Alert rules', labelKey: 'notificationPrefs.category_alertRules', noEmailKey: 'notificationPrefs.noEmail_alertRules', pushKey: 'safety_alert_push', emailKey: null, soundKind: 'safety_alert' },
  { label: 'Circle notifications', labelKey: 'notificationPrefs.category_circleNotifications', pushKey: null, emailKey: null, soundKind: 'sos' },
  { label: 'Destinations', labelKey: 'notificationPrefs.category_destinations', noEmailKey: 'notificationPrefs.noEmail_destinations', pushKey: 'destination_push', emailKey: null, soundKind: 'destination' },
  { label: 'Check-ins', labelKey: 'notificationPrefs.category_checkIns', noEmailKey: 'notificationPrefs.noEmail_checkIns', pushKey: 'check_in_push', emailKey: null, soundKind: 'check_in' },
];

/** A category with no push key is not a preference; it is a statement. */
export function isLocked(category: NotificationCategory): boolean {
  return category.pushKey === null;
}

/** The row's name, in the words of `t`. */
export function categoryLabel(category: NotificationCategory, t: Translate = english): string {
  return t(category.labelKey);
}

/** What the row shows. A locked row says so where the user is reading. */
export function pushRowLabel(category: NotificationCategory, t: Translate = english): string {
  const label = categoryLabel(category, t);
  return isLocked(category) ? t('notificationPrefs.alwaysOn', { label }) : label;
}

/**
 * The e-mail column's hint on a row that has no e-mail ("No email for check-ins").
 * One sentence per row rather than the label lowercased into a frame: a German
 * noun keeps its capital.
 */
export function noEmailTitle(category: NotificationCategory, t: Translate = english): string {
  return category.noEmailKey ? t(category.noEmailKey) : '';
}

/**
 * Every column the modal may write, derived from the table above rather than
 * listed again. The global switches are not categories and are always sent.
 */
export function writableKeys(): string[] {
  const keys = ['push_enabled', 'email_enabled'];
  for (const c of NOTIFICATION_CATEGORIES) {
    if (c.pushKey) keys.push(c.pushKey);
    if (c.emailKey) keys.push(c.emailKey);
  }
  return keys;
}

/**
 * The body of `PUT /api/v1/notifications/preferences`.
 *
 * A locked category's columns are omitted, not sent as `false` and not echoed
 * back: the server's update COALESCEs a missing field to the stored value, so
 * leaving them out is the one way to say "this is not mine to set". Writing
 * `sos_push: false` would record a belief the server ignores, and the user
 * would be told they had silenced an emergency channel that still delivers.
 */
export function buildPreferencesUpdate(prefs: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set(writableKeys());
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(prefs)) {
    if (allowed.has(key)) body[key] = value;
  }
  return body;
}
