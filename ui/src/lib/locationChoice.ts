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
 * Who the sheet after a minor's own join asks about (components/LocationChoiceSheet): the members
 * the minor hasn't shared their location with (`yourLocationHidden`, from the roster's
 * `your_location_hidden`), minus those answered in this sheet already.
 */

import type { SharingStatus } from './memberSharing';

export function peopleToAsk<P extends { id: string; sharing: SharingStatus }>(
  people: readonly P[],
  answered: ReadonlySet<string>,
): P[] {
  return people.filter((p) => p.sharing.yourLocationHidden === true && !answered.has(p.id));
}
