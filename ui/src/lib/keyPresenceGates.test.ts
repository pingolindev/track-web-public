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
import { readdirSync } from 'fs';
import { resolve } from 'path';
import { codeMatches, readCode } from './readCode.fixture';

/**
 * Which key-presence gate each personal-slot site asks.
 *
 * `hasCircleKeyInUse` is the key in use: what a write seals, wraps or publishes
 * under. `hasCircleKey` is any key held, a retired personal key or an older
 * circle version included: what a read may open with, since every decrypt tries
 * them all. A read gated on the first skips pre-reset personal data in a load
 * that holds only retired keys (the export then writes "[encrypted - key
 * unavailable]"). A write gated on the second would try to seal under nothing.
 *
 * The names are the SDK's: `has_circle_key` reads, and
 * `has_circle_key_in_use` writes, so one name means the same gate on every
 * platform.
 *
 * Source-reading, like noManualSteps.test.ts: what regresses is somebody
 * swapping one gate for the other at one of these lines.
 */

const SRC = resolve(__dirname, '..');
const read = (file: string) => readCode(resolve(SRC, file));

const READS: Array<[string, string]> = [
  ['lib/exportDecrypt.ts', 'if (p.wrapped_key && p.wrapped_key_nonce && hasCircleKey(SELF_CIRCLE_ID)) {'],
  ['lib/restoreExport.ts', 'if (!hasCircleKey(keyId)) return null;'],
  ['stores/checkIns.ts', 'const canDecrypt = hasCircleKey(keyId);'],
  ['stores/locations.ts', "if (!hasCircleKey(SELF_CIRCLE_ID)) {\n      console.log('[LocationsStore] No self key available');"],
  ['stores/places.ts', 'if (!hasCircleKey(wrapTarget)) {'],
  ['stores/places.ts', 'if (placeKey === null && !hasCircleKey(keyId)) {'],
  ['stores/placeAlerts.ts', 'const keyId = getKeyIdForPlace(placeId);\n    if (hasCircleKey(keyId)) {'],
  ['stores/destinations.ts', 'const canDecrypt = hasCircleKey(response.circle_id);'],
  // A circle's reads use the read gate too. With refresh records the key in
  // use can be absent while keys are held (nothing kept and no import yet in
  // this load; a recorded circle whose accepted version isn't held), and every
  // one of these only decrypts.
  ['stores/locations.ts', "if (!hasCircleKey(circleId)) {\n      console.warn('[LocationsStore] No circle key available for:', circleId);"],
  // A name Pingolin hid is not opened at all; any other is opened with any key held.
  ['stores/circles.ts', "if (c.name_withheld) {\n          name = shownCircleName(c);\n        } else if (c.encrypted_name && hasCircleKey(c.id)) {"],
  ['stores/circles.ts', "if (c.encrypted_name && hasCircleKey(c.id)) {\n                try {\n                  name = decryptDataV2(c.id,"],
  ['stores/circles.ts', "if (m.encrypted_display_name && hasCircleKey(circleId)) {\n      try {\n        return decryptDataV2(circleId, m.encrypted_display_name, 'display_name');"],
  ['stores/placeAlerts.ts', 'for (const circleId of sharedCircles) {\n      if (!hasCircleKey(circleId)) continue;'],
  ['stores/alerts.ts', 'const keyId = getKeyId(response.circle_id);\n    const canDecrypt = hasCircleKey(keyId);'],
  ['stores/alerts.ts', 'const canDecrypt = hasCircleKey(response.circle_id);'],
  ['pages/MapView.tsx', 'const wasReset = circleItems.some((c: CircleApiResponse) => !hasCircleKey(c.id) && !!c.encrypted_circle_key)'],
  ['pages/MapView.tsx', "const locked = !hasCircleKey(c.id);\n      let name = locked ? t('circles.lockedName') : t('circles.nameUnavailable');"],
  ['pages/MapView.tsx', "if (!hasCircleKey(circleId)) {\n            console.warn('[MapView] No circle key available for decryption');\n            continue;"],
  ['pages/MapView.tsx', "if (m.encrypted_display_name && hasCircleKey(circleId)) {\n          try {\n            memberName = decryptDataV2(circleId, m.encrypted_display_name, 'display_name');"],
  ['pages/MapView.tsx', "if (!hasCircleKey(circleId)) {\n        console.warn('[History] No circle key available for decryption');"],
  ['pages/MapView.tsx', "if (circle && !hasCircleKey(circle)) {\n      console.log('[MapView] Skipping places fetch - circle key not available yet');"],
  ['pages/MapView.tsx', 'if (!circle || !hasCircleKey(circle)) return;\n    destinationsStore.fetchCircleDestinations(circle)'],
  // A picture's key: a circle's wrap opens with the key held at the version it
  // names, the owner's with any personal key held, the retired ones included.
  ['lib/crypto.ts', 'export function unwrapAvatarKeyForCircle(\n  circleId: string, keyVersion: number, ownerUserId: string, avatarId: string, nonce: Uint8Array, wrapped: Uint8Array,\n): string {\n  const id = avatarCircleId(circleId);\n  const key = keyVersion >= 1 ? circleKeyVersions.get(id)?.get(keyVersion) : undefined;'],
  ['lib/crypto.ts', 'export function unwrapAvatarKeyForSelf(ownerUserId: string, avatarId: string, nonce: Uint8Array, wrapped: Uint8Array): string {\n  const aad = avatarWrapOwnerAad(canonicalId(ownerUserId), canonicalId(avatarId));\n  let refused: unknown = new Error(\'No personal key held\');\n  for (const key of liveReadKeys(SELF_CIRCLE_ID)) {'],
];

