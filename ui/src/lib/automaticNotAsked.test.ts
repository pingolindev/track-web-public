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
 * Nothing asks people to do what the apps can do.
 *
 * Source-reading, like inviteConsentGate.test.ts: the regression to catch is
 * an errand put back, and a runtime test of these flows would need a server.
 * The rule for the personal copy itself is tested with real crypto in
 * crypto.personalCopyAdoption.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { translate } from './i18n/translate';
import { readCode } from './readCode.fixture';

const root = join(__dirname, '..');
const read = (p: string) => readCode(join(root, p));
const store = read('stores/circles.ts');
const mapView = read('pages/MapView.tsx');
const heal = read('lib/circleKeyHeal.ts');
const received = read('components/ReceivedInvitesModal.tsx');
const locales = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'].map((l) => ({
  l,
  json: JSON.parse(read(`lib/i18n/locales/${l}.json`)),
}));
const en = locales[0].json;

const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return text.slice(start, end);
};

describe('an invitation to your old keys is renewed after one question', () => {
  const accept = between(store, 'const acceptReceivedInvite', 'const declineReceivedInvite');
  const ask = between(store, 'const askAboutRenewals', 'const renewInvitation');
  const renew = between(store, 'const renewInvitation', 'const withdrawInvitation');
  const withdraw = between(store, 'const withdrawInvitation', 'const confirmInvitee');

  it('only an invitation to MY account with my old keys is reported and waited for', () => {
    const check = between(store, 'const invitationCheck', 'const invitationNamesMe');
    expect(check).toContain("if (s.subjectSharingKeyHex !== mySharing) return 'my-old-keys';");
    expect(check).toContain("if (s.subjectUserId !== me) return 'not-mine';");
    const mine = between(accept, "if (check === 'my-old-keys')", "if (check === 'not-mine')");
    expect(mine).toContain('await waitForRenewal(inviteId, noticeVersion, invite.statement, true)');
    expect(mine).toContain("errorKey: 'invitationRenewing'");
    expect(accept).not.toMatch(/invite you again/i);
  });

  it('anything else is only said: "This invitation was sent to a different address." — no report, no wait', () => {
    const other = between(accept, "if (check === 'not-mine')", 'const response');
    expect(other).toContain("errorKey: 'invitationOtherAddress', error: INVITATION_OTHER_ADDRESS");
    expect(other).not.toContain('waitForRenewal');
    expect(store).toContain("export const INVITATION_OTHER_ADDRESS = 'This invitation was sent to a different address.';");
  });

  it('an accept refused as out of date waits (the server already asked the inviter)', () => {
    const outOfDate = between(accept, "response.errorCode === 'invite_out_of_date'", 'setLimitError');
    expect(outOfDate).toContain('await waitForRenewal(inviteId, noticeVersion, invite.statement, false)');
  });

  it('one nobody can renew (its sender is gone) is said plainly and not waited for', () => {
    expect(between(accept, "response.errorCode === 'invite_not_renewable'", 'setLimitError')).toContain('markNotRenewable(inviteId)');
    const wait = between(store, 'const waitForRenewal', 'const retryRenewedInvites');
    expect(wait).toContain('apiPost(`/api/v1/invites/${inviteId}/mismatch`)');
    expect(wait).toContain("res.errorCode === 'invite_not_renewable'");
    expect(store).toContain(
      `export const INVITATION_INVITER_GONE =\n  "This invitation can't be used any more: the person who sent it can no longer invite people to this circle.";`,
    );
  });

  it('the renewed invitation is accepted by itself, once per renewed statement, then with a growing pause', () => {
    const retry = between(store, 'const retryRenewedInvites', '\n  };');
    expect(retry).toContain('invite.statement === wait.statement || !invitationNamesMe(invite)');
    expect(retry).toContain('wait.triedStatement === invite.statement && Date.now() < (wait.nextTryAt ?? 0)');
    expect(retry).toContain('acceptReceivedInvite(inviteId, wait.noticeVersion)');
    // On the page's own clock.
    expect(between(mapView, 'const membershipTick = async', "apiFetch('/api/v1/circles'")).toContain(
      'circlesStore.retryRenewedInvites()',
    );
  });

  it('the invitee is told what is happening, in every language', () => {
    expect(received).toContain("t('circles.invitationRenewing'");
    expect(received).toContain("t('circles.invitationOtherAddress')");
    expect(received).toContain("t('circles.invitationInviterGone')");
    for (const { l, json } of locales) {
      expect(json.circles.invitationRenewing, l).toContain('{inviter}');
      expect(json.circles.invitationOtherAddress, l).toBeTruthy();
      expect(json.circles.invitationInviterGone, l).toBeTruthy();
      expect(json.circles.invitationMismatch, l).toBeUndefined();
      expect(json.circles.invitationOutOfDate, l).toBeUndefined();
    }
    expect(en.circles.invitationRenewing).toBe(
      "This invitation is being renewed: the circle has asked {inviter} to confirm it's you. It will work as soon as they do.",
    );
  });

  it('nothing is renewed silently: the pass only asks, and the one renewal is behind "It\'s them"', () => {
    expect(ask).toContain("kind: 'renew'");
    expect(ask).not.toContain('apiPut(');
    expect(ask).not.toContain('signRenewal(');
    // The renewal PUT and the signature exist once, in the answer's path.
    expect(store.split('/invites/${q.renewInviteId}/statement`').length - 1).toBe(1);
    expect(store.split('signRenewal(').length - 1).toBe(1);
    expect(renew).toContain('signRenewal(original, keys, version, me)');
    expect(store).toContain("if (q.kind === 'renew') {\n      if (yes && trustStrict(me, q.circleId)) return { ok: false, error: syncErrorText() };\n      return yes ? renewInvitation(q) : withdrawInvitation(q);\n    }");
    // …called from that answer, and from the runner of an "It's them" kept
    // while this browser was behind: the same answer, later.
    expect(store.split('renewInvitation(').length - 1).toBe(2);
    expect(between(store, "registerPendingKind('renew'", 'refusalLine:')).toContain(
      "await renewInvitation(q, { run: ctx, decidedAt: decidedAtOf(c), asked: (c.seen as { asked?: unknown }).asked === true });",
    );
    // Asked from the list's bit, on the page's own clock.
    expect(between(store, 'const syncMembership', 'const seen')).toContain(
      'if (c.invitesNeedRenewal) void askAboutRenewals(c.id).catch(() => 0);',
    );
    expect(store).not.toContain('renewPendingInvitations');
  });

  it('it asks only about OUR invitation to an account, verified, alive, once, from the directory', () => {
    const facts = between(store, 'const renewalFactsHold', 'const askAboutRenewals');
    expect(facts).toContain('original.kind !== INVITATION_TO_ACCOUNT');
    expect(facts).toContain('!sameId(original.signerUserId, me)');
    expect(facts).toContain('original.expiresAt * 1000 <= Date.now()');
    // Our invitee record, not a tombstone: this browser sent it, it is pending
    // and unexpired, for that account, its id not dead.
    expect(facts).toContain('const rec = trust.invitees[id];');
    expect(facts).toContain('!trust.deadStatementIds.includes(id)');
    expect(facts).toContain('&& sameId(rec.userId, original.subjectUserId)');
    expect(facts).toContain('&& Date.now() < rec.expiresAt;');
    expect(facts).not.toContain('tombstones');
    expect(read('lib/membershipConfirmation.ts')).not.toContain('neverListed');
    // The renewer is an owner or admin as this browser knows it, not canRotateKeys.
    const renewer = between(store, 'const mayRenewIn', 'const renewalFactsHold');
    expect(renewer).toContain('createdHere === true || circle.isOwner || membershipView(circle.id)?.isOwnerOrAdmin === true');
    expect(renewer).not.toContain('canRotateKeys ||');
    expect(ask).toContain('if (!me || !hasAuthoritativeSigningKey()) return 0;');
    expect(ask).toContain('if (!circle || !mayRenewIn(me, circle)) return 0;');
    expect(ask).toContain('!renewalFactsHold(me, circleId, original)');
    // Ours: under the key in use, or a restored pre-reset identity's.
    expect(ask).toContain('const ours = [getSigningPublicKeyHex(), ...getPreviousSigningPublicKeysHex()];');
    expect(ask).toContain('if (!ours.some((k) => verifyStatementHex(statement, signature, k, inv.statement_signature_mldsa))) continue;');
    expect(ask).toContain('askedAt[`renew:${statementId}`] !== undefined) continue;');
    expect(ask).toContain('await lookupRecipientPublicKey(inv.target_email)');
    expect(ask).toContain('keys.sharingKeyHex === original.subjectSharingKeyHex && keys.signingKeyHex === original.subjectSigningKeyHex) continue;');
    expect(ask).toContain('t.askedAt[`renew:${statementId}`] = Date.now();');
  });

  it('the facts are checked again when "It\'s them" is answered, before anything is signed', () => {
    const recheck = renew.indexOf('!mayRenewIn(me, circle) || !renewalFactsHold(me, q.circleId, original)');
    expect(recheck).toBeGreaterThan(-1);
    expect(recheck).toBeLessThan(renew.indexOf('signRenewal('));
    // A re-ask after invite_lookup_changed shows what the directory says now
    // (the live question, or a kept change's one question).
    const lookupChanged = between(renew, "res.errorCode === 'invite_lookup_changed'", 'return run ? askAgainKept() : askAgainOnce();');
    expect(lookupChanged).toContain('const again = await lookupRecipient(q.email);');
    expect(lookupChanged).toContain('recipient = again.recipient;');
    // A lookup with no answer there is not "the account changed": a kept renewal
    // waits; a live one is kept.
    expect(lookupChanged).toContain('if (!again.answered) return run || !again.unavailable ? couldNotCheck() : keepForCheck();');
  });

  it('"It\'s them" signs exactly the keys asked about — if the directory moved, it asks ONCE more; never a tombstone', () => {
    const reread = renew.indexOf('const looked = await lookupRecipient(q.email);');
    expect(reread).toBeGreaterThan(-1);
    expect(reread).toBeLessThan(renew.indexOf('signRenewal('));
    expect(renew).toContain('keys.sharingKeyHex !== q.sharingKeyHex || keys.signingKeyHex !== q.signingKeyHex');
    // Once more per invitation, remembered: a changing directory is not a loop.
    const again = between(renew, 'const askAgainOnce', 'if (!sameId(recipient?.userId, q.userId)');
    expect(again).toContain('readCircleTrust(me, q.circleId).askedAt[again] === undefined');
    expect(again).toContain('t.askedAt[again] = Date.now();');
    expect(again).toContain('enqueueQuestion({ ...q, ...keys, number: numberFor(q.userId, keys) })');
    expect(between(renew, "res.errorCode === 'invite_lookup_changed'", 'invite_changed')).toContain(
      'return run ? askAgainKept() : askAgainOnce();',
    );
    // A kept "It's them" keeps the same rule per change: one more question,
    // for exactly what the directory says now, then dropped.
    const kept = between(renew, 'const askAgainKept', 'if (!sameId(recipient?.userId, q.userId)');
    expect(kept).toContain('if (opts?.asked || !sameAccount || !isKeyHex(keys.sharingKeyHex) || !isKeyHex(keys.signingKeyHex)) {');
    expect(kept).toContain("run!.result = { status: 'permanent', code: KEEPS_CHANGING };");
    expect(kept).toContain("run!.result = { status: 'needsPerson', needs: 'question', seen: { question: { userId: q.userId, ...keys } } };");
    expect(between(renew, 'if (!sameId(recipient?.userId, q.userId)', 'const version')).toContain(
      'return run ? askAgainKept() : askAgainOnce();',
    );
    expect(renew).not.toContain('tombstones');
    expect(renew).not.toContain('delete t.askedAt');
    // No approval either: the invitee record stands (same id, same expiry) and
    // chooses them when they appear with it.
    expect(renew).not.toContain('recordApproval(');
  });

  it('an invitation is recorded as ours by its statement id and expiry; withdrawing it retires both', () => {
    const create = between(store, 'const createInvite = async', 'const renewalPassAt');
    expect(create).toContain('recordInvitee(t, signed.statement.statementId, invitee?.userId ?? null, signed.statement.expiresAt * 1000);');
    expect(create).not.toContain('recordApproval(');
    expect(withdraw).toContain('forgetInvitee(t, original.statementId)');
    const revoke = between(store, 'const revokeInvite = async', 'const removeMember');
    expect(revoke).toContain('forgetInvitee(t, statementId)');
    // The pass: the pin seed meets its first complete roster before anyone is
    // retired; invitees who came with our invitation become our choice after
    // the pass confirmed them.
    const pass = between(store, 'const confirmRoster = ', 'const requestMemberUpdate');
    expect(pass.indexOf('applyPinSeed(t, ids);')).toBeGreaterThan(-1);
    expect(pass.indexOf('applyPinSeed(t, ids);')).toBeLessThan(pass.indexOf('retireDeparted(t, ids'));
    expect(pass.indexOf('settleInvitees(t, entries, result, Date.now());')).toBeGreaterThan(pass.indexOf('recordConfirmations(t, result, me);'));
  });

  it('"It\'s not them" withdraws the invitation for good', () => {
    expect(withdraw).toContain('forgetInvitee(t, original.statementId)'); // dead for good, record gone
    expect(withdraw).toContain('apiDelete(`/api/v1/circles/${q.circleId}/invites/${q.renewInviteId}`)');
    const modal = read('components/MembershipQuestionModal.tsx');
    expect(modal).toContain("q().kind === 'renew' ? t('circles.itsNotThem') : t('circles.notNow')");
    for (const { l, json } of locales) {
      expect(json.circles.itsNotThem, l).toBeTruthy();
      expect(json.circles.renewBody, l).toContain('{circle}');
    }
  });
});

