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

/**
 * Names in notifications on the web: the bell, the toasts and the "needs
 * attention" banner, wired to what this browser opened itself.
 *
 * - People: every circle's confirmed roster as this browser opened it
 *   (`circlesStore.memberName`; a miss reads that circle's roster again once).
 * - Places: the places this browser opened (no fetch for one it can't), named
 *   at render as soon as the places hold them; a place alert's place not held
 *   yet reads the places again first, at most once a minute.
 * - Circles: the names this page could read (`knownCircleName`), never the
 *   "Locked circle" placeholder.
 * - The sealed ids an alert or a check-in carries, opened with the circle's key.
 *
 * Wired once, at module scope in App.tsx, like the place-alert evaluator: the
 * stores it joins would close module cycles if they imported each other.
 */
import { canonicalIdOrNull, sameId } from '../lib/canonicalId';
import { importCircleKeysFromServer } from '../lib/circleKeyHeal';
import { boundedReread, heldOrAfterReread } from '../lib/boundedReread';
import { decryptDataV2, decryptDataV2Opened, getActiveKeyVersion, hasSelfKey } from '../lib/crypto';
import type { NamedFacts } from '../lib/notificationCopy';
import { namedFacts } from '../lib/notificationFacts';
import { authStore } from './auth';
import { circlesStore } from './circles';
import { configureNeedsAttention, needsAttentionStore } from './needsAttention';
import { configureNotifications, type Notification } from './notifications';
import { ownershipClaimsStore } from './ownershipClaims';
import { knownCircleName } from './pendingChanges';
import { claimServerPlaceCrossing } from './placeAlertEvaluator';
import { placesStore } from './places';

/** A sealed user id opened with the circle's key (field tag "user_id"); null when it won't open. */
export function openSealedUserId(circleId: string, blob: { nonce: string; ciphertext: string }): string | null {
  try {
    return canonicalIdOrNull(decryptDataV2(circleId, blob, 'user_id').trim());
  } catch {
    return null;
  }
}

/** A sealed field opened with the circle's keys, and the version that opened it; null when it won't open. */
function openSealedField(circleId: string, blob: { nonce: string; ciphertext: string }, fieldTag: string) {
  try {
    return decryptDataV2Opened(circleId, blob, fieldTag);
  } catch {
    return null;
  }
}

/**
 * The circle keys, read again for an alert that may be sealed under a key not
 * here yet: at most once a minute, the reads in between answered by the last
 * one (as track-android does). True when that read answered.
 */
const KEY_READ_GAP_MS = 60_000;
let keyRead: { at: number; answered: Promise<boolean> } | null = null;

function readKeysBounded(): Promise<boolean> {
  if (!keyRead || Date.now() - keyRead.at >= KEY_READ_GAP_MS) {
    keyRead = {
      at: Date.now(),
      answered: importCircleKeysFromServer().then((r) => r.lookupOk, () => false),
    };
  }
  return keyRead.answered;
}

/** A place this browser opened, by id; null otherwise (an unreadable place is never listed). */
function placeName(placeId: string): string | null {
  const place = placesStore.places().find((p) => sameId(p.id, placeId));
  return place?.name?.trim() || null;
}

/**
 * The places, read again for a place alert about a place this browser doesn't
 * hold: one made in another tab or on another device, or shared, after this
 * page last read them (nothing reads them again when a place changes
 * elsewhere). At most once a minute, the misses in between answered by the
 * last read; only once the self key is in, as MapView reads them (before it,
 * this account's own places can't be opened); and not while the page's own
 * read is out (a load's first, say): that read names the row when it lands.
 *
 * A place this viewer can't open is "a place", with no fetch. This read of the
 * person's own places list is the one exception, since a place not read yet is
 * not one this browser can't open. A place that still isn't there is "a
 * place".
 */
const PLACES_REREAD_GAP_MS = 60_000;
const rereadPlaces = boundedReread(
  () => placesStore.rereadPlaces(),
  PLACES_REREAD_GAP_MS,
  () => hasSelfKey() && !placesStore.isLoading(),
);

/** A place alert's place: held now, or after the places are read again. */
function placeAlertPlaceName(placeId: string): Promise<string | null> {
  return heldOrAfterReread(() => placeName(placeId), rereadPlaces);
}

/** Each circle's ownership claim, read once per page load at most (the bell may hold several rows of one). */
const claimReads = new Map<string, Promise<void>>();

async function claimantOf(circleId: string, claimId: string): Promise<string | null> {
  const held = (): string | null => {
    const claim = ownershipClaimsStore.claimFor(circleId);
    return claim && sameId(claim.claim_id, claimId) ? canonicalIdOrNull(claim.claimant_user_id) : null;
  };
  const known = held();
  if (known) return known;
  let read = claimReads.get(circleId);
  if (!read) {
    read = ownershipClaimsStore.refresh(circleId).catch(() => undefined);
    claimReads.set(circleId, read);
  }
  await read;
  return held();
}

/**
 * A "needs attention" row's facts now, from what the page holds (no request):
 * who asked only when the banner's last read may name them, the circle as
 * this page opened it.
 */
function attentionFactsNow(n: Notification): NamedFacts | null {
  if (n.notificationType !== 'sos_alert') return null;
  const sosId = typeof n.metadata?.sos_id === 'string' ? n.metadata.sos_id : null;
  const alert = sosId ? needsAttentionStore.alerts().find((a) => sameId(a.id, sosId)) : undefined;
  const raiser = alert?.raiserId ?? null;
  const circleId = n.circleId ?? null;
  return {
    person: raiser && circleId ? circlesStore.memberName(circleId, raiser) : null,
    personId: raiser,
    circle: circleId ? knownCircleName(circleId) ?? null : null,
  };
}

export function configureNamedNotifications(): void {
  configureNotifications({
    resolveFacts: (n) => namedFacts(n, {
      currentUserId: () => authStore.user()?.id ?? null,
      resolveMemberName: circlesStore.resolveMemberName,
      memberNameAnywhere: circlesStore.memberNameAnywhere,
      placeName,
      placeAlertPlaceName,
      circleName: (circleId) => knownCircleName(circleId) ?? null,
      openUserId: openSealedUserId,
      openOccurredAt: (circleId, blob) => openSealedField(circleId, blob, 'occurred_at')?.text ?? null,
      raiserOf: needsAttentionStore.raiserOf,
      claimantOf,
    }),
    attentionFactsNow,
    nameNow: (circleId, userId) => (circleId
      ? circlesStore.memberName(circleId, userId)
      : circlesStore.memberNameAnywhere(userId)),
    placeNameNow: placeName,
    claimPlaceCrossing: (placeId, userId, isArrival) => claimServerPlaceCrossing(placeId, userId, isArrival),
    onAttentionRows: async (rows) => {
      for (const n of rows) {
        const sosId = n.metadata?.sos_id;
        if (n.notificationType === 'sos_resolved' && typeof sosId === 'string') needsAttentionStore.close(sosId);
      }
      await needsAttentionStore.refresh();
    },
    holdsAttention: (sosId) => needsAttentionStore.holds(sosId),
    onTick: () => void needsAttentionStore.refresh(),
  });

  configureNeedsAttention({
    currentUserId: () => authStore.user()?.id ?? null,
    openField: openSealedField,
    activeVersion: (circleId) => getActiveKeyVersion(circleId),
    isShownMember: (circleId, userId) => circlesStore.isMemberOfCircle(circleId, userId),
    readKeys: readKeysBounded,
    warmName: (circleId, userId) => void circlesStore.resolveMemberName(circleId, userId),
  });
}
