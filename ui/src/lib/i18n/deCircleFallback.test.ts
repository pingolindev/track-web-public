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

import { describe, it, expect } from 'vitest';
import de from './locales/de.json';

// German's words for a circle whose name isn't known, circles.thisCircle and
// namedNotifications.thisCircle, are "diesem Kreis": a dative. A line with
// {circle} may be given them wherever its caller has no name (PendingChanges.tsx,
// MembershipQuestionModal.tsx, PlaceEditModal.tsx, InviteModal.tsx, MapView.tsx,
// notificationCopy.ts), so German puts {circle} where a dative reads right: after
// von, aus, mit, zu, bei, nach, seit or in (where, not where to), or as what
// someone joins (beitreten). "Für diesem Kreis" and "diesem Kreis gibt es nicht
// mehr" are wrong.

type Tree = { [key: string]: string | Tree };
const flat = (tree: Tree, pre = ''): [string, string][] =>
  Object.entries(tree).flatMap(([k, v]) => (typeof v === 'string' ? [[pre + k, v] as [string, string]] : flat(v, `${pre}${k}.`)));

// Lines whose callers only ever pass a real name.
const NAME_ONLY: Record<string, string> = {
  'sidebar.personalVia': 'MapView.tsx: { circle: shown().circleName! }',
  'namedNotifications.claimAsked': 'notificationCopy.ts: only with a named circle; claimAskedYourCircle otherwise',
};

const framed = () => flat(de as Tree).filter(([key, text]) => text.includes('{circle}') && !(key in NAME_ONLY));

describe('German lines for a circle without a name', () => {
  it('the words for it are the dative "diesem Kreis"', () => {
    expect(de.circles.thisCircle).toBe('diesem Kreis');
    expect(de.namedNotifications.thisCircle).toBe('diesem Kreis');
  });

  it('every German {circle} reads right with them', () => {
    const wrong: string[] = [];
    for (const [key, text] of framed()) {
      for (const m of text.matchAll(/\{circle\}/g)) {
        const before = text.slice(0, m.index);
        const after = text.slice(m.index + '{circle}'.length);
        // Not vom, zum, beim or im: they hold an article already ("im diesem Kreis").
        const prep = /(?<!\p{L})(von|aus|mit|zu|bei|in|nach|seit)\s+„?$/iu.exec(before)?.[1]?.toLowerCase();
        const joins = /^“?\s+(nicht\s+)?bei(zu)?(ge)?tr/u.test(after);
        const whereTo = prep === 'in' && /aufnehm|einlad|eingeladen|einzuladen|(?<!\p{L})lass/iu.test(text);
        if (!(prep || joins) || whereTo) wrong.push(`${key}: ${text}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('no German line, given them, reads "für diesem Kreis" or another case', () => {
    // A preposition that takes the accusative only, or one that holds an article.
    const never = /(?<!\p{L})(für|durch|gegen|ohne|um|bis|im|ins|am|ans|zum|zur|vom|beim|aufs)\s+diesem Kreis/iu;
    const wrong = framed()
      .map(([key, text]) => [key, text.replace(/\{circle\}/g, de.circles.thisCircle)])
      .filter(([, shown]) => never.test(shown))
      .map(([key, shown]) => `${key}: ${shown}`);
    expect(wrong).toEqual([]);
  });
});