describe('the personal copy repairs itself, with no reload', () => {
  const settle = between(heal, 'async function settlePersonalCopy', 'async function repairPersonalRecord');
  const republish = between(heal, 'async function republishPersonalCopy', 'export async function recheckPersonalCopy');

  it('this page reports only a copy it cannot open or that is unsigned, once per copy', () => {
    expect(settle).toContain("if (verdict !== 'cannot-open' && verdict !== 'unsigned' && verdict !== 'no-signing-key') return;");
    expect(settle).toContain("apiFetch('/api/v1/users/me/self-key/unreadable'");
    expect(settle).toContain('body: JSON.stringify({ copy_sha256: sha })');
    expect(settle).toContain('if (reported.includes(sha)) return;');
  });

  it('the holder republishes only a copy that does not open — hourly, signed, with its pseudonym, never a key taken on trust', () => {
    expect(settle).toContain("if (status !== 'cannot-open') return;");
    expect(settle).toContain('!selfKeyTakenOnTrust()');
    expect(heal).toContain('const REPUBLISH_AT_MOST_EVERY_MS = 60 * 60 * 1000;');
    expect(republish).toContain('if (selfKeyTakenOnTrust() || !hasAuthoritativeSigningKey()) return;');
    expect(republish).toContain('if (!wrapped.wrapSignature) return;');
    expect(republish).toContain('user_pseudonym: pseudonym');
    expect(republish).toContain('replace: true');
  });

  it('a wrong record is repaired on exactly the copy read, only when our own key opens it', () => {
    const mismatch = between(settle, "if (verdict === 'nothing-recorded' || verdict === 'pseudonym-mismatch')", "if (verdict === 'signature-invalid')");
    expect(mismatch).toContain("if (status === 'opens' || status === 'unsigned') await repairPersonalRecord(me, bundle);");
    const repair = between(heal, 'async function repairPersonalRecord', 'async function republishPersonalCopy');
    expect(repair).toContain("apiFetch('/api/v1/users/me/self-key/pseudonym'");
    expect(repair).toContain('encrypted_circle_key: bundle.encrypted_circle_key');
  });

  it('a new personal key is published with its pseudonym', () => {
    expect(read('lib/selfKeyPublish.ts')).toContain('...(wrap.userPseudonym ? { user_pseudonym: wrap.userPseudonym } : {})');
  });

  it('the served copy is imported with the data pseudonym, so the adoption rules apply', () => {
    expect(heal).toContain('recordedPseudonym: keyBundle.circle_id === SELF_CIRCLE_ID ? keyBundle.user_pseudonym : undefined');
  });

  it("an undecryptable personal copy is looked at again on the page's own clock", () => {
    const retry = between(mapView, 'const retryKeysByItself = async', 'const keyRetryId');
    expect(retry).toContain("personalLocationHealth() === 'undecryptable'");
    expect(retry).toContain('await recheckPersonalCopy()');
  });

  it('no hint sends anyone to reload or to "Repair my other devices"', () => {
    for (const key of ['personalUndecryptableHint', 'personalFallbackHint', 'personalKeyRefusedHint']) {
      const text: string = en.sidebar[key];
      expect(text, key).not.toMatch(/reload|repair my other devices|settings →/i);
      expect(text, key).toMatch(/one of your other devices is online/);
    }
  });
});

