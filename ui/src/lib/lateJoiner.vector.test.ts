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
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { resolve } from 'path';
import en from './i18n/locales/en.json';
import {
  lateJoinerAsk,
  lateJoinerClosed,
  lateJoinerLines,
  lateJoinerQuestions,
  type LateJoinerInvitation,
  type LateJoinerLine,
  type LateJoinerStanding,
} from './lateJoiner';
import type { ChainRole } from './refreshRecord';

/**
 * The late joiner's one question, on the vector track-ios and track-android run
 * too (copied into __vectors__ and pinned here). Every case runs: who is asked,
 * which case, the inviter line, the cap, and the exact lines; the batch's cap
 * selection (already raised, then oldest); the closing rule. An inviter not on
 * the member list gets no line.
 */

const FILE = resolve(__dirname, '__vectors__', 'late-joiner-vector.json');
const PINNED = '150b470d9ac82a0e580b7be2d9bce396b8f2ee24258bd0cc45c8195ea91d3643';
const raw = readFileSync(FILE);
const vector = JSON.parse(raw.toString('utf8'));

interface VInvitation {
  id: string;
  signer: string;
  person: string;
  issuedAt: number;
  signedBeforeReset?: boolean;
  boundKeys?: { sharing: string; signing: string };
}
const keys = (k?: { sharing: string; signing: string }) => (k ? { sharingKeyHex: k.sharing, signingKeyHex: k.signing } : undefined);
const invitation = (v: VInvitation): LateJoinerInvitation => ({
  statementId: v.id,
  signerUserId: v.signer,
  person: v.person,
  issuedAt: v.issuedAt,
  ...(v.signedBeforeReset ? { signedBeforeReset: true } : {}),
  ...(v.boundKeys ? { boundKeys: keys(v.boundKeys) } : {}),
});
const render = (l: LateJoinerLine): string =>
  l.line === 'ranOut' ? en.circles.lateJoinerRanOut : en.circles.lateJoinerInvitedBy.replace('{inviter}', l.inviter);

describe('the shared vector, every case', () => {
  it('is the pinned file, byte for byte, with 22 single cases, one batch and one closing', () => {
    expect(createHash('sha256').update(raw).digest('hex')).toBe(PINNED);
    expect(vector.cases).toHaveLength(22);
    expect(vector.batch).toHaveLength(1);
    expect(vector.closing).toHaveLength(1);
  });

  it('the approved words are en.json\'s, word for word', () => {
    expect(en.circles.letInTitle).toBe(vector.copy.title);
    expect(en.circles.lateJoinerRanOut).toBe(vector.copy.ranOut);
    expect(en.circles.lateJoinerInvitedBy).toBe(vector.copy.invitedBy);
  });

  for (const c of vector.cases) {
    it(c.name, () => {
      const i = c.input;
      const ask = lateJoinerAsk({
        me: i.me,
        myChainRole: i.myChainRole as ChainRole,
        invitation: invitation(i.invitation),
        standing: i.standing as LateJoinerStanding,
        signerChainRole: i.signerChainRole as ChainRole,
        signerName: i.signerName,
        answered: i.answered.map(invitation),
        pending: i.pending.map(invitation),
        pendingCapped: i.pendingCapped,
        listedKeys: keys(i.listedKeys),
      });
      if (!c.expect.ask) {
        expect(ask).toBeNull();
        return;
      }
      expect(ask).not.toBeNull();
      expect(ask!.kind).toBe(c.expect.case);
      expect(ask!.inviterLine).toBe(c.expect.inviterLine);
      expect(ask!.capped).toBe(c.expect.capped);
      expect(lateJoinerLines(ask!).map(render)).toEqual(c.expect.lines);
    });
  }

  for (const b of vector.batch) {
    it(b.name, () => {
      const i = b.input;
      const asked = lateJoinerQuestions({
        me: i.me,
        myChainRole: i.myChainRole as ChainRole,
        candidates: i.candidates.map((c: { member: string; invitation: VInvitation; signerChainRole: string }) => ({
          userId: c.member,
          invitation: invitation(c.invitation),
          standing: (i.standingFor?.[c.member] ?? i.standingAll) as LateJoinerStanding,
          signerChainRole: c.signerChainRole as ChainRole,
          signerName: null,
        })),
        answered: [],
        raised: new Set(i.candidates.filter((c: { raised: boolean }) => c.raised).map((c: { member: string }) => c.member)),
      }).map((q) => q.userId);
      expect(b.expect.orderSignificant).toBe(false);
      expect([...asked].sort()).toEqual([...b.expect.asked].sort());
    });
  }

  for (const c of vector.closing) {
    it(c.name, () => {
      const closed = lateJoinerClosed(
        c.input.raised.map(([userId, inv]: [string, VInvitation]) => [userId, invitation(inv)] as const),
        c.input.eligibility,
      ).map((inv) => inv.statementId);
      expect(closed.sort()).toEqual([...c.expect.closed].sort());
    });
  }
});
