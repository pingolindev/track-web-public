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

/**
 * A pause made in another tab while the privacy dialog is open must not be
 * undone by that dialog's Save. The PUT writes every column, so merging over
 * the row as this browser last read it would put mode=paused back to mode=exact
 * with paused_until cleared. The blur switch writes through the same store
 * method.
 *
 * So every write reads the row again first and merges over that; a row that
 * can't be read is not written. The dialog's half (Save sends only what was
 * changed in it) is lib/privacyStaleWrite.test.ts.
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
  formatApiError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { privacyStore, privacyFormEdits, PRIVACY_FORM_FIELDS, type PrivacySettings } from './privacy';

const CIRCLE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const row = (over: Record<string, unknown> = {}) => ({
  success: true,
  data: {
    sharing_mode: 'exact', share_realtime: true, share_history: true, share_battery: true,
    approximate_radius_miles: 5, approximate_until: null, paused_until: null, mode_before_pause: null,
    allow_alerts_on_me: true, show_all_devices: false, ...over,
  },
});
const PAUSED = { sharing_mode: 'paused', paused_until: '2026-10-15T13:34:37.645Z', mode_before_pause: 'exact' };
const put = () => apiPutMock.mock.calls.at(-1)![1] as Record<string, unknown>;

beforeEach(() => {
  apiGetMock.mockReset();
  apiPutMock.mockReset();
  apiPostMock.mockReset();
  apiPutMock.mockResolvedValue({ success: true, data: {} });
});

describe('a privacy write merges over the row as the server holds it now', () => {
  it('a pause made elsewhere since the last read survives a write of other fields', async () => {
    apiGetMock.mockResolvedValueOnce(row()); // what the dialog read when it opened
    await privacyStore.fetchSettings(CIRCLE);
    apiGetMock.mockResolvedValueOnce(row(PAUSED)); // paused in another tab meanwhile
    const result = await privacyStore.updateSettings(CIRCLE, { shareBattery: false });
    expect(result.success).toBe(true);
    expect(apiGetMock).toHaveBeenCalledTimes(2);
    expect(put()).toMatchObject({ sharing_mode: 'paused', paused_until: PAUSED.paused_until, share_battery: false });
  });

  it('the blur switch keeps a change made elsewhere to the other fields', async () => {
    apiGetMock.mockResolvedValueOnce(row());
    await privacyStore.fetchSettings(CIRCLE);
    apiGetMock.mockResolvedValueOnce(row({ allow_alerts_on_me: false, share_history: false }));
    await privacyStore.setBubbleMode(CIRCLE, true, 3);
    expect(put()).toMatchObject({ sharing_mode: 'approximate', approximate_radius_miles: 3, allow_alerts_on_me: false, share_history: false });
  });

  it('a row that can\'t be read is not written', async () => {
    apiGetMock.mockResolvedValueOnce({ success: false, error: 'Service unavailable', status: 503 });
    const result = await privacyStore.updateSettings(CIRCLE, { shareBattery: false });
    expect(result.success).toBe(false);
    expect(apiPutMock).not.toHaveBeenCalled();
  });

  it('no row yet (404): the server\'s defaults are the row, as for a read', async () => {
    apiGetMock.mockResolvedValueOnce({ success: false, error: 'Privacy settings not found for this circle', status: 404 });
    const result = await privacyStore.updateSettings(CIRCLE, { shareBattery: false });
    expect(result.success).toBe(true);
    expect(put()).toMatchObject({ sharing_mode: 'exact', paused_until: null, share_battery: false });
  });
});

describe('Save sends only what the person changed in the form', () => {
  const loaded = {
    sharingMode: 'exact', shareRealtime: true, shareHistory: true, shareBattery: true, bubbleEnabled: false,
    approximateRadiusMiles: 5, pausedUntil: null, approximateUntil: null, modeBeforePause: null,
    primaryDeviceId: null, showAllDevices: false, allowAlertsOnMe: true,
  } as PrivacySettings;

  it('the form\'s own fields that differ, and nothing else', () => {
    expect(privacyFormEdits(loaded, { ...loaded })).toEqual({});
    expect(privacyFormEdits(loaded, { ...loaded, shareBattery: false, approximateRadiusMiles: 3 }))
      .toEqual({ shareBattery: false, approximateRadiusMiles: 3 });
  });

  it('never the mode, a pause or a blur, even when the form holds them differently', () => {
    const form = { ...loaded, sharingMode: 'paused', pausedUntil: 'x', approximateUntil: 'y', bubbleEnabled: true, modeBeforePause: 'exact', primaryDeviceId: 'd' } as PrivacySettings;
    expect(privacyFormEdits(loaded, form)).toEqual({});
  });

  it('the form\'s fields are the ones it has controls for', () => {
    expect([...PRIVACY_FORM_FIELDS].sort()).toEqual(
      ['allowAlertsOnMe', 'approximateRadiusMiles', 'shareBattery', 'shareHistory', 'shareRealtime', 'showAllDevices'],
    );
  });
});
