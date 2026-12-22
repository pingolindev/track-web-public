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
import { resolve } from 'path';
import { readCode } from './readCode.fixture';

/**
 * Where the app hands its circles to the refresh records. Source-reading, like
 * keyPresenceGates.test.ts: these calls sit in flows that need a server to
 * run, and what regresses is one of them going missing.
 */

const SRC = resolve(__dirname, '..');
const read = (file: string) => readCode(resolve(SRC, file));

describe('the refresh records wired into the app', () => {
  it('App wires them: the account, the roster pass\'s members, the access request, a pass when one is wanted, what waited', () => {
    const app = read('App.tsx');
    expect(app).toContain('configureRefreshRecords({');
    expect(app).toContain('membersOf: (circleId) => circlesStore.recordMembersOf(circleId),');
    expect(app).toContain('judgeRoster: (circleId) => circlesStore.judgeRosterForRecords(circleId),');
    expect(app).toContain('imported: (reports) => {\n    circlesStore.noteRecordsImported(reports);\n    circlesStore.sendOwedNames();\n    kickPendingChanges(\'records\');\n    avatarsStore.keysImported(reports.keys());\n  },');
  });

  it('a join takes the key import (the new circle\'s key chain) before its name goes, or is owed', () => {
    const store = read('stores/circles.ts');
    expect(store).toContain('await fetchCircles();\n      await ensureCircleKey(circleId, { force: true }).catch(() => false);');
    expect(store).toContain('if (authStore.user()?.minor) setLocationChoiceCircle(circleId);\n      await uploadEncryptedDisplayName(circleId);\n      return { success: true };');
  });

  it('every key import from the server is followed by the records read, awaited', () => {
    const heal = read('lib/circleKeyHeal.ts');
    expect(heal).toContain('await importRefreshRecords(links).catch(');
  });

  it('the circle list\'s own key import runs the records read while a listed circle waits for it', () => {
    const store = read('stores/circles.ts');
    expect(store).toContain('if (anyUndecided(items.map((c) => c.id))) {\n        await importRefreshRecords().catch(');
  });

  it('a circle created here takes its genesis as its first record, or, made without one, is known to have no records if its id is new here; a known id is refused first', () => {
    const store = read('stores/circles.ts');
    expect(store).toContain("if (!finalizeNewCircle(creationData.tempCircleId, circleId)) {");
    expect(store).toContain("throw new Error('The circle could not be created.');\n      }\n      const newHere = !circles().some((c) => c.id === circleId);\n      if (genesis) {");
    expect(store).toContain("        if (!records!.takeGenesis(circleId, genesis)) console.warn(");
    expect(store).toContain("        refreshKeyViews([circleId]);\n      } else if (newHere) {");
    expect(store).toContain('        noteCircleCreatedWithoutRecords(circleId);\n      }');
    expect(store.match(/noteCircleCreatedWithoutRecords\(/g)?.length, 'the one call, guarded').toBe(1);
    expect(store.match(/\.takeGenesis\(/g)?.length, 'the one take').toBe(1);
  });

  it('the store\'s create is the only one: MapView\'s create button opens the modal, which calls it', () => {
    const map = read('pages/MapView.tsx');
    expect(map).toContain('<CreateCircleModal');
    for (const gone of ['prepareCircleCreation', 'finalizeNewCircle', 'finalizeCircleCreation(', 'noteCircleCreatedWithoutRecords']) {
      expect(map, gone).not.toContain(gone);
    }
    expect(read('components/CreateCircleModal.tsx')).toContain('await circlesStore.createCircle(circleName, noticeVersion');
  });

  it('the transfer dialog asks first; on a circle with records it says when the hand-over finishes on its own, or wasn\'t sent', () => {
    const modal = read('components/TransferOwnershipModal.tsx');
    expect(modal).not.toContain('notOnWeb');
    expect(modal).toContain("} else if (result.errorKey === 'willFinish') {\n      setWillFinish(true);\n    } else if (result.errorKey === 'notNow') {\n      setError(t('transferOwnership.notNow'));");
    expect(modal).toContain("<p class=\"hint-text\">{t('transferOwnership.willFinish')}</p>");
    expect(modal).toContain('<Show when={!willFinish()}>\n        <Show when={!showConfirm()} fallback={');
  });

  it('after a pass, a circle with records delivers by the records; one undecided, nobody; any other by its trust records alone; no engine, nobody', () => {
    const store = read('stores/circles.ts');
    expect(store).toContain('for (const d of deliveriesFor(pass)) {');
    expect(store).toContain("const records = refreshRecords();\n    if (!records) return [];");
    // Nobody on any circle while the trust records can't be read or kept here.
    expect(store).toContain("if (trustStrict(pass.device.me, pass.circleId)) return [];\n    const kind = records.sealingDecision(pass.circleId).kind;\n    if (kind === 'legacy') return planDeliveries(pass.device, pass.entries, pass.result, pass.trust);\n    if (kind === 'unknown') return [];");
    expect(store).toContain("const answer = records.refreshEligibility(pass.circleId, membersOfPass(pass), 'deliver', pass.device.nowSecs);\n    if (!answer.ok) return [];\n    return planRecordedDeliveries(");
  });

  it('a roster pass imports again, with its members', () => {
    const store = read('stores/circles.ts');
    expect(store).toContain('lastPass.set(circleId, pass);\n    raiseQuestions(pass);\n    importAfterRosterPass();');
  });

  it('the sync-error line: shown while a kept record can\'t be read or a sign-in is needed, its one button signs out, and this browser\'s sign-out marks the next sign-in', () => {
    const auth = read('stores/auth.ts');
    // First, only that the page still holds the account signed in: a page of
    // another account signs nobody out and marks nothing.
    expect(auth).toContain("logout: async () => {\n    if ((await checkSignedInAccount()) === 'other') return;\n    markSignedOutHere(user()?.id);");
    const banner = read('components/SyncErrorBanner.tsx');
    expect(banner).toContain('<Show when={syncErrorShown()}>');
    expect(banner).toContain("{t('sync.error')}");
    expect(banner).toContain('onClick={() => void authStore.logout()}');
    expect(banner).toContain("{t('auth.signOut')}");
    expect(read('pages/MapView.tsx')).toContain('<HistoryExpiryBanner />\n        <SyncErrorBanner />');
  });
});
