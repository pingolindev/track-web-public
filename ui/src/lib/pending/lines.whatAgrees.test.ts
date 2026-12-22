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
 * A line about a waiting change puts its kind's {what} ("Your change to Gym", "This alert", …) into
 * one template, so each template has to read with every form it can be given: words in de, fr and
 * pt that agree with one gender don't fit a form with another, and in the middle of a sentence es
 * can't take the form that starts one ("Puede que La invitación…").
 */
import { describe, it, expect } from 'vitest';
import { lines, renderLine, waitingLine, what } from './lines';
import { translate } from '../i18n/translate';
import type { LineRef, PendingChange, PendingKind } from './model';

const KINDS: PendingKind[] = ['invite', 'promote', 'letIn', 'renew', 'destination', 'arrived', 'sharePlace', 'editPlace',
  'placeAlert', 'circlePlaceAlert', 'batteryAlert', 'inactivityAlert', 'alertChange'];
/** The kinds kept past their limit for a look: their waiting card takes {whatLower} mid-sentence. */
const KEPT: PendingKind[] = ['arrived', 'editPlace', 'placeAlert', 'circlePlaceAlert', 'batteryAlert', 'inactivityAlert', 'alertChange'];
const LANGS = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
const QUOTA = { resource: 'places', is_count_limit: true, current: 2, limit: 2, tier: 'free' };
const change = (kind: PendingKind) =>
  ({ kind, inputs: { labels: { place: 'Gym', circle: 'Family', email: 'ana@example.com', name: 'Ana' } } }) as unknown as PendingChange;
const pastLimit = (c: PendingChange) => waitingLine({ ...c, marks: { sent: true }, signed: [], expiresAt: 0 } as PendingChange, 1);
const tr = (lang: string) => (key: string, params?: Record<string, string | number>) => translate(lang, key, params);

/** Every line lines.ts puts the {what} a sentence starts with into. */
const STARTS_WITH_WHAT: [string, (c: PendingChange) => LineRef][] = [
  ['tooOld', lines.tooOld],
  ['tooOldMayHaveGone', lines.tooOldMayHaveGone],
  ['memberLeft', lines.memberLeft],
  ['placeDeleted', lines.placeDeleted],
  ['destinationDeleted', lines.destinationDeleted],
  ['alertDeleted', lines.alertDeleted],
  ['notOwnerOrAdmin', lines.notOwnerOrAdmin],
  ['limitReached', (c) => lines.limitReached(c, QUOTA)],
  ['inviteLimitReached', lines.inviteLimitReached],
  ['circleGone', lines.circleGone],
  ['notDone', lines.notDone],
  ['alreadyWentOut', lines.alreadyWentOut],
];

/** The lines that take it mid-sentence, in its lower form, for the kinds that can get them. */
const MID: [string, (c: PendingChange) => LineRef, PendingKind[]][] = [
  ['cancelledMayHaveGone', lines.cancelledMayHaveGone, KINDS],
  ['waiting.maybeSent', pastLimit, KEPT],
];

/**
 * Words that agree with the gender of what they say. A {what} line may say none: its forms differ in gender by kind.
 * fr's accented words take Unicode letter edges (JavaScript's \b is ASCII only); pt's "Cancelado, mas …" is the line's
 * own status word, not said of {what}.
 */
const AGREES: Record<string, RegExp> = {
  de: /\b(erscheint|ist|wird) (es|sie|er)\b/,
  fr: /(?<!\p{L})(effectuée?s?|partie?s?|envoyée?s?|faite?s?)(?!\p{L})/u,
  pt: /\b(feit|enviad)[oa]s?\b|\bser cancelad[oa]s?\b/,
};

describe("a waiting change's {what} reads in every line it goes into", () => {
  it('the past-limit card is the one these kinds get', () => {
    for (const kind of KEPT) expect(pastLimit(change(kind)).key, kind).toBe('pending.waiting.maybeSent');
  });

  it('a line given the form a sentence starts with starts with it; one given the lower form has it, and never the other', () => {
    for (const lang of LANGS) {
      const t = tr(lang);
      for (const kind of KINDS) {
        const c = change(kind);
        const upper = renderLine(t, what(c));
        const lower = renderLine(t, what(c, true));
        for (const [name, line] of STARTS_WITH_WHAT) {
          const text = renderLine(t, line(c));
          expect(text.startsWith(upper), `${lang} ${name} ${kind}: ${text}`).toBe(true);
        }
        for (const [name, line, kinds] of MID) {
          if (!kinds.includes(kind)) continue;
          const text = renderLine(t, line(c));
          expect(text, `${lang} ${name} ${kind}`).toContain(lower);
          if (upper !== lower) expect(text, `${lang} ${name} ${kind}`).not.toContain(upper);
        }
      }
    }
  });

  it("de, fr, pt: no line agrees with one gender, so every kind's {what} fits", () => {
    for (const [lang, agrees] of Object.entries(AGREES)) {
      const t = tr(lang);
      for (const kind of KINDS) {
        const c = change(kind);
        const all: [string, (c: PendingChange) => LineRef][] = [
          ...STARTS_WITH_WHAT,
          ...MID.filter(([, , kinds]) => kinds.includes(kind)).map(([name, line]) => [name, line] as [string, (c: PendingChange) => LineRef]),
        ];
        for (const [name, line] of all) {
          const text = renderLine(t, line(c)).replace(renderLine(t, what(c)), '').replace(renderLine(t, what(c, true)), '');
          expect(text, `${lang} ${name} ${kind}: ${text}`).not.toMatch(agrees);
        }
      }
    }
  });
});
