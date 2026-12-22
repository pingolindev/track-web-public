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
 * The lines of a change that may have gone out and was never found out.
 *
 * Past its age limit such a change, of a kind that sees its own landing, is never sent again: it is
 * looked at until a look answers, and at most until `lookedForUntil` (engine.ts tooOldMaybeSent).
 * So its card may not say that it will be done, nor that it goes out while Track is open: it says
 * that the browser doesn't know yet, and finds out. The place share keeps its own line. And the
 * line it ends with, when no look ever answered or its kind can't look (renew, destination), is
 * "may have gone out", never "wasn't done".
 */
import { describe, it, expect } from 'vitest';
import { lines, renderLine, waitingLine, waitingSaysTabOpen } from './lines';
import { translate } from '../i18n/translate';
import type { PendingChange, PendingKind } from './model';

const LIMIT = 1_790_000_000_000;
const change = (kind: PendingKind, marks: PendingChange['marks'] = { sent: true }, expiresAt = LIMIT) =>
  ({
    kind,
    inputs: { placeId: 'p1', labels: { place: 'Gym', circle: 'Family', email: 'ana@example.com', name: 'Ana' } },
    marks,
    signed: [],
    expiresAt,
  }) as unknown as PendingChange;

/** The kinds kept past their limit for a look (`seesOwnLanding`), but the place share. */
const KEPT: PendingKind[] = ['arrived', 'editPlace', 'placeAlert', 'circlePlaceAlert', 'batteryAlert', 'inactivityAlert', 'alertChange'];
/** Never kept past their limit: the signing kinds look as they end, renew and destination end at it. */
const NOT_KEPT: PendingKind[] = ['invite', 'promote', 'letIn', 'renew', 'destination'];
const LANGS = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
const tr = (lang: string) => (key: string, params?: Record<string, string | number>) => translate(lang, key, params);

describe('a change kept past its limit for a look: its card', () => {
  for (const kind of KEPT) {
    it(`${kind}: past its limit and maybe sent, "isn't clear yet whether {whatLower} went through", with no tail`, () => {
      const c = change(kind);
      const line = waitingLine(c, LIMIT);
      expect(line.key).toBe('pending.waiting.maybeSent');
      expect(line.refs?.whatLower?.key).toMatch(/^pending\.whatLower\./);
      expect(waitingSaysTabOpen(c, LIMIT)).toBe(false);
    });

    it(`${kind}: before its limit, or never sent, its own line and the tail, as before`, () => {
      for (const [c, now] of [[change(kind), LIMIT - 1], [change(kind, {}), LIMIT], [change(kind, { sent: false }), LIMIT + 1]] as const) {
        expect(waitingLine(c, now).key).not.toBe('pending.waiting.maybeSent');
        expect(waitingSaysTabOpen(c, now)).toBe(true);
      }
    });
  }

  it('the place share keeps its own line, with no tail', () => {
    expect(waitingLine(change('sharePlace'), LIMIT).key).toBe('pending.waiting.sharePlaceMaybeSent');
    expect(waitingSaysTabOpen(change('sharePlace'), LIMIT)).toBe(false);
  });

  it('kinds never kept past their limit keep their own lines and the tail (they end at it, or look as they end)', () => {
    for (const kind of NOT_KEPT) {
      expect(waitingLine(change(kind), LIMIT).key, kind).not.toBe('pending.waiting.maybeSent');
      expect(waitingSaysTabOpen(change(kind), LIMIT), kind).toBe(true);
    }
  });

  it('reads, in English, as written', () => {
    const en = tr('en');
    expect(['editPlace', 'placeAlert', 'alertChange', 'arrived'].map((k) => renderLine(en, waitingLine(change(k as PendingKind), LIMIT)))).toEqual([
      "Waiting to sync. It isn't clear yet whether your change to Gym went through. While Track is open, it checks and tells you if it didn't.",
      "Waiting to sync. It isn't clear yet whether this alert went through. While Track is open, it checks and tells you if it didn't.",
      "Waiting to sync. It isn't clear yet whether your change to this alert went through. While Track is open, it checks and tells you if it didn't.",
      "Waiting to sync. It isn't clear yet whether your arrival went through. While Track is open, it checks and tells you if it didn't.",
    ]);
  });

  it('is translated, every placeholder filled, in all eight languages', () => {
    for (const kind of KEPT) {
      const english = renderLine(tr('en'), waitingLine(change(kind), LIMIT));
      for (const lang of LANGS) {
        const text = renderLine(tr(lang), waitingLine(change(kind), LIMIT));
        expect(text, `${lang} ${kind}`).not.toMatch(/[{}]/);
        if (lang !== 'en') expect(text, `${lang} ${kind}`).not.toBe(english);
      }
    }
  });
});

describe('"may have gone out": what a change ends with when it was never found out', () => {
  /** At its limit: renew, destination (they can't look). At `lookedForUntil`: the kinds kept for a look, and the place share. */
  const MAY: PendingKind[] = ['destination', 'renew', 'arrived', 'sharePlace', 'editPlace', 'placeAlert', 'circlePlaceAlert', 'batteryAlert', 'inactivityAlert', 'alertChange'];
  const tail = ' may have gone out: this browser took too long to find out. If it did, it shows as usual.';

  it('reads, in English, with {what} as a sentence starts it', () => {
    expect(MAY.map((k) => renderLine(tr('en'), lines.tooOldMayHaveGone(change(k))))).toEqual([
      `Your destination${tail}`,
      `Renewing ana@example.com's invitation${tail}`,
      `Your arrival${tail}`,
      `Sharing Gym${tail}`,
      `Your change to Gym${tail}`,
      `This alert${tail}`,
      `This alert${tail}`,
      `This alert${tail}`,
      `This alert${tail}`,
      `Your change to this alert${tail}`,
    ]);
  });

  it('is translated, every placeholder filled, in all eight languages', () => {
    for (const kind of MAY) {
      const english = renderLine(tr('en'), lines.tooOldMayHaveGone(change(kind)));
      for (const lang of LANGS) {
        const text = renderLine(tr(lang), lines.tooOldMayHaveGone(change(kind)));
        expect(text, `${lang} ${kind}`).not.toMatch(/[{}]/);
        if (lang !== 'en') expect(text, `${lang} ${kind}`).not.toBe(english);
      }
    }
  });

  it('is never "wasn\'t done"', () => {
    expect(lines.tooOldMayHaveGone(change('destination')).key).toBe('pending.tooOldMayHaveGone');
    expect(renderLine(tr('en'), lines.tooOldMayHaveGone(change('destination')))).not.toContain("wasn't done");
  });
});