const WRITES: Array<[string, string]> = [
  // A circle's writes stay on the key in use: what a rotation, an eject, a
  // display name or a pending change seals, wraps or signs.
  ['stores/circles.ts', "if (!hasCircleKeyInUse(circleId)) {\n      throw new Error('Cannot rotate: no circle key');"],
  // An eject: the key in use, except an owner's or admin's eject from below on
  // a circle with records, which `ejectsFromBelow` decides once the circle's
  // version is read.
  ['stores/circles.ts', "if (!hasCircleKeyInUse(circleId) && rotationMode(circleId) !== 'recorded') {\n      return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };"],
  ['stores/circles.ts', 'const behind = !hasCircleKeyInUse(circleId) || getActiveKeyVersion(circleId) !== currentVersion;\n      const fromBelow = behind && ejectsFromBelow(circleId, currentVersion);\n      if (behind && !fromBelow) {'],
  ['stores/circles.ts', "if (!hasCircleKeyInUse(circleId)) {\n      namesOwed.add(circleId);\n      return;\n    }\n    namesOwed.delete(circleId);\n    try {\n      const encrypted = encryptDataV2(circleId, ownSealedName(), 'display_name');"],
  ['stores/circles.ts', "if (hasCircleKeyInUse(circleId)) void uploadEncryptedDisplayName(circleId);"],
  ['stores/pendingChanges.ts', 'holdsCurrent: (circleId) => hasCircleKeyInUse(circleId),'],
  // A share (the edit and create flows alike): the circle's key in use, awaited.
  ['stores/places.ts', 'if (!(await awaitCircleKey(circleId, run ? [] : catchUpDelays()))) {'],
  ['lib/restoreExport.ts', 'if (!hasCircleKeyInUse(SELF_CIRCLE_ID)) {'],
  ['stores/places.ts', "if (!hasCircleKeyInUse(SELF_CIRCLE_ID)) {\n        console.warn('[PlacesStore] migrate: no self-key');"],
  ['stores/places.ts', 'if (!hasCircleKeyInUse(sourceKeyId)) {'],
  // A picture's key, sealed by these two alone: `circleKeys` holds the key in
  // use (hasCircleKeyInUse asks whether it holds one), and nothing when behind.
  ['lib/crypto.ts', 'export function wrapAvatarKeyForCircle(circleId: string, avatarKeyHex: string, ownerUserId: string, avatarId: string): AvatarKeyWrap {\n  const id = avatarCircleId(circleId);\n  const key = circleKeys.get(id);\n  const keyVersion = getActiveKeyVersion(id);\n  if (!key || keyVersion === null) throw'],
  ['lib/crypto.ts', 'export function wrapAvatarKeyForSelf(avatarKeyHex: string, ownerUserId: string, avatarId: string): AvatarKeyWrap {\n  const key = circleKeys.get(SELF_CIRCLE_ID);\n  if (!key) throw'],
  // Which circles it is wrapped for, and under which version (lib/avatarShares, which also leaves out a circle that has moved on).
  ['stores/avatars.ts', 'const versionInUse = (circleId: string): number | null => (hasCircleKeyInUse(circleId) ? getActiveKeyVersion(circleId) : null);'],
];

describe('key-presence gates at the personal-slot sites', () => {
  it.each(READS)('%s reads with any key held: %s', (file, line) => {
    expect(read(file)).toContain(line);
  });

  it.each(WRITES)('%s writes only with the key in use: %s', (file, line) => {
    expect(read(file)).toContain(line);
  });

  it('the location rows decoder (web F) opens with every version held and asks no key-in-use gate', () => {
    const src = read('lib/locationRows.ts');
    expect(src).not.toContain('hasCircleKeyInUse');
    expect(src).toContain('opened = openLocationPayload(circleId, payload, personal ? null : userId);');
    expect(read('lib/crypto.ts')).toContain('function heldVersionsNewestFirst(circleId: string): Array<[number, Uint8Array]> {\n  return Array.from(circleKeyVersions.get(circleId)?.entries() ?? []).sort((a, b) => b[0] - a[0]);');
  });

  it('restoreExport decrypts under any key held in BOTH readers', () => {
    const src = read('lib/restoreExport.ts');
    expect(src.split('if (!hasCircleKey(keyId)) return null;').length - 1).toBe(2);
    expect(src).not.toContain('if (!hasCircleKeyInUse(keyId)) return null;');
  });

  it('the names are the SDK\'s: the READ gate is hasCircleKey, the WRITE gate hasCircleKeyInUse, and the old name is gone', () => {
    const crypto = read('lib/crypto.ts');
    expect(crypto).toContain('export function hasCircleKey(circleId: string): boolean {\n  return circleKeys.has(circleId) || (circleKeyChains.get(circleId)?.length ?? 0) > 0;');
    expect(crypto).toContain('export function hasCircleKeyInUse(circleId: string): boolean {\n  return circleKeys.has(circleId);');
    // A comment may name it; nothing may define, import or call it.
    const calls = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? calls(resolve(dir, e.name))
          : /\.(ts|tsx)$/.test(e.name) && codeMatches(resolve(dir, e.name), /\bholdsAnyCircleKey\s*[(,}]/)
            ? [resolve(dir, e.name)]
            : [],
      );
    expect(calls(SRC)).toEqual([]);
  });
});
