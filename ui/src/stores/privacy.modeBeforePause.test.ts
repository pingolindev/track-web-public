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
import { join } from 'path';

/**
 * What a pause ends in, the mode held before it, as this store and the privacy
 * dialog read it. The JSON below is the privacy route's answer as the server
 * writes it (PrivacySettingsResponse: snake_case, `mode_before_pause` null
 * rather than absent, times by chrono's to_rfc3339), not this store's own type,
 * which would agree with any spelling of the field.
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

import { privacyStore } from './privacy';
import { readCode } from '../lib/readCode.fixture';

const CIRCLE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

/** GET /api/v1/privacy/circles/{id}, verbatim server shape: paused from approximate. */
const PAUSED_FROM_APPROXIMATE = `{
  "success": true,
  "data": {
    "id": "0f0f0f0f-1111-4222-8333-444455556666",
    "circle_id": "${CIRCLE}",
    "sharing_mode": "paused",
    "approximate_radius_miles": 7,
    "approximate_until": null,
    "paused_until": "2026-10-14T13:30:00.123456+00:00",
    "mode_before_pause": "approximate",
    "share_realtime": true,
    "share_history": true,
    "share_battery": true,
    "primary_device_id": null,
    "primary_device_pseudonym": null,
    "show_all_devices": false,
    "allow_alerts_on_me": true,
    "created_day_bucket": 20375,
    "updated_day_bucket": 20375
  }
}`;

/** The server's answer with some fields changed, or (`undefined`) left out. */
const answer = (changes: Record<string, unknown>) => {
  const body = JSON.parse(PAUSED_FROM_APPROXIMATE);
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete body.data[key];
    else body.data[key] = value;
  }
  return body;
};

const read = async (body: unknown) => {
  apiGetMock.mockResolvedValueOnce(body);
  const s = await privacyStore.fetchSettings(CIRCLE);
  expect(s, 'the read answered').not.toBeNull();
  return s!;
};

describe('the privacy object says what a pause ends in', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    apiPutMock.mockReset();
    apiPostMock.mockReset();
  });

  it('paused from approximate: the switch shows approximate, with the radius it comes back with', async () => {
    const s = await read(JSON.parse(PAUSED_FROM_APPROXIMATE));
    expect(s.sharingMode).toBe('paused');
    expect(s.modeBeforePause).toBe('approximate');
    expect(s.bubbleEnabled).toBe(true);
    expect(s.approximateRadiusMiles).toBe(7);
    expect(s.pausedUntil).toBe('2026-10-14T13:30:00.123456+00:00');
  });

  it('paused from exact: the switch shows off', async () => {
    const s = await read(answer({ mode_before_pause: 'exact' }));
    expect(s.modeBeforePause).toBe('exact');
    expect(s.bubbleEnabled).toBe(false);
  });

  it('an older server (no key) or a pause it did not record (null) ends exact', async () => {
    for (const s of [await read(answer({ mode_before_pause: undefined })), await read(answer({ mode_before_pause: null }))]) {
      expect(s.sharingMode).toBe('paused');
      expect(s.modeBeforePause).toBeNull();
      expect(s.bubbleEnabled).toBe(false);
    }
  });

  it('a row that is not paused is read as it is, whatever mode_before_pause says', async () => {
    const s = await read(answer({ sharing_mode: 'approximate', paused_until: null, mode_before_pause: 'exact' }));
    expect(s.modeBeforePause).toBeNull();
    expect(s.bubbleEnabled).toBe(true);
  });

  it("Resume takes the server's answer: back to approximate, with its radius", async () => {
    apiPostMock.mockResolvedValueOnce(
      answer({ sharing_mode: 'approximate', paused_until: null, mode_before_pause: null }),
    );
    const result = await privacyStore.resumeSharing(CIRCLE);
    expect(result.success).toBe(true);
    expect(result.settings).toMatchObject({
      sharingMode: 'approximate',
      bubbleEnabled: true,
      approximateRadiusMiles: 7,
      pausedUntil: null,
      modeBeforePause: null,
    });
    expect(privacyStore.getSettings(CIRCLE)).toEqual(result.settings);
  });
});

/**
 * The dialog's paused state. The component renders in a browser, not here, so
 * these pin its source, the way lib/inviteConsentGate.test.ts does.
 */
describe('while paused, the dialog shows what Resume brings back and does not let it change', () => {
  const dialog = readCode(join(__dirname, '..', 'components', 'PrivacySettingsModal.tsx'));
  const between = (from: string, to: string) => {
    const start = dialog.indexOf(from);
    expect(start, from).toBeGreaterThan(-1);
    const end = dialog.indexOf(to, start + from.length);
    expect(end, to).toBeGreaterThan(start);
    return dialog.slice(start, end);
  };

  it('the switch and the radius are disabled while paused, and say why', () => {
    const bubble = between('<div class="privacy-section-heading">\n            <h4>{t(\'circles.bubbleMode\')}</h4>', "<h4>{t('circles.pauseSharing')}</h4>");
    expect(bubble).toContain("<p class=\"hint-text\">{t('circles.bubbleWhilePaused')}</p>");
    // The switch is also off while a write is on its way; the radius is a form field.
    expect(bubble).toContain('disabled={isPausedNow() || isSaving()}');
    expect(bubble.match(/disabled=\{isPausedNow\(\)\}/g)?.length, 'the radius').toBe(1);
    // The switch shows the store's bubbleEnabled, which is what the pause ends in.
    expect(bubble).toContain('checked={settings().bubbleEnabled}');
  });

  it("Resume takes the server's answer for the pause and the mode, and nothing else", () => {
    const resume = between('const handleResume = async () => {', '\n  };');
    expect(resume).toContain('const back = result.settings;');
    expect(resume).toContain('sharingMode: back.sharingMode,');
    expect(resume).toContain('bubbleEnabled: back.bubbleEnabled,');
    expect(resume).toContain('approximateRadiusMiles: back.approximateRadiusMiles,');
    expect(resume).not.toContain("sharingMode: 'exact'");
  });
});
