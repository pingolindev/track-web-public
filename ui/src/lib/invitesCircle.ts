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
 * Which circle "Manage Invites" shows when it opens: the one it was opened from
 * when that is one of yours, else your first. '' when you own none. Never the
 * one it showed last: that circle may be gone, and another circle's invitations
 * (or none) would show under the circle the person has open.
 */
export function pickInvitesCircle(from: string | null | undefined, owned: ReadonlyArray<{ id: string }>): string {
  if (from && owned.some((c) => c.id === from)) return from;
  return owned[0]?.id ?? '';
}