describe('the password is asked for in place, never "sign in again"', () => {
  it('a stand-in signing key is upgraded silently before anything is refused', () => {
    // Inviting, "Let them in" / "Make admin", and "It's them" to a renewal.
    for (const [from, to] of [
      ['const createInvite', 'const renewalPassAt'],
      ['const admit = async', 'const updateMemberRole'],
      ['const renewInvitation', 'const withdrawInvitation'],
    ]) {
      expect(between(store, from, to), from).toContain('!hasAuthoritativeSigningKey() && !(await authStore.upgradeSigningKey())');
    }
    const refusals = store.split('!(await authStore.upgradeSigningKey())').length - 1;
    expect(refusals).toBe(3);
    expect(store.split('needsPassword: true, error: ROTATION_NEEDS_REAL_SIGNING_KEY').length - 1).toBe(3);
  });

  it('what is left is the account page\'s own password prompt, offered right there', () => {
    expect(store).toContain("export const ROTATION_NEEDS_REAL_SIGNING_KEY = 'To make this change here, this browser needs your password once.';");
    for (const file of ['components/InviteModal.tsx', 'components/MembershipQuestionModal.tsx']) {
      const text = read(file);
      expect(text, file).toContain('authStore.unlockSigningAtAccountPage()');
      expect(text, file).toContain("t('circles.enterPassword')");
    }
    const auth = read('stores/auth.ts');
    const unlock = between(auth, 'async function unlockSigningAtAccountPage', 'async function attemptKeyHandoff');
    expect(unlock).toContain('await invalidateFederatedKey(accountOrigin);');
    expect(unlock).toContain('clearSessionStorage();');
    expect(unlock).toContain('/login?redirect=');
    for (const { l, json } of locales) {
      expect(json.circles.needsPasswordBody, l).toBeTruthy();
      expect(json.circles.enterPassword, l).toBeTruthy();
    }
  });
});

