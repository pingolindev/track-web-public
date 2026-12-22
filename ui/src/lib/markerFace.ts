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
 * What a person's map marker holds: their picture when there is one to show,
 * else their letters (or the emoji somebody chose for their own).
 *
 * The picture is inset, so the marker's fill stays round it as a ring and
 * still says live or not; someone not live is gray too. It is decorative (the
 * marker's label names it) and takes no part in the marker's own pointer.
 */

export interface MarkerFace {
  /** The letters or the emoji. */
  content: string;
  /** The picture drawn instead: an object URL of this page's (stores/avatars), or null. */
  picture?: string | null;
  /** The location isn't live: the picture is gray. */
  gray?: boolean;
}

type FaceElement = Pick<HTMLElement, 'textContent' | 'replaceChildren' | 'querySelector'>;
type FaceDocument = Pick<Document, 'createElement'>;

/** Draw a new marker's face. */
export function drawMarkerFace(el: FaceElement, face: MarkerFace, doc: FaceDocument = document): void {
  if (!face.picture) {
    el.textContent = face.content;
    return;
  }
  const img = doc.createElement('img');
  img.className = face.gray ? 'avatar-picture not-live' : 'avatar-picture';
  img.alt = '';
  img.draggable = false;
  img.src = face.picture;
  el.replaceChildren(img);
}

/** Bring a marker's face from `applied` to `next`, touching only what changed; `applied` is `next` after it. */
export function updateMarkerFace(el: FaceElement, applied: MarkerFace, next: MarkerFace, doc: FaceDocument = document): void {
  const picture = next.picture ?? null;
  const gray = next.gray ?? false;
  if ((applied.picture ?? null) !== picture || (picture === null && applied.content !== next.content)) {
    drawMarkerFace(el, next, doc);
  } else if (picture !== null && (applied.gray ?? false) !== gray) {
    el.querySelector('.avatar-picture')?.classList.toggle('not-live', gray);
  }
  applied.content = next.content;
  applied.picture = picture;
  applied.gray = gray;
}
