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
import {
  parseClaimTimestamp,
  claimDaysRemaining,
  claimUrgencyText,
  claimPresentation,
  claimErrorMessage,
} from './ownershipClaim';
import { translate, type Translate } from './i18n/translate';

/**
 * Wire facts that are easy to get wrong:
 *   - snake_case field names (`OwnershipClaimResponse` has no
 *     `rename_all`)
 *   - only `pending` is live
 *   - `resolves_at` arrives with and without fractional seconds
 *
 * And one piece of copy: the outgoing owner is not demoted to an ordinary
 * member.
 */

const RESOLVES = '2026-09-05T12:00:00Z';
const NOW = new Date('2026-08-23T12:00:00Z');

const pending = (over: Record<string, unknown> = {}) => ({
  claim_id: 'claim-1',
  circle_id: 'circle-1',
  claimant_user_id: 'user-admin',
  status: 'pending',
  requested_at: '2026-08-22T12:00:00Z',
  resolves_at: RESOLVES,
  ...over,
});

describe('reading the claim off the wire', () => {
  // chrono's SecondsFormat::AutoSi writes no decimal point when the nanosecond
  // part is zero, so both spellings come from the same server. Postgres stores
  // microseconds, which makes the whole-second case rare rather than
  // impossible, and a failure here would hide a deadline.
  it('accepts a timestamp with and without fractional seconds', () => {
    expect(parseClaimTimestamp('2026-09-05T12:00:00Z')?.toISOString())
      .toBe('2026-09-05T12:00:00.000Z');
    expect(parseClaimTimestamp('2026-09-05T12:00:00.123456Z')?.toISOString())
      .toBe('2026-09-05T12:00:00.123Z');
    expect(parseClaimTimestamp('2026-09-05T12:00:00+00:00')?.toISOString())
      .toBe('2026-09-05T12:00:00.000Z');
  });

  it('returns null for an unusable timestamp instead of throwing', () => {
    for (const bad of [undefined, null, '', '   ', 'not a date', 42]) {
      expect(parseClaimTimestamp(bad)).toBeNull();
    }
  });

  // A claim whose deadline cannot be read must still reach the owner with its
  // refuse control, just without a date.
  it('still shows the owner a refusable claim when the deadline is unreadable', () => {
    const p = claimPresentation({
      claim: pending({ resolves_at: 'nonsense' }),
      viewerIsOwner: true,
      now: NOW,
    })!;
    expect(p.showRefuse).toBe(true);
    expect(p.deadlineText).toBeNull();
    expect(p.message).toMatch(/when the request runs out/);
    // And it does not invent a date.
    expect(p.message).not.toMatch(/NaN|Invalid/);
  });

  it('shows nothing when there is no live claim', () => {
    // `data: null` is the server's "no live claim": an Option inside the
    // envelope.
    expect(claimPresentation({ claim: null, viewerIsOwner: true })).toBeNull();
    expect(claimPresentation({ claim: undefined, viewerIsOwner: true })).toBeNull();
  });

  // The GET only ever returns pending, but a notification-driven refetch races
  // the settle worker, and a completed claim must not render as refusable.
  it('shows nothing for a claim that is no longer pending', () => {
    for (const status of ['refused', 'withdrawn', 'completed', '']) {
      expect(claimPresentation({ claim: pending({ status }), viewerIsOwner: true })).toBeNull();
    }
  });
});

describe('who is looking', () => {
  it('gives the owner the refusal and nobody else', () => {
    const owner = claimPresentation({ claim: pending(), viewerIsOwner: true, now: NOW })!;
    expect(owner.viewer).toBe('owner');
    expect(owner.showRefuse).toBe(true);
    expect(owner.showWithdraw).toBe(false);
  });

  it('gives the claimant the withdrawal and not the refusal', () => {
    const p = claimPresentation({
      claim: pending(),
      viewerUserId: 'user-admin',
      viewerIsOwner: false,
      now: NOW,
    })!;
    expect(p.viewer).toBe('claimant');
    expect(p.showWithdraw).toBe(true);
    expect(p.showRefuse).toBe(false);
  });

  // The GET is readable by any active member: the person who can delete
  // this circle is about to be somebody else.
  it('tells an uninvolved member, and gives them neither control', () => {
    const p = claimPresentation({
      claim: pending(),
      viewerUserId: 'somebody-else',
      viewerIsOwner: false,
      now: NOW,
    })!;
    expect(p.viewer).toBe('member');
    expect(p.showRefuse).toBe(false);
    expect(p.showWithdraw).toBe(false);
    expect(p.title).toMatch(/may change owner/i);
  });

  // `is_owner` is the server's answer and is checked first. A roster role the
  // client cached could be stale, as in a circle whose owner has long been
  // absent, and the refuse control has to follow ownership.
  it('trusts is_owner over the viewer also being the claimant', () => {
    const p = claimPresentation({
      claim: pending({ claimant_user_id: 'me' }),
      viewerUserId: 'me',
      viewerIsOwner: true,
      now: NOW,
    })!;
    expect(p.viewer).toBe('owner');
  });
});