describe('a refused write says only what is true', () => {
  it('"Not done: this browser is still waiting to sync…", and the circle\'s own state keeps its text', () => {
    expect(store).toContain(`export const WAITING_TO_SYNC =\n  "Not done: this browser is still waiting to sync this circle's settings from another member.";`);
    expect(en.circles.notDoneWaitingToSync).toBe("Not done: this browser is still waiting to sync this circle's settings from another member.");
    for (const file of ['components/InviteModal.tsx', 'components/MembershipQuestionModal.tsx']) {
      const text = read(file);
      expect(text, file).toContain("t('circles.notDoneWaitingToSync')");
      expect(text, file).not.toContain('waitingToSyncBody');
    }
    expect(read('lib/lockedCircle.ts')).toContain("body: 'circles.waitingToSyncBody'");
    for (const { l, json } of locales) expect(json.circles.notDoneWaitingToSync, l).toBeTruthy();
  });
});

describe('"{name} needs to update Pingolin" goes to that person', () => {
  it('a member with a sharing key and no signing key is reported, not asked about', () => {
    const raise = between(store, 'const raiseQuestions', 'const storedWrapVerifies');
    const noKeys = between(raise, 'if (!e.keys) {', 'continue;');
    expect(noKeys).toContain('requestMemberUpdate(circleId, e.userId)');
    expect(between(store, 'const requestMemberUpdate', 'const raiseQuestions = ')).toContain(
      '`/api/v1/circles/${circleId}/members/${userId}/update-request`',
    );
  });

  it('the others see that they have been asked, in every language', () => {
    expect(mapView).toContain("t('circles.memberAskedToUpdate', { name: member.name })");
    expect(mapView).toContain('askedToUpdate: m.update_requested === true');
    for (const { l, json } of locales) expect(json.circles.memberAskedToUpdate, l).toContain('{name}');
    expect(en.circles.memberAskedToUpdate).toBe('{name} has been asked to update Pingolin');
  });
});

