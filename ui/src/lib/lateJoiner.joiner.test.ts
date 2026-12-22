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
import { join } from 'path';
import en from './i18n/locales/en.json';
import { askedName, ranOutForJoiner } from './lateJoiner';
import { readCode } from './readCode.fixture';

/**
 * The joiner's own screen: when the invitation a browser joined with ran out
 * before any member's app handed it the circle, the locked circle's note says
 * who has been asked to let it in, instead of "usually within a minute"; with
 * no name for them here, the same line names nobody, because no fallback noun
 * reads right in every language.
 */

const NOW = 1_800_000_000;

describe('the joiner\'s screen: when its invitation ran out', () => {
  it('only with no key held, on a circle with records, after the expiry and the 300 s grace', () => {
    const base = { expiresAt: NOW - 301, nowSecs: NOW, holdsKey: false, hasRecords: true };
    expect(ranOutForJoiner(base)).toBe(true);
    expect(ranOutForJoiner({ ...base, expiresAt: NOW - 300 })).toBe(false);
    expect(ranOutForJoiner({ ...base, holdsKey: true })).toBe(false);
    expect(ranOutForJoiner({ ...base, hasRecords: false })).toBe(false);
    expect(ranOutForJoiner({ ...base, expiresAt: 0 })).toBe(false);
  });

  it('names the inviter when the list shows them as an owner or admin, else the circle\'s owner; null when that one has no name', () => {
    expect(askedName({ inviterRole: 'admin', inviterName: 'Pat', ownerName: 'Olu' })).toBe('Pat');
    expect(askedName({ inviterRole: 'owner', inviterName: 'Pat', ownerName: 'Pat' })).toBe('Pat');
    expect(askedName({ inviterRole: 'member', inviterName: 'Sam', ownerName: 'Olu' })).toBe('Olu');
    expect(askedName({ inviterRole: undefined, inviterName: null, ownerName: 'Olu' })).toBe('Olu');
    // The one asked is the inviter (an admin) but has no name here: nobody is named, never the owner instead.
    expect(askedName({ inviterRole: 'admin', inviterName: null, ownerName: 'Olu' })).toBeNull();
    expect(askedName({ inviterRole: 'member', inviterName: 'Sam', ownerName: null })).toBeNull();
  });

  it('both lines, with the first sentence shared', () => {
    expect(en.circles.lateJoinerYourInvitationRanOut).toBe(
      "Your invitation ran out before anyone's phone could hand the circle over. {asked} has been asked to let you in.",
    );
    expect(en.circles.lateJoinerYourInvitationRanOutUnnamed).toBe(
      "Your invitation ran out before anyone's phone could hand the circle over. An owner or admin of the circle has been asked to let you in.",
    );
  });
});

describe('the joiner\'s screen, wired (sources)', () => {
  const store = readCode(join(__dirname, '..', 'stores', 'circles.ts'));
  const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
  const fn = store.slice(store.indexOf('const joinerRanOut = (circleId: string)'), store.indexOf('const keepLateJoinerAnswerFor = '));

  it('only its own invitation to this circle, and only one that verifies under the key pinned for its signer', () => {
    expect(fn).toContain('const signed = pass.entries.find((e) => e.userId === me)?.invitation;');
    expect(fn).toContain('if (!signed || !st || idKey(st.circleId) !== idKey(circleId)) return null;');
    expect(fn).toContain("if (st.kind !== 2 && !(st.kind === 1 && idKey(st.subjectUserId ?? '') === me)) return null;");
    // With the served ML-DSA half: from a signer held to pairs only a pair verifies.
    expect(fn).toContain('if (!pin || !verifyStatementHex(signed.statementHex, signed.signatureHex, pin.signingPubkeyHex, signed.signatureMldsaHex)) return null;');
  });

  it('ran out by its signed expiry, holding no key, on a circle with records; names from this list, never the "Member" stand-in', () => {
    expect(fn).toContain('expiresAt: st.expiresAt,');
    expect(fn).toContain('holdsKey: hasCircleKey(circleId),');
    expect(fn).toContain('hasRecords: refreshRecords()?.circleHasRefreshRecords(circleId) === true,');
    expect(fn).toContain("return (openedMemberName(circleId, row) ?? (row.display_name || row.name || '').trim()) || null;");
    expect(fn).not.toContain('memberDisplayName(');
  });

  it('the locked circle\'s note says it while waiting for the key, named or not, and reads again each minute', () => {
    expect(page).toContain('<div class="hint">{lockNoteBody(circle)}</div>');
    const note = page.slice(page.indexOf('const lockNoteBody = (circle: Circle): string => {'), page.indexOf("return t(LOCKED_CAUSE_TEXT_KEY[circle.lockCause!].body, { circle: t('circles.thisCircle') });"));
    expect(note).toContain('timeTickCounter();');
    expect(note).toContain("if (circle.lockCause === 'awaiting-key') {");
    expect(note).toContain("? t('circles.lateJoinerYourInvitationRanOut', { asked: ranOut.asked })");
    expect(note).toContain(": t('circles.lateJoinerYourInvitationRanOutUnnamed');");
  });
});
