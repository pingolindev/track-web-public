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
 * The line under a place's name in its map popups saying where it came from.
 * One whole sentence per case, so each language words its own fallback: "a
 * circle" or "another member" dropped into a frame reads wrongly in de, ja and
 * ko. Plain text; the popup escapes it.
 */

import type { Translate } from './i18n/translate';

export interface PlaceOrigin {
  /** It came through a place share (wrapViaCircle): shared with a circle, by a member. */
  viaShare: boolean;
  /** The circle it was shared with, when this page knows its name. */
  shareCircleName?: string | null;
  /** Who shared it, when this page knows their name. */
  ownerName?: string | null;
  /** It belongs to another circle this place is also shown in. */
  fromOtherCircle: boolean;
  /** That circle's name, when this page knows it. */
  fromCircleName?: string | null;
}

/** The sentence, or null for a place of this circle's own. */
export function placeSharedLine(t: Translate, o: PlaceOrigin): string | null {
  if (o.viaShare) {
    const circle = o.shareCircleName || null;
    const member = o.ownerName || null;
    if (circle && member) return t('places.sharedWithBy', { circle, member });
    if (circle) return t('places.sharedWithByAnother', { circle });
    if (member) return t('places.sharedWithACircleBy', { member });
    return t('places.sharedWithACircleByAnother');
  }
  if (o.fromOtherCircle) {
    return o.fromCircleName
      ? t('places.sharedFromCircle', { circle: o.fromCircleName })
      : t('places.sharedFromAnotherCircle');
  }
  return null;
}

/**
 * A sentence with one link in it, marked `<a>…</a>` by the translation (each
 * language puts the link on its own words): the text before, the link's own
 * text, and the text after. null when it has no such link.
 */
export function splitLinkMarkup(sentence: string): { before: string; link: string; after: string } | null {
  const m = /^([\s\S]*?)<a>([\s\S]*?)<\/a>([\s\S]*)$/.exec(sentence);
  return m ? { before: m[1], link: m[2], after: m[3] } : null;
}