describe('the reset notice says what really happens', () => {
  it('the other members have been asked, not "the next time they open Pingolin" — in the apps\' words', () => {
    // The same words on iOS and Android.
    expect(en.circles.waitingForCircleBody).toBe(
      "You reset your password, so a member of {circle} has been asked to confirm it's you. It opens here once they do. If you still have your recovery key, you can restore access in your account settings instead.",
    );
    expect(en.circles.thisCircle).toBe('this circle');
    for (const { l, json } of locales) {
      const text: string = json.circles.waitingForCircleBody;
      expect(text, l).toContain('{circle}');
      expect(json.circles.thisCircle, l).toBeTruthy();
      expect(text, l).not.toMatch(/next time they open|nächste Mal öffnet|próxima vez que abra|prochaine ouverture|次にPingolinを開いた|다음에 Pingolin을 열|下次打开/);
    }
    // A circle this browser cannot open has no readable name: it is "this circle",
    // which reads as the apps read without a name.
    expect(mapView).toContain("t(LOCKED_CAUSE_TEXT_KEY[circle.lockCause!].body, { circle: t('circles.thisCircle') })");
    for (const { l } of locales) {
      const shown = translate(l, 'circles.waitingForCircleBody', { circle: translate(l, 'circles.thisCircle') });
      expect(shown, l).not.toContain('{circle}');
      expect(shown, l).toContain(translate(l, 'circles.thisCircle'));
    }
    expect(translate('en', 'circles.waitingForCircleBody', { circle: translate('en', 'circles.thisCircle') }))
      .toMatch(/^You reset your password, so a member of this circle has been asked to confirm it's you\. It opens here once they do\. /);
  });
});

describe('nobody is asked to let in a member with no statement', () => {
  it('the question, its strings and its reason are gone; an inviter nobody here confirms stays', () => {
    const modal = read('components/MembershipQuestionModal.tsx');
    const confirmation = read('lib/membershipConfirmation.ts');
    expect(modal).not.toContain('letInOlderVersion');
    expect(modal).toContain("t('circles.letInUnconfirmedInviter', params)");
    expect(confirmation).not.toContain("'older-version'");
    expect(store).not.toContain("'older-version'");
    expect(confirmation).toContain("if (v.status === 'invalid' || v.status === 'statement-less') n++;");
    for (const { l, json } of locales) {
      expect(json.circles.letInOlderVersion, l).toBeUndefined();
      expect(json.circles.letInOlderVersionNoEmail, l).toBeUndefined();
      expect(json.circles.letInUnconfirmedInviter, l).toBeTruthy();
      expect(json.circles.letInTitle, l).toBeTruthy();
    }
  });
});

describe('two writes refused while this browser is behind say so', () => {
  it('sharing a place: it waits for the circle, then says it — not silence', () => {
    const modal = read('components/PlaceEditModal.tsx');
    const share = between(modal, 'const handleShareWithCircle = async', 'const handleUnshareFromCircle');
    // The wait is the store's own (the same function the runner calls); a
    // share that can't be kept comes back 'behind' and is said.
    expect(share).toContain('const shared = await placesStore.shareWithCircle(place.id, circleId);');
    expect(share).toContain("if (shared === 'behind' || shared === 'tooMany') setShareWaiting(");
    expect(share).not.toContain('Missing target circle key');
    const places = read('stores/places.ts');
    const fn = between(places, 'const shareWithCircle = async', 'const unsharePlaceFromCircle = async');
    expect(fn).toContain('if (!(await awaitCircleKey(circleId, run ? [] : catchUpDelays()))) {');
    expect(fn).toContain("return kept ? 'tooMany' : 'behind';");
    expect(modal).toContain('<Show when={shareWaiting()}>');
    expect(modal).toContain("t('circles.notDoneWaitingToSync')");
  });

  it('an inactivity alert: the same line, never key talk', () => {
    const alerts = read('stores/alerts.ts');
    const create = between(alerts, 'const createInactivityAlert = async', 'const createRule = async');
    // The wait is the store's own (the same function the runner calls); an
    // alert that can't be kept is refused with the interim line.
    expect(create).toContain('if (!(await awaitCircleKey(params.circleId, run ? [] : catchUpDelays()))) {');
    expect(create).toContain('setError(kept ? tooManyText(params.circleId) : WAITING_TO_SYNC);');
    expect(create).toContain('throw new Error(WAITING_TO_SYNC);');
    expect(create).not.toMatch(/circle key not available|Circle key not found/i);
    expect(store).toContain(`export const WAITING_TO_SYNC =\n  "Not done: this browser is still waiting to sync this circle's settings from another member.";`);
  });
});

describe('an inviter who can no longer invite', () => {
  it('the pass takes its own pending invitations as withdrawn once the roster says it is no owner or admin', () => {
    const pass = between(store, 'const confirmRoster = ', 'const requestMemberUpdate');
    expect(pass).toContain('if (listedRole && !isOwnerOrAdmin(listedRole)) {');
    expect(pass).toContain('const gone = withdrawOwnPending(t, entries);');
    const confirmation = read('lib/membershipConfirmation.ts');
    const fn = between(confirmation, 'export function withdrawOwnPending', 'export function recordConfirmations');
    expect(fn).toContain('if (held.has(id) || (rec.userId && listed.has(rec.userId))) continue;');
    expect(fn).toContain('forgetInvitee(trust, id);');
  });
});
