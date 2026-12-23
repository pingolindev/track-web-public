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
import { join } from 'node:path';
import { readCode } from '../lib/readCode.fixture';

/**
 * Where the privacy zones are wired: dropped with the keys at every sign-out,
 * opened from Track settings and from the map's menu, and the dialog's few
 * rules that a store test can't see.
 */
const SRC = join(__dirname, '..');
const read = (rel: string) => readCode(join(SRC, rel));
const between = (src: string, a: string, b: string) => {
  const i = src.indexOf(a);
  expect(i, a).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf(b, i + a.length));
};

describe('privacy zones wiring', () => {
  it('stores/auth drops the zones wherever it drops the tab\'s state, and the store imports neither the account nor the circles', () => {
    const auth = read('stores/auth.ts');
    expect(between(auth, 'function forgetTabState(): void {', '\n}')).toContain('privacyZonesStore.reset();');
    expect(between(auth, 'clearLocalState: () => {', '\n  },')).toContain('privacyZonesStore.reset();');
    expect(read('stores/privacyZones.ts')).not.toMatch(/from '\.\/(auth|circles)'/);
  });

  it('seals and opens with exactly the phones\' arguments: the nil circle id and the tag "privacy_zones"', () => {
    const store = read('stores/privacyZones.ts');
    expect(store).toContain("export const PRIVACY_ZONES_FIELD_TAG = 'privacy_zones';");
    expect(store).toContain('seal: (json) => encryptDataV2(SELF_CIRCLE_ID, json, PRIVACY_ZONES_FIELD_TAG),');
    const open = between(store, 'open: (sealed) => {', '\n  },');
    expect(open).toContain('decryptDataV2Opened(SELF_CIRCLE_ID, sealed, PRIVACY_ZONES_FIELD_TAG);');
    expect(open).toContain('keyInUse: isCurrentKeyVersion(SELF_CIRCLE_ID, keyVersion)');
    expect(store).toContain('canSeal: () => hasSelfKey(),');
    expect(read('lib/crypto.ts')).toContain("export const SELF_CIRCLE_ID = '00000000-0000-0000-0000-000000000000';");
  });

  it('Track settings and the map\'s menu open it; Escape closes it with focus outside', () => {
    const page = read('pages/MapView.tsx');
    expect(page).toContain("<span>{t('privacyZones.title')}</span>");
    expect(page).toContain("{t('privacyZones.makeHere')}");
    expect(between(page, 'const handleContextPrivacyZone = () => {', '\n  };')).toContain('setPrivacyZoneStartAt({ lat: target.lat, lng: target.lng });');
    expect(page).toContain('[showPrivacyZonesModal, setShowPrivacyZonesModal],');
    expect(page).toContain('<PrivacyZonesModal');
  });

  it('the dialog: a list never read is not "no zones", a new zone keeps one id, edits go through the store', () => {
    const modal = read('components/PrivacyZonesModal.tsx');
    const unread = between(modal, '<Match when={zones() === null}>', '</Match>');
    expect(unread).toContain("t('privacyZones.notLoaded')");
    expect(unread).not.toContain("t('privacyZones.empty')");
    expect(modal).toContain('const id = props.draft.id ?? newZoneId();');
    expect(modal).toContain('privacyZonesStore.save((list) => upsertZone(list, zone))');
    expect(modal).toContain('privacyZonesStore.save((list) => deleteZone(list, doomed))');
    // Taking the browser's position sends nothing by itself.
    expect(between(modal, 'const useCurrentLocation = () => {', '\n  };')).not.toMatch(/api|fetch|store/i);
  });
});
