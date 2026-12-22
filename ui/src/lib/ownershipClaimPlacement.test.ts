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
 * "Ask to take over this circle" lives on the owner's row in the roster.
 *
 * The request is about one specific person: it is sent to them, and it succeeds
 * only if they stay silent for two weeks. A full-width button above the member
 * list would name nobody; on the owner's row it reads as "this person", next to
 * the other per-member actions.
 *
 * Source assertions, like `buttonContrast.test.ts` and
 * `inviteAcceptRefresh.test.ts`: this suite runs on environment 'node' with no
 * jsdom and no solid testing library, so there is no DOM to query.
 */
const src = (p: string) => readCode(join(__dirname, '..', p));

describe('ask-to-take-over sits on the owner row', () => {
  const mapView = src('pages/MapView.tsx');
  const panel = src('components/OwnershipClaimPanel.tsx');

  /** The member-row block, from the roster's `<For>` to its close. */
  const memberRow = (() => {
    const start = mapView.indexOf('<For each={members()}>');
    return mapView.slice(start, mapView.indexOf('</For>', start));
  })();

  it('the trigger is inside the member row', () => {
    expect(memberRow).toContain('data-testid="ask-ownership-claim"');
  });

  /**
   * The `<Show when={...}>` that wraps the trigger.
   *
   * Anchored on the trigger and read backwards to the nearest `<Show when={`:
   * searching forwards from `member.role === 'owner'` finds the owner badge
   * first, which sits earlier in the same row and would let a missing gate pass.
   */
  const gate = (() => {
    const at = memberRow.indexOf('data-testid="ask-ownership-claim"');
    expect(at).toBeGreaterThan(-1);
    const before = memberRow.slice(0, at);
    return before.slice(before.lastIndexOf('<Show when={'));
  })();

  it('the trigger is gated on the row being the OWNER\'s', () => {
    expect(gate).toContain("member.role === 'owner'");
  });

  it('the trigger is hidden from the owner themselves', () => {
    // Claiming a circle you already own is meaningless, and the server refuses.
    expect(gate).toContain('!isOwnerOfSelectedCircle()');
  });

  it('the trigger is hidden while a claim is already live', () => {
    // Once a claim exists the panel above carries it, with refuse and withdraw.
    expect(gate).toContain('!ownershipClaimsStore.claimFor(');
  });

  it('the panel no longer renders a standalone ask button', () => {
    // Re-added there, it would leave two ways to do one thing.
    expect(panel).not.toContain('ownership-claim-open');
    expect(panel).not.toContain('Ask to take over this circle');
  });

  it('the panel still owns the explanation and the confirm', () => {
    // The two paragraphs about what a claim does (the owner is told, they can
    // refuse, two weeks of silence transfers it) must still be shown before
    // the request goes out.
    expect(panel).toContain('data-testid="ownership-claim-ask"');
    expect(panel).toContain('askOpen');
    expect(panel).toContain("<p>{t('ownershipClaim.askHowItWorks')}</p>");
    expect(JSON.parse(src('lib/i18n/locales/en.json')).ownershipClaim.askHowItWorks).toContain('two weeks, you become the owner');
    expect(panel).toContain('data-testid="open-ownership-claim"');
  });

  it('MapView drives the panel\'s confirm and closes it again', () => {
    expect(mapView).toMatch(/askOpen=\{askingOwnership\(\)\}/);
    expect(mapView).toMatch(/onAskClose=\{\(\)\s*=>\s*setAskingOwnership\(false\)\}/);
  });

  it('the label is a real i18n key, not hardcoded English', () => {
    expect(memberRow).toContain("t('circles.askToTakeOver')");
    const en = JSON.parse(src('lib/i18n/locales/en.json'));
    expect(en.circles.askToTakeOver).toBeTruthy();
  });
});