describe('what the owner is told', () => {
  const owner = (claimantName?: string | null) =>
    claimPresentation({ claim: pending(), viewerIsOwner: true, claimantName, now: NOW })!;

  // The settle worker leaves the outgoing owner at role='admin' with
  // can_rotate_keys = TRUE ("unreachable, not untrusted"). "You become an
  // ordinary member" would be false, and would overstate the loss to somebody
  // with a 14-day deadline.
  it('never says the owner becomes an ordinary member', () => {
    const m = owner().message;
    expect(m).not.toMatch(/ordinary member/i);
    expect(m).toMatch(/stay an admin/i);
    // …and names what is actually lost.
    expect(m).toMatch(/The owner can delete the circle, hand it on/i);
  });

  it('says what the owner would keep without talking about keys', () => {
    const m = owner().message;
    expect(m).toMatch(/You would stay an admin\./);
    expect(m).not.toMatch(/\bkeys?\b/i);
  });

  it('says what ownership is, since most owners have never had to think about it', () => {
    expect(owner().message).toMatch(/The owner can delete the circle, hand it on, and choose its admins\./i);
  });

  it('states the deadline and what refusing does', () => {
    const m = owner().message;
    expect(m).toMatch(/If you do nothing/);
    expect(m).toMatch(/in 13 days/);
    expect(m).toMatch(/Refusing keeps the circle yours/);
  });

  it('names the claimant when the roster knows them, and reads correctly when it does not', () => {
    expect(owner('Sam').message).toMatch(/^Sam, an admin in this circle, has asked/);
    // Display names come from auth, which answers a failure with an empty user
    // list, so a missing name is expected, and "" must not land mid-sentence.
    for (const nameless of [null, undefined, '', '   ']) {
      expect(owner(nameless).message).toMatch(/^An admin in this circle has asked/);
    }
  });
});

describe('the countdown', () => {
  // Floored, so the number never overstates the time left: with thirty hours to
  // go this says 1 day.
  it('counts whole calendar days and never goes negative', () => {
    const d = (s: string) => new Date(s);
    expect(claimDaysRemaining(d('2026-09-05T12:00:00'), d('2026-08-23T12:00:00'))).toBe(13);
    expect(claimDaysRemaining(d('2026-08-24T18:00:00'), d('2026-08-23T12:00:00'))).toBe(1);
    expect(claimDaysRemaining(d('2026-08-23T23:59:00'), d('2026-08-23T00:01:00'))).toBe(0);
    // Already past its deadline: the worker settles on its own schedule, so
    // it says "due now" rather than a negative count.
    expect(claimDaysRemaining(d('2026-08-01T12:00:00'), d('2026-08-23T12:00:00'))).toBe(0);
  });

  it('says the urgency in three words', () => {
    expect(claimUrgencyText(0)).toBe('Due today');
    expect(claimUrgencyText(1)).toBe('1 day left');
    expect(claimUrgencyText(14)).toBe('14 days left');
  });
});

describe('what went wrong', () => {
  it('reads a duplicate claim as somebody already asking, not as a failure', () => {
    expect(claimErrorMessage(409, 'circle_ownership_claim_exists'))
      .toMatch(/already asked to take over/i);
  });

  it('explains the admin-only gate rather than showing a bare 403', () => {
    expect(claimErrorMessage(403)).toMatch(/only an admin/i);
  });

  // The usual reason a refusal fails is that the world moved on.
  it('reads a 404 as the claim already being gone', () => {
    expect(claimErrorMessage(404)).toMatch(/no longer a request/i);
  });

  it('falls back to the server message when it has one', () => {
    expect(claimErrorMessage(500, null, 'Database on fire')).toBe('Database on fire');
    expect(claimErrorMessage(500, null, null)).toMatch(/something went wrong/i);
  });
});

describe('in every language', () => {
  // The same cases the English is checked in above, worded through each locale:
  // every message is whole (no "{name}" left raw), names the claimant only when
  // there is one, carries the deadline only when it was readable, and the
  // owner's keeps its three paragraphs.
  const LANGS = ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
  const DEADLINES = [
    { resolves_at: RESOLVES, days: 13 },
    { resolves_at: '2026-08-24T18:00:00Z', days: 1 },
    { resolves_at: '2026-08-23T13:00:00Z', days: 0 },
    { resolves_at: 'nonsense', days: null },
  ];
  for (const lang of LANGS) {
    const t: Translate = (key, params) => translate(lang, key, params);
    it(`${lang}: each viewer's message, named and not, dated and not`, () => {
      for (const { resolves_at, days } of DEADLINES) {
        for (const claimantName of ['Sam', '']) {
          for (const who of [{ viewerIsOwner: true }, { viewerIsOwner: false, viewerUserId: 'user-admin' }, { viewerIsOwner: false, viewerUserId: 'x' }]) {
            const p = claimPresentation({ claim: pending({ resolves_at }), claimantName, now: NOW, t, ...who })!;
            const en = claimPresentation({ claim: pending({ resolves_at }), claimantName, now: NOW, ...who })!;
            const at = `${lang} ${p.viewer} ${claimantName || 'unnamed'} ${days ?? 'undated'}`;
            expect(p.daysRemaining, at).toBe(days);
            expect(p.message, at).not.toMatch(/\{\w+\}/);
            expect(p.message, at).not.toBe(en.message);
            expect(p.title, at).not.toBe(en.title);
            if (p.viewer !== 'claimant') expect(p.message.includes('Sam'), at).toBe(claimantName === 'Sam');
            if (p.deadlineText) expect(p.message, at).toContain(p.deadlineText);
            if (p.viewer === 'owner') expect(p.message.split('\n\n'), at).toHaveLength(3);
          }
        }
      }
      expect(claimUrgencyText(14, t)).toContain('14');
      expect(claimUrgencyText(1, t)).not.toBe(claimUrgencyText(1));
      expect(claimErrorMessage(404, null, null, t)).not.toBe(claimErrorMessage(404));
    });
  }
});
