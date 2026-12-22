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
import { readCode } from './readCode.fixture';

/**
 * The late-joiner question wired into the app: raised after every roster pass
 * and after each records import, answered for good either way, its yes an
 * admission for the keys confirmed here (kept as a waiting edit when behind),
 * and shown with the question's own lines only. The rules themselves run
 * through the shared vector (lateJoiner.vector.test.ts).
 */

const store = readCode(join(__dirname, '..', 'stores', 'circles.ts'));
const modal = readCode(join(__dirname, '..', 'components', 'MembershipQuestionModal.tsx'));
const between = (src: string, a: string, b: string) => {
  const i = src.indexOf(a);
  expect(i, a).toBeGreaterThan(-1);
  const j = src.indexOf(b, i);
  expect(j, b).toBeGreaterThan(i);
  return src.slice(i, j);
};
const raise = between(store, 'const raiseLateJoinerQuestions = (pass: RosterPass): void => {', 'const storedWrapVerifies = ');
const answer = between(store, 'const answerQuestion = async (', 'const listedKeysNow = ');

describe('when the question is raised', () => {
  it('after every roster pass, and once the records are imported, with the last pass', () => {
    expect(store).toContain('importAfterRosterPass();\n    raiseLateJoinerQuestions(pass);');
    expect(between(store, 'const noteRecordsImported = ', 'const before = readLedger(me, id);')).toContain(
      'const lastOfCircle = lastPass.get(circleId) ?? lastPass.get(id);\n      if (lastOfCircle) raiseLateJoinerQuestions(lastOfCircle);',
    );
  });

  it('only with eligibility read (records imported here, not forked), on a chain owner\'s or admin\'s browser, with the answers readable', () => {
    expect(raise).toContain('const view = lateJoinerView(pass);\n    if (!view) return;');
    expect(raise).toContain("if (myChainRole !== 'owner' && myChainRole !== 'admin') return;");
    expect(raise).toContain('const answered = lateJoinerAnswered(storage, me, circleId);\n    if (!answered) return;');
  });

  it('every member confirmed here, receive-only included; a kept yes is the answer until it runs', () => {
    expect(raise).toContain("if (result.verdicts.get(e.userId)?.status !== 'confirmed') continue;");
    expect(raise).not.toMatch(/receiveOnly\)\s*continue/);
    expect(raise).toContain('if (keptYesFor(circleId, e.userId)) continue;');
  });

  it('the invitation they joined with is one that verified here; the signer named from this list or not at all', () => {
    expect(raise).toContain('const statement = joinedWith(result.verified.get(e.userId) ?? [], e.userId, circleId);');
    expect(raise).toContain('signerChainRole: view.chainRole(statement.signerUserId),');
    expect(raise).toContain('signerName: signerRow ? memberDisplayName(circleId, signerRow) : null,');
  });

  it('closed questions keep their invitations answered; the answered, closed and raised go into the rules', () => {
    expect(raise).toContain('Array.from(view.eligibility.values()),');
    expect(raise).toContain('if (!keepLateJoinerAnswer(storage, me, circleId, invitation)) {');
    expect(raise).toContain('answered: [...answered, ...closed],\n      raised: new Set(raised.map((q) => q.userId)),');
  });

  it('the yes admits the keys confirmed here (an address invitee\'s recorded ones), with no number and the approved lines', () => {
    expect(raise).toContain("if (v?.status !== 'confirmed' || !v.keys) continue;");
    expect(raise).toContain('sharingKeyHex: v.keys.sharingKeyHex,\n        signingKeyHex: v.keys.signingKeyHex,');
    expect(raise).toContain("number: '',");
    expect(raise).toContain('lateLines: lateJoinerLines(ask),\n        invitation: ask.invitation,');
  });

  it('a raised question is replaced when its wording would change, the circle\'s name included (seen live: "this circle" first)', () => {
    expect(raise).toContain('a.circleName === b.circleName\n      && a.lateCase === b.lateCase');
    expect(raise).toContain('if (w) next.push(same(q, w) ? q : w);');
  });
});

describe('the answers', () => {
  it('"Not now" is the answer for good: the invitation kept, not a day\'s wait', () => {
    expect(answer).toContain("if (q.reason === 'late-joiner') keepLateJoinerAnswerFor(me, q);\n      else updateCircleTrust(me, q.circleId, (t) => recordAsked(t, q.kind, uid));");
  });

  it('"Let them in": only for the keys still listed, kept with its reason when behind, and the invitation answered either way', () => {
    expect(answer).toContain("if (q.kind === 'let-in' && (q.reason === 'own-pre-reset' || q.reason === 'late-joiner')) {");
    expect(answer).toContain("...(q.kind === 'let-in' && (q.reason === 'own-pre-reset' || q.reason === 'late-joiner') ? { reason: q.reason } : {}),");
    expect(answer).toContain("if (q.reason === 'late-joiner') keepLateJoinerAnswerFor(me, q);");
    expect(answer).toContain("if (q.reason === 'late-joiner') keepLateJoinerAnswerFor(me, q);\n    dropQuestion(q.circleId, q.userId);\n    void deliverNow(q.circleId);");
  });

  it('a kept yes re-checks as the live question: let in meanwhile is done, still flagged with the same keys runs, else dropped', () => {
    const recheck = between(store, "if (reason === 'late-joiner') {", "if (verdict?.status === 'confirmed') return { status: 'alreadyDone'");
    expect(recheck).toContain("if (!e) throw new Error('the records can\\'t tell yet');");
    expect(recheck).toContain("if (e.eligible) return { status: 'alreadyDone', line: lines.alreadyLetIn(c) };");
    expect(recheck).toContain('if (!e.invitationExpired && !e.invitationSignerNotChainAdmin && !e.emailInvitationWithoutSignedId) {');
    expect(recheck).toContain("return keysEqual(confirmed, keys) ? { status: 'run' } : { status: 'drop', line: lines.notDone(c) };");
  });
});

describe('the question on screen', () => {
  it('each approved line its own paragraph; no other body; "this circle" for a circle it can\'t read', () => {
    expect(modal).toContain("if (q().reason === 'late-joiner') return null;");
    expect(modal).toContain("l.line === 'ranOut' ? t('circles.lateJoinerRanOut') : t('circles.lateJoinerInvitedBy', { inviter: l.inviter }),");
    expect(modal).toContain('<For each={lateLines()}>{(line) => <p>{line}</p>}</For>');
    // For every question, not only a late joiner's (questionCircleName.sources.test.ts).
    expect(modal).toContain("const circle = () => q().circleName || t('circles.thisCircle');");
  });
});
