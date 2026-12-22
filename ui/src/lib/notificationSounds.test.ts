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
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  SOUND_DB, SOUND_KINDS, SILENT_FOLLOW_UPS, mutedFromRecord, recordFor, silentFor, soundKindOf, type SoundKind,
} from './notificationSounds';
import { PER_BROWSER_DATABASES } from './localState';
import { NOTIFICATION_CATEGORIES } from './notificationCategories';
import { readCode } from './readCode.fixture';

/**
 * Which kinds of notification play a sound in this browser. The kind table is the shared rule's
 * (sound-rule-vectors.json, pinned here as in both apps); the service worker carries its own copy,
 * which must stay the same.
 */

const VECTORS = join(__dirname, 'sound-rule-vectors.json');
const vectors = JSON.parse(readCode(VECTORS)) as {
  kinds: string[];
  kind_of_type: Record<string, string>;
};
const sw = readCode(join(__dirname, '..', '..', 'public', 'sw.js'));

describe('notification sounds: the shared rule', () => {
  it('reads the vectors track docs/notification-sounds wrote, byte for byte', () => {
    const digest = createHash('sha256').update(readFileSync(VECTORS)).digest('hex');
    expect(digest).toBe('b6112eb3b2b6ac4e78ca3ceef8ee49a926ab90946ae66f333854e9f7e47ff924');
  });

  it('every alert type has the kind the rule gives it, in any case; others have none', () => {
    for (const [type, kind] of Object.entries(vectors.kind_of_type)) {
      expect(soundKindOf(type)).toBe(kind);
      expect(soundKindOf(type.toUpperCase())).toBe(kind);
    }
    for (const type of ['sos_acknowledged', 'sos_resolved', 'privacy_resumed', '', 'unknown']) {
      expect(soundKindOf(type)).toBeNull();
    }
    expect(soundKindOf(undefined)).toBeNull();
    expect(SOUND_KINDS).toEqual(vectors.kinds);
  });

  it("the service worker's table is the rule's", () => {
    const context = vm.createContext({ self: { addEventListener: () => {} }, clients: {}, console });
    const table = vm.runInContext(`${sw}\n;SOUND_KIND_OF_TYPE`, context);
    expect(JSON.parse(JSON.stringify(table))).toEqual(vectors.kind_of_type);
  });

  it('each category row names its kind, and only Circle notifications is the alarm', () => {
    expect(NOTIFICATION_CATEGORIES.map((c) => c.soundKind).sort()).toEqual([...vectors.kinds].sort());
    const sos = NOTIFICATION_CATEGORIES.find((c) => c.soundKind === 'sos');
    expect(sos?.pushKey).toBeNull();
  });
});

describe('notification sounds: what is silent', () => {
  const muted = new Set<SoundKind>(['place_alert', 'check_in']);

  it('the follow-ups never sound; the alarm always does', () => {
    expect(SILENT_FOLLOW_UPS).toEqual(['sos_acknowledged', 'sos_resolved']);
    for (const type of SILENT_FOLLOW_UPS) expect(silentFor(type, new Set())).toBe(true);
    const everything = new Set<SoundKind>(SOUND_KINDS);
    for (const type of ['sos', 'sos_alert', 'emergency', 'SOS']) expect(silentFor(type, everything)).toBe(false);
  });

  it('a muted kind is silent, any other kind sounds', () => {
    expect(silentFor('place_alert_enter', muted)).toBe(true);
    expect(silentFor('missed_check_in', muted)).toBe(true);
    expect(silentFor('destination_arrival', muted)).toBe(false);
    expect(silentFor('circle_ownership_claim', muted)).toBe(false);
    expect(silentFor(undefined, muted)).toBe(false);
  });

  it('only a version-1 record counts, and never mutes the alarm or an unknown kind', () => {
    expect([...mutedFromRecord({ v: 1, muted: ['check_in', 'sos', 'gong', 3, 'destination'] })].sort())
      .toEqual(['check_in', 'destination']);
    expect(mutedFromRecord({ v: 2, muted: ['check_in'] }).size).toBe(0);
    expect(mutedFromRecord({ v: 1, muted: 'check_in' }).size).toBe(0);
    expect(mutedFromRecord(null).size).toBe(0);
    expect(recordFor(['member_joined', 'sos', 'place_alert'] as SoundKind[]))
      .toEqual({ v: 1, muted: ['place_alert', 'member_joined'] });
  });
});

describe('notification sounds: kept in this browser only', () => {
  it('the page and the service worker use one record: track-notification-sounds, prefs, mute', () => {
    expect(SOUND_DB).toBe('track-notification-sounds');
    expect(sw).toContain("idb.open('track-notification-sounds', 1)");
    expect(sw).toContain(".objectStore('prefs').get('mute')");
    const page = readCode(join(__dirname, 'notificationSounds.ts'));
    expect(page).toContain("const STORE = 'prefs';");
    expect(page).toContain("const KEY = 'mute';");
  });

  it('it goes at sign-out and with the account\'s per-browser data', () => {
    expect(PER_BROWSER_DATABASES).toContain(SOUND_DB);
    const auth = readCode(join(__dirname, '..', 'stores', 'auth.ts'));
    const wipe = auth.slice(auth.indexOf('  clearDurableArtifacts: () => {'), auth.indexOf('  checkAuth: async'));
    expect(wipe).toContain("indexedDB.deleteDatabase('track-notification-sounds')");
  });

  it('nothing about sounds is sent: the module and the dialog never call the server with it', () => {
    const page = readCode(join(__dirname, 'notificationSounds.ts'));
    expect(page).not.toMatch(/fetch\(|apiGet|apiPut|apiPost|sendBeacon/);
    const dialog = readCode(join(__dirname, '..', 'components', 'NotificationPreferencesModal.tsx'));
    const save = dialog.slice(dialog.indexOf('const savePreferences = async () => {'), dialog.indexOf('const updatePref'));
    expect(save).toContain('await writeMutedKinds(mutedKinds());');
    expect(dialog).not.toMatch(/mutedKinds\(\)[^;]*apiPut|apiPut[^;]*mutedKinds/);
  });
});
