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

import { canonicalIdOrNull } from './canonicalId';

/**
 * Whether the place dialog's "Alert circle" moves a place's alerts.
 *
 * The enter/leave choices and the members alone don't tell: choosing another
 * circle and nothing else has to move the alerts too, or the dialog closes as
 * saved while they keep going to the old circle. `was` is the one circle the
 * place's alerts are for (null when there are none, or they span several: the
 * one dropdown can't say which, so a choice there moves nothing by itself);
 * `chosen` is the circle the dialog would make them for. Compared as
 * canonical ids, so a spelling of the same circle (case, form) is no move.
 */
export function alertsCircleMoved(was: string | null | undefined, chosen: string | null | undefined): boolean {
  const from = canonicalIdOrNull(was);
  const to = canonicalIdOrNull(chosen);
  return from !== null && to !== null && from !== to;
}

/**
 * The ticked people the Alert circle's list doesn't show, compared as
 * canonical ids: all of them while that list isn't known (`null`). The dialog
 * shows each as a checked row, "Not in {circle}", that the person can untick:
 * never hidden (a hidden tick would be sent again on every save and couldn't
 * be unticked) and never dropped by the page (the dialog reads no ticks as
 * "everyone", so a selection emptied for the person would widen per-member
 * alerts to the whole circle). One still checked at save is sent, and the
 * server's refusal names them.
 */
export function ticksNotListed(selected: ReadonlySet<string>, members: readonly { id: string }[] | null): string[] {
  const listed = new Set((members ?? []).map((m) => canonicalIdOrNull(m.id)).filter((id): id is string => id !== null));
  return [...selected].filter((id) => {
    const c = canonicalIdOrNull(id);
    return c === null || !listed.has(c);
  });
}
