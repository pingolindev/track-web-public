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
 * Whether an in-app notification is an SOS, for its styling.
 *
 * The server writes the row as `sos_alert` (track-backend routes/sos.rs); `sos`
 * is the push's alert type and what the bell's local entries used. Compared
 * against `sos` alone, no SOS row would be styled as one. The follow-ups
 * (`sos_acknowledged`, `sos_resolved`) report rather than alarm, and keep the
 * ordinary style.
 */
export function isSosNotificationType(type: string): boolean {
  return type === 'sos' || type === 'sos_alert';
}
