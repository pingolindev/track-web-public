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
import { readCode } from '../lib/readCode.fixture';

/**
 * The membership tick runs at lib/membershipPoll's rhythm (tested there),
 * through refreshWhileVisible, and stops with the page. The page has no DOM
 * in these tests, so these pin how it uses them.
 */

const page = readCode(join(__dirname, 'MapView.tsx'));

describe('the membership poll on the page', () => {
  it('is started at the shared rhythm, once', () => {
    expect(page).toContain("import { LockedKeyImports, MEMBERSHIP_POLL } from '../lib/membershipPoll';");
    expect(page).toContain(
      'if (!stopMembershipPoll) stopMembershipPoll = refreshWhileVisible(() => void membershipTick(), MEMBERSHIP_POLL);',
    );
    expect(page.match(/membershipTick\(\)/g)?.length).toBe(1);
  });

  it('has no timer of its own left', () => {
    expect(page).not.toContain('MEMBERSHIP_POLL_MS');
    expect(page).not.toContain('membershipPollId');
  });

  it('asks for the keys of a locked circle only when the rule says, and counts only an answered import', () => {
    const tick = page.slice(page.indexOf('const membershipTick = async () => {'), page.indexOf('const listReads = circleListReads();'));
    expect(tick).toContain('const lockedRows = items.filter((c) => !hasCircleKeyInUse(c.id));');
    expect(tick).toContain(
      'if (lockedImports.due(lockedRows, Date.now())) {\n' +
        '        const outcome = await importCircleKeysFromServer().catch(() => undefined);\n' +
        '        if (outcome?.lookupOk) lockedImports.imported(lockedRows, Date.now());\n' +
        '      }',
    );
    expect(tick.match(/importCircleKeysFromServer\(/g)?.length).toBe(1);
    expect(page).toContain('const lockedImports = new LockedKeyImports();');
  });

  it('stops with the page', () => {
    expect(page).toContain('stopMembershipPoll?.();\n    stopMembershipPoll = null;');
  });
});
