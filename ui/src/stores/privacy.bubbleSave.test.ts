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

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resolve } from 'node:path';

/**
 * Switching approximate position on and then pressing Save must not switch it
 * back off.
 *
 * PrivacySettingsModal keeps its own copy of the settings as form state, and its
 * Save button posts that whole object. `bubbleEnabled` is derived: the server
 * has no such column, and approximate position is `sharing_mode =
 * 'approximate'`. If `handleSetBubble` mirrored only `bubbleEnabled`, the save
 * that follows would carry `sharing_mode: 'exact'`, `updateSettings` lets an
 * explicit partial win the merge, and the server would go back to exact sharing.
 * The same in reverse.
 *
 * The two are moved together by `bubbleModePatch`, and these assert the
 * whole sequence a user performs: toggle, then Save.
 */

const { apiGetMock, apiPutMock, apiPostMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
  apiPostMock: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPut: apiPutMock,
  apiPost: apiPostMock,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

import { privacyStore, bubbleModePatch, type PrivacySettings } from './privacy';
import { readCode } from '../lib/readCode.fixture';

const CIRCLE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

/** The body of the Nth PUT to the settings route. */
const putBody = (n: number) => apiPutMock.mock.calls[n][1] as Record<string, unknown>;

describe('a bubble toggle survives the Save that follows it', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    apiPutMock.mockReset();
    apiPostMock.mockReset();
    apiPutMock.mockResolvedValue({ success: true, data: {} });
    apiPostMock.mockResolvedValue({ success: true, data: {} });
    // The server's answer before anything is touched: exact sharing.
    apiGetMock.mockResolvedValue({ success: true, data: { sharing_mode: 'exact' } });
  });

  it('turning the bubble ON and pressing Save still sends approximate', async () => {
    // The dialog opens and loads. This is the form state it holds.
    let form: PrivacySettings = (await privacyStore.fetchSettings(CIRCLE))!;
    expect(form.sharingMode).toBe('exact');

    // The user flips the switch: the store posts, and the modal mirrors the
    // same patch into its form state.
    await privacyStore.setBubbleMode(CIRCLE, true, form.approximateRadiusMiles);
    form = { ...form, ...bubbleModePatch(true, form.approximateRadiusMiles) };

    // The user presses Save, which posts the whole form.
    await privacyStore.updateSettings(CIRCLE, form);

    expect(apiPutMock).toHaveBeenCalledTimes(2);
    expect(putBody(0).sharing_mode).toBe('approximate');
    expect(putBody(1).sharing_mode).toBe('approximate');
  });

  it('turning the bubble OFF and pressing Save still sends exact', async () => {
    apiGetMock.mockResolvedValue({
      success: true,
      data: { sharing_mode: 'approximate', approximate_radius_miles: 3 },
    });

    let form: PrivacySettings = (await privacyStore.fetchSettings(CIRCLE))!;
    expect(form.bubbleEnabled).toBe(true);

    await privacyStore.setBubbleMode(CIRCLE, false, form.approximateRadiusMiles);
    form = { ...form, ...bubbleModePatch(false, form.approximateRadiusMiles) };

    await privacyStore.updateSettings(CIRCLE, form);

    expect(putBody(0).sharing_mode).toBe('exact');
    expect(putBody(1).sharing_mode).toBe('exact');
  });

  /**
   * The negative control: mirroring `bubbleEnabled` alone into the form.
   */
  it('mirroring bubbleEnabled alone is what reverted the setting', async () => {
    let form: PrivacySettings = (await privacyStore.fetchSettings(CIRCLE))!;

    await privacyStore.setBubbleMode(CIRCLE, true, form.approximateRadiusMiles);
    form = { ...form, bubbleEnabled: true }; // only the derived field

    await privacyStore.updateSettings(CIRCLE, form);

    expect(putBody(0).sharing_mode).toBe('approximate');
    expect(putBody(1).sharing_mode).toBe('exact'); // reverted, with no error shown
  });

  it('clears the blur deadline when the bubble goes off', async () => {
    // A stale `approximate_until` left on a row that is no longer approximate is
    // a deadline for a state that has ended.
    expect(bubbleModePatch(false).approximateUntil).toBeNull();
    // And a blur with no duration holds until it is switched off, rather than
    // lapsing back to exact with nothing shown to the user.
    expect(bubbleModePatch(true, 3).approximateUntil).toBeNull();
  });

  it('clamps the radius to the 1-25 miles the server validates', () => {
    expect(bubbleModePatch(true, 99).approximateRadiusMiles).toBe(25);
    expect(bubbleModePatch(true, 0).approximateRadiusMiles).toBe(1);
    expect(bubbleModePatch(true, 3).approximateRadiusMiles).toBe(3);
  });
});

/**
 * The modal is a .tsx component and there is no component-test harness in this
 * package, so these read it as source. Both properties are about a call that
 * must be there: the failure is silent, so nothing else catches it.
 */
describe('PrivacySettingsModal checks what the server said', () => {
  const SRC = readCode(resolve(__dirname, '../components/PrivacySettingsModal.tsx'));

  /** One handler's body, comments stripped: the comments name these calls. */
  const handler = (name: string) => {
    const start = SRC.indexOf(`const ${name} = async`);
    expect(start, `${name} is gone from PrivacySettingsModal`).toBeGreaterThan(-1);
    const end = SRC.indexOf('\n  };', start);
    return SRC.slice(start, end)
      .split('\n')
      .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
      .join('\n');
  };

  it('applies the shared bubble patch rather than mirroring one field', () => {
    expect(handler('handleSetBubble')).toContain('bubbleModePatch(');
  });

  it('checks the result of resuming, like it checks the result of blurring', () => {
    // `resumeSharing` can 400: a `primary_device_id` pointing at a device that
    // has since been deactivated is rejected outright, and the whole PUT goes
    // with it. Setting the local state regardless would show "sharing" to
    // somebody the server is still hiding.
    expect(handler('handleResume')).toContain('result.success');
  });
});
