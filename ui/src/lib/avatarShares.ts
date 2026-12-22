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
 * The share check's decision: for which circles the account's picture has to be
 * wrapped again, so the people there can still open it. Pure; stores/avatars
 * does the wrapping.
 *
 * A circle wants one when this browser holds the key the circle uses now and
 * the server holds no wrap of the picture's key for it, or one under an older
 * version. Never from a browser that is behind the circle: a wrap under an old
 * version is one that people who joined since may not open.
 */

/** A circle as the circle list shows it. */
export interface ShareCircle {
  id: string;
  /** The version of its key, as the server says. */
  keyVersion: number;
}

export interface ShareCheck {
  avatarId: string;
  circles: readonly ShareCircle[];
  /** The version this browser seals under in a circle, or null when it has none in use there. */
  versionInUse: (circleId: string) => number | null;
  /** The versions the server holds wraps of this picture's key under, by circle. */
  shared: ReadonlyMap<string, number>;
  /** What was already tried in this session (`attemptKey`): each circle and version once. */
  tried: ReadonlySet<string>;
}

export interface ShareToMake {
  circleId: string;
  version: number;
}

/** One try: this picture, for this circle, under this version. */
export const attemptKey = (avatarId: string, circleId: string, version: number): string => `${avatarId}|${circleId}|${version}`;

/**
 * The circles the picture's key is to be wrapped for, each under the version in
 * use here: by circle id, whichever order the list has them in, so a save that
 * takes only the first of them takes the same ones on every device.
 */
export function sharesToMake(check: ShareCheck): ShareToMake[] {
  const out: ShareToMake[] = [];
  const circles = [...check.circles].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const circle of circles) {
    const version = check.versionInUse(circle.id);
    if (version === null || version < 1) continue;
    // Behind: the circle has moved to a version that isn't in use here.
    if (version < circle.keyVersion) continue;
    if ((check.shared.get(circle.id) ?? 0) >= version) continue;
    if (check.tried.has(attemptKey(check.avatarId, circle.id, version))) continue;
    out.push({ circleId: circle.id, version });
  }
  return out;
}
