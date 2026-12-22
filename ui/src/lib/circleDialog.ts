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

import { sameId } from './canonicalId';

/**
 * What becomes of an open circle dialog (Invite, Privacy, Transfer) when the
 * page changes under it. A dialog acts on the circle it was opened for. Keyed
 * on the selected circle, it would re-mount for another one when its circle
 * leaves the list or a notification, bell row or `?sos=` link selects
 * another, under a title that names none, and an invitation, which grants the
 * circle's history on accept, could go to a circle the person didn't choose.
 *
 * - `stay`: that circle is still listed and still selected;
 * - `gone`: it left the list (deleted, or this person removed): close, and
 *   say "This circle isn't on this device any more." Judged only by the
 *   whole list from the newest read (`complete`); a partial
 *   or stale one judges nothing gone;
 * - `moved`: another circle was selected: close. Never re-targeted.
 */
export type CircleDialogFate = 'stay' | 'gone' | 'moved';

export function circleDialogFate(
  openedFor: string,
  selected: string | null | undefined,
  listed: readonly { id: string }[],
  complete: boolean,
): CircleDialogFate {
  if (complete && !listed.some((c) => sameId(c.id, openedFor))) return 'gone';
  return sameId(selected, openedFor) ? 'stay' : 'moved';
}
