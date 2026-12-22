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
 * Accepting an invite must reload the circle list the map renders from.
 *
 * `acceptReceivedInvite` ends with `circlesStore.fetchCircles()`, which makes
 * the accept path look complete. It is not, because there are two lists:
 *
 *   - `circlesStore.circles()`, read by modals and banners, and overwritten by
 *     MapView on every load via `replaceCircles`. `circlesStore.fetchCircles`
 *     runs only after that store's own actions.
 *   - MapView's own `circles()`, what the map, the circle picker and the
 *     members panel render.
 *
 * Refreshing only the first leaves the new circle invisible until a page
 * reload re-runs MapView's loader, so the modal's `onAccepted` callback is
 * wired to MapView's `fetchCircles`.
 *
 * Source assertions, like `buttonContrast.test.ts`: there is no DOM in this
 * suite (`environment: 'node'`, no jsdom, no solid testing library), and the
 * thing to protect is the wiring: the callback looks redundant and would be
 * easy to drop.
 */
const src = (p: string) => readCode(join(__dirname, '..', p));

describe('invite accept refreshes the list MapView renders', () => {
  const modal = src('components/ReceivedInvitesModal.tsx');
  const mapView = src('pages/MapView.tsx');

  it('the modal declares an onAccepted prop', () => {
    expect(modal).toMatch(/onAccepted\?:\s*\(\)\s*=>\s*void\s*\|\s*Promise<void>/);
  });

  it('the modal invokes onAccepted only on the success branch', () => {
    // Anchor on the success branch specifically: a call placed in the `finally`
    // would also match a naive "does it call onAccepted" test while reloading
    // the map after a failed accept.
    const accept = modal.slice(modal.indexOf('const handleAccept'));
    const body = accept.slice(0, accept.indexOf('const handleDecline'));
    const successBranch = body.slice(body.indexOf('if (result.success)'), body.indexOf('} else {'));
    expect(successBranch).toContain('props.onAccepted?.()');
  });

  it('the modal awaits onAccepted, so a failed reload is not reported as success', () => {
    expect(modal).toContain('await props.onAccepted?.()');
  });

  it('MapView passes its OWN fetchCircles, not the store\'s', () => {
    const tag = mapView.slice(mapView.indexOf('<ReceivedInvitesModal'));
    const props = tag.slice(0, tag.indexOf('/>'));
    expect(props).toContain('onAccepted=');
    // It hands back MapView's own read, so the modal's await waits for it. A join
    // first marks the list reads already under way, so the body may say so.
    expect(props).toMatch(/onAccepted=\{\(\)\s*=>\s*(?:fetchCircles\(\)|\{\s*listReads\.joined\(\);\s*return fetchCircles\(\);\s*\})\}/);
    // The store's copy is the one that does NOT drive the map.
    expect(props).not.toContain('circlesStore.fetchCircles');
  });

  it('MapView still owns a fetchCircles for that callback to reach', () => {
    expect(mapView).toContain('const fetchCircles = async ()');
  });
});

/**
 * Joining a circle must also publish your encrypted display name.
 *
 * Two paths join a circle on web: createCircle, and accepting from the
 * received-invites list. Both upload the member's encrypted display name,
 * as track-android's acceptInvite does.
 *
 * Nothing else uploads it, so a member who joined without it would have a
 * NULL encrypted_display_name for the life of the membership, and every
 * other member would see them as the generic "Member".
 */
describe('accepting an invite publishes the display name', () => {
  const store = src('stores/circles.ts');

  const acceptBody = (() => {
    const start = store.indexOf('const acceptReceivedInvite');
    return store.slice(start, store.indexOf('const declineReceivedInvite', start));
  })();

  it('uploads the display name for the joined circle', () => {
    expect(acceptBody).toContain('uploadEncryptedDisplayName(circleId)');
  });

  it('captures the circleId from the invite, since the accept response omits it', () => {
    expect(acceptBody).toMatch(/const invite = receivedInvites\(\)\.find\(/);
    expect(acceptBody).toContain('const circleId = invite?.circleId;');
  });

  it('uploads AFTER fetchCircles, which is what imports the key', () => {
    // uploadEncryptedDisplayName returns early unless hasCircleKeyInUse(circleId):
    // uploading first would silently do nothing.
    const fetchAt = acceptBody.indexOf('await fetchCircles()');
    const uploadAt = acceptBody.indexOf('uploadEncryptedDisplayName(circleId)');
    expect(fetchAt).toBeGreaterThan(-1);
    expect(uploadAt).toBeGreaterThan(fetchAt);
  });

  it('the other join path still uploads it too', () => {
    // Guards against a "consolidation" that removes one of the existing calls:
    // createCircle and the received-invite accept.
    const calls = store.match(/await uploadEncryptedDisplayName\(/g) || [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });
});
