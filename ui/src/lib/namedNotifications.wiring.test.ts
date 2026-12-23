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
 * Names in notifications on the web, where they are wired in. Source-reading,
 * like memberVerification.wiring.test.ts: App.tsx and the map page render
 * under a DOM this suite doesn't have. The behaviour behind each line is
 * tested in stores/circles.notificationNames.test.ts,
 * stores/notifications.named.test.ts, stores/needsAttention.test.ts and
 * lib/notificationCopy.test.ts.
 */

const SRC = resolve(__dirname, '..');
const read = (file: string) => readCode(resolve(SRC, file));

describe('one name map for every circle, for the place-alert evaluator too', () => {
  it('the evaluator names people from every circle\'s confirmed roster, not from members()', () => {
    const app = read('App.tsx');
    expect(app).toContain('displayNameFor: (userId) => circlesStore.memberNameAnywhere(userId),');
    expect(app).toContain('isMemberOfCircle: (circleId, userId) => circlesStore.isMemberOfCircle(circleId, userId),');
    // members() holds one circle, and nothing on the map page fills it: read from there, every
    // crossing would say "A member".
    expect(app).not.toContain('circlesStore.members()');
  });
});

describe('the bell and the toasts', () => {
  it('App.tsx wires the names and the click listener once, at module scope', () => {
    const app = read('App.tsx');
    expect(app).toContain('\nconfigureNamedNotifications();\n');
    expect(app).toContain('\nlistenForAttentionClicks();\n');
  });

  it('a needs-attention row is named from what the page holds, so its toast needs no request', () => {
    const wiring = read('stores/namedNotifications.ts');
    expect(wiring).toContain('    attentionFactsNow,\n');
    const now = wiring.slice(wiring.indexOf('function attentionFactsNow('), wiring.indexOf('export function configureNamedNotifications('));
    expect(now).not.toMatch(/await|resolveMemberName|apiGet|refresh\(/);
  });

  it('the toast path asks the same cross-path claim the service worker does', () => {
    const wiring = read('stores/namedNotifications.ts');
    expect(wiring).toContain('claimPlaceCrossing: (placeId, userId, isArrival) => claimServerPlaceCrossing(placeId, userId, isArrival),');
  });

  it('circle names are the ones this page could read, never the "Locked circle" placeholder', () => {
    const wiring = read('stores/namedNotifications.ts');
    expect(wiring).toContain('circleName: (circleId) => knownCircleName(circleId) ?? null,');
    expect(read('components/NeedsAttentionBanner.tsx')).toContain('knownCircleName(alert.circleId)');
    expect(wiring).not.toContain('circlesStore.circles()');
  });

  it('the bell and the toasts show the named words, not the row\'s own', () => {
    const bell = read('components/NotificationCenter.tsx');
    const toast = read('components/ToastContainer.tsx');
    expect(bell).toContain('const facts = () => notificationsStore.factsFor(notification);');
    expect(bell).toContain('notificationCopy(t, notification, facts())');
    expect(toast).toContain('notificationCopy(t, toast.notification, notificationsStore.factsFor(toast.notification))');
    for (const [name, src] of [['NotificationCenter', bell], ['ToastContainer', toast]]) {
      expect(src, name).not.toMatch(/\{(notification|toast\.notification)\.(title|body)\}/);
    }
  });
});

describe('when a crossing happened', () => {
  it('its sealed time is opened with the circle\'s keys under its own field tag', () => {
    const wiring = read('stores/namedNotifications.ts');
    expect(wiring).toContain("openOccurredAt: (circleId, blob) => openSealedField(circleId, blob, 'occurred_at')?.text ?? null,");
  });

  it('the bell shows the row\'s time by the one rule, never the server\'s directly', () => {
    const bell = read('components/NotificationCenter.tsx');
    expect(bell).toContain('formatTime(rowTime(notification, facts()))');
    expect(bell).not.toContain('createdAt');
  });
});

describe('the "needs attention" banner', () => {
  it('opens alerts by the rules: the version that opened each field, the key in use, and a bounded key read', () => {
    const wiring = read('stores/namedNotifications.ts');
    expect(wiring).toContain('return decryptDataV2Opened(circleId, blob, fieldTag);');
    expect(wiring).toContain('activeVersion: (circleId) => getActiveKeyVersion(circleId),');
    expect(wiring).toContain('isShownMember: (circleId, userId) => circlesStore.isMemberOfCircle(circleId, userId),');
    expect(wiring).toContain('const KEY_READ_GAP_MS = 60_000;');
    expect(wiring).toContain('readKeys: readKeysBounded,');
  });

  it('the map page mounts the banner, takes the ?sos= link, and shows only an open, genuine alert', () => {
    const map = read('pages/MapView.tsx');
    expect(map).toContain('<NeedsAttentionBanner onViewOnMap={viewAttentionOnMap} />');
    expect(map).toContain('notificationsStore.init();\n    needsAttentionStore.takeLink();');
    expect(map).toContain("if (alert?.point && (alert.verdict === 'alarming' || alert.verdict === 'quiet')) viewAttentionOnMap(alert);");
    // The label is text, never HTML: a name is whatever a member typed.
    expect(map).toContain('text.textContent = lines[0];');
    expect(map).toContain('more.textContent = line;');
    const label = map.slice(map.indexOf('const lines = attentionPinLines('), map.indexOf('attentionMarker = new maplibregl.Marker('));
    expect(label.length).toBeGreaterThan(0);
    expect(label).not.toContain('innerHTML');
  });

  it('sign-out drops the opened alerts with the other per-session location state', () => {
    const locations = read('stores/locations.ts');
    expect(locations).toMatch(/clearPlaceAlertState\(\);\n\s*needsAttentionStore\.clear\(\);/);
  });

  it('the service worker still offers no buttons on the notification: only the page acknowledges', () => {
    const sw = readCode(resolve(SRC, '../public/sw.js'));
    expect(sw).toMatch(/case 'sos':\n\s*case 'emergency':\n\s*return \[\];/);
  });
});
