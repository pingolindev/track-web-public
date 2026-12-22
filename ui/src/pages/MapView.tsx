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

import { Component, createSignal, createMemo, createResource, createUniqueId, onMount, onCleanup, For, Show, createEffect, on, batch, untrack } from 'solid-js';
import { useNavigate, useLocation } from '@solidjs/router';
import { shouldDismissPopover } from '../lib/popoverDismiss';
import { menuKeyMove } from '../lib/menuKeys';
import { historyTurnedBackOn, withoutHiddenHistories, withoutHiddenTrails } from '../lib/hiddenHistory';
import { shownAt, withoutPointsBeforeTheirMoment, withoutTrailPointsBeforeTheirMoment } from '../lib/historyShownFrom';
import { placeSharedLine, splitLinkMarkup } from '../lib/placeSharedLine';
import { knownOffline } from '../lib/geocoding/connection';
import { MARKER_COLORS, markerColorName } from '../lib/markerColors';
import { drawMarkerFace, updateMarkerFace, type MarkerFace } from '../lib/markerFace';
import { browserPhotoTools } from '../lib/avatarPhoto';
import { createOwnPhotoFlow, OWN_PHOTO_TEXT_KEY } from '../lib/ownPhotoFlow';
// Namespace import: maplibre-gl v6 removed the default export (the package is
// ESM-only now), so `import maplibregl from` resolves to undefined at runtime
// while still type-checking under some configs. Every symbol this file uses
// (Map, Marker, Popup and the controls) is a named export.
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// lib/pmtilesCaching is not installed.
//
// It wraps global fetch to cache .pmtiles range requests keyed by URL+Range,
// because the browser keys by URL alone and a 134 GB archive is not edge
// cacheable. The map reads individual tiles from pmtiles-worker, and a tile
// URL caches normally in both the browser and the edge, so there is nothing
// for that interceptor to match. Installing it would only wrap every fetch the
// app makes, API calls included.
//
// The module itself stays: stores/auth still calls clearPMTilesCache on logout,
// which purges the cache an earlier build of this app left behind.

/** Escape HTML special characters to prevent XSS in setHTML/innerHTML */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Validate a user-supplied color before interpolating it into a `style`
// attribute. escapeHtml neutralizes HTML metacharacters but not CSS ones, so an
// unvalidated place.color could inject extra CSS declarations (`;`/`:`/`url()`).
// Only accept a hex literal; otherwise fall back to the caller's default.
function safeCssColor(color: string | null | undefined, fallback: string): string {
  return color && /^#[0-9a-f]{3,8}$/i.test(color) ? color : fallback;
}

// Avatar-marker visual state. Persistent markers (see addMemberMarkers) diff
// against the last-applied values, so the DOM is only touched on real change
// and `style.animation` is not reassigned when the ping state is unchanged,
// which would restart the CSS ping animation on every poll tick.
interface MarkerVisuals extends MarkerFace {
  color: string;
  fontSize: string;
  ping: boolean;
  /** The marker's accessible name: whose it is, and "approximate location" when that is all they share. */
  label?: string | null;
}

/**
 * Name the marker for assistive technology, or take the name away (null). Its
 * role is a button's, set with makeMarkerKeyboardReachable.
 */
function applyMarkerLabel(el: HTMLElement, label: string | null): void {
  if (label) {
    el.setAttribute('aria-label', label);
  } else {
    el.removeAttribute('aria-label');
  }
}

function applyMarkerVisuals(el: HTMLElement, applied: MarkerVisuals, next: MarkerVisuals): void {
  if (applied.color !== next.color) {
    el.style.background = next.color;
    applied.color = next.color;
  }
  updateMarkerFace(el, applied, next);
  if (applied.fontSize !== next.fontSize) {
    el.style.fontSize = next.fontSize;
    applied.fontSize = next.fontSize;
  }
  if (applied.ping !== next.ping) {
    el.style.animation = next.ping ? 'marker-ping 2s ease-out infinite' : '';
    applied.ping = next.ping;
  }
  if ((applied.label ?? null) !== (next.label ?? null)) {
    applyMarkerLabel(el, next.label ?? null);
    applied.label = next.label ?? null;
  }
}

// One self-key regeneration per page load. Module scope, not component scope, so
// remounting the map (route changes, circle switches) cannot turn a persistent
// failure into a write loop against an endpoint that upserts real key material.
let selfKeyRegenerationAttempted = false;

// No `pmtiles://` protocol is registered.
//
// `patchAndCache` (stores/config.ts) deletes the style's `url` key and points
// the protomaps source at individual `/tiles/v4/…` URLs, so no source uses a
// `pmtiles://` URL. Registering a handler at module scope would pull an 18.5 KB
// chunk on every page load, the unauthenticated login redirect included, and
// hold up the map's construction.
//
// It also makes a failure easier to read. If a style ever arrives whose vector
// source is not named `protomaps`, the rewrite does nothing and the original
// `url: pmtiles://…demo-bucket…` survives. With no protocol registered MapLibre
// says so ("unable to find protocol") instead of attempting the fetch and
// failing with an opaque CSP error. (CSP blocks that host either way.)
import { importCircleKeysFromServer, circleKeyOutcome, ensureCircleKey, recheckPersonalCopy } from '../lib/circleKeyHeal';
import { recheckPreviousIdentities } from '../lib/previousIdentities';
import { createIdentityRechecker } from '../lib/identityRecheck';
import {
  hiddenDestinationIds,
  isDestinationHidden,
  hideDestination,
  unhideDestination,
} from '../lib/hiddenDestinations';
import { authStore } from '../stores/auth';
import { themeStore } from '../stores/theme';
import { formatTime, formatDate, preferencesStore } from '../stores/preferences';
import { locationsStore, type FrozenLocation } from '../stores/locations';
import { useI18n, useT } from '../lib/i18n';
import TimeInput from '../components/TimeInput';
import { InfoPopover } from '../components/InfoPopover';
import { useTimeRange, type TimePreset } from '../hooks/useTimeRange';
import { useMapLayers, FEATURE_CATEGORIES } from '../hooks/useMapLayers';
import { useMapSearch } from '../hooks/useMapSearch';
import {
  getSafeAuthUiUrl,
  getBillingUrl,
  getMapStyleAsync,
  ensureConfigLoaded,
} from '../stores/config';
import {
  decryptData,
  decryptDataV2,
  envelopeDecryptData,
  importSessionKey,
  decryptWithSessionKey,
  hasSessionKey,
  tryDecryptLocationV3,
  tryDecryptLocationV3WithSessionKey,
  tryEnvelopeDecryptLocationV3,
  importKeyChain,
  storeCircleKey,
  hasUserKeys,
  hasCircleKeyInUse,
  hasCircleKey,
  deleteCircleKey,
  forgetCircle,
  hasAnyCircleKeyVersion,
  getKeyVersionFloor,
  noteCircleKeyVersion,
  activeKeyCameViaPreviousIdentity,
  activeKeyTakenOnTrust,
  SELF_CIRCLE_ID,
  hasSelfKey,
} from '../lib/crypto';
import { lockedCircleCause, accountWasReset, LOCKED_CAUSE_TEXT_KEY, type LockedCircleCause } from '../lib/lockedCircle';
import { forgetDeliveryApprovals } from '../lib/deliveryApprovals';
import { publishNewSelfKey } from '../lib/selfKeyPublish';
import { memberTrailIsRedundant, livePositionJoinsTrail, chooseSelfReading, personalPanelState, followOwnReading, LIVE_WINDOW_MS, type PersonalLocationHealth } from '../lib/personalLocationHealth';
import { geocodingStore } from '../stores/geocoding';
import { configureNotifications, notificationsStore } from '../stores/notifications';
import { receivedInvitesRefresher } from '../lib/receivedInvitesRefresh';
import { ownershipClaimsStore } from '../stores/ownershipClaims';
import type { GeocodingResult } from '../lib/geocoding/types';
import { placardAddress } from '../lib/geocoding/addressFormat';
import { calculateTotalDistance, formatDistance, getStartOfDay, haversineDistance } from '../lib/distance';
import { homeCountry } from '../lib/geocoding/townRegion';
import NotificationCenter from '../components/NotificationCenter';
import OwnershipClaimPanel from '../components/OwnershipClaimPanel';
import ToastContainer from '../components/ToastContainer';
import CreateCircleModal from '../components/CreateCircleModal';
import InviteModal from '../components/InviteModal';
import PrivacySettingsModal, { type PrivacyMemberRow } from '../components/PrivacySettingsModal';
import Dialog from '../components/Dialog';
import { legalLinks, publishedTranslation, licensesUrl, regionalInformationUrl } from '../lib/legalLinks';
import { createWakeRead } from '../lib/wakeRead';
import { placesStore, PLACE_ICONS, type Place } from '../stores/places';
import PlaceEditModal from '../components/PlaceEditModal';
import PlaceCreateModal from '../components/PlaceCreateModal';
import LimitPrompt from '../components/LimitPrompt';
import HistoryExpiryBanner from '../components/HistoryExpiryBanner';
import SyncErrorBanner from '../components/SyncErrorBanner';
import NeedsAttentionBanner, { attentionPersonName } from '../components/NeedsAttentionBanner';
import { attentionArea, attentionPinLines, type AttentionArea } from '../lib/attentionWhere';
import { needsAttentionStore, type AttentionAlert } from '../stores/needsAttention';
import type { LimitInfo } from '../lib/limits';
import { isPushSupported, subscribeToPush, ensurePushSubscription, getNotificationPermission, requestNotificationPermission, retryPushSubscriptionLater } from '../lib/webpush';
import { checkVermont, forgetVermont, isVermontMinor, setVermontReport } from '../lib/vermont';
import { placeAlertsStore } from '../stores/placeAlerts';
import PlaceAlertModal from '../components/PlaceAlertModal';
import { alertsStore } from '../stores/alerts';
import SafetyRulesModal from '../components/SafetyRulesModal';
import AlertEventsModal from '../components/AlertEventsModal';
import { destinationsStore } from '../stores/destinations';
import DestinationModal from '../components/DestinationModal';
import CircleInvitesModal from '../components/CircleInvitesModal';
import ReceivedInvitesModal from '../components/ReceivedInvitesModal';
import { circlesStore, shownCircleName } from '../stores/circles';
import { avatarsStore } from '../stores/avatars';
import { canonicalIdOrNull, circleRowsFromServer, sameId } from '../lib/canonicalId';
import { circleDialogFate } from '../lib/circleDialog';
import { circleListReads, circleOpenedAcross, listedCircle, openCircleAfterList } from '../lib/openCircle';
import { earlyCircleList } from '../lib/circleListLoad';
import { emptyCirclesView } from '../lib/firstRunInvitation';
import { rosterWaiting } from '../lib/rosterWaiting';
import { distinctInitials } from '../lib/memberInitials';
import { decodeLocationRow, tallyLine } from '../lib/locationRows';
import { approximateAreaOf, areaBounds, fitPointsOf, type RowSharing } from '../lib/approximateLocation';
import { redrawWhenLoaded } from '../lib/redrawWhenLoaded';
import { MAX_FUTURE_SKEW_MS } from '../lib/clockSkew';
import { PERSONAL_LOCATION_KEY, readPersonalLocation, writePersonalLocation } from '../lib/personalLocationCache';
import { pendingChangesStore, noteCircleList, noteCircleName, knownCircleName, pendingChangesOn } from '../stores/pendingChanges';
import { CirclePendingChanges, PendingChangesFor, PendingCount } from '../components/PendingChanges';
import ExportDataModal from '../components/ExportDataModal';
import CoordinateExportModal from '../components/CoordinateExportModal';
import TransferOwnershipModal from '../components/TransferOwnershipModal';
import SupportTicketModal from '../components/SupportTicketModal';
import DevicesModal from '../components/DevicesModal';
import BlockedPeopleModal from '../components/BlockedPeopleModal';
import PrivacyZonesModal from '../components/PrivacyZonesModal';
import MyKeysModal from '../components/MyKeysModal';
import MemberDetailModal from '../components/MemberDetailModal';
import ReportModal from '../components/ReportModal';
import { placeCopyText, type ReportSubject } from '../lib/reports';
import MemberAvatar from '../components/MemberAvatar';
import OwnPhotoSetting from '../components/OwnPhotoSetting';
import AvatarCropModal from '../components/AvatarCropModal';
import { createDragReorder } from '../lib/dragReorder';
import { makeMarkerKeyboardReachable } from '../lib/markerKeyboard';
import { apiFetch } from '../lib/apiClient';
import { PLACES_REFRESH_MS, refreshWhileVisible } from '../lib/visibleRefresh';
import { LockedKeyImports, MEMBERSHIP_POLL } from '../lib/membershipPoll';
import {
  applySharingStatuses,
  effectiveSharing,
  sharingDetailText,
  sharingRowText,
  sharingStatusFromRoster,
  sharingStatusesFromRoster,
  showsLiveMarker,
  withoutPositionIfNotSharing,
  type SharingStatus,
  type TimeStyle,
} from '../lib/memberSharing';
import { errorLine } from '../lib/errorLine';

interface Circle {
  id: string;
  name: string;
  memberCount: number;
  isOwner?: boolean;
  keyRotationNeeded?: boolean;
  /** Why a rotation is pending, while one is (server `key_rotation_cause`). */
  keyRotationCause?: string;
  /** No usable key in this browser: the name is the placeholder, `lockCause` says why. */
  locked?: boolean;
  lockCause?: LockedCircleCause;
  /** Another member is owed the current key (server `delivery_needed`). */
  deliveryNeeded?: boolean;
  /** Owners/admins: a pending invitation wants renewing. */
  invitesNeedRenewal?: boolean;
  /** The circle's key version, as the server says. */
  keyVersion?: number;
  /** Pingolin hid the name after a report (server `name_withheld`): `name` is the quoted
   *  neutral word (stores/circles shownCircleName), and the hidden name is not opened. */
  nameWithheld?: boolean;
}

interface Member {
  id: string;
  name: string;
  /** Whether `name` is one this page opened (decrypted, not empty): never the "Member" stand-in nor the server's plain display name. */
  nameKnown?: boolean;
  lastSeen: string;
  isOnline: boolean;
  lat?: number;
  lng?: number;
  locationTimestamp?: Date;
  role?: 'owner' | 'admin' | 'member';
  /** Published identity keys, straight off the roster. Carried on the member so
   *  the row can offer the safety-number check; without them there is no
   *  identity to show and the lock is not rendered. */
  sharingPublicKey?: string;
  signingPublicKey?: string;
  /** Confirmed, but not holding the circle's current key yet: "{name} · Joining…". */
  joining?: boolean;
  /** Their app is too old to be let back in, and they have been told so
   *  (push + email): "{name} has been asked to update Pingolin". */
  askedToUpdate?: boolean;
  /** Why their location may not be updating (`location_sharing` on the
   *  roster); absent = sharing as normal. While it is not "on" they hold no
   *  position, so no marker (lib/memberSharing). */
  sharing?: SharingStatus;
  /** While they share an approximate location: the radius, in metres, of the
   *  area drawn instead of their pin, from their latest location row
   *  (lib/approximateLocation). Absent or null: a pin. */
  areaRadiusMeters?: number | null;
  /** A copy drawn at their frozen last location (`frozenFor`).
   *  Only ever on the marker's own copy, never in `members()`. */
  frozen?: true;
}

// Location is considered "live" if it's within the last 30 minutes. One
// constant for the live dot, the member avatars and the "Your Location" row,
// so nothing can be green here and "not updating" there.
const LIVE_THRESHOLD_MS = LIVE_WINDOW_MS;
const isLocationLive = (timestamp?: Date): boolean => {
  if (!timestamp) return false;
  return Date.now() - timestamp.getTime() < LIVE_THRESHOLD_MS;
};

interface LocationPoint {
  lat: number;
  lng: number;
  timestamp: Date;
}

interface MemberWithHistory extends Member {
  circleName?: string;
  locationHistory?: LocationPoint[];
}

// Helper: Convert Date to day bucket (days since Unix epoch)
// Uses UTC representation of the local date so "today" means the user's local calendar day
/**
 * Fetch a peer session key from the API, decrypt it with the circle key, and cache it.
 * Returns true if the key was successfully imported.
 */
const fetchAndCacheSessionKey = async (circleId: string, sessionKeyId: string): Promise<boolean> => {
  try {
    const apiCircleId = circleId === SELF_CIRCLE_ID ? '00000000-0000-0000-0000-000000000000' : circleId;
    // Strip the "s:" prefix: the DB stores the plain UUID, not the prefixed key_id from
    // ClickHouse
    const apiKeyId = sessionKeyId.startsWith('s:') ? sessionKeyId.slice(2) : sessionKeyId;
    const resp = await apiFetch(`/api/v1/circles/${apiCircleId}/session-keys/${apiKeyId}`, { credentials: 'include' });
    if (!resp.ok) return false;
    const data = await resp.json();
    if (!data.success || !data.data) return false;
    // Held under the id the row named, never the one the server answered.
    importSessionKey(circleId, sessionKeyId, data.data);
    return true;
  } catch {
    return false;
  }
};

/**
 * Decrypt an encrypted_payload, handling session keys and envelope encryption.
 * Fetches session keys on demand if needed.
 *
 * Sender binding, across rotations: when `userId` (the row's attributed user) is
 * known, each sub-path passes it to the v3 readers, which re-derive the claimed
 * pseudonym for each circle-key version held and try the v3 sender-bound AAD before
 * the legacy decrypt. So a row sealed under a superseded version still verifies
 * after a circle-key rotation; deriving from the active key only would drop it.
 * Mirrors `locations.ts` `decryptLocation`, so this refresh reads what the poll
 * reads. A relabelled v3 row fails the tag on every version and falls through to
 * legacy, whose v2/v1 AAD never opens a v3 payload, so it is dropped and never
 * shown. Self rows pass no userId (a single-user circle has nobody else to
 * attribute them to) and use the legacy path only. `senderVerified` is not returned
 * from here.
 */
const decryptPayload = async (circleId: string, payload: any, userId?: string): Promise<string | null> => {
  try {
    const rawKeyId = payload.key_id;
    // The self circle has one user, so it takes the legacy path only; otherwise
    // bind the attributed userId (the v3 readers re-derive the pseudonym per key
    // version).
    const bindUserId = userId && circleId !== SELF_CIRCLE_ID ? userId : null;

    // Session key or envelope encryption detected via key_id or wrapped_msg_key

    // Envelope encryption (wrapped msg_key)
    if (payload.wrapped_msg_key && payload.wrapped_msg_key_nonce) {
      const env = {
        nonce: payload.nonce,
        ciphertext: payload.ciphertext,
        wrapped_msg_key: payload.wrapped_msg_key,
        wrapped_msg_key_nonce: payload.wrapped_msg_key_nonce,
      };
      const v3 = bindUserId ? tryEnvelopeDecryptLocationV3(circleId, env, bindUserId) : null;
      return v3 !== null ? v3 : envelopeDecryptData(circleId, env);
    }

    // Session key encryption (key_id starts with "s:")
    if (rawKeyId && rawKeyId.startsWith('s:')) {
      if (!hasSessionKey(circleId, rawKeyId)) {
        const fetched = await fetchAndCacheSessionKey(circleId, rawKeyId);
        if (!fetched) {
          console.warn(`[decryptPayload] Failed to fetch session key ${rawKeyId} for circle ${circleId}`);
        }
      }
      if (hasSessionKey(circleId, rawKeyId)) {
        const enc = { nonce: payload.nonce, ciphertext: payload.ciphertext };
        const v3 = bindUserId ? tryDecryptLocationV3WithSessionKey(circleId, rawKeyId, enc, bindUserId) : null;
        return v3 !== null ? v3 : decryptWithSessionKey(circleId, rawKeyId, enc);
      }
      // Can't get session key: try circle key as last resort
      console.warn(`[decryptPayload] Session key ${rawKeyId} unavailable, trying circle key`);
    }

    // Direct circle key encryption
    const enc = { nonce: payload.nonce, ciphertext: payload.ciphertext };
    const v3 = bindUserId ? tryDecryptLocationV3(circleId, enc, bindUserId) : null;
    return v3 !== null ? v3 : decryptData(circleId, enc);
  } catch {
    // Expected when location was encrypted with a previous key version (pre-rotation data)
    return null;
  }
};

const MS_PER_DAY = 86_400_000;
/**
 * The UTC day an instant falls in: the day a phone stamps each fix with
 * (mobile-sdk location.rs `timestamp_to_day_bucket`) and the history read
 * filters on, as Android and iOS ask for it. The local calendar date would
 * run a day ahead of it east of UTC (and leave the morning's fixes out of
 * "Today" in Sydney) and a day behind it on a Californian evening.
 */
const dateToDayBucket = (date: Date): number => Math.floor(date.getTime() / MS_PER_DAY);

// Map styles are fetched from /api/config (see stores/config.ts)
// This allows switching between OpenFreeMap, PMTiles (R2), etc.

const MapView: Component = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const t = useT();
  // The policy and the Terms in the page's language once the website
  // publishes them in it (one HEAD of /terms/<lang>), English until then.
  const { locale } = useI18n();
  const [legalLanguage] = createResource(locale, (lang) => publishedTranslation(lang));
  const legal = () => legalLinks(legalLanguage() ?? null);

  // Auto-countdown timer: updates every 30 seconds to refresh relative times
  const [timeTickCounter, setTimeTickCounter] = createSignal(0);
  let timeTickIntervalId: number | null = null;

  // Time range hook
  const timeRange = useTimeRange();

  // Map layers hook
  const mapLayers = useMapLayers();

  // Map style loaded state (for loading overlay)
  const [mapStyleLoaded, setMapStyleLoaded] = createSignal(false);
  // Counts the styles that finished loading (the first, a theme switch, a
  // retry). A new style starts without the page's own sources and layers, so
  // what reads this draws them again.
  const [styleLoads, setStyleLoads] = createSignal(0);

  // Map search hook. Pass a getter (not a snapshot) so the smart-
  // fallback's distance-rank uses the freshest personal location at
  // every keystroke.
  //
  // The second getter is the centre of the map: what the user is looking at,
  // which searches are ranked around. `map` is declared further down and only
  // read when a search runs, long after it exists.
  const mapSearch = useMapSearch(
    () => {
      const p = personalLocation();
      return p && isFinite(p.lat) && isFinite(p.lng) ? { lat: p.lat, lng: p.lng } : null;
    },
    () => {
      const c = map?.getCenter();
      return c && isFinite(c.lat) && isFinite(c.lng) ? { lat: c.lat, lng: c.lng } : null;
    },
  );
  // Top-right magnifier toggles the address-search bar. Hidden by
  // default: the map screen is for live presence first.
  const [searchBarVisible, setSearchBarVisible] = createSignal(false);
  let searchInputEl: HTMLInputElement | undefined;

  // Translated relative time formatter; depends on timeTickCounter for auto-updates
  const formatRelativeTime = (date: Date | null): string => {
    // Access timeTickCounter to create reactive dependency for auto-countdown
    timeTickCounter();

    if (!date) return t('time.now');

    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMins / 60);
    const diffDays = Math.floor(diffHours / 24);

    if (diffMins < 1) return t('time.justNow');
    if (diffMins < 60) return t('time.minutesAgo', { count: diffMins });
    if (diffHours < 24) return t('time.hoursAgo', { count: diffHours });
    if (diffDays < 7) return t('time.daysAgo', { count: diffDays });

    return formatDate(date);
  };

  // Render-time online check. Depends on timeTickCounter so the green/grey
  // status dot flips automatically when a member's last-known location ages
  // past the live window, even if no fresh poll has arrived. The
  // `isOnline` snapshot on the member object is still kept in sync by the
  // polling effect below, but that only fires when someone actually moves;
  // this helper covers the "everyone sitting still for 20 minutes" gap.
  const isRecentlySeen = (ts: Date | null | undefined): boolean => {
    timeTickCounter();
    if (!ts) return false;
    return Date.now() - ts.getTime() < LIVE_THRESHOLD_MS;
  };

  // Why a member's location is not updating (lib/memberSharing), as their row
  // says it and as the sentence about them says it; null while they share.
  // Depends on timeTickCounter like the relative times, so "Paused until
  // 5:00 PM" gives way to the member's usual line by itself when the pause ends.
  const sharingTimeStyle = (): TimeStyle => ({
    locale: preferencesStore.locale(),
    hour12: preferencesStore.timeFormat() !== '24h',
  });
  const memberSharingText = (m: Member): string | null => {
    timeTickCounter();
    return sharingRowText(t, m.sharing, new Date(), sharingTimeStyle());
  };
  // The sentence is about somebody else, never about you in the third person:
  // your own row keeps your position, so it still flies there, and the privacy
  // dialog tells you in your own words (ownSharingText).
  const memberSharingDetail = (m: Member): string | null => {
    timeTickCounter();
    if (sameId(m.id, getCurrentUserId())) return null;
    return sharingDetailText(t, m.name, m.sharing, new Date(), sharingTimeStyle());
  };
  // A member who turned real-time sharing off in this circle, at the last
  // location they shared here (the store keeps it per circle, so another
  // circle's never shows), only while the roster says off. Never my own entry,
  // and never over a position the map holds. Drawn, and shown on a click with
  // its time and address; never live, never a "last seen".
  const frozenFor = (m: Member): FrozenLocation | null => {
    if (sameId(m.id, getCurrentUserId()) || m.lat !== undefined) return null;
    if (effectiveSharing(m.sharing, new Date()) !== 'off') return null;
    const circleId = selectedCircle();
    return circleId && membersCircleId() === circleId ? locationsStore.frozenLocation(circleId, m.id) : null;
  };
  /** The member as their marker draws them: at their frozen location when they have one. */
  const asDrawn = (m: MemberWithHistory): MemberWithHistory => {
    const f = frozenFor(m);
    return f
      ? { ...m, lat: f.lat, lng: f.lng, locationTimestamp: f.timestamp, areaRadiusMeters: f.areaRadiusMeters, isOnline: false, frozen: true }
      : m;
  };

  // Viewing one member's history while they hide it from this circle: the
  // server leaves them out of the history read, and this says why. Their name
  // only when this page opened it, never the "Member" stand-in.
  const historyFilterNote = (): string | null => {
    const id = historyFilterMemberId();
    const m = id ? members().find((x) => sameId(x.id, id)) : undefined;
    if (!m || sameId(m.id, getCurrentUserId()) || !m.sharing?.historyOff) return null;
    return m.nameKnown
      ? t('sharingStatus.detailHistoryOff', { name: m.name })
      : t('sharingStatus.detailHistoryOffUnnamed');
  };

  // Someone sharing an approximate location (lib/approximateLocation): the
  // radius of the area the map draws instead of their pin, or null. Every
  // surface that shows them asks this, so none of them is finer than the area:
  // "Approximate location" in their row, popups and panel; no address, no
  // coordinates, nothing worked out here from their point. Never your own.
  const memberArea = (m: Member): number | null => approximateAreaOf(m, sameId(m.id, getCurrentUserId()));
  // Their row's line while they share: when their location last came, after
  // "Approximate location" when it is one. No radius in it: the server varies
  // the one it sends on purpose.
  const memberLocationLine = (m: Member): string => {
    const when = m.locationTimestamp ? formatRelativeTime(m.locationTimestamp) : m.lastSeen || t('circles.statusNoRecentLocation');
    return memberArea(m) !== null ? `${t('circles.approximateLocation')} · ${when}` : when;
  };
  // An empty roster that should say why (lib/rosterWaiting).
  const memberListWaiting = (): boolean => rosterWaiting(selectedCircle(), membersCircleId(), members().length, circles());
  /**
   * The locked circle's note, by cause. On the joiner's own screen, when the
   * invitation it joined with ran out before any member's app handed it the
   * circle, who has been asked to let it in, not "usually within a minute". Read
   * again each minute (timeTickCounter), as the invitation runs out on its own.
   */
  const lockNoteBody = (circle: Circle): string => {
    timeTickCounter();
    if (circle.lockCause === 'awaiting-key') {
      const ranOut = circlesStore.joinerRanOut(circle.id);
      if (ranOut) {
        return ranOut.asked
          ? t('circles.lateJoinerYourInvitationRanOut', { asked: ranOut.asked })
          : t('circles.lateJoinerYourInvitationRanOutUnnamed');
      }
    }
    return t(LOCKED_CAUSE_TEXT_KEY[circle.lockCause!].body, { circle: t('circles.thisCircle') });
  };
  // Where a click on their row (or "View history") takes the map for someone
  // sharing an approximate location: the whole of their area, centred on
  // their avatar, rather than street level on a point they did not share.
  const fitMemberArea = (m: Member, area: number): void => {
    if (!map || m.lat === undefined || m.lng === undefined) return;
    map.fitBounds(areaBounds(m.lat, m.lng, area), { padding: 60, maxZoom: 15, duration: 1000 });
  };

  const [circles, setCircles] = createSignal<Circle[]>([]);
  // Whether a circle list has been read yet: until then an empty list means
  // "not loaded", not "no circles".
  const [circleListKnown, setCircleListKnown] = createSignal(false);
  // Whether a circle missing from `circles()` has gone (deleted, or this person
  // removed): only by the whole list (no further page), from the newest read
  // asked for after the latest create or join, the rule for closing the open
  // circle. A dialog acting on a circle judges it gone by this alone.
  const [circleListComplete, setCircleListComplete] = createSignal(false);
  const [selectedCircle, setSelectedCircle] = createSignal<string | null>(null);

  // No backlog of circles that owe the notice: consent comes with joining and
  // creating, and memberships from before it are left alone.

  // ---- Sidebar list reorder (drag-and-drop, mouse + touch) ----------------
  // Circles and places are reordered by dragging: press-and-hold to grab on
  // touch, drag on mouse (see lib/dragReorder). Circle order persists server-side
  // per user (POST /api/v1/circles/reorder → circle_members.position), so it
  // follows the user across devices and the first circle is selected on load.
  let circleListRef: HTMLDivElement | undefined;

  // Scroll cue for the sidebar body. The members list is the last thing in the
  // scroller, and without a cue its second row can hide under the pinned
  // footer with nothing on screen saying more is there. A fade at the bottom
  // while there is more to scroll, plus a thin always-on scrollbar, is the
  // cue.
  let sidebarContentRef: HTMLDivElement | undefined;
  const [sidebarHasMore, setSidebarHasMore] = createSignal(false);
  const updateSidebarScrollCue = () => {
    const el = sidebarContentRef;
    if (!el) return;
    setSidebarHasMore(el.scrollHeight - el.scrollTop - el.clientHeight > 8);
  };
  const watchSidebarScroll = (el: HTMLDivElement) => {
    sidebarContentRef = el;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(updateSidebarScrollCue);
    };
    // The scroller's own size (window resize) and its content (sections and
    // the menus' panels expanding, rows arriving) both move the end.
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    const mo = new MutationObserver(schedule);
    mo.observe(el, { childList: true, subtree: true, characterData: true, attributes: true });
    schedule();
    onCleanup(() => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
    });
  };
  let placesListRef: HTMLDivElement | undefined;

  // FLIP: after `mutate` reorders a list, slide each row from its old position
  // to its new one. Shared by the circle and place lists; rows are matched by
  // their `data-flip-key`. Solid's <For> keeps DOM nodes (stable item identity),
  // so the same elements animate rather than being recreated.
  const animateReorder = (container: HTMLElement | undefined, mutate: () => void) => {
    if (!container) {
      mutate();
      return;
    }
    const firstTops = new Map<string, number>();
    container.querySelectorAll<HTMLElement>('[data-flip-key]').forEach((el) => {
      if (el.dataset.flipKey) firstTops.set(el.dataset.flipKey, el.getBoundingClientRect().top);
    });

    mutate(); // Solid flushes the reorder synchronously.

    container.querySelectorAll<HTMLElement>('[data-flip-key]').forEach((el) => {
      const key = el.dataset.flipKey;
      if (!key || !firstTops.has(key)) return;
      const dy = firstTops.get(key)! - el.getBoundingClientRect().top;
      if (!dy) return;
      el.style.transition = 'none';
      el.style.transform = `translateY(${dy}px)`;
    });
    requestAnimationFrame(() => {
      container.querySelectorAll<HTMLElement>('[data-flip-key]').forEach((el) => {
        if (!el.style.transform) return;
        el.style.transition = 'transform 200ms ease';
        el.style.transform = '';
        el.addEventListener('transitionend', () => { el.style.transition = ''; }, { once: true });
      });
    });
  };

  // Circle reorder: the grabbed row follows the pointer and the list shuffles
  // live (createDragReorder owns the drag FLIP); `reorder` just applies the order
  // to the data. On drop the order is persisted; animateReorder handles the rare
  // revert-on-failure (no active grab then, so the shared helper is fine).
  const reorderCirclesLocal = (ids: string[]) => {
    const byId = new Map(circles().map((c) => [c.id, c]));
    setCircles(ids.map((id) => byId.get(id)).filter((c): c is Circle => c !== undefined));
  };
  const circleDrag = createDragReorder({
    container: () => circleListRef,
    orderedKeys: () => circles().map((c) => c.id),
    reorder: reorderCirclesLocal,
    persist: (ids, original) => {
      void circlesStore.reorderCircles(ids).then((ok) => {
        if (!ok) animateReorder(circleListRef, () => reorderCirclesLocal(original));
      });
    },
  });

  // Place reorder: same model: live FLIP owned by the drag, data applied via
  // applyLocalOrder, persisted on drop, animated revert on failure.
  const placeDrag = createDragReorder({
    container: () => placesListRef,
    orderedKeys: () => filteredPlaces().map((p) => p.id),
    reorder: (ids) => placesStore.applyLocalOrder(ids),
    persist: (ids, original) => {
      void placesStore.persistOrder(ids).then((ok) => {
        if (!ok) animateReorder(placesListRef, () => placesStore.applyLocalOrder(original));
      });
    },
  });

  // Premium entitlement (own subscription or circle-derived): gates premium
  // controls and drives the tier badge, matching the server's check. Falls back
  // to the own-subscription tier before the effective-premium fetch resolves so
  // a paying user doesn't briefly flash as Free.
  const isPremium = () =>
    authStore.effectivePremium() || authStore.subscriptionTier() === 'Premium';

  const [members, setMembers] = createSignal<MemberWithHistory[]>([]);
  // Each member's avatar letters, different within the circle where they can be.
  const memberInitials = createMemo(() => distinctInitials(members().map((m) => ({ id: m.id, name: m.name }))));
  // Which circle members() currently describes. fetchMembers is async, so between
  // a circle click and its response members() still holds the previous circle's
  // list; anything that must act on "this circle's members" has to be able to
  // tell the two apart (see the fit-to-members zoom below).
  const [membersCircleId, setMembersCircleId] = createSignal<string | null>(null);

  // When set, only this member's history renders in the trail layers and the
  // map UI surfaces a "Only {name}'s history" chip with a clear button.
  // Cleared automatically when the user flips back to live mode, since "single
  // member history" has no meaning without a history window to scope it to.
  const [historyFilterMemberId, setHistoryFilterMemberId] = createSignal<string | null>(null);

  // The member whose "why is their location not updating" sentence is open
  // under their row (a click on a member who is not sharing; lib/memberSharing).
  const [sharingNoteFor, setSharingNoteFor] = createSignal<string | null>(null);

  // Go into history mode if currently live: live mode draws no trails, so
  // "View history" on a member would otherwise do nothing. Default to 24h,
  // which matches the existing chip shortcut.
  const viewMemberHistory = (memberId: string) => {
    setHistoryFilterMemberId(memberId);
    if (timeRange.isLive()) {
      timeRange.setTimePreset('last-24h');
    }
  };

  // Circle member history, keyed by user_id. Stored as a dedicated signal
  // rather than on each member so it survives a members-list refresh that
  // arrives after the history fetch; kept on the member objects, that
  // refresh would drop it and leave only the self trails.
  const [circleMemberHistory, setCircleMemberHistory] = createSignal<Map<string, LocationPoint[]>>(new Map());

  // Personal location cached in sessionStorage (not localStorage) for resilience
  // against API hiccups. This is the user's own decrypted lat/lng; sessionStorage
  // scopes it to the browsing session, so it isn't kept across browser restarts for
  // the next user of a shared browser. Cheap to re-derive from the API, so losing it
  // on a new session is fine. Kept with its account and read back only for that
  // account (lib/personalLocationCache).
  const [personalLocation, setPersonalLocationInternal] = createSignal<{ lat: number; lng: number; timestamp: Date } | null>((() => {
    // Purge any value written by an older build that used localStorage, so the
    // decrypted lat/lng doesn't stay at rest on disk.
    try { localStorage.removeItem(PERSONAL_LOCATION_KEY); } catch { /* ignore */ }
    // Try to restore from sessionStorage on init
    const cached = readPersonalLocation(authStore.user()?.id);
    if (cached) console.log('[MapView] Restored personal location from cache');
    return cached;
  })());

  // Wrapper that also persists to sessionStorage
  const setPersonalLocation = (loc: { lat: number; lng: number; timestamp: Date } | null) => {
    // Validate before setting
    if (loc && (isNaN(loc.lat) || isNaN(loc.lng) || !isFinite(loc.lat) || !isFinite(loc.lng))) {
      console.warn('[MapView] Ignoring an invalid personal location');
      return;
    }
    setPersonalLocationInternal(loc);
    if (loc) writePersonalLocation(authStore.user()?.id, loc);
  };

  // Outcome of the most recent personal-location poll. The panel renders a
  // timestamp, which claims the phone reported at that moment, so every way the
  // poll can fail has to be representable here. A failed poll that only returned
  // early would leave the previous fix on screen, looking current, and out of
  // step with the same user's row in the member list. See
  // lib/personalLocationHealth.
  const [personalLocationHealth, setPersonalLocationHealth] =
    createSignal<PersonalLocationHealth>('ok');

  const selfReading = () => {
    // The tick makes `aged` flip on its own once the live window runs out,
    // the same way the relative times below re-render.
    timeTickCounter();
    return chooseSelfReading({
      personal: personalLocation(),
      health: personalLocationHealth(),
      // Never our own row in a circle's roster: any co-member, with the
      // server, can write a row naming us. This browser's own position is
      // the personal feed alone.
      circle: null,
      now: Date.now(),
      liveWindowMs: LIVE_THRESHOLD_MS,
    });
  };

  const personalPanel = () => personalPanelState(
    personalLocationHealth(),
    selfReading() !== null,
    selfReading()?.source === 'circle',
    selfReading()?.aged === true,
  );

  const [personalLocationHistory, setPersonalLocationHistory] = createSignal<LocationPoint[]>([]);
  const [hasAutoCentered, setHasAutoCentered] = createSignal(false);
  const [sidebarOpen, setSidebarOpen] = createSignal(true);
  const [mapLoadError, setMapLoadError] = createSignal<string | null>(null);
  const [mapErrorCount, setMapErrorCount] = createSignal(0);

  // Circle management modal state
  const [showCreateModal, setShowCreateModal] = createSignal(false);
  const [showInviteModal, setShowInviteModal] = createSignal(false);
  /** Full explanation behind the standing guardian line. The line has no room
   *  for the consequences, and they must be reachable from more than the
   *  settings. */
  const [showGuardianDetail, setShowGuardianDetail] = createSignal(false);
  /** Whether the day the guardian named has arrived.
   *
   *  Compared here rather than on the server on purpose: the prompt has to
   *  reach the account's own user, and a guardian-held account's email is the
   *  guardian's, so anything posted or mailed reaches the watcher instead.
   *
   *  Date-only comparison, so a timezone cannot make the prompt a day early or
   *  a day late. Missing or unparseable reads as not due: saying nothing is
   *  better than announcing a handover on a date we don't have.
   * */
  const handoverDue = () => {
    const raw = authStore.user()?.guardian_handover_date;
    if (!raw) return false;
    const today = new Date().toISOString().slice(0, 10);
    return raw.slice(0, 10) <= today;
  };
  /** The guardian line, shown where it is on top: in the sidebar under its
   *  header while the sidebar is open, on the map while it is closed. On the
   *  map it sits inside .map-wrapper, whose stacking context (`z-index: 1`) is
   *  under the sidebar's 110 whatever the line's own z-index, and the sidebar
   *  covers its corner at every width, so there it would be hidden whenever the
   *  sidebar is open, which is how the page opens. Never in both places, so it
   *  is met once. A plain button that opens the detail: `role="note"` would
   *  replace the button's role, and a screen reader would not say that it opens
   *  anything. */
  const guardianLine = (inSidebar: boolean) => (
    <button
      type="button"
      class={`guardian-managed-line${inSidebar ? ' in-sidebar' : ''}${handoverDue() ? ' guardian-handover-due' : ''}`}
      aria-haspopup="dialog"
      onClick={() => setShowGuardianDetail(true)}
    >
      {handoverDue() ? t('guardian.handoverLine') : t('guardian.mapLine')}
    </button>
  );
  const [showPrivacyModal, setShowPrivacyModal] = createSignal(false);
  const [showLeaveConfirm, setShowLeaveConfirm] = createSignal(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = createSignal(false);
  // "Delete my locations in this circle", and the same as an option of leaving.
  const [showEraseConfirm, setShowEraseConfirm] = createSignal(false);
  const [isErasing, setIsErasing] = createSignal(false);
  const [eraseError, setEraseError] = createSignal<string | null>(null);
  const [eraseOnLeave, setEraseOnLeave] = createSignal(false);
  /** A Child Account (auth /me `minor`): its locations in a circle go when it leaves, so it is told, not asked. */
  const isChildAccount = (): boolean => authStore.user()?.minor != null;
  const [showRemoveConfirm, setShowRemoveConfirm] = createSignal<string | null>(null);
  const [showTracksSettings, setShowTracksSettings] = createSignal(false);
  const [showPlacesList, setShowPlacesList] = createSignal(false);
  const [displayName, setDisplayName] = createSignal('');
  // A name the circles store learned (renamed on another device, or here): shown in the settings too.
  createEffect(() => {
    const name = circlesStore.accountName();
    if (name !== undefined) untrack(() => setDisplayName(name ?? ''));
  });
  const [displayNameEditing, setDisplayNameEditing] = createSignal(false);
  const [displayNameDraft, setDisplayNameDraft] = createSignal('');
  const [displayNameSaving, setDisplayNameSaving] = createSignal(false);
  // The last save of the name was refused or got no answer: said under the
  // field, which stays open with what was typed.
  const [displayNameNotSaved, setDisplayNameNotSaved] = createSignal(false);

  // This account's photo: choosing, cropping, saving and removing it.
  const ownPhoto = createOwnPhotoFlow({
    tools: browserPhotoTools,
    save: (jpeg) => avatarsStore.setPicture(jpeg),
    remove: () => avatarsStore.removePicture(),
  });
  onCleanup(() => ownPhoto.dispose());
  // A removal whose answer was lost may have gone through: its question closes once the photo is gone.
  createEffect(() => {
    if (ownPhoto.asking() && !ownPhoto.removing() && !avatarsStore.hasOwnPicture()) ownPhoto.keep();
  });

  // Marker customization
  const [markerColor, setMarkerColor] = createSignal<string | null>(null);
  const [markerIcon, setMarkerIcon] = createSignal<string | null>(null);
  const [colorPickerExpanded, setColorPickerExpanded] = createSignal(false);
  const [iconPickerExpanded, setIconPickerExpanded] = createSignal(false);

  const MARKER_ICONS = [
    { id: 'initials', label: 'Initials', emoji: null },
    // Faces
    { id: '😊', label: 'Smile', emoji: '😊' },
    { id: '😎', label: 'Cool', emoji: '😎' },
    { id: '🤓', label: 'Nerd', emoji: '🤓' },
    { id: '😈', label: 'Imp', emoji: '😈' },
    { id: '🥷', label: 'Ninja', emoji: '🥷' },
    { id: '👻', label: 'Ghost', emoji: '👻' },
    { id: '🤖', label: 'Robot', emoji: '🤖' },
    { id: '😴', label: 'Sleepy', emoji: '😴' },
    { id: '🤠', label: 'Cowboy', emoji: '🤠' },
    { id: '🥳', label: 'Party', emoji: '🥳' },
    { id: '🧙', label: 'Wizard', emoji: '🧙' },
    { id: '🧛', label: 'Vampire', emoji: '🧛' },
    { id: '👽', label: 'Alien', emoji: '👽' },
    { id: '🎅', label: 'Santa', emoji: '🎅' },
    { id: '🤡', label: 'Clown', emoji: '🤡' },
    // Animals
    { id: '🦊', label: 'Fox', emoji: '🦊' },
    { id: '🐱', label: 'Cat', emoji: '🐱' },
    { id: '🐶', label: 'Dog', emoji: '🐶' },
    { id: '🐻', label: 'Bear', emoji: '🐻' },
    { id: '🐼', label: 'Panda', emoji: '🐼' },
    { id: '🦁', label: 'Lion', emoji: '🦁' },
    { id: '🐸', label: 'Frog', emoji: '🐸' },
    { id: '🦉', label: 'Owl', emoji: '🦉' },
    { id: '🐧', label: 'Penguin', emoji: '🐧' },
    { id: '🦋', label: 'Butterfly', emoji: '🦋' },
    { id: '🐝', label: 'Bee', emoji: '🐝' },
    { id: '🦈', label: 'Shark', emoji: '🦈' },
    { id: '🐺', label: 'Wolf', emoji: '🐺' },
    { id: '🦅', label: 'Eagle', emoji: '🦅' },
    { id: '🐴', label: 'Horse', emoji: '🐴' },
    { id: '🦄', label: 'Unicorn', emoji: '🦄' },
    { id: '🐙', label: 'Octopus', emoji: '🐙' },
    { id: '🐢', label: 'Turtle', emoji: '🐢' },
    { id: '🦎', label: 'Lizard', emoji: '🦎' },
    { id: '🐬', label: 'Dolphin', emoji: '🐬' },
    { id: '🦩', label: 'Flamingo', emoji: '🦩' },
    { id: '🐨', label: 'Koala', emoji: '🐨' },
    { id: '🐰', label: 'Rabbit', emoji: '🐰' },
    { id: '🦜', label: 'Parrot', emoji: '🦜' },
    // Symbols & objects
    { id: '🌟', label: 'Star', emoji: '🌟' },
    { id: '💎', label: 'Gem', emoji: '💎' },
    { id: '🔥', label: 'Fire', emoji: '🔥' },
    { id: '⚡', label: 'Bolt', emoji: '⚡' },
    { id: '🎯', label: 'Target', emoji: '🎯' },
    { id: '💜', label: 'Heart', emoji: '💜' },
    { id: '🎵', label: 'Music', emoji: '🎵' },
    { id: '🎮', label: 'Game', emoji: '🎮' },
    { id: '📍', label: 'Pin', emoji: '📍' },
    { id: '🧭', label: 'Compass', emoji: '🧭' },
    { id: '🏠', label: 'Home', emoji: '🏠' },
    { id: '☕', label: 'Coffee', emoji: '☕' },
    { id: '🍕', label: 'Pizza', emoji: '🍕' },
    { id: '🎸', label: 'Guitar', emoji: '🎸' },
    { id: '🏆', label: 'Trophy', emoji: '🏆' },
    { id: '🌈', label: 'Rainbow', emoji: '🌈' },
    { id: '🌙', label: 'Moon', emoji: '🌙' },
    { id: '☀️', label: 'Sun', emoji: '☀️' },
    { id: '🍀', label: 'Clover', emoji: '🍀' },
    { id: '🌸', label: 'Blossom', emoji: '🌸' },
    { id: '🎭', label: 'Theater', emoji: '🎭' },
    { id: '🎨', label: 'Art', emoji: '🎨' },
    { id: '📸', label: 'Camera', emoji: '📸' },
    { id: '💡', label: 'Bulb', emoji: '💡' },
    { id: '🔮', label: 'Crystal', emoji: '🔮' },
    { id: '🎪', label: 'Circus', emoji: '🎪' },
    { id: '👑', label: 'Crown', emoji: '👑' },
    { id: '🗝️', label: 'Key', emoji: '🗝️' },
    { id: '🛡️', label: 'Shield', emoji: '🛡️' },
    { id: '⚔️', label: 'Swords', emoji: '⚔️' },
    { id: '🎲', label: 'Dice', emoji: '🎲' },
    { id: '🧩', label: 'Puzzle', emoji: '🧩' },
    { id: '🎧', label: 'Headphones', emoji: '🎧' },
    { id: '🍺', label: 'Beer', emoji: '🍺' },
    // Transport & activity
    { id: '🏃', label: 'Runner', emoji: '🏃' },
    { id: '🚗', label: 'Car', emoji: '🚗' },
    { id: '✈️', label: 'Plane', emoji: '✈️' },
    { id: '🚀', label: 'Rocket', emoji: '🚀' },
    { id: '🚲', label: 'Bike', emoji: '🚲' },
    { id: '⛵', label: 'Sailboat', emoji: '⛵' },
    { id: '🏔️', label: 'Mountain', emoji: '🏔️' },
    { id: '🏖️', label: 'Beach', emoji: '🏖️' },
    { id: '⛺', label: 'Tent', emoji: '⛺' },
    { id: '🎿', label: 'Ski', emoji: '🎿' },
    { id: '🛹', label: 'Skateboard', emoji: '🛹' },
    { id: '🏄', label: 'Surf', emoji: '🏄' },
    { id: '🏍️', label: 'Motorcycle', emoji: '🏍️' },
    { id: '🚁', label: 'Helicopter', emoji: '🚁' },
    { id: '🛶', label: 'Canoe', emoji: '🛶' },
    { id: '🎣', label: 'Fishing', emoji: '🎣' },
    { id: '⛷️', label: 'Skier', emoji: '⛷️' },
    { id: '🧗', label: 'Climbing', emoji: '🧗' },
    { id: '🏊', label: 'Swimming', emoji: '🏊' },
    { id: '⛳', label: 'Golf', emoji: '⛳' },
    { id: '🎾', label: 'Tennis', emoji: '🎾' },
    { id: '⚽', label: 'Soccer', emoji: '⚽' },
    { id: '🏀', label: 'Basketball', emoji: '🏀' },
    { id: '🚂', label: 'Train', emoji: '🚂' },
  ];

  const saveMarkerPreferences = async (color: string | null, icon: string | null) => {
    try {
      await fetch(`${apiUrl}/profile`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ marker_color: color, marker_icon: icon }),
      });
    } catch (err) {
      console.error('[MapView] saveMarkerPreferences error:', errorLine(err));
    }
  };
  const [showNotificationCenter, setShowNotificationCenter] = createSignal(false);

  // Web push notification banner state
  const [showPushBanner, setShowPushBanner] = createSignal(false);
  const [pushBannerDismissed, setPushBannerDismissed] = createSignal(false);
  const [pushSubscribing, setPushSubscribing] = createSignal(false);
  // Subscription gate hit while enabling web push (free tier); drives LimitPrompt.
  const [pushLimit, setPushLimit] = createSignal<LimitInfo | null>(null);

  // Free-tier history clamp state, derived from the backend's history_days_allowed
  // on each history fetch. `historyClamped` = the requested range was silently
  // shortened; `historyDaysAllowed` = how many days this plan may see.
  const [historyDaysAllowed, setHistoryDaysAllowed] = createSignal<number | null>(null);
  const [historyClamped, setHistoryClamped] = createSignal(false);
  const [historyNoteDismissed, setHistoryNoteDismissed] = createSignal(false);

  // Place edit modal state
  const [showPlaceEditModal, setShowPlaceEditModal] = createSignal(false);
  const [placeEditInitialLocation, setPlaceEditInitialLocation] = createSignal<{ lat: number; lng: number; address?: string; name?: string } | null>(null);
  const [placeEditingPlace, setPlaceEditingPlace] = createSignal<Place | null>(null);
  // "Pick on map" in "Edit place": the dialog steps aside, and the next click on
  // the map is the place's new spot, handed back to it.
  const [pickingPlaceSpot, setPickingPlaceSpot] = createSignal(false);
  const [pickedPlaceSpot, setPickedPlaceSpot] = createSignal<{ lat: number; lng: number; address: string } | null>(null);
  // Address-search step before PlaceEditModal, opened from the
  // sidebar's "+ New place" button. On pick we set
  // placeEditInitialLocation and open PlaceEditModal in one shot.
  const [showPlaceCreateModal, setShowPlaceCreateModal] = createSignal(false);


  // Place alerts modal state
  const [showPlaceAlertModal, setShowPlaceAlertModal] = createSignal(false);
  const [placeAlertEditingAlert, setPlaceAlertEditingAlert] = createSignal<ReturnType<typeof placeAlertsStore.alerts>[number] | null>(null);
  const [placeAlertSelectedPlace, setPlaceAlertSelectedPlace] = createSignal<Place | null>(null);

  /** The alert this person already has for a place, if any. */
  const placeAlertFor = (placeId: string) =>
    placeAlertsStore.getAlertsForPlace(placeId)[0] ?? null;

  // A place's bell and its map popup open the same editor: an existing alert
  // for editing, or a new alert for that place when it has none.
  const openPlaceAlerts = (place: Place) => {
    setPlaceAlertSelectedPlace(place);
    setPlaceAlertEditingAlert(placeAlertFor(place.id));
    setShowPlaceAlertModal(true);
  };

  // Safety rules modal state
  const [showSafetyRulesModal, setShowSafetyRulesModal] = createSignal(false);
  const [showAlertEventsModal, setShowAlertEventsModal] = createSignal(false);

  // Devices modal state
  const [showDevicesModal, setShowDevicesModal] = createSignal(false);
  const [showBlockedPeopleModal, setShowBlockedPeopleModal] = createSignal(false);
  // Privacy zones: the list, or a new zone at a point of the map (its menu's
  // "Make a privacy zone here").
  const [showPrivacyZonesModal, setShowPrivacyZonesModal] = createSignal(false);
  const [privacyZoneStartAt, setPrivacyZoneStartAt] = createSignal<{ lat: number; lng: number } | null>(null);
  // My Encryption Keys: this account's half of the safety-number comparison.
  // The member panel's "Show technical details" hint tells the peer to check
  // their keys against this screen. Mirrors Settings → Security & Devices in
  // the Android and iOS apps.
  const [showMyKeysModal, setShowMyKeysModal] = createSignal(false);
  // The member whose safety number / published keys to show, or null. Object-
  // valued rather than a boolean because the modal is per-member.
  const [identityMember, setIdentityMember] = createSignal<Member | null>(null);
  /** A report about a place someone else shared (the place popup's Report). */
  const [reportSubject, setReportSubject] = createSignal<ReportSubject | null>(null);
  /** Circles whose rotation is in flight or recently failed. The members poll
   *  re-enters fetchCircles every 20s, and a rotation is several round trips;
   *  without these the sweep would stack rotations on top of each other and
   *  retry a failing one every tick. Mirrors track-android's
   *  `rotationFailures` + ROTATION_BACKOFF_MS. */
  const rotationsInFlight = new Set<string>();
  const rotationFailedAt = new Map<string, number>();
  const ROTATION_BACKOFF_MS = 60_000;

  // Boundary modal state

  // Destination modal state
  const [showDestinationModal, setShowDestinationModal] = createSignal(false);
  const [destinationFromPlace, setDestinationFromPlace] = createSignal<{ lat: number; lng: number; name: string; address?: string } | null>(null);

  // Export data modal state
  const [showExportModal, setShowExportModal] = createSignal(false);
  const [showCoordExportModal, setShowCoordExportModal] = createSignal(false);

  // Support ticket modal state
  const [showSupportModal, setShowSupportModal] = createSignal(false);

  // Transfer ownership modal state
  const [showTransferOwnershipModal, setShowTransferOwnershipModal] = createSignal(false);
  /**
   * The circle the open Invite, Privacy or Transfer dialog was opened for:
   * the dialog acts on it, never on whichever circle is selected later.
   * One for all three; only one is ever open.
   */
  const [dialogCircle, setDialogCircle] = createSignal<string | null>(null);
  /** The More menu's reason under a Transfer that waits for the circle to open here. */
  const transferWaitsId = createUniqueId();
  const openCircleDialog = (open: (v: boolean) => void) => {
    setDialogCircle(selectedCircle());
    open(true);
  };
  createEffect(() => {
    const openedFor = dialogCircle();
    if (!openedFor || !(showInviteModal() || showPrivacyModal() || showTransferOwnershipModal())) return;
    const fate = circleDialogFate(openedFor, selectedCircle(), circles(), circleListComplete());
    if (fate === 'stay') return;
    setShowInviteModal(false);
    setShowPrivacyModal(false);
    setShowTransferOwnershipModal(false);
    setDialogCircle(null);
    if (fate === 'gone') notificationsStore.showToast(t('circles.notOnThisDevice'), undefined, 'info');
  });

  // Circle invites modal state
  const [showCircleInvitesModal, setShowCircleInvitesModal] = createSignal(false);

  // Received invites modal state
  const [showReceivedInvitesModal, setShowReceivedInvitesModal] = createSignal(false);
  /** "Ask to take over this circle", raised from the owner's row in the roster. */
  const [askingOwnership, setAskingOwnership] = createSignal(false);

  // Context menu state
  const [contextMenuPosition, setContextMenuPosition] = createSignal<{ x: number; y: number } | null>(null);
  const [contextMenuType, setContextMenuType] = createSignal<'map' | 'member' | 'place' | null>(null);
  const [contextMenuTarget, setContextMenuTarget] = createSignal<{ id: string; lat: number; lng: number; name?: string } | null>(null);

  // Sidebar section states
  const [showAlertsSection, setShowAlertsSection] = createSignal(false);

  // Map bearing for compass
  const [mapBearing, setMapBearing] = createSignal(0);

  // Track API URL for display name updates
  const apiUrl = import.meta.env.VITE_API_URL || '/api/v1';

  // Debounced save for display name
  let displayNameSaveTimeout: number | undefined;
  const saveDisplayName = async (name: string): Promise<boolean> => {
    setDisplayNameSaving(true);
    try {
      // The account's name: the server takes it to the account first, and keeps it here only once it did.
      const response = await fetch(`${apiUrl}/profile`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ display_name: name || null }),
      });
      const data = await response.json();
      // Members see only the name sealed in each circle: sealed again everywhere, now.
      if (data.success === true) circlesStore.ownNameChanged(data.data?.display_name ?? (name || null));

      setDisplayNameSaving(false);
      return data.success === true;
    } catch (err) {
      console.error('[MapView] saveDisplayName error:', errorLine(err));
      setDisplayNameSaving(false);
      return false;
    }
  };

  // Loading states
  const [isLeaving, setIsLeaving] = createSignal(false);
  const [leaveError, setLeaveError] = createSignal<string | null>(null);
  const [isDeletingCircle, setIsDeletingCircle] = createSignal(false);
  const [deleteCircleError, setDeleteCircleError] = createSignal<string | null>(null);
  const [isRemoving, setIsRemoving] = createSignal(false);
  // Set only when eject-and-rotate has been tried and refused. The no-rotate
  // fallback leaves the removed member holding a working key, so it is never
  // offered up front.
  const [removeError, setRemoveError] = createSignal<string | null>(null);
  const [removeWarning, setRemoveWarning] = createSignal<string | null>(null);
  /** Shown above the server's own line when the removal happened while behind. */
  const [removedLine, setRemovedLine] = createSignal<string | null>(null);
  // The locked circle whose explanation is open in the list, if any.
  const [lockInfoCircleId, setLockInfoCircleId] = createSignal<string | null>(null);

  // Auto-geocoding state for live markers

  // Get current user ID from auth store
  const getCurrentUserId = () => authStore.user()?.id;

  // The location panel is about a member who shares an approximate location,
  // as they are now (the panel may have opened while they shared their exact
  // one): it says "Approximate location" and drops the address, the
  // coordinates and the actions that start from their point. A memo, so a
  // refresh that changes nothing about it leaves the panel alone.
  const panelIsApproximate = createMemo(() => {
    const id = mapSearch.selectedLocation()?.memberId;
    if (!id) return false;
    const member = members().find((m) => m.id === id);
    // As drawn: a frozen location shared as an area is one too.
    return !!member && memberArea(asDrawn(member)) !== null;
  });

  // Fetch and store circle keys for decryption.
  //
  // The fetch+store loop is in lib/circleKeyHeal so the store guards can run it
  // too when they miss a key: one importer, so the two paths cannot drift on
  // wrap-signature verification. Self-key regeneration stays here: it POSTs
  // over live key material and is bounded to one attempt per page load, which a
  // heal callable from any guard must not inherit.
  /**
   * True when replacing the stored self key would lose nothing.
   *
   * The server answers `/latest` for the nil circle from the pseudonym recorded
   * in `user_self_keys`, which ingest writes only when a device successfully
   * sends a personal row. So an empty list means no device has ever recorded
   * personal tracking under the current key: nothing is encrypted under it and
   * minting a replacement is free. A non-empty list means some device is
   * actively using it, whether or not this browser can read what came back.
   *
   * Fails closed: a fetch that errors returns false, because "we could not
   * check" must never authorise overwriting live key material.
   */
  const personalTrackingIsEmpty = async (): Promise<boolean> => {
    try {
      const resp = await apiFetch(`/api/v1/circles/${SELF_CIRCLE_ID}/locations/latest`, { credentials: 'include' });
      if (!resp.ok) return false;
      const data = await resp.json();
      const locations = data?.data?.locations ?? data?.data ?? [];
      return Array.isArray(locations) && locations.length === 0;
    } catch {
      return false;
    }
  };

  const fetchCircleKeys = async () => {
    if (!hasUserKeys()) {
      return;
    }

    try {
      const { hasSelfKeyFromServer, selfKeyServed, selfKeyRetired, lookupOk, authFailed } = await importCircleKeysFromServer();

      // A refused lookup says nothing about this account's keys, so do not let
      // the panel below conclude "no self key" from it and ask an account
      // whose token simply lacks the `track` audience to sign in again. Auth
      // mints an auth-only token until an account is email-verified and
      // approved, and upgrades it on the next refresh. `apiFetch` performs
      // that refresh, so reaching here means it did not help.
      if (authFailed) {
        setPersonalLocationHealth('unreachable');
        return;
      }

      {
        // Auto-generate the self key when the account has none. Bounded to one
        // attempt per page load: POSTing a self key is an upsert over live key
        // material, so if regeneration ever fails to take, we must not rewrite
        // it on every refresh.
        //
        // Not when the server holds a key we could not open. That may be a
        // corrupt wrap, but it may also be a good key wrapped to a keypair this
        // browser does not have: the phone opens it fine and is still writing
        // under it. Minting then deletes the only server copy of the key every
        // existing personal row depends on, and Android will not mint one back
        // (by design, so two platforms cannot clobber each other), so the loss
        // is permanent the moment that phone is wiped.
        //
        // So: mint only when nothing is at stake: no key served at all, or one
        // served that demonstrably protects nothing (the account has no personal
        // location to lose). Anything else is reported, not overwritten, and the
        // phone re-publishes the key it already holds.
        console.log(`[MapView] Self key check: fromServer=${hasSelfKeyFromServer}, served=${selfKeyServed}, local=${hasSelfKey()}`);
        // lookupOk first: a fetch that failed reports selfKeyServed=false for
        // the same reason an empty account does, and one dropped connection
        // must not be enough to overwrite a key that is really there.
        //
        // A served key that opens only through an identity from before a
        // password reset is one no device of this account uses any more. It
        // is kept here to read with, and a new key goes over it: nothing to
        // lose, nobody asked.
        //
        // What needs no request comes first: the personal-tracking read is a
        // round trip, and its answer matters only when no key opened here.
        const mayMint = !hasSelfKeyFromServer && !hasSelfKey() && !selfKeyRegenerationAttempted
          && lookupOk && (!selfKeyServed || selfKeyRetired || await personalTrackingIsEmpty());
        // Asked again after the round trip: a key may have arrived here, or
        // another pass minted, meanwhile.
        if (mayMint && !hasSelfKey() && !selfKeyRegenerationAttempted) {
          selfKeyRegenerationAttempted = true;
          console.log('[MapView] Self key not found, generating...');
          // Mint, publish, and install only on a 2xx. The ordering lives in
          // lib/selfKeyPublish, because getting it wrong is silent: the
          // browser would go on sealing locations under a key the server never
          // took, and no other device could ever open them.
          const published = await publishNewSelfKey(getCurrentUserId(), { overPreResetCopy: selfKeyRetired });
          if (published.status === 'refused') {
            // `409 key_self_key_in_use`: the server holds a self key with data
            // under it and declined to replace it. Nothing was installed, so
            // this browser has no self key, and the panel has to say so:
            // personal tracking will not work here until the device holding that
            // key re-publishes it. Every other state of this panel describes a
            // poll; this one describes why the poll cannot happen at all.
            setPersonalLocationHealth('key-refused');
          }
        }
      }
    } catch (err) {
      console.error('Failed to fetch circle keys:', errorLine(err));
    }
  };

  /**
   * The refresh sweep over a circle list, matching track-android's
   * `autoRotateIfNeeded` and track-ios's loadCircles sweep.
   */
  const runRotationSweep = (mapped: Circle[]) => {
    // Auto-rotation sweep, matching track-android's `autoRotateIfNeeded`
    // and track-ios's loadCircles sweep. The server sets
    // key_rotation_needed whenever membership changes; without a sweep
    // here, a circle a member had left would wait for somebody's phone to
    // rotate it.
    //
    // circlesStore has this logic (`ownedNeedingRotation`), but only in
    // circlesStore.fetchCircles, which runs only after that store's own
    // actions: this component fetches /api/v1/circles itself. Calling
    // the store's rotateCircleKeys from here is what wires it up.
    //
    // Any member's browser may finish a flagged refresh: the server lets
    // any member rotate while the circle is flagged. A plain member's
    // browser does it only when it confirms everyone listed, and
    // otherwise leaves it to an owner or admin (rotateCircleKeys →
    // 'skipped'). A join needs no new key: it hands the current one over.
    //
    // Detached so a multi-round-trip rotation never delays the circle
    // list, and guarded by rotationsInFlight/rotationFailedAt because the
    // 20s poll re-enters this function.
    //
    // First, what only this page keeps (a ledger write that didn't hold)
    // goes into the ledger once a write holds: a reload never loses it.
    circlesStore.keepPageLedger();
    for (const c of mapped) {
      // This browser's hand-over, finished from here: read back, the plain
      // transfer, or its record built again. Nothing else re-keys the
      // circle meanwhile.
      if (circlesStore.handOverKept(c.id)) {
        if (rotationsInFlight.has(c.id) || Date.now() - (rotationFailedAt.get(c.id) ?? 0) < ROTATION_BACKOFF_MS) continue;
        rotationsInFlight.add(c.id);
        void circlesStore.finishHandOver(c.id)
          .then((outcome) => {
            if (outcome === 'pending') rotationFailedAt.set(c.id, Date.now());
            else rotationFailedAt.delete(c.id);
            if (outcome === 'done') void fetchCircles();
          })
          .catch((err) => {
            console.warn(`[MapView] the hand-over of circle ${c.id} didn't go through:`, errorLine(err));
            rotationFailedAt.set(c.id, Date.now());
          })
          .finally(() => rotationsInFlight.delete(c.id));
        continue;
      }
      // The key in use came here only through an identity from before a
      // password reset, which knows it, or was taken on trust at first contact
      // (and is handed to nobody from here). An owner or admin re-keys it
      // before sealing more under it; a plain member leaves it to the next
      // refresh.
      const mayReKey = !!c.isOwner || circlesStore.membershipView(c.id)?.isOwnerOrAdmin === true;
      const reKeyHere = mayReKey && (activeKeyCameViaPreviousIdentity(c.id) || activeKeyTakenOnTrust(c.id));
      // A record rejected here for whom it includes gets a repair, from any
      // member on a flagged circle, an owner or admin at any time, on the
      // rejected version's key; and this person's removals the chain doesn't
      // carry yet call for the next record whatever the flag says.
      const repair = circlesStore.repairDue(c.id) && (!!c.keyRotationNeeded || mayReKey);
      const owedRemovals = !repair && mayReKey && circlesStore.removalsOwed(c.id);
      // The chain owner's browser writes the roles its person gave into the
      // next record at once, whatever the flag says.
      const owedRoles = !repair && !owedRemovals && mayReKey && circlesStore.roleChangesDue(c.id);
      // A circle that has no record yet gets its first one from an owner's or
      // admin's browser at once, whatever the flag says.
      const transitionOnly = !c.keyRotationNeeded && !reKeyHere && !repair && !owedRemovals && !owedRoles && mayReKey && circlesStore.transitionDue(c.id);
      if (!c.keyRotationNeeded && !reKeyHere && !repair && !owedRemovals && !owedRoles && !transitionOnly) continue;
      if (!repair && !hasCircleKeyInUse(c.id)) continue; // nothing to re-wrap from
      if (rotationsInFlight.has(c.id)) continue;
      const failedAt = rotationFailedAt.get(c.id) ?? 0;
      if (Date.now() - failedAt < ROTATION_BACKOFF_MS) continue;

      rotationsInFlight.add(c.id);
      void (repair
        ? circlesStore.repairCircle(c.id)
        : circlesStore.rotateCircleKeys(c.id, transitionOnly ? { transitionOnly: true } : { cause: c.keyRotationCause }))
        .then((outcome) => {
          if (outcome === 'skipped') {
            // Nothing to change here (a join, handed over instead), or
            // left to an owner or admin. Back off like a refusal, so the
            // 20 s poll does not re-plan it constantly.
            rotationFailedAt.set(c.id, Date.now());
            return;
          }
          rotationFailedAt.delete(c.id);
          console.log(`[MapView] Auto-rotated keys for circle ${c.id}`);
          // The flag is cleared server-side; re-read so locations (which
          // were 403ing) resume without waiting for the next poll.
          void fetchCircles();
          if (selectedCircle() === c.id) void fetchMembers(c.id);
        })
        .catch((err) => {
          // A blocked key check lands here, which is a refusal, not a
          // glitch: some member's key changed unverified and we will not
          // seal a fresh circle key to it. Back off and retry; the
          // key-change alarm has already been raised to the user.
          rotationFailedAt.set(c.id, Date.now());
          console.warn(`[MapView] Auto-rotation failed for circle ${c.id}:`, errorLine(err));
        })
        .finally(() => rotationsInFlight.delete(c.id));
    }
  };

  /**
   * Why each member's location may not be updating (lib/memberSharing), read
   * again on the page's refresh rhythm, with the positions (lib/visibleRefresh).
   * The member list is only rebuilt when the roster moves, and the location poll
   * never removes anyone, so without this a member who paused or switched
   * sharing off would stay on the map at their last position, unexplained.
   * Statuses only: confirming the roster stays with fetchMembers, and a row
   * naming anyone not already listed changes nothing.
   */
  /**
   * A minor's switch on a member's row: whether that member sees their location in this
   * circle. The row follows once the roster says so.
   */
  const [locationChoiceFailed, setLocationChoiceFailed] = createSignal<string | null>(null);
  const chooseLocation = async (memberId: string, shared: boolean) => {
    const circleId = selectedCircle();
    if (!circleId) return;
    setLocationChoiceFailed(null);
    const saved = await circlesStore.setLocationChoice(circleId, memberId, shared);
    if (!saved) setLocationChoiceFailed(memberId);
    await refreshSharingStatuses(circleId);
  };

  const refreshSharingStatuses = async (circleId: string) => {
    const rows = await circlesStore.fetchFullRoster(circleId);
    if (!rows || selectedCircle() !== circleId || membersCircleId() !== circleId) return;
    const statuses = sharingStatusesFromRoster(rows);
    setMembers((prev) => applySharingStatuses(prev, statuses, getCurrentUserId() ?? null, new Date()));
    const listed = new Set(members().map((m) => m.id));
    notePictures(circleId, rows, (id) => listed.has(id));
  };

  /** The pictures a roster's rows name, for the members this page shows (stores/avatars). */
  const notePictures = (
    circleId: string,
    rows: ReadonlyArray<{ user_id?: string; id?: string; avatar_id?: string | null }>,
    shows: (userId: string) => boolean,
  ) => {
    avatarsStore.noteRoster(circleId, rows.flatMap((row) => {
      const userId = canonicalIdOrNull(row.user_id || row.id);
      return userId !== null && shows(userId) ? [{ userId, avatarId: row.avatar_id ?? null }] : [];
    }));
  };

  /**
   * No push tells the web of this, so a light poll of the circle list is how
   * this browser hears what the phones are woken for: a member owed the
   * circle's key (`delivery_needed`), a refresh to finish
   * (`key_rotation_needed`), or its own key having arrived for a circle it
   * could not open yet. One request per tick; the full refresh only when the
   * list changed, a locked circle opened, or a version moved. Its rhythm is
   * lib/membershipPoll's: slower while the tab is hidden, never stopped.
   */
  let stopMembershipPoll: (() => void) | null = null;
  let membershipTickRunning = false;
  const lockedImports = new LockedKeyImports();
  const membershipTick = async () => {
    if (membershipTickRunning || !hasUserKeys() || !authStore.isAuthenticated()) return;
    membershipTickRunning = true;
    try {
      // An invitation this page is waiting to see renewed is accepted by
      // itself once it names this account (no-op when none is).
      await circlesStore.retryRenewedInvites().catch(() => []);
      // The first list read failed: read it again, in full. With no circle to
      // change, nothing below would, and the panel would say "Loading your
      // circles…" for good.
      if (!circleListKnown()) {
        await fetchCircles();
        return;
      }
      const response = await apiFetch('/api/v1/circles', { credentials: 'include' });
      if (!response.ok) return;
      const data = await response.json();
      // Only rows that name a circle, by its canonical id: the nil id is the
      // personal key's slot, never a circle to sweep.
      const items: Array<{
        id: string;
        key_version?: number;
        member_count?: number;
        key_rotation_needed?: boolean;
        key_rotation_cause?: string;
        delivery_needed?: boolean;
        invites_need_renewal?: boolean;
        member_key_version?: number | null;
        encrypted_circle_key?: string | null;
        name_withheld?: boolean;
      }> = circleRowsFromServer(Array.isArray(data?.data?.items) ? data.data.items : [], 'the circle poll');
      const known = circles();
      const ids = new Set(items.map((c) => c.id));
      const listChanged = items.length !== known.length || known.some((c) => !ids.has(c.id));
      // A key may have been handed over for a circle this browser cannot open
      // yet: asked for when lib/membershipPoll's rule says, not every tick.
      const lockedRows = items.filter((c) => !hasCircleKeyInUse(c.id));
      const locked = lockedRows.map((c) => c.id);
      if (lockedImports.due(lockedRows, Date.now())) {
        const outcome = await importCircleKeysFromServer().catch(() => undefined);
        if (outcome?.lookupOk) lockedImports.imported(lockedRows, Date.now());
      }
      const opened = locked.some((id) => hasCircleKeyInUse(id));
      const versionMoved = items.some((c) => {
        const k = known.find((x) => x.id === c.id);
        return !!k && (k.keyVersion ?? 1) !== (c.key_version || 1);
      });
      // Pingolin hid a name, or showed it again: the full read words it (mapCircleRows).
      const withheldMoved = items.some((c) => {
        const k = known.find((x) => x.id === c.id);
        return !!k && (c.name_withheld === true) !== !!k.nameWithheld;
      });
      // The open circle's member list follows its roster: someone joined or
      // left, or a member owed the key got it ("Joining…" ends).
      const sel = selectedCircle();
      const selItem = items.find((c) => c.id === sel);
      const selKnown = known.find((c) => c.id === sel);
      const rosterMoved = !!sel && !!selItem && !!selKnown && (
        (selItem.member_count ?? selKnown.memberCount) !== selKnown.memberCount
        || (selItem.delivery_needed === true) !== !!selKnown.deliveryNeeded
        || (selItem.key_version || 1) !== (selKnown.keyVersion ?? 1)
      );
      if (listChanged || opened || versionMoved || withheldMoved) {
        await fetchCircles();
        // fetchCircles reads the open circle's members again itself when it
        // opened across that read; otherwise they follow the roster.
        const openedAcross = !!sel && circleOpenedAcross(selKnown, circles().find((c) => sameId(c.id, sel)));
        if (rosterMoved && sel && !openedAcross) void fetchMembers(sel);
        return;
      }
      const updated = known.map((k) => {
        const i = items.find((x) => x.id === k.id)!;
        return {
          ...k,
          memberCount: i.member_count ?? k.memberCount,
          keyRotationNeeded: i.key_rotation_needed || false,
          keyRotationCause: i.key_rotation_needed ? i.key_rotation_cause : undefined,
          deliveryNeeded: i.delivery_needed === true,
          invitesNeedRenewal: i.invites_need_renewal === true,
        };
      });
      setCircles(updated);
      if (rosterMoved && sel) void fetchMembers(sel);
      void circlesStore.syncMembership(updated.map((c) => ({
        ...c,
        isOwner: !!c.isOwner,
        canRotateKeys: !!c.isOwner,
        keyRotationNeeded: !!c.keyRotationNeeded,
        keyVersion: c.keyVersion ?? 1,
      })));
      runRotationSweep(updated);
    } catch (err) {
      console.warn('[MapView] membership poll failed:', errorLine(err));
    } finally {
      membershipTickRunning = false;
    }
  };

  // Which reads of the circle list may close the open circle: a read already
  // in flight when a circle is created or joined must not.
  const listReads = circleListReads();

  /** One row of the circle list, as the server serves it. */
  interface CircleApiResponse {
    id: string;
    owner_id: string;
    encrypted_name?: { nonce: string; ciphertext: string };
    member_count?: number;
    key_rotation_needed?: boolean;
    key_version?: number;
    key_rotation_cause?: string;
    member_key_version?: number;
    encrypted_circle_key?: string;
    delivery_needed?: boolean;
    invites_need_renewal?: boolean;
    /** Pingolin hid the name after a report. */
    name_withheld?: boolean;
  }

  /**
   * The circle list's rows as the page shows them, opened with the keys held
   * now. `wasReset` picks the explanation for a circle this browser cannot read.
   */
  const mapCircleRows = (circleItems: CircleApiResponse[], wasReset: boolean) => {
    const currentUserId = getCurrentUserId();
    return circleItems.map((c: CircleApiResponse) => {
      // One placeholder for every circle this browser cannot read, and a
      // cause-specific explanation behind it. A name such as 'Circle'
      // would look like a real one and explain nothing.
      const locked = !hasCircleKey(c.id);
      let name = locked ? t('circles.lockedName') : t('circles.nameUnavailable');

      // A name Pingolin hid shows as the quoted neutral word and is not opened; a circle this browser can't
      // open keeps the locked placeholder. Else decrypt the name if we have the key.
      if (c.name_withheld && !locked) {
        name = shownCircleName(c);
      } else if (c.encrypted_name && !locked) {
        try {
          name = decryptDataV2(c.id, {
            nonce: c.encrypted_name.nonce,
            ciphertext: c.encrypted_name.ciphertext,
          }, 'name');
        } catch (err) {
          console.error(`Failed to decrypt name for circle ${c.id}:`, errorLine(err));
        }
      }

      return {
        id: c.id,
        name,
        memberCount: c.member_count || 0,
        isOwner: sameId(c.owner_id, currentUserId),
        // Drives the rotation sweep (from the read that acts), and, for a
        // departure, the banner owners and admins see while a removed member
        // still holds the live key.
        keyRotationNeeded: c.key_rotation_needed || false,
        keyRotationCause: c.key_rotation_needed ? c.key_rotation_cause : undefined,
        keyVersion: c.key_version || 1,
        deliveryNeeded: c.delivery_needed === true,
        invitesNeedRenewal: c.invites_need_renewal === true,
        nameWithheld: c.name_withheld === true,
        locked,
        lockCause: locked
          ? lockedCircleCause({
              hasWrap: !!c.encrypted_circle_key,
              memberKeyVersion: c.member_key_version,
              circleKeyVersion: c.key_version || 1,
              importOutcome: circleKeyOutcome(c.id),
              heldButStale: hasAnyCircleKeyVersion(c.id) && getKeyVersionFloor(c.id) > 0,
              accountWasReset: wasReset,
            })
          : undefined,
      };
    });
  };

  /** One read of the circle list: its body, or null when it failed (nothing then changes). */
  const readCircleList = async (): Promise<{ success?: boolean; data?: any } | null> => {
    try {
      const response = await apiFetch('/api/v1/circles', {
        credentials: 'include',
      });
      console.log(`[MapView] /api/v1/circles response status: ${response.status}`);
      return response.ok ? await response.json() : null;
    } catch (err) {
      console.error('[MapView] Failed to read the circle list:', errorLine(err));
      return null;
    }
  };

  /**
   * The page's first list, read while the keys are imported
   * (lib/circleListLoad): it shows the circles and opens the first one, a
   * round trip sooner. It notes, writes, delivers, rotates and closes
   * nothing, and does not count as the list being known (the circle poll's
   * full read waits on that); the read after the import, in `fetchCircles`,
   * does all of that.
   */
  const showCirclesEarly = async (data: { success?: boolean; data?: any }) => {
    const items = data.data?.items || data.data;
    const circleItems = circleRowsFromServer(Array.isArray(items) ? items : [], 'the first circle list');
    if (!data.success || circleItems.length === 0) return;
    const wasReset = circleItems.some((c: CircleApiResponse) => !hasCircleKey(c.id) && !!c.encrypted_circle_key)
      ? await accountWasReset(import.meta.env.VITE_API_URL || '/api/v1')
      : false;
    const mapped = mapCircleRows(circleItems as CircleApiResponse[], wasReset);
    setCircles(mapped);
    circlesStore.replaceCircles(mapped.map((c) => ({ ...c, canRotateKeys: c.isOwner })));
    if (!selectedCircle()) setSelectedCircle(mapped[0].id);
  };

  // Fetch circles from API. The page's first list is asked for while the keys
  // import, and only shown (`showCirclesEarly`); this read acts on it.
  let firstListAsked = false;
  const fetchCircles = async () => {
    console.log('[MapView] fetchCircles called');
    try {
      const early = earlyCircleList(!firstListAsked, readCircleList);
      firstListAsked = true;
      // First, fetch and store circle keys for decryption
      await fetchCircleKeys();

      // Only fetch personal location and places if we have keys (required for decryption)
      if (hasUserKeys()) {
        // Now fetch personal location (needs self key from fetchCircleKeys)
        fetchPersonalLocation();

        // Fetch places now that keys are available
        //
        // …and then the place alerts, because fetchAlerts carries the
        // circle-key-rotation recovery (refreshStaleAlertHashes). A rotation,
        // which a member removal causes, re-keys the hash the worker matches on,
        // and an alert whose match hashes went stale would stay silent. Android
        // heals off its background location tick (BoundaryRepository ->
        // refreshPlaceAlerts); this gives web the same guarantee at the point
        // where the circle keys the hashes are derived from are known to be
        // loaded.
        //
        // Ordered after places: resolveAlertHashCircle falls back to the place's
        // circle when the server sends no routing circle_id, and that lookup reads
        // placesStore.
        placesStore.fetchPlaces().then(() => {
          void placeAlertsStore.fetchAlerts();
        });
      } else {
        console.log('[MapView] Skipping personal location and places fetch - no keys available');
      }

      await early.show(showCirclesEarly);
      // The read that acts: its token as it is issued.
      const read = listReads.ask();
      const data = await readCircleList();
      if (data) {
        // API returns PaginatedResponse: { items: [...], has_more, next_cursor }
        const items = data.data?.items || data.data;
        // Only rows that name a circle, by its canonical id: the nil id is the
        // personal key's slot, never a circle to list, re-key or deliver in.
        const circleItems = circleRowsFromServer(Array.isArray(items) ? items : [], 'the circle list');
        console.log(`[MapView] Circles API returned ${circleItems.length} circles`);
        if (data.success) setCircleListKnown(true);
        if (data.success && circleItems.length > 0) {
          // Asked only if some circle turns out unreadable: has an email reset
          // ever replaced this account's keys? It picks the explanation.
          const wasReset = circleItems.some((c: CircleApiResponse) => !hasCircleKey(c.id) && !!c.encrypted_circle_key)
            ? await accountWasReset(import.meta.env.VITE_API_URL || '/api/v1')
            : false;
          // Tell the key store where each circle has moved to: a key older
          // than that (a rotation left us pending) must not seal anything new.
          for (const c of circleItems as CircleApiResponse[]) {
            if (typeof c.key_version === 'number') noteCircleKeyVersion(c.id, c.key_version);
          }
          const mapped = mapCircleRows(circleItems as CircleApiResponse[], wasReset);
          // The open circle opened across this read: its members were read
          // while it was locked, every name "Member". Read them again, once,
          // whichever path read the list. Decided against the list the page
          // had, so before it is replaced.
          const open = selectedCircle();
          const openedHere = !!open && circleOpenedAcross(
            circles().find((c) => sameId(c.id, open)),
            mapped.find((c) => sameId(c.id, open)),
          );
          // The server returns circles in the user's saved order
          // (per-user circle_members.position); render them as-is.
          batch(() => {
            setCircleListComplete(!data.data?.has_more && listReads.mayClose(read));
            setCircles(mapped);
          });
          if (openedHere && open) void fetchMembers(open);
          // What the changes waiting to sync check against: the complete list
          // says which circles are gone, and a readable name is what their
          // lines say once this browser falls behind that circle.
          if (!data.data?.has_more) noteCircleList(mapped.map((c) => c.id));
          for (const c of mapped) if (!c.locked && c.name !== t('circles.nameUnavailable')) noteCircleName(c.id, c.name);
          // The bell's rows named before these keys and names were in say "A
          // member …" or lose their circle: look those up again.
          void notificationsStore.nameAgain();
          // The store's list is what the modals and banners read (circle
          // pickers, the privacy dialog's title, the history countdown's
          // circle's name, the invite's plaintext name). Otherwise only that
          // store's own actions fill it (its fetchCircles), so hand it this
          // list, or on a fresh page every one of those reads an empty array.
          circlesStore.replaceCircles(mapped.map((c) => ({ ...c, canRotateKeys: c.isOwner })));
          // A circle that is new, or whose key moved on, gets this account's picture again.
          void avatarsStore.ensureAvatarShares();
          // Who is in each circle, as this browser confirms it, and handing the
          // current key to members who are owed it. The web gets no push, so the
          // list's `delivery_needed` is what wakes this.
          void circlesStore.syncMembership(mapped.map((c) => ({ ...c, canRotateKeys: c.isOwner })));
          // A circle this browser cannot open asks the other members' apps for
          // a copy it can use (at most every 10 minutes per circle).
          for (const c of mapped) if (c.locked) void circlesStore.requestAccess(c.id);
          // A circle that left the complete list (deleted by its owner, or
          // this person was removed) is no longer the open one; the first
          // circle opens instead, just below. Only the newest read asked for
          // after the latest create or join may close it.
          if (listReads.mayClose(read)) {
            setSelectedCircle(openCircleAfterList(selectedCircle(), mapped.map((c) => c.id), !data.data?.has_more));
          }
          // Auto-select the first circle in the saved order, so signing in
          // opens your first circle.
          const firstCircleId = circles()[0]?.id;
          if (!selectedCircle() && firstCircleId) {
            console.log(`[MapView] Auto-selecting first circle: ${firstCircleId}`);
            setSelectedCircle(firstCircleId);
          }

          runRotationSweep(mapped);
        } else {
          batch(() => {
            setCircleListComplete(!!data.success && listReads.mayClose(read));
            setCircles([]);
          });
          if (data.success) {
            noteCircleList([]);
            // No circle left: none is open.
            if (listReads.mayClose(read)) setSelectedCircle(openCircleAfterList(selectedCircle(), [], !data.data?.has_more));
          }
        }
      }
    } catch (err) {
      console.error('[MapView] Failed to fetch circles:', errorLine(err));
    }
    // A circle this browser caught up on runs its waiting changes.
    pendingChangesStore.kick('circles');
  };

  // Fetch members and their locations when circle is selected
  const fetchMembers = async (circleId: string) => {
    console.log(`[MapView] fetchMembers called for circle: ${circleId}`);

    try {
      // Fetch members and locations in parallel
      const [membersRes, locationsRes] = await Promise.all([
        fetch(`/api/v1/circles/${circleId}/members`, { credentials: 'include' }),
        fetch(`/api/v1/circles/${circleId}/locations/latest`, { credentials: 'include' }),
      ]);

      if (!membersRes.ok) {
        console.error(`[MapView] Members API error: ${membersRes.status}`);
        return;
      }
      // A locations failure must not take the roster down with it. Returning
      // here, before setMembers, would show an empty member list while the
      // sidebar row above it still reads "2 members", with nothing to explain
      // it, although /members itself answered 200. The members are listed
      // without positions instead.
      const locationsOk = locationsRes.ok;
      locationsStore.notePositionsRead(circleId, locationsOk);
      if (!locationsOk) {
        console.warn(
          `[MapView] Locations API error: ${locationsRes.status} — rendering members without locations`,
        );
      }

      const [membersData, locationsData] = await Promise.all([
        membersRes.json(),
        locationsOk ? locationsRes.json() : Promise.resolve(null),
      ]);

      // Members API returns PaginatedResponse: { items: [...] }
      const memberItems = membersData.data?.items || (Array.isArray(membersData.data) ? membersData.data : []);
      if (!membersData.success || memberItems.length === 0) {
        console.error('[MapView] Members API returned invalid data');
        return;
      }

      // Confirm the roster: departed members are retired first, then only
      // members this browser confirms (invited by someone with the authority,
      // or approved here) are pinned and shown. A changed key asks "Is this
      // really…?"; owners and admins are asked about members nobody can
      // confirm. Confirming needs the whole roster, so a paged one is re-read
      // in full.
      if (membersData.data?.has_more) {
        await circlesStore.confirmCircleRoster(circleId);
      } else {
        circlesStore.confirmRosterItems(circleId, memberItems);
      }
      const membership = circlesStore.membershipView(circleId);

      // Map locations by (canonical) user_id for quick lookup
      const locationMap = new Map<string, { lat: number; lng: number; timestamp: Date }>();
      // How each member's row says to show them: the area drawn instead of a
      // pin while they share an approximate location, else null
      // (lib/approximateLocation). The server's word on the member, so it
      // holds whichever point ends up shown for them, a carried one included.
      const areaMap = new Map<string, number | null>();
      // And the row's word itself, for the point shown at the area's centre.
      const sharingMap = new Map<string, RowSharing>();
      const locationItems = locationsData?.data?.locations || (Array.isArray(locationsData?.data) ? locationsData.data : []);
      if (locationsData?.success && locationItems.length > 0) {
        console.log(`[MapView] Received ${locationItems.length} location(s) from /latest API`);
        // The store's own decoder and rules (lib/locationRows): a row naming
        // me is dropped before it opens, and one opened only under a key
        // version this browser doesn't seal under is history.
        const me = getCurrentUserId() ?? null;
        const tally = { notAUuid: 0, history: 0, future: 0 };
        const carry = (userId: string, fallback: Date) => {
          // A drop is not "this member has no location". The commonest
          // cause is not a replay at all: the store's own poll of
          // /locations/latest fires from the same circle-select as this
          // fetch, and whichever decrypts first advances the shared
          // high-water so the other sees `authTsMs <= lastTs`. Recover the
          // accepted point, from our own last render if we have one, else
          // from the guard's memory of what it accepted. `members()` is
          // empty on first load and holds the previous circle on a switch,
          // so relying on it alone would leave the member with no
          // coordinates, a grey status dot and no marker until the next
          // poll up to 5 minutes later.
          const prior = members().find((p) => sameId(p.id, userId));
          const carried = prior && prior.lat !== undefined && prior.lng !== undefined
            ? { lat: prior.lat, lng: prior.lng, timestamp: prior.locationTimestamp ?? fallback }
            : (() => {
                const pt = locationsStore.lastAcceptedLocation(circleId, userId);
                return pt ? { lat: pt.lat, lng: pt.lng, timestamp: new Date(pt.timestampMs) } : null;
              })();
          if (carried) locationMap.set(userId, carried);
        };
        for (const loc of locationItems) {
          if (!loc.encrypted_payload) {
            console.warn('[MapView] Location missing encrypted_payload');
            continue;
          }
          if (!hasCircleKey(circleId)) {
            console.warn('[MapView] No circle key available for decryption');
            continue;
          }
          try {
            const decoded = await decodeLocationRow(circleId, loc, me, fetchAndCacheSessionKey);
            if (decoded.kind === 'drop') {
              if (decoded.reason === 'not-a-uuid') tally.notAUuid++;
              continue;
            }
            const d = decoded.row;
            areaMap.set(d.userId, locationsStore.approximateArea(circleId, d.userId, d.sharing));
            sharingMap.set(d.userId, d.sharing);
            const timestamp = new Date(d.timestampMs);
            // History: never live, never a "last seen", never alert input;
            // the point accepted before stays.
            if (!d.current) {
              tally.history++;
              carry(d.userId, timestamp);
              continue;
            }
            // Replay/reorder guard: this discrete refresh shares the store's
            // per-(circle,user) high-water map (locationsStore) so it can't
            // set a stale position the guarded poll path would reject. On a
            // drop, keep the member's last-good displayed position rather than
            // moving the marker backward in authenticated time.
            // `accuracyMeters` feeds subscriber-side place alerts, not the
            // marker: a bubble-mode member's accuracy is floored to the bubble
            // cell by the sender, and without it a snapped point is judged
            // against a true place ring as though it were exact. Non-finite or
            // absent stays null: unknown, so evaluate. `allowAlertsOnMe` is
            // the row's plaintext consent for place alerts: absent = unknown =
            // allowed, as everywhere else.
            const authTsMs = d.timestampAuthenticated ? d.timestampMs : null;
            if (authTsMs !== null && authTsMs > Date.now() + MAX_FUTURE_SKEW_MS) tally.future++;
            if (!locationsStore.acceptMemberLocation(circleId, d.userId, authTsMs, {
              lat: d.lat,
              lng: d.lng,
              timestampMs: d.timestampMs,
              accuracyMeters: d.accuracy,
              allowAlertsOnMe: d.allowAlertsOnMe,
              zoneLocked: d.zoneLocked,
            })) {
              carry(d.userId, timestamp);
              console.log('[MapView] Dropped a replayed/reordered location');
              continue;
            }
            locationMap.set(d.userId, { lat: d.lat, lng: d.lng, timestamp });
          } catch (err) {
            console.error('[MapView] Failed to decrypt location:', errorLine(err));
          }
        }
        const line = tallyLine('the member refresh', tally);
        if (line) console.warn(line);
      } else {
        console.warn('[MapView] Locations API failed or returned invalid data');
      }
      // This read's frozen last locations, in place of the last read's (the
      // store's rules; a failed read is no news and changes none).
      if (locationsOk && locationsData?.success) {
        await locationsStore.noteFrozenRows(circleId, locationsData.data?.last_known);
      }

      // Build member list with locations. Preserve any locationHistory already
      // attached to the matching prev member: fetchLocationHistory runs on its
      // own effect and can complete before this member-list refresh, so without
      // carrying history forward every re-poll of the members endpoint could
      // wipe the other members' trails. Self trails are not affected because
      // those render from the separate personalLocationHistory signal.
      const prevMembers = members();
      const circle = circles().find(c => c.id === circleId);
      type RosterRow = { id: string; user_id?: string; name?: string; display_name?: string; encrypted_display_name?: { nonce: string; ciphertext: string }; last_seen?: string; status?: string; is_online?: boolean; role?: string; sharing_public_key?: string; signing_public_key?: string; update_requested?: boolean; location_sharing?: string; sharing_paused_until?: string | null; avatar_id?: string | null; };
      // Nobody the server lists without a valid invitation is shown: not in
      // the list, not on the map, not in the count. Every id in its canonical
      // spelling; a roster id that is no UUID names nobody.
      const visibleItems = (memberItems as RosterRow[]).filter((m) => {
        const id = canonicalIdOrNull(m.user_id || m.id);
        return id !== null && (!membership || membership.shown.has(id));
      });
      const me = getCurrentUserId() ?? null;
      const rebuiltAt = new Date();
      const updatedMembers: MemberWithHistory[] = visibleItems.map((m: RosterRow) => {
        const userId = canonicalIdOrNull(m.user_id || m.id)!;
        const prior = prevMembers.find(p => p.id === userId);
        // A failed locations fetch tells us nothing about where anyone is, so it
        // is not evidence that everybody stopped sharing. Carry the previous fix
        // forward instead of blanking every marker on the map. My own entry is
        // the personal feed's reading, never a circle row: any co-member could
        // have written one of those.
        const own = sameId(userId, me) ? personalLocation() : null;
        const fresh = own ?? locationMap.get(userId);
        const found: { lat: number; lng: number; timestamp?: Date } | undefined =
          fresh ?? (!locationsOk && prior?.lat !== undefined && prior?.lng !== undefined
            ? { lat: prior.lat, lng: prior.lng, timestamp: prior.locationTimestamp }
            : undefined);
        // Under "approximate", never a point that no phone snapped: the store
        // snaps it once and keeps it for that fix (lib/approximateLocation).
        // Not my own entry; a point carried with no answer from /locations was
        // shown before, as it is.
        const sharingNow = sameId(userId, me) ? undefined : sharingMap.get(userId);
        const location = found && sharingNow
          ? {
              ...found,
              ...locationsStore.approximatePoint(circleId, userId, {
                lat: found.lat,
                lng: found.lng,
                timestampMs: (found.timestamp ?? rebuiltAt).getTime(),
              }, sharingNow),
            }
          : found;
        // An area instead of a pin while they share an approximate location;
        // never for my own entry, which is my own reading. With no answer from
        // /locations, the carried point keeps the shape it had.
        const areaRadiusMeters = sameId(userId, me) || !location
          ? null
          : locationsOk
            ? areaMap.get(userId) ?? null
            : prior?.areaRadiusMeters ?? null;
        // E2EE: Prefer encrypted display name (decrypted with circle key)
        let memberName = m.display_name || m.name || t('circles.member');
        // Known: a name this page opened. The server's plain one beside it is
        // a label only, never a name a line says or a transfer is made on.
        let nameKnown = false;
        if (m.encrypted_display_name && hasCircleKey(circleId)) {
          try {
            memberName = decryptDataV2(circleId, m.encrypted_display_name, 'display_name');
            nameKnown = memberName.trim().length > 0;
          } catch { /* fall back to plaintext */ }
        }
        // Someone not sharing with this circle is listed with the reason and
        // no position: not a carried one, not the last one this page saw.
        return withoutPositionIfNotSharing({
          id: userId,
          name: memberName,
          nameKnown,
          circleName: circle?.name,
          // No time here: the members list sends no last-seen, and `status` is the
          // membership's state ("active"), an untranslated word that is no answer to
          // when they were last seen.
          lastSeen: '',
          isOnline: location?.timestamp ? (Date.now() - location.timestamp.getTime() < LIVE_THRESHOLD_MS) : false,
          lat: location?.lat,
          lng: location?.lng,
          locationTimestamp: location?.timestamp,
          role: (m.role as 'owner' | 'admin' | 'member') || 'member',
          // The roster serves both keys to every member (the dedicated
          // member-public-keys route is owner/admin-only and 403s a plain
          // member), so this is the source for the safety-number check.
          sharingPublicKey: m.sharing_public_key,
          signingPublicKey: m.signing_public_key,
          joining: !!membership?.joining.has(userId.toLowerCase()),
          askedToUpdate: m.update_requested === true,
          locationHistory: prior?.locationHistory,
          sharing: sharingStatusFromRoster(m),
          areaRadiusMeters,
        }, me, rebuiltAt);
      });

      const membersWithLocation = updatedMembers.filter((m: MemberWithHistory) => m.lat !== undefined && m.lng !== undefined);
      console.log(`[MapView] ${updatedMembers.length} members, ${membersWithLocation.length} with locations`);
      // An answer for a circle no longer open is late (X → Y → Z, Y's answer
      // last): its rows would be another circle's, and their actions with
      // them.
      if (!sameId(circleId, selectedCircle())) return;
      setMembers(updatedMembers);
      setMembersCircleId(circleId);
      notePictures(circleId, visibleItems, () => true);
    } catch (err) {
      console.error('[MapView] Failed to fetch members:', errorLine(err));
      // No answer at all (offline): the positions weren't read either.
      locationsStore.notePositionsRead(circleId, false);
    }
  };

  /**
   * What "This browser keeps trying by itself" promises, on its own
   * one-minute clock so it holds while the location refresh is paused (a
   * hidden tab; lib/visibleRefresh): the silent key handoff while this tab
   * has no keys (rate limited to one a minute), then everything those keys
   * open (`fetchCircles` imports them); or one more import while the personal
   * record's key is missing (the heal's own cooldown applies).
   */
  const KEY_RETRY_MS = 60_000;
  let keyRetryRunning = false;
  const retryKeysByItself = async () => {
    if (keyRetryRunning || !authStore.isReady() || !authStore.isAuthenticated()) return;
    keyRetryRunning = true;
    try {
      if (!hasUserKeys()) {
        if (await authStore.retryKeyHandoff()) await fetchCircles();
      } else if (!hasCircleKeyInUse(SELF_CIRCLE_ID)) {
        await ensureCircleKey(SELF_CIRCLE_ID);
      } else if (personalLocationHealth() === 'undecryptable') {
        // The copy held here is not the one the data is under. Look again on
        // this clock, adopting a copy another device published (only the
        // account's own, signed, data key) or asking them again, and read the
        // personal location as soon as it opens. No reload.
        await recheckPersonalCopy();
        void fetchPersonalLocation();
      }
    } finally {
      keyRetryRunning = false;
    }
  };
  const keyRetryId = window.setInterval(() => void retryKeysByItself(), KEY_RETRY_MS);
  onCleanup(() => clearInterval(keyRetryId));

  /**
   * A restore of data from before a password reset reaches this page without
   * a reload. Asked by auth's nudge (passed on by the service worker) and by
   * the page becoming visible while a circle here is locked since a reset;
   * limited and merged in lib/identityRecheck. When something new opens, the
   * circles load again and open with it.
   */
  const identityRecheck = createIdentityRechecker({
    recheck: () => recheckPreviousIdentities(import.meta.env.VITE_API_URL || '/api/v1'),
    onOpened: () => void fetchCircles(),
  });
  // The circles changed elsewhere (sw.js's `privacy-check`: a circle deleted,
  // this person removed, a privacy change on another device): read them again
  // now. Wakes close together make one read, and one after it.
  const circlesWake = createWakeRead(() => fetchCircles());
  const onWorkerMessage = (e: MessageEvent) => {
    if (e.data?.type === 'identities-check') identityRecheck.request();
    if (e.data?.type === 'privacy-check') circlesWake.request();
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible' && circles().some((c) => c.lockCause === 'reset')) identityRecheck.request();
  };
  navigator.serviceWorker?.addEventListener('message', onWorkerMessage);
  document.addEventListener('visibilitychange', onVisible);
  onCleanup(() => {
    navigator.serviceWorker?.removeEventListener('message', onWorkerMessage);
    document.removeEventListener('visibilitychange', onVisible);
    identityRecheck.reset();
  });

  // `hasUserKeys()` is not a signal; `keyHandoffs` moves when a later silent
  // handoff brings the keys, so "Getting your location ready" goes by itself.
  const noUserKeys = createMemo(() => {
    authStore.keyHandoffs();
    return !hasUserKeys();
  });

  // Fetch the current user's personal location (always shown on map)
  const fetchPersonalLocation = async () => {
    console.log('[MapView] fetchPersonalLocation called');
    if (!hasCircleKeyInUse(SELF_CIRCLE_ID)) {
      console.log('[MapView] No self key available, skipping personal location fetch');
      // Sooner than the one-minute clock when this poll runs anyway.
      void retryKeysByItself();
      // 'key-refused' is also a state with no self key loaded, and it is set one
      // call earlier: fetchCircles runs fetchCircleKeys and then this. It says
      // something 'no-key' does not, and its hint is the only one that can help;
      // 'no-key' only says this browser keeps trying, and no retry can produce a
      // key the server refused to let this browser mint.
      if (personalLocationHealth() !== 'key-refused') {
        setPersonalLocationHealth('no-key');
      }
      return;
    }
    console.log('[MapView] Has self key, fetching personal location...');

    try {
      const response = await apiFetch(`/api/v1/circles/${SELF_CIRCLE_ID}/locations/latest`, { credentials: 'include' });
      console.log('[MapView] Personal location API response status:', response.status);
      if (!response.ok) {
        console.warn('[MapView] Personal location fetch failed:', response.status);
        setPersonalLocationHealth('unreachable');
        return;
      }

      const data = await response.json();
      // API returns {success: true, data: {locations: [...]}}
      const locations = data.data?.locations || data.data || [];
      console.log(`[MapView] Personal location response: success=${data.success}, locations=${locations.length}`);
      if (data.success && Array.isArray(locations) && locations.length > 0) {
        // The server hands back exactly one row for personal tracking (it
        // collapses every device pseudonym with max_by_key(latest_ts)), so
        // falling out of this loop means the fix we were served would not
        // open, not that there was nothing to read.
        let previousKey = false;
        for (const loc of locations) {
          if (loc.encrypted_payload) {
            try {
              // This account's own fix, sealed under the personal key in
              // use: a personal row opens only with this account's own
              // session keys, and one under a retired personal key is
              // history, not "Your Location".
              const decoded = await decodeLocationRow(SELF_CIRCLE_ID, loc, null, fetchAndCacheSessionKey);
              if (decoded.kind === 'row' && !decoded.row.current) previousKey = true;
              if (decoded.kind !== 'row' || !decoded.row.current) continue;
              const { lat, lng, timestampMs } = decoded.row;
              console.log('[MapView] Personal location set');
              setPersonalLocation({ lat, lng, timestamp: new Date(timestampMs) });
              setPersonalLocationHealth('ok');
              return;
            } catch (err) {
              console.error('[MapView] Failed to decrypt personal location:', errorLine(err));
            }
          }
        }
        // Served a fix, opened none of it. The self key this browser holds is
        // not the one the sender sealed with, which does not heal on its own:
        // POST /users/me/self-key is an upsert and only web/iOS ever mint a
        // replacement (Android keeps its original). Say so instead of leaving
        // the last readable fix on screen wearing a live timestamp.
        if (previousKey) {
          // It opened, under a personal key replaced since (a reset): the
          // phone has not sent a fix under the key in use yet. History, so
          // nothing to show, and nothing to heal: asking the phones to publish
          // their copy again would bring back the replaced key.
          console.info('[MapView] Personal location is under a replaced personal key; waiting for the next fix');
          setPersonalLocationHealth('previous-key');
          return;
        }
        console.warn('[MapView] Personal location served but undecryptable — self key mismatch');
        setPersonalLocationHealth('undecryptable');
      } else {
        setPersonalLocationHealth('empty');
      }
    } catch (err) {
      console.error('[MapView] Failed to fetch personal location:', errorLine(err));
      setPersonalLocationHealth('unreachable');
    }
  };

  // Detect a free-tier history clamp from a /locations response. The backend
  // reports history_days_allowed; if our requested start predates that window the
  // results were silently shortened, so surface the dismissible upgrade note.
  const applyHistoryClamp = (data: { data?: { history_days_allowed?: number } }, start: Date | null) => {
    const allowed = data?.data?.history_days_allowed;
    if (typeof allowed !== 'number') return;
    setHistoryDaysAllowed(allowed);
    const todayBucket = dateToDayBucket(new Date());
    const startBucket = start ? dateToDayBucket(start) : todayBucket;
    const clamped = startBucket < todayBucket - allowed;
    setHistoryClamped(clamped);
    if (clamped) setHistoryNoteDismissed(false);
  };

  // Fetch location history for all members in a circle within a time range
  const fetchLocationHistory = async (circleId: string, start: Date | null, end: Date | null) => {
    // Don't fetch history in pure live mode
    if (start === null && end === null) return;

    try {
      // Build query parameters with day buckets. The server's end bucket is
      // inclusive; the day after it covers a phone whose clock runs ahead.
      // When end is null (meaning "up to now"), today is the end.
      const params = new URLSearchParams();
      if (start) {
        params.set('start_day_bucket', String(dateToDayBucket(start)));
      }
      // Always send end_day_bucket: tomorrow if end is null, to get all data up to now
      const endBucket = end ? dateToDayBucket(end) + 1 : dateToDayBucket(new Date()) + 1;
      params.set('end_day_bucket', String(endBucket));
      // Request all available data for the time range
      params.set('limit', '10000');

      const url = `/api/v1/circles/${circleId}/locations?${params.toString()}`;
      console.log(`[History] Fetching history`);
      const response = await fetch(url, { credentials: 'include' });

      if (!response.ok) {
        console.error(`[History] API returned ${response.status}`);
        return;
      }

      const data = await response.json();
      // API returns { success: true, data: { locations: [...] } }
      const locations = data.data?.locations;
      if (!data.success || !Array.isArray(locations)) {
        console.warn('[History] API returned invalid data');
        return;
      }
      applyHistoryClamp(data, start);
      console.log(`[History] Received ${locations.length} location point(s)`);

      // Check if we have the circle key for decryption
      if (!hasCircleKey(circleId)) {
        console.warn('[History] No circle key available for decryption');
        return;
      }

      // Group decrypted locations by user_id
      const historyByUser = new Map<string, LocationPoint[]>();

      // Chunk the decrypt loop: a 365-day history can be up to 10k synchronous
      // libsodium decrypts, which would freeze the UI thread if run in one go.
      // Yield to the macrotask queue every 150 decrypts so the page stays
      // responsive. Order is unaffected: points are sorted by timestamp below.
      let decryptCount = 0;
      for (const loc of locations) {
        if (!loc.encrypted_payload) continue;
        if (++decryptCount % 150 === 0) {
          await new Promise((res) => setTimeout(res, 0));
        }

        try {
          // Decrypt user_id (may not exist in mobile SDK locations)
          let userId: string | undefined;
          if (loc.encrypted_user_id) {
            try {
              userId = decryptDataV2(circleId, {
                nonce: loc.encrypted_user_id.nonce,
                ciphertext: loc.encrypted_user_id.ciphertext,
              }, 'user_id');
            } catch { /* mobile SDK locations don't have encrypted_user_id */ }
          }
          // Fallback chain: user_id (from backend mapping), user_pseudonym,
          // or 'self'. Explicitly typed: loc is untyped response JSON, so
          // assigning loc.user_id (any) back into userId would widen it to
          // string | undefined, which the Map operations below don't
          // accept. The trailing 'self' literal makes this definite.
          const ownerId: string = userId || loc.user_id || (loc as any).user_pseudonym || 'self';
          // A circle's row naming me is never my trail: my own is the personal
          // history.
          if (sameId(loc.user_id, getCurrentUserId()) || sameId(userId, getCurrentUserId())) continue;

          const decryptedJson = await decryptPayload(circleId, loc.encrypted_payload, ownerId);
          if (!decryptedJson) continue;
          const decrypted = JSON.parse(decryptedJson);

          // Handle both field naming conventions:
          // - Web format: { lat, lng }
          // - Android SDK format: { latitude, longitude }
          const lat = typeof decrypted.lat === 'number' ? decrypted.lat : (typeof decrypted.latitude === 'number' ? decrypted.latitude : NaN);
          const lng = typeof decrypted.lng === 'number' ? decrypted.lng : (typeof decrypted.longitude === 'number' ? decrypted.longitude : NaN);

          if (!isFinite(lat) || !isFinite(lng)) continue;

          // Get timestamp from payload or encrypted_timestamp
          let timestamp = decrypted.timestamp ? new Date(decrypted.timestamp) : new Date();
          let sealedTime = !!decrypted.timestamp;
          if (!decrypted.timestamp && loc.encrypted_timestamp) {
            try {
              const tsStr = decryptDataV2(circleId, {
                nonce: loc.encrypted_timestamp.nonce,
                ciphertext: loc.encrypted_timestamp.ciphertext,
              }, 'timestamp');
              timestamp = new Date(parseInt(tsStr, 10));
              sealedTime = true;
            } catch {
              // Use default timestamp
            }
          }

          // A minor's history shows only from the moment they turned it on (lib/historyShownFrom):
          // a point sealed before it, or with no readable sealed time, isn't drawn. The roster's
          // moment once it is this circle's; until then the roster effect below applies it.
          if (membersCircleId() === circleId) {
            const moment = members().find((m) => sameId(m.id, ownerId))?.sharing?.historyShownFrom;
            if (!shownAt(moment, sealedTime ? timestamp.getTime() : null)) continue;
          }

          const point: LocationPoint = {
            lat,
            lng,
            timestamp,
          };

          if (!historyByUser.has(ownerId)) {
            historyByUser.set(ownerId, []);
          }
          historyByUser.get(ownerId)!.push(point);
        } catch (err) {
          console.error('[History] Failed to decrypt location:', errorLine(err));
        }
      }

      // Sort each user's history by timestamp
      historyByUser.forEach((points) => {
        points.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      });

      // Log summary
      let totalPoints = 0;
      historyByUser.forEach((points) => { totalPoints += points.length; });
      console.log(`[History] Decrypted ${totalPoints} points for ${historyByUser.size} user(s)`);

      // The standalone history signal is the one the map draws from
      // (getFilteredLocations). Also mirrored onto member.locationHistory for
      // any consumers that still read it. Never a trail of someone who hides
      // their history here, not even one read while their switch was turning
      // off.
      const me = getCurrentUserId() ?? null;
      const shown = membersCircleId() === circleId
        ? withoutPointsBeforeTheirMoment(withoutHiddenHistories(historyByUser, members(), me), members(), me)
        : historyByUser;
      setCircleMemberHistory(shown);
      setMembers((prev) =>
        withoutHiddenTrails(prev.map((member) => ({
          ...member,
          locationHistory: shown.get(member.id) || [],
        })), me)
      );
    } catch (err) {
      console.error('[History] Failed to fetch location history:', errorLine(err));
    }
  };

  // Fetch personal location history (for when no circle is selected)
  const fetchPersonalLocationHistory = async (start: Date | null, end: Date | null) => {
    // Don't fetch history in pure live mode
    if (start === null && end === null) {
      setPersonalLocationHistory([]);
      return;
    }

    // Check if we have the self key for decryption
    if (!hasCircleKeyInUse(SELF_CIRCLE_ID)) {
      console.warn('[Personal History] No self key available for decryption');
      return;
    }

    try {
      // Build query parameters with day buckets. The server's end bucket is
      // inclusive; the day after it covers a phone whose clock runs ahead.
      // When end is null (meaning "up to now"), today is the end.
      const params = new URLSearchParams();
      if (start) {
        params.set('start_day_bucket', String(dateToDayBucket(start)));
      }
      // Always send end_day_bucket: tomorrow if end is null, to get all data up to now
      const endBucket = end ? dateToDayBucket(end) + 1 : dateToDayBucket(new Date()) + 1;
      params.set('end_day_bucket', String(endBucket));
      // Request all available data for the time range
      params.set('limit', '10000');

      const url = `/api/v1/circles/${SELF_CIRCLE_ID}/locations?${params.toString()}`;
      console.log(`[Personal History] Fetching`);
      const response = await fetch(url, { credentials: 'include' });

      if (!response.ok) {
        console.error(`[Personal History] API returned ${response.status}`);
        return;
      }

      const data = await response.json();
      // API returns { success: true, data: { locations: [...] } }
      const locations = data.data?.locations;
      if (!data.success || !Array.isArray(locations)) {
        console.warn('[Personal History] API returned invalid data');
        return;
      }
      applyHistoryClamp(data, start);
      console.log(`[Personal History] Received ${locations.length} location point(s)`);

      const historyPoints: LocationPoint[] = [];

      // Chunk the decrypt loop (see fetchCircleLocationHistory): yield to the
      // macrotask queue every 150 decrypts so a large personal history doesn't
      // block the UI thread. Order is unaffected: sorted by timestamp below.
      let decryptCount = 0;
      for (const loc of locations) {
        if (!loc.encrypted_payload) continue;
        if (++decryptCount % 150 === 0) {
          await new Promise((res) => setTimeout(res, 0));
        }

        try {
          const decryptedJson = await decryptPayload(SELF_CIRCLE_ID, loc.encrypted_payload);
          if (!decryptedJson) continue;
          const decrypted = JSON.parse(decryptedJson);

          // Handle both lat/lng and latitude/longitude field names
          const lat = typeof decrypted.lat === 'number' ? decrypted.lat : (typeof decrypted.latitude === 'number' ? decrypted.latitude : NaN);
          const lng = typeof decrypted.lng === 'number' ? decrypted.lng : (typeof decrypted.longitude === 'number' ? decrypted.longitude : NaN);

          if (!isFinite(lat) || !isFinite(lng)) {
            // E2EE: never log the decrypted payload, just note the skip.
            console.warn('[Personal History] Missing or invalid lat/lng in decrypted data');
            continue;
          }

          // Get timestamp from payload or encrypted_timestamp
          let timestamp = decrypted.timestamp ? new Date(decrypted.timestamp) : new Date();
          if (!decrypted.timestamp && loc.encrypted_timestamp) {
            try {
              const tsStr = decryptDataV2(SELF_CIRCLE_ID, {
                nonce: loc.encrypted_timestamp.nonce,
                ciphertext: loc.encrypted_timestamp.ciphertext,
              }, 'timestamp');
              timestamp = new Date(parseInt(tsStr, 10));
            } catch {
              // Use default timestamp
            }
          }

          historyPoints.push({
            lat,
            lng,
            timestamp,
          });
        } catch {
          // Decryption failed: skip this location
        }
      }

      // Sort by timestamp
      historyPoints.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      console.log(`[Personal History] Decrypted ${historyPoints.length} points`);

      setPersonalLocationHistory(historyPoints);
    } catch (err) {
      console.error('[Personal History] Failed to fetch location history:', errorLine(err));
    }
  };

  /**
   * What this browser drops after leaving a circle, by its Leave button or
   * by stopping sharing, which is leaving. Securely erase the circle key
   * from memory, and forget the pins, key memory and delivery approvals this
   * browser kept for it: kept, they would refuse the key of a later
   * re-invite into the same circle.
   */
  const forgetLeftCircle = async (circleId: string) => {
    deleteCircleKey(circleId);
    forgetCircle(circleId);
    forgetDeliveryApprovals(authStore.user()?.id, circleId);
    // The person left: what they kept to do there goes, with no line.
    void pendingChangesStore.forgetCircle(circleId);
    // Only if it is still the one open: the request may have outlived a move.
    if (sameId(selectedCircle(), circleId)) setSelectedCircle(null);
    await fetchCircles();
  };

  // Leave a circle
  /**
   * Leave, Delete and Remove Member act on the circle their confirm was opened
   * for, never on the selection at Confirm: with the confirm still open, the
   * circle can be deleted on the phone and another one open here in its place,
   * and Delete would then delete that one, with no undo. Remove Member's
   * confirm holds the person, who may be in both circles. Another circle
   * selected, or theirs gone (the whole list), closes them.
   */
  const openRemoveConfirm = (memberId: string) => {
    // The circle whose member list the row is from.
    setDialogCircle(membersCircleId());
    setShowRemoveConfirm(memberId);
  };
  /** The member list on screen is the selected circle's: its rows' actions act only then, and on it. */
  const rosterIsSelected = (): boolean => !!membersCircleId() && sameId(membersCircleId(), selectedCircle());
  /** "Ask to take over", raised from the owner's row: held to that row's circle, as the confirms are. */
  const openOwnershipAsk = () => {
    setDialogCircle(membersCircleId());
    setAskingOwnership(true);
  };
  createEffect(() => {
    const openedFor = dialogCircle();
    if (!openedFor || !(showLeaveConfirm() || showDeleteConfirm() || showEraseConfirm() || showRemoveConfirm() !== null || askingOwnership())) return;
    const fate = circleDialogFate(openedFor, selectedCircle(), circles(), circleListComplete());
    if (fate === 'stay') return;
    setShowLeaveConfirm(false);
    setLeaveError(null);
    setShowEraseConfirm(false);
    setEraseError(null);
    setShowDeleteConfirm(false);
    setDeleteCircleError(null);
    setShowRemoveConfirm(null);
    setRemoveError(null);
    setAskingOwnership(false);
    setDialogCircle(null);
    if (fate === 'gone') notificationsStore.showToast(t('circles.notOnThisDevice'), undefined, 'info');
  });

  const leaveCircle = async () => {
    const circleId = dialogCircle();
    if (!circleId) return;

    setIsLeaving(true);
    setLeaveError(null);
    try {
      // "Also delete my locations in this circle": one call, so the request is kept with the leave itself.
      const erase = eraseOnLeave() && !isChildAccount();
      const response = await apiFetch(`/api/v1/circles/${circleId}/leave${erase ? '?erase_locations=true' : ''}`, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (response.ok) {
        setShowLeaveConfirm(false);
        setEraseOnLeave(false);
        await forgetLeftCircle(circleId);
      } else {
        const errorData = await response.json();
        setLeaveError(errorData.error || t('circles.leaveFailed'));
      }
    } catch {
      setLeaveError(t('common.networkErrorTryAgain'));
    } finally {
      setIsLeaving(false);
    }
  };

  // Delete the caller's own locations in a circle: DELETE /users/me/circles/{id}/locations.
  const eraseMyLocations = async () => {
    const circleId = dialogCircle();
    if (!circleId) return;

    setIsErasing(true);
    setEraseError(null);
    try {
      const response = await apiFetch(`/api/v1/users/me/circles/${circleId}/locations`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (response.ok) {
        setShowEraseConfirm(false);
        notificationsStore.showToast(t('circles.eraseDone'), undefined, 'success');
      } else {
        setEraseError(response.status === 429 ? t('circles.eraseTooMany') : t('circles.eraseFailed'));
      }
    } catch {
      setEraseError(t('circles.eraseFailed'));
    } finally {
      setIsErasing(false);
    }
  };

  // Delete a circle (owner only)
  const deleteCircle = async () => {
    const circleId = dialogCircle();
    if (!circleId) return;

    setIsDeletingCircle(true);
    setDeleteCircleError(null);
    try {
      const response = await apiFetch(`/api/v1/circles/${circleId}`, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (response.ok) {
        deleteCircleKey(circleId);
        forgetCircle(circleId);
        forgetDeliveryApprovals(authStore.user()?.id, circleId);
        void pendingChangesStore.forgetCircle(circleId);
        setShowDeleteConfirm(false);
        // Only if it is still the one open: the request may have outlived a move.
        if (sameId(selectedCircle(), circleId)) setSelectedCircle(null);
        await fetchCircles();
      } else {
        const errorData = await response.json();
        setDeleteCircleError(errorData.error || t('circles.deleteFailed'));
      }
    } catch {
      setDeleteCircleError(t('common.networkErrorTryAgain'));
    } finally {
      setIsDeletingCircle(false);
    }
  };

  // Remove a member from the circle. Removing somebody re-keys the circle, so
  // it goes through the store's ejectAndRotate. DELETE
  // /circles/:id/members/:userId answers 410 Gone, and a refusal here must be
  // shown: the dialog would otherwise just sit there.
  const removeMember = async (userId: string) => {
    const circleId = dialogCircle();
    if (!circleId) return;

    setIsRemoving(true);
    setRemoveError(null);
    try {
      const result = await circlesStore.ejectAndRotate(circleId, userId);
      if (result.success) {
        setShowRemoveConfirm(null);
        void avatarsStore.ensureAvatarShares();
        await fetchMembers(circleId);
        return;
      }
      // Behind the circle, a removal is never kept to go out later: it happens now,
      // without a new key, and says so. Their own name, or "The member", never the
      // "Member" stand-in.
      const removed = members().find((m) => m.id === userId);
      const removedCircle = knownCircleName(circleId) || t('circles.thisCircle');
      const removedLine = pendingChangesOn() && result.waitingToSync
        ? removed?.nameKnown
          ? t('pending.removed', { name: removed.name, circle: removedCircle })
          : t('pending.removedUnnamed', { circle: removedCircle })
        : null;
      // This browser could not update the circle for everyone who stays. The
      // person already decided to remove them, so do not ask a second time:
      // remove them now, and the circle finishes updating as soon as any
      // member's app is online (any member may do it). The server's own
      // sentence says what that does and does not mean.
      const revoked = await circlesStore.revokeAccess(circleId, userId);
      if (revoked.success) {
        setShowRemoveConfirm(null);
        setRemovedLine(removedLine);
        setRemoveWarning(revoked.warning ?? removedLine);
        await fetchMembers(circleId);
        return;
      }
      setRemoveError(revoked.error || result.error || t('circles.removeFailed'));
    } finally {
      setIsRemoving(false);
    }
  };

  // The privacy screen lives entirely in PrivacySettingsModal + stores/privacy.ts.
  //
  // Nothing here reads or writes a privacy setting. Get the selected circle
  // object
  const getSelectedCircleObj = () => circles().find(c => c.id === selectedCircle());
  /**
   * A circle's own name when this page could read it, else undefined: never
   * the list's placeholder ("Locked circle", "Name unavailable"), which in a
   * sentence reads as a name. The same rule as the names noted for pending
   * changes below.
   */
  const readableCircleName = (circleId: string | null | undefined): string | undefined => {
    const c = circleId ? circles().find((x) => x.id === circleId) : undefined;
    return c && !c.locked && c.name !== t('circles.nameUnavailable') ? c.name : undefined;
  };

  /** Owner, or a member holding rotation rights (learned from the roster). */
  const selectedCircleCanManageKeys = () => {
    const id = selectedCircle();
    if (!id) return false;
    return isOwnerOfSelectedCircle() || !!circlesStore.circles().find((c) => c.id === id)?.canRotateKeys;
  };

  /**
   * `member_left` / `member_removed` while the circle still awaits the rotation
   * that cuts the departed member off: they hold the live key until then.
   */
  const removalExposure = (circleId: string): 'member_left' | 'member_removed' | null => {
    const cause = circles().find((c) => c.id === circleId)?.keyRotationCause;
    return cause === 'member_left' || cause === 'member_removed' ? cause : null;
  };

  // Check if current user is owner of selected circle
  const isOwnerOfSelectedCircle = () => {
    const circle = getSelectedCircleObj();
    return circle?.isOwner ?? false;
  };

  /**
   * An owner or an admin invites, manages invitations and removes members;
   * only the owner changes roles, hands the circle on or deletes it. The
   * admin half is the roster's word as this browser last read it
   * (membershipView); the server checks the role again on every one of those
   * requests.
   */
  const mayManageMembersOfSelectedCircle = () => {
    const id = selectedCircle();
    return isOwnerOfSelectedCircle() || (!!id && circlesStore.membershipView(id)?.isOwnerOrAdmin === true);
  };

  // On a circle with records only the chain's owner writes roles: an
  // owner only on the server's word (a completed claim) isn't offered
  // role changes as if they would take effect.
  const roleChangesTakeEffectHere = () => {
    const circleId = selectedCircle();
    return !!circleId && circlesStore.roleChangesTakeEffect(circleId);
  };

  // An invitation from here counts in the circle: on one with records, only an
  // owner or admin in its chain invites anyone who will get the key.
  const invitesTakeEffectHere = () => {
    const circleId = selectedCircle();
    return !!circleId && circlesStore.invitesTakeEffect(circleId);
  };

  // Promote or demote, and show it. The store's updateMemberRole re-fetches
  // its own roster after the PUT, but the sidebar draws this component's
  // `members()`, a separate signal that only refreshes on circle selection,
  // removal and rotation. So the new role is shown here too, and a refusal
  // is reported: a promotion the user cannot see is one they do twice.
  const changeMemberRole = async (userId: string, role: 'admin' | 'member') => {
    // The circle the row is from, only while it is the one open.
    const circleId = membersCircleId();
    if (!circleId || !rosterIsSelected()) return;
    const result = await circlesStore.updateMemberRole(circleId, userId, role);
    // On a circle with records the new role goes into the next record at once.
    if (result.success) runRotationSweep(circles());
    if (!result.success) {
      // The limit of changes kept and the password, in the person's
      // language; anything else as before.
      const message = result.tooMany
        ? t('pending.tooMany', { circle: readableCircleName(circleId) ?? t('circles.thisCircle') })
        : result.needsPassword
          ? t('circles.needsPasswordBody')
          : result.error || t('circles.roleChangeFailed');
      notificationsStore.showToast(message, undefined, 'error');
      return;
    }
    await fetchMembers(circleId);
  };

  // The circle dialog's member list, shaped as the sidebar draws its rows: the
  // same decrypted names, the same live test behind the avatar colour and the
  // status dot, and the same relative time under the name.
  // circlesStore.members() would not do: it never decrypts
  // `encrypted_display_name`, and the members endpoint serves no `last_seen`
  // or `is_online`. Null until the roster held is the selected circle's, so a
  // dialog opened straight after switching circles does not list the previous
  // circle.
  const dialogMembers = (): PrivacyMemberRow[] | null => {
    const circleId = selectedCircle();
    if (!circleId || membersCircleId() !== circleId) return null;
    return members().map((m) => ({
      id: m.id,
      name: m.name,
      role: m.role,
      isYou: sameId(m.id, getCurrentUserId()),
      isLive: isRecentlySeen(m.locationTimestamp),
      lastSeen: memberLocationLine(m),
      sharingText: memberSharingText(m),
      picture: avatarsStore.pictureUrlOf(m.id),
    }));
  };

  // The claimant's display name, when the roster has been loaded and holds one.
  // null is expected rather than exceptional: display names come from the auth
  // service, which answers a failure with an empty user list, so the copy has
  // to read correctly without one, and does.
  const claimantDisplayName = () => {
    const circleId = selectedCircle();
    if (!circleId) return null;
    const claim = ownershipClaimsStore.claimFor(circleId);
    const claimant = claim?.claimant_user_id;
    if (!claimant) return null;
    return members().find((m) => m.id === claimant)?.name ?? null;
  };

  // Fetch members when circle selection changes
  createEffect(() => {
    const circleId = selectedCircle();
    console.log(`[MapView] Circle selection changed: ${circleId || 'none'}`);
    setSharingNoteFor(null);

    // Wait for auth to be ready before making any API calls
    if (!authStore.isReady() || !authStore.isAuthenticated()) {
      return;
    }

    if (circleId) {
      fetchMembers(circleId);
    } else {
      setMembers([]);
      setMembersCircleId(null);
    }
  });

  // The open map's positions, and why anyone's is not updating, on one rhythm: at
  // once, every 30 s while the tab is visible, at once again when it comes back,
  // nothing while it is hidden (lib/visibleRefresh). There is no setting for it.
  // The circle's member locations are the store's own poll; my own reading (with
  // or without a circle) and the members' sharing statuses are this page's.
  let stopPageRefresh: (() => void) | null = null;

  createEffect(() => {
    const circleId = selectedCircle();
    // Track hasSelfKey() reactively so this effect re-runs when the self key becomes available
    const selfKeyReady = hasSelfKey();

    stopPageRefresh?.();
    stopPageRefresh = null;

    // Wait for auth to be ready before making any API calls
    if (!authStore.isReady() || !authStore.isAuthenticated()) {
      locationsStore.stopPolling();
      return;
    }

    if (circleId) {
      locationsStore.startPolling(circleId);
    } else {
      locationsStore.stopPolling();
    }

    // At once only when the self key is there (this re-runs when it loads).
    // The statuses need nothing at once: a circle switch reads the roster,
    // which carries them. Untracked: the first run happens inside this effect,
    // and what it reads must not restart every poll when it changes (the
    // roster arriving, say).
    stopPageRefresh = refreshWhileVisible(() => untrack(() => {
      fetchPersonalLocation();
      const open = selectedCircle();
      if (open && membersCircleId() === open) {
        void refreshSharingStatuses(open).catch((err) => console.warn('[MapView] sharing status refresh failed:', errorLine(err)));
      }
    }), { immediate: selfKeyReady });
  });

  onCleanup(() => {
    stopPageRefresh?.();
    stopPageRefresh = null;
  });

  // The places, read again while the tab is visible and at once when it becomes
  // so: a place edited on another device, or by the person who shared it, says
  // nothing to a browser, and this page would judge its alerts by where the
  // place used to be. Not before the self key is in (the first read waits for it
  // too), nor while a read is out, nor under a finger dragging the list.
  const stopPlacesRefresh = refreshWhileVisible(() => {
    if (!authStore.isAuthenticated() || !hasSelfKey() || placesStore.isLoading() || placeDrag.draggingKey()) return;
    void placesStore.rereadPlaces().catch((err) => console.warn('[MapView] places re-read failed:', errorLine(err)));
  }, { intervalMs: PLACES_REFRESH_MS, immediate: false });
  onCleanup(stopPlacesRefresh);

  // Update members signal when polled locations change
  // This connects the locations store polling to the UI
  createEffect(() => {
    const polledLocations = locationsStore.memberLocations();

    // Only update if we have locations and members
    if (polledLocations.size === 0) return;

    setMembers((prev) => {
      if (prev.length === 0) return prev;

      const now = Date.now();
      const me = getCurrentUserId() ?? null;
      let hasChanges = false;
      const updated = prev.map((member) => {
        // Not sharing with this circle: the poll's map still holds their
        // last point from before, and it is not shown (lib/memberSharing).
        if (!sameId(member.id, me) && !showsLiveMarker(member.sharing, new Date(now))) {
          const held = withoutPositionIfNotSharing(member, me, new Date(now));
          if (held !== member) hasChanges = true;
          return held;
        }
        const loc = polledLocations.get(member.id);
        // Recompute isOnline on every polling tick, not only when a fresh
        // location arrives. Set once in fetchMembers, it would keep a member
        // green long after their last update has passed the live window, and
        //   grey after a polled location freshens (locationTimestamp updates
        //     but isOnline doesn't). Each member's latest known timestamp
        //   (polled > stored) is checked against the live window.
        const nextTimestamp = loc?.timestamp ?? member.locationTimestamp ?? null;
        const nextIsOnline = nextTimestamp
          ? (now - nextTimestamp.getTime() < LIVE_THRESHOLD_MS)
          : false;

        if (loc) {
          // The area (approximate sharing) is part of where they are: a
          // member switching between a pin and an area is a change too.
          const locationChanged =
            member.lat !== loc.lat ||
            member.lng !== loc.lng ||
            member.locationTimestamp?.getTime() !== loc.timestamp.getTime() ||
            (member.areaRadiusMeters ?? null) !== loc.areaRadiusMeters;
          if (locationChanged || member.isOnline !== nextIsOnline) {
            hasChanges = true;
            return {
              ...member,
              lat: loc.lat,
              lng: loc.lng,
              locationTimestamp: loc.timestamp,
              isOnline: nextIsOnline,
              areaRadiusMeters: loc.areaRadiusMeters,
            };
          }
        } else if (member.isOnline !== nextIsOnline) {
          // No polled update for this member this tick, but their stored
          // timestamp has aged past (or back inside) the live window.
          hasChanges = true;
          return { ...member, isOnline: nextIsOnline };
        }
        return member;
      });

      // Only trigger re-render if something actually changed
      return hasChanges ? updated : prev;
    });
  });

  // My own row follows the personal feed. It is never a circle row and the
  // poll above never carries one for me, so it is updated here, or it would
  // keep the reading of the last roster rebuild while "Your Location" moves
  // on.
  createEffect(() => {
    const own = personalLocation();
    if (!own) return;
    setMembers((prev) => followOwnReading(prev, getCurrentUserId() ?? null, own, Date.now()));
  });

  // The geocoder starts on first use, not at mount: its worker and SQLite
  // wasm (~1.3 MB) and the tile manifest (3.4 MB of JSON) are no use to a
  // session that never searches or looks up an address. Every use starts it
  // first (the store's own methods, and each smartSearch caller); opening the
  // search bar warms it up while the first word is typed.
  createEffect(() => {
    if (searchBarVisible()) void geocodingStore.init();
  });

  // No eager tile preload: reverse-geocoding is strictly lazy. Preloading the
  // personal-location and member-location tiles on mount costs ~5-50 MB each
  // (depending on geohash density), and most sessions check who's where and
  // never click a marker. The first reverse-geocode call (clicking a member,
  // dropping a pin, opening place-create) triggers a one-time tile fetch on
  // demand, typically 2-5 s on a normal connection.

  // Track if we've already fetched circles (prevents duplicate fetches)
  let circlesFetched = false;
  let receivedInvitesFetched = false;

  // An invitation that arrives while the page is open: read them again when
  // the bell sees a new one, and when the window comes back into view (at
  // most once per 30 s), so Received Invites shows without a reload.
  const invitesRefresh = receivedInvitesRefresher(() => circlesStore.fetchReceivedInvites());
  const readClaimsAgain = (rows: { circleId?: string | null }[]) => {
    for (const circleId of new Set(rows.map((r) => r.circleId).filter((id): id is string => !!id))) {
      void ownershipClaimsStore.refresh(circleId);
    }
  };
  const onInvitesVisible = () => {
    if (document.visibilityState === 'visible') invitesRefresh.onVisible();
  };
  onMount(() => {
    configureNotifications({ onInvitationRows: () => invitesRefresh.onInvitationRow() });
    // A takeover asked, refused or completed while the page is open: each of
    // those circles' claims is read again, once.
    configureNotifications({ onOwnershipRows: (rows) => readClaimsAgain(rows) });
    window.addEventListener('focus', onInvitesVisible);
    document.addEventListener('visibilitychange', onInvitesVisible);
  });
  onCleanup(() => {
    configureNotifications({ onInvitationRows: undefined });
    configureNotifications({ onOwnershipRows: undefined });
    window.removeEventListener('focus', onInvitesVisible);
    document.removeEventListener('visibilitychange', onInvitesVisible);
  });

  // Fetch circles when auth is ready and keys are loaded (or confirmed unavailable)
  // This effect handles the race condition where keys are restored asynchronously
  createEffect(() => {
    // Wait for auth to be fully ready before making any API calls
    if (!authStore.isReady() || !authStore.isAuthenticated()) {
      return;
    }

    // Fetch received invites as soon as auth is ready (doesn't need crypto keys)
    if (!receivedInvitesFetched) {
      receivedInvitesFetched = true;
      circlesStore.fetchReceivedInvites();
    }

    // Only proceed with circles if we haven't already fetched
    if (circlesFetched) {
      return;
    }

    // keysLoaded() is reactive and will trigger this effect when keys finish loading
    // hasUserKeys() is used as a fallback check in case keys were already loaded before this effect ran
    if (authStore.keysLoaded() || hasUserKeys()) {
      circlesFetched = true;
      fetchCircles();
      if (!stopMembershipPoll) stopMembershipPoll = refreshWhileVisible(() => void membershipTick(), MEMBERSHIP_POLL);
    }
  });

  onCleanup(() => {
    stopMembershipPoll?.();
    stopMembershipPoll = null;
  });

  // The changes waiting to sync on this browser open with the account's
  // personal key, so they start once it is in use here.
  createEffect(() => {
    if (authStore.isAuthenticated() && hasSelfKey()) void pendingChangesStore.start();
  });

  // So does this account's picture.
  createEffect(() => {
    if (authStore.isAuthenticated() && hasSelfKey()) void avatarsStore.loadOwn();
  });

  // Track if we've already initialized settings (prevents duplicate fetches)
  let settingsInitialized = false;

  // Initialize settings and profile when auth is ready
  createEffect(() => {
    // Wait for auth to be fully ready before making any API calls
    if (!authStore.isReady() || !authStore.isAuthenticated()) {
      return;
    }

    // Only initialize once
    if (settingsInitialized) {
      return;
    }
    settingsInitialized = true;

    // Initialize notifications
    notificationsStore.init();
    // A "needs attention" notification opened this page (sw.js `?sos=`): show it once the map is up.
    needsAttentionStore.takeLink();

    // Initialize web push notifications. A minor's page first asks whether this browser is in
    // Vermont (lib/vermont.ts): the subscription carries the answer, and a minor in Vermont is
    // never shown the banner, because nothing may prompt them to turn notifications on (9 V.S.A.
    // 2449d(a)(2)(B)).
    if (isPushSupported()) {
      void (async () => {
        const minor = isChildAccount();
        if (minor) await checkVermont();
        else forgetVermont();
        setVermontReport(minor);
        const permission = getNotificationPermission();
        if (permission === 'granted') {
          // Already granted: silently ensure service worker + subscription are active
          ensurePushSubscription()
            .catch((err) =>
              console.warn('[WebPush] Failed to ensure subscription:', errorLine(err))
            );
        } else if (
          permission === 'default'
          && !sessionStorage.getItem('push_banner_dismissed')
          && !isVermontMinor(minor)
        ) {
          // Permission not yet asked and not dismissed this session: show banner
          setShowPushBanner(true);
        }
        // If permission === 'denied', do nothing (user explicitly blocked)
      })();
    }

    // Fetch display name from track profile API (backend auto-populates from auth if needed)
    fetch(`${apiUrl}/profile`, { credentials: 'include' })
      .then(res => res.json())
      .then(async (data) => {
        if (data.success) {
          // The account's name, as the server reads it from the account (`name_source`).
          circlesStore.noteOwnName(data.data?.display_name ?? null, data.data?.name_source);
          if (data.data?.display_name) {
            setDisplayName(data.data.display_name);
          } else {
            // Check if user set a display name during registration (cross-domain localStorage)
            const pendingName = localStorage.getItem('pingolin_pending_display_name');
            if (pendingName) {
              localStorage.removeItem('pingolin_pending_display_name');
              setDisplayName(pendingName);
              await saveDisplayName(pendingName);
            } else if (data.data?.name_source !== 'account') {
              // The server couldn't read the account's name: the session's is shown, never saved back over it.
              const authName = authStore.user()?.display_name;
              if (authName) setDisplayName(authName);
            }
          }
          // Load marker preferences
          if (data.data?.marker_color) setMarkerColor(data.data.marker_color);
          if (data.data?.marker_icon) setMarkerIcon(data.data.marker_icon);
        }
      })
      .catch(() => {});
  });

  let mapContainer: HTMLDivElement | undefined;
  /** Re-runs map construction. Set once the container exists; used by the
   *  error overlay's Retry when the map was never built in the first place. */
  let retryMapInit: (() => void) | null = null;
  let map: maplibregl.Map | undefined;
  // Persistent member markers keyed by userId. On each poll tick we update
  // existing markers in place (setLngLat / setOffset / diffed visuals) instead
  // of tearing down and recreating every DOM node + its listeners. Only an
  // actual membership change creates or removes a marker. Handlers read the
  // mutable `data` holder, so a reused marker always reflects the member's
  // current location /name/color rather than a stale marker-creation closure.
  const memberMarkers = new Map<string, {
    marker: maplibregl.Marker;
    el: HTMLDivElement;
    data: { member: MemberWithHistory; color: string };
    applied: MarkerVisuals;
  }>();
  let personalMarker: maplibregl.Marker | null = null;
  let personalMarkerEl: HTMLDivElement | null = null;
  // Mutable holder read by the (persistent) personal-marker click handler.
  const personalMarkerData: { personal: { lat: number; lng: number; timestamp: Date } | null; color: string } =
    { personal: null, color: '' };
  let personalMarkerApplied: MarkerVisuals | null = null;
  let placeMarkers: maplibregl.Marker[] = [];
  let destinationMarkers: maplibregl.Marker[] = [];
  const TRAIL_SOURCE_ID = 'member-trails';
  const TRAIL_LAYER_ID = 'member-trails-layer';
  const DOTS_SOURCE_ID = 'history-dots';
  const DOTS_LAYER_ID = 'history-dots-layer';
  const HIGHLIGHT_SOURCE_ID = 'highlight-trail';
  const HIGHLIGHT_LAYER_ID = 'highlight-trail-layer';
  const ARROW_LAYER_ID = 'highlight-arrows-layer';
  const SELECTED_DOT_SOURCE_ID = 'selected-dot';
  const SELECTED_DOT_LAYER_ID = 'selected-dot-layer';
  const BOUNDARY_CIRCLES_SOURCE_ID = 'boundary-circles';
  const BOUNDARY_CIRCLES_FILL_LAYER_ID = 'boundary-circles-fill-layer';
  const BOUNDARY_CIRCLES_STROKE_LAYER_ID = 'boundary-circles-stroke-layer';

  // Track member data for hover interactions
  interface PointData {
    memberId: string;
    memberName: string;
    color: string;
    pointIndex: number;
    totalPoints: number;
    timestamp: Date;
    prevCoord?: [number, number];
    nextCoord?: [number, number];
    coord: [number, number];
    isLiveMarker?: boolean;
    address?: string;
    /** A member sharing an approximate location: the popup says so. */
    approximate?: boolean;
  }
  let pointDataMap = new Map<HTMLElement, PointData>();

  // The member markers and trails, redrawn by the two effects below. A redraw
  // asked for while the map is still loading tiles runs once on the map's next
  // 'idle' instead of being dropped (lib/redrawWhenLoaded); one retry waits
  // for both.
  const memberRedraw = redrawWhenLoaded(() => map, () => {
    clearTrails();
    addMemberMarkers();
  });
  onCleanup(() => memberRedraw.cancel());

  // Reload locations when time range changes
  createEffect(() => {
    // Track dependencies (values used to trigger effect)
    const start = timeRange.startTime();
    const end = timeRange.endTime();
    const circleId = selectedCircle();

    // Wait for auth to be ready before making any API calls
    if (!authStore.isReady() || !authStore.isAuthenticated()) {
      return;
    }

    console.log(`[MapView] Time range effect: start=${start?.toISOString() || 'null'}, end=${end?.toISOString() || 'null'}, circleId=${circleId || 'null'}, isLive=${timeRange.isLive()}`);

    // Async function to fetch history then render
    const updateMarkersWithHistory = async () => {
      // Fetch location history when not in live mode
      if (start !== null || end !== null) {
        // Always fetch personal (self-tracking) history
        console.log('[MapView] Fetching personal location history');
        await fetchPersonalLocationHistory(start, end);

        // Also fetch circle history if a circle is selected
        if (circleId) {
          console.log(`[MapView] Fetching location history for circle ${circleId}`);
          await fetchLocationHistory(circleId, start, end);
        }
      }

      // Re-render markers and trails after history is loaded. Member/personal
      // markers persist and update in place (see addMemberMarkers); only trails
      // are cleared+redrawn, to preserve the click-highlight semantics.
      // Outside tracking: in live mode nothing above awaits, so this runs inside
      // this effect, and the draw's reads would become its dependencies. Every
      // member change would then draw twice, once here and once in the members
      // effect below, and only when the map happened to be loaded.
      untrack(() => {
        console.log(`[MapView] Re-rendering markers, members count: ${members().length}, personal history: ${personalLocationHistory().length}`);
        memberRedraw.request();
      });
    };

    updateMarkersWithHistory();
  });

  // Whenever the roster says a member hides their history from this circle, the
  // trail this page holds of them goes (level-triggered, so an update clears
  // what an older page held too); their position stays. When one shows it
  // again, a page showing a time range reads it again, the time it was off
  // included.
  let historyRosterSeen: { circleId: string | null; members: MemberWithHistory[] } = { circleId: null, members: [] };
  createEffect(() => {
    const list = members();
    const circleId = membersCircleId();
    untrack(() => {
      const me = getCurrentUserId() ?? null;
      const held = circleMemberHistory();
      // And a minor's points sealed before their moment: a moment can move forward between two
      // reads.
      const shown = withoutPointsBeforeTheirMoment(withoutHiddenHistories(held, list, me), list, me);
      if (shown !== held) {
        setCircleMemberHistory(shown);
        memberRedraw.request();
      }
      const trimmed = withoutTrailPointsBeforeTheirMoment(withoutHiddenTrails(list, me), me);
      if (trimmed !== list) setMembers(trimmed);
      const before = historyRosterSeen;
      historyRosterSeen = { circleId, members: trimmed };
      if (circleId && before.circleId === circleId && selectedCircle() === circleId && !timeRange.isLive() &&
        historyTurnedBackOn(before.members, trimmed)) {
        void fetchLocationHistory(circleId, timeRange.startTime(), timeRange.endTime()).then(() => memberRedraw.request());
      }
    });
  });

  // Re-render markers when the members list or personal location updates.
  // Persistent markers (see addMemberMarkers) update in place, with no per-tick
  // DOM teardown. Tracking both signals in one effect also dedupes the common
  // case where a single poll tick refreshes both at once. Only trails are
  // cleared+redrawn, to preserve the click-highlight semantics.
  createEffect(() => {
    const _members = members(); // Track dependency
    const _personal = personalLocation(); // Track dependency
    const _filter = historyFilterMemberId(); // Track dependency: nothing else redraws a new history filter, and a draw left for 'idle' tracks nothing
    const _frozen = locationsStore.frozenIn(selectedCircle()); // Track dependency: a read that brings, moves or drops a frozen location, with no member change
    const _pictures = avatarsStore.revision(); // Track dependency: a picture that arrives, changes, goes or is hidden, with no member change
    memberRedraw.request();
  });

  // Update place markers and boundary circles when places or selected circle changes
  createEffect(() => {
    const _places = placesStore.places(); // Track dependency
    const _circle = selectedCircle(); // Track dependency
    const _styleLoaded = mapStyleLoaded(); // Wait for style
    if (map && _styleLoaded) {
      if (mapLayers.isFeatureVisible('places')) {
        addPlaceMarkers();
      }
      if (mapLayers.isFeatureVisible('boundaries')) {
        addBoundaryCircles();
      }
    }
  });

  // Fetch places when circle changes (only if keys are available)
  createEffect(() => {
    const circle = selectedCircle();

    // Wait for auth to be ready before making any API calls
    if (!authStore.isReady() || !authStore.isAuthenticated()) {
      return;
    }

    // Only fetch places if the self key is available (required for decryption)
    // For circle places, also need the circle key
    if (!hasSelfKey()) {
      console.log('[MapView] Skipping places fetch - self key not available yet');
      return;
    }
    if (circle && !hasCircleKey(circle)) {
      console.log('[MapView] Skipping places fetch - circle key not available yet');
      return;
    }
    // Fetch places for the selected circle (or personal places)
    placesStore.fetchPlaces();
  });

  // The destination markers wait for a loading map the same way, with a retry
  // of their own: one for the member markers can't stand in for it.
  const destinationRedraw = redrawWhenLoaded(() => map, () => addDestinationMarkers());
  onCleanup(() => destinationRedraw.cancel());

  // Fetch and display destination markers when circle changes
  createEffect(() => {
    const circle = selectedCircle();
    if (!authStore.isReady() || !authStore.isAuthenticated()) return;
    if (!circle || !hasCircleKey(circle)) return;

    destinationsStore.fetchCircleDestinations(circle).then(() => {
      if (mapLayers.isFeatureVisible('destinations')) {
        destinationRedraw.request();
      }
    });
  });

  // Re-render destination markers when destinations data changes
  createEffect(() => {
    const _destinations = destinationsStore.destinations();
    destinationRedraw.request();
  });

  onMount(() => {
    // Auth redirect is handled centrally by App.tsx, not here
    if (!authStore.isAuthenticated()) {
      return;
    }

    // There are no invite links: the only way into a circle is accepting an
    // invitation from the received list. An old /invite/… URL just lands on
    // the map.
    if (/^\/invite\//.test(location.pathname)) navigate('/', { replace: true });

    // Start auto-countdown timer for relative time displays (every 30 seconds)
    timeTickIntervalId = window.setInterval(() => {
      setTimeTickCounter(c => c + 1);
    }, 30000);

    // Note: API calls (geocoding settings, profile, circles) are deferred to createEffects
    // This prevents race conditions where API calls are made before auth is fully ready

    // Initialize MapLibre GL with map style from config
    if (mapContainer) {
      const isDark = themeStore.isDark();

      // Load cached map position or use default
      const cachedPosition = localStorage.getItem('track_map_position');
      let initialCenter: [number, number] = [-122.4194, 37.7749]; // SF default (less tiles to load)
      let initialZoom = 13;
      if (cachedPosition) {
        try {
          const pos = JSON.parse(cachedPosition);
          initialCenter = [pos.lng, pos.lat];
          initialZoom = pos.zoom || 13;
        } catch {
          // Use default
        }
      }

      // Ensure the config is ready before creating the map. Wrapped in a named
      // function so the error overlay's Retry can run it again: when this chain
      // rejects there is no `map` at all, and a retry that only calls map.setStyle
      // has nothing to act on.
      const startMapInit = () => {
      ensureConfigLoaded().then(() => getMapStyleAsync(isDark)).then((style) => {
        map = new maplibregl.Map({
          container: mapContainer,
          style: style as maplibregl.StyleSpecification,
          center: initialCenter,
          zoom: initialZoom,
          attributionControl: false,
          // The controls' own words, in the person's language.
          locale: {
            'NavigationControl.ZoomIn': t('map.zoomIn'),
            'NavigationControl.ZoomOut': t('map.zoomOut'),
            'AttributionControl.ToggleAttribution': t('map.toggleCredits'),
          },
        });

        // Zoom buttons and the map data's credit, bottom right, clear of the
        // sidebar. OpenStreetMap's licence (ODbL) asks for its credit to be
        // shown, and without the buttons a person with no wheel or pinch would
        // have no way to zoom. North is the top-right compass button, so this
        // control has none; the browser's own position is not shown, as the web
        // shares none.
        map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
        map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

        // Log when map starts loading tiles
        map.on('dataloading', (e) => {
          if ((e as any).sourceId === 'protomaps') {
            console.log('PMTiles loading data:', e.dataType);
          }
        });

        // Track tile errors and auto-retry on transient failures
        let autoRetryScheduled = false;
        map.on('error', (e) => {
          const errorMsg = e.error?.message || String(e);
          // Not its message: a tile's address says where the map is.
          console.error('Map error:', e.error instanceof Error ? e.error.name : 'unknown');
          setMapErrorCount(prev => prev + 1);

          // Auto-retry on PMTiles content-length / byte-serving errors
          const isTransient = errorMsg.includes('content-length') ||
            errorMsg.includes('Byte Serving') ||
            errorMsg.includes('Failed to fetch');
          if (isTransient && !autoRetryScheduled && mapErrorCount() < 5) {
            autoRetryScheduled = true;
            console.log('[Map] Transient error detected, auto-retrying in 2s...');
            setTimeout(() => {
              autoRetryScheduled = false;
              if (map) {
                const isDark = themeStore.effectiveTheme() === 'dark';
                getMapStyleAsync(isDark).then((style) => {
                  map?.setStyle(style as maplibregl.StyleSpecification);
                  console.log('[Map] Style reloaded after transient error');
                });
              }
            }, 2000);
          }

          // Show manual retry UI after 5 errors (auto-retry exhausted)
          if (mapErrorCount() >= 5) {
            setMapLoadError(errorMsg);
          }
        });

        // Provide fallback for missing map sprite images (e.g. "townhall")
        map.on('styleimagemissing', (e) => {
          const id = (e as any).id;
          if (!map?.hasImage(id)) {
            // Create a transparent 1x1 placeholder to suppress repeated warnings
            map?.addImage(id, { width: 1, height: 1, data: new Uint8Array(4) });
          }
        });

        // Add member markers after map loads
        map.on('load', () => {
          console.log('Map loaded successfully');
          // Clear any error state on successful load
          setMapLoadError(null);
          setMapErrorCount(0);
          clearMarkers();
          addMemberMarkers();
          addPlaceMarkers();
          addDestinationMarkers();
          setupDotInteractions();
          setMapStyleLoaded(true);

          // Add click handler for reverse geocoding
          map?.on('click', handleMapClick);
        });

        // Re-apply layer visibility when style changes (dark/light mode switch)
        map.on('styledata', () => {
          setMapStyleLoaded(true);
        });
        map.on('style.load', () => setStyleLoads((n) => n + 1));

        // Save map position when it stops moving
        map.on('moveend', () => {
          if (map) {
            const center = map.getCenter();
            const zoom = map.getZoom();
            localStorage.setItem('track_map_position', JSON.stringify({
              lat: center.lat,
              lng: center.lng,
              zoom: zoom
            }));
          }
        });

        // Track map bearing for compass
        map.on('rotate', () => {
          if (map) {
            setMapBearing(map.getBearing());
          }
        });

        // Zoom-gate the place-name labels so they only appear when the
        // user has zoomed in enough that individual places are visually
        // distinct. At city/region zooms the labels add clutter and the
        // icon-only marker is already enough. Mirrors the
        // SymbolLayer.minZoom = 12f gate on Android. Toggle a class on
        // the map container; CSS handles the visibility rule.
        const PLACE_LABEL_MIN_ZOOM = 12;
        const updatePlaceLabelZoomClass = () => {
          if (!map) return;
          const container = map.getContainer();
          if (map.getZoom() >= PLACE_LABEL_MIN_ZOOM) {
            container.classList.remove('map-zoom-far');
          } else {
            container.classList.add('map-zoom-far');
          }
        };
        updatePlaceLabelZoomClass();
        map.on('zoom', updatePlaceLabelZoomClass);
      }).catch((err) => {
        console.error('Failed to load map style:', errorLine(err));
        // Say it on screen. This rejects when anything in the chain fails, and
        // then no map was constructed: `mapStyleLoaded` stays false and the pane
        // would sit on its "Loading…" spinner with no message and no way to
        // retry, because the error overlay is driven by map.on('error') and
        // there is no map to emit one.
        //
        // Two distinct causes reach here:
        // 1. a failed /styles/*.json or /api/config fetch;
        //   2. `new maplibregl.Map()` throwing because the browser has no WebGL
        //      context. It rejects this promise like any other error, so it
        //   surfaces as:
        //      Failed to load map style: Error: {"requestedAttributes":…}
        //      i.e. a MapLibre context-creation failure, not a network problem.
        //        Headless browsers without a GL backend hit this, as does a
        //      real user on a broken/blocklisted GL driver.
        //      Either way the pane says so and offers Retry instead of
        //      spinning.
        setMapLoadError(err instanceof Error ? err.message : t('map.loadError'));
      });
      };
      retryMapInit = startMapInit;
      startMapInit();
    }
  });

  // Global Escape key handler: closes the topmost open modal
  const handleEscapeKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    // Close modals in reverse-stacking order (most specific first)
    const modalClosers: [() => boolean, (v: boolean) => void][] = [
      // Back to "Edit place", as it was left.
      [pickingPlaceSpot, cancelPlaceSpot],
      [() => ownPhoto.photo() !== null, () => ownPhoto.cancel()],
      [ownPhoto.asking, () => ownPhoto.keep()],
      [showAlertEventsModal, setShowAlertEventsModal],
      [showPlaceAlertModal, setShowPlaceAlertModal],
      [showDestinationModal, setShowDestinationModal],
      [showCoordExportModal, setShowCoordExportModal],
      [showTransferOwnershipModal, setShowTransferOwnershipModal],
      [showReceivedInvitesModal, setShowReceivedInvitesModal],
      [showCircleInvitesModal, setShowCircleInvitesModal],
      [showExportModal, setShowExportModal],
      [showSupportModal, setShowSupportModal],
      [showPlaceEditModal, setShowPlaceEditModal],
      // Every modal's own Dialog takes Escape while it holds focus; this list is
      // for focus left outside one.
      [showPlaceCreateModal, setShowPlaceCreateModal],
      [showInviteModal, setShowInviteModal],
      [showPrivacyModal, setShowPrivacyModal],
      [showSafetyRulesModal, setShowSafetyRulesModal],
      [showDevicesModal, setShowDevicesModal],
      [showBlockedPeopleModal, setShowBlockedPeopleModal],
      [showPrivacyZonesModal, setShowPrivacyZonesModal],
      [showMyKeysModal, setShowMyKeysModal],
      // Object-valued signal adapted to the boolean pair this list expects.
      [() => identityMember() !== null, () => setIdentityMember(null)],
      [showCreateModal, setShowCreateModal],
    ];
    for (const [isOpen, setOpen] of modalClosers) {
      if (isOpen()) {
        setOpen(false);
        e.preventDefault();
        return;
      }
    }
    // Close non-modal panels
    if (showNotificationCenter()) {
      setShowNotificationCenter(false);
      e.preventDefault();
    }
  };
  document.addEventListener('keydown', handleEscapeKey);

  onCleanup(() => {
    document.removeEventListener('keydown', handleEscapeKey);
    map?.remove();
    locationsStore.stopPolling();
    // Clean up auto-countdown timer
    if (timeTickIntervalId !== null) {
      clearInterval(timeTickIntervalId);
      timeTickIntervalId = null;
    }
  });

  const clearMarkers = () => {
    memberMarkers.forEach(entry => entry.marker.remove());
    memberMarkers.clear();
    clearApproximateAreas();
    if (personalMarker) {
      personalMarker.remove();
      personalMarker = null;
    }
    personalMarkerEl = null;
    personalMarkerData.personal = null;
    personalMarkerApplied = null;
    pointDataMap.clear();
  };

  const clearPlaceMarkers = () => {
    placeMarkers.forEach(m => m.remove());
    placeMarkers = [];
  };

  /**
   * Generate a GeoJSON Polygon approximating a circle on the Earth's surface.
   * Uses the Haversine formula to compute points at a given radius (meters)
   * around a center lat/lng.
   */
  const generateCirclePolygon = (
    centerLng: number,
    centerLat: number,
    radiusMeters: number,
    numPoints: number = 64,
  ): GeoJSON.Feature<GeoJSON.Polygon> => {
    const coords: [number, number][] = [];
    const earthRadius = 6371000; // meters
    const latRad = (centerLat * Math.PI) / 180;
    const lngRad = (centerLng * Math.PI) / 180;
    const angularDistance = radiusMeters / earthRadius;

    for (let i = 0; i <= numPoints; i++) {
      const bearing = (2 * Math.PI * i) / numPoints;
      const ptLat = Math.asin(
        Math.sin(latRad) * Math.cos(angularDistance) +
        Math.cos(latRad) * Math.sin(angularDistance) * Math.cos(bearing),
      );
      const ptLng = lngRad + Math.atan2(
        Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(latRad),
        Math.cos(angularDistance) - Math.sin(latRad) * Math.sin(ptLat),
      );
      coords.push([(ptLng * 180) / Math.PI, (ptLat * 180) / Math.PI]);
    }

    return {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'Polygon',
        coordinates: [coords],
      },
    };
  };

  const clearBoundaryCircles = () => {
    if (!map) return;
    if (map.getLayer(BOUNDARY_CIRCLES_STROKE_LAYER_ID)) {
      map.removeLayer(BOUNDARY_CIRCLES_STROKE_LAYER_ID);
    }
    if (map.getLayer(BOUNDARY_CIRCLES_FILL_LAYER_ID)) {
      map.removeLayer(BOUNDARY_CIRCLES_FILL_LAYER_ID);
    }
    if (map.getSource(BOUNDARY_CIRCLES_SOURCE_ID)) {
      map.removeSource(BOUNDARY_CIRCLES_SOURCE_ID);
    }
  };

  const addBoundaryCircles = () => {
    if (!map) return;

    // Clear existing boundary circles
    clearBoundaryCircles();

    const places = placesStore.getPlacesForCircle(selectedCircle());
    const features: GeoJSON.Feature<GeoJSON.Polygon>[] = [];

    places.forEach(place => {
      // Draw the alert-area ring only when an alert targets the place ("an alert
      // turns it on"); the radius is the effective geofence: the explicit ring if
      // one is still set, else the place's own radius (place/boundary collapse).
      if (!place.alertsEnabled) return;
      const radius = place.radiusMeters;
      if (!radius || radius <= 0) return;
      if (typeof place.lat !== 'number' || typeof place.lng !== 'number' ||
          isNaN(place.lat) || isNaN(place.lng)) return;

      const feature = generateCirclePolygon(place.lng, place.lat, radius);
      feature.properties = {
        color: place.color || '#6d4aff',
        placeId: place.id,
        name: place.name,
      };
      features.push(feature);
    });

    if (features.length === 0) return;

    const featureCollection: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features,
    };

    map.addSource(BOUNDARY_CIRCLES_SOURCE_ID, { type: 'geojson', data: featureCollection });

    // Fill layer (semi-transparent)
    map.addLayer({
      id: BOUNDARY_CIRCLES_FILL_LAYER_ID,
      type: 'fill',
      source: BOUNDARY_CIRCLES_SOURCE_ID,
      paint: {
        'fill-color': ['get', 'color'],
        'fill-opacity': 0.15,
      },
    });

    // Stroke layer
    map.addLayer({
      id: BOUNDARY_CIRCLES_STROKE_LAYER_ID,
      type: 'line',
      source: BOUNDARY_CIRCLES_SOURCE_ID,
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 2,
        'line-opacity': 0.6,
      },
    });
  };

  // Members sharing an approximate location (lib/approximateLocation): a
  // translucent area in their marker's colour instead of a pin, its edge
  // dashed so it doesn't read as a place's alert ring. Redrawn with the
  // markers, which keep each avatar at the centre of its area.
  const APPROXIMATE_AREAS_SOURCE_ID = 'approximate-areas';
  const APPROXIMATE_AREAS_FILL_LAYER_ID = 'approximate-areas-fill';
  const APPROXIMATE_AREAS_LINE_LAYER_ID = 'approximate-areas-line';

  const clearApproximateAreas = () => {
    if (!map) return;
    if (map.getLayer(APPROXIMATE_AREAS_LINE_LAYER_ID)) map.removeLayer(APPROXIMATE_AREAS_LINE_LAYER_ID);
    if (map.getLayer(APPROXIMATE_AREAS_FILL_LAYER_ID)) map.removeLayer(APPROXIMATE_AREAS_FILL_LAYER_ID);
    if (map.getSource(APPROXIMATE_AREAS_SOURCE_ID)) map.removeSource(APPROXIMATE_AREAS_SOURCE_ID);
  };

  const drawApproximateAreas = (areas: { lng: number; lat: number; radiusMeters: number; color: string }[]) => {
    if (!map) return;
    const data: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: areas.map((a) => {
        const feature = generateCirclePolygon(a.lng, a.lat, a.radiusMeters);
        feature.properties = { color: a.color };
        return feature;
      }),
    };
    const source = map.getSource(APPROXIMATE_AREAS_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(data);
      return;
    }
    if (areas.length === 0) return;
    try {
      map.addSource(APPROXIMATE_AREAS_SOURCE_ID, { type: 'geojson', data });
      map.addLayer({
        id: APPROXIMATE_AREAS_FILL_LAYER_ID,
        type: 'fill',
        source: APPROXIMATE_AREAS_SOURCE_ID,
        paint: {
          'fill-color': ['get', 'color'],
          'fill-opacity': 0.15,
        },
      });
      map.addLayer({
        id: APPROXIMATE_AREAS_LINE_LAYER_ID,
        type: 'line',
        source: APPROXIMATE_AREAS_SOURCE_ID,
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 2,
          'line-opacity': 0.7,
          'line-dasharray': [2, 2],
        },
      });
    } catch (err) {
      // A style still loading takes no layers; the markers' next redraw (a
      // style change ends in one) adds them.
      console.warn('[MapView] approximate areas not drawn yet:', errorLine(err));
      try { clearApproximateAreas(); } catch { /* went with the old style */ }
    }
  };

  const addPlaceMarkers = () => {
    if (!map) return;

    // Clear existing place markers
    clearPlaceMarkers();

    // Get places for the current circle (or personal places if no circle selected)
    const showSharedPlaces = mapLayers.isFeatureVisible('sharedPlaces');
    const places = placesStore.getPlacesForCircle(selectedCircle()).filter(p =>
      // "Shared Places" map filter only affects markers: the sidebar
      // list keeps all places visible so the user can still tap-to-zoom
      // or edit a received share even when its marker is hidden.
      // wrapViaCircle is the recipient-side hint; user-owned places
      // stay visible regardless of the toggle.
      showSharedPlaces || !p.wrapViaCircle
    );

    const currentCircleId = selectedCircle();

    places.forEach(place => {
      // Skip places with invalid coordinates
      if (typeof place.lat !== 'number' || typeof place.lng !== 'number' ||
          isNaN(place.lat) || isNaN(place.lng)) {
        console.warn('[MapView] Skipping a place with invalid coordinates:', place.id);
        return;
      }

      // Determine if this place is shared from another circle
      const isSharedPlace = place.circleId !== null && place.circleId !== currentCircleId &&
        place.sharedCircles && place.sharedCircles.includes(currentCircleId || '');
      const sharedFromCircle = isSharedPlace
        ? circles().find(c => c.id === place.circleId)
        : null;

      // Attribution: when wrapViaCircle is set, the place arrived via a
      // place_shares row (envelope encryption). We can resolve the
      // wrap-via circle by id and the owner display name by id (server
      // only ships ownerUserId on share-recipient reads). Falls back to
      // placeholders when either lookup misses (e.g. circle just
      // removed or member display name not yet synced).
      const recipientShareCircle = place.wrapViaCircle
        ? circles().find(c => c.id === place.wrapViaCircle)
        : null;
      const ownerMember = place.ownerUserId
        ? members().find(m => m.id === place.ownerUserId)
        : null;

      const el = document.createElement('div');
      el.className = 'place-marker' + (isSharedPlace ? ' place-marker-shared' : '');
      el.innerHTML = `<div class="place-marker-circle${isSharedPlace ? ' shared' : ''}" style="background: ${safeCssColor(place.color, '#6d4aff')};">${
        PLACE_ICONS.find(i => i.id === place.icon)?.emoji || '\uD83D\uDCCD'
      }</div><div class="place-marker-label">${escapeHtml(place.name)}</div>`;
      makeMarkerKeyboardReachable(el);
      applyMarkerLabel(el, place.name);

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([place.lng, place.lat])
        .addTo(map!);

      // Add popup on hover
      let popup: maplibregl.Popup | null = null;
      el.addEventListener('mouseenter', () => {
        popup = new maplibregl.Popup({
          closeButton: false,
          closeOnClick: false,
          offset: 15,
          className: 'marker-popup-hover'
        })
          .setLngLat([place.lng, place.lat])
          .setHTML(`
            <div style="padding: 8px 12px; background: #222; color: white; border-radius: 6px; font-size: 13px;">
              <div style="font-weight: 600;">${escapeHtml(place.name)}</div>
              ${place.address ? `<div style="color: #aaa; font-size: 12px; margin-top: 2px;">${escapeHtml(place.address)}</div>` : ''}
              ${isSharedPlace ? `<div style="color: #a5b4fc; font-size: 11px; margin-top: 3px;">${escapeHtml(placeSharedLine(t, { viaShare: false, fromOtherCircle: true, fromCircleName: sharedFromCircle?.name })!)}</div>` : ''}
            </div>
          `)
          .addTo(map!);
      });
      el.addEventListener('mouseleave', () => {
        if (popup) {
          popup.remove();
          popup = null;
        }
      });

      // Click to show info popup with actions
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        lastMarkerClickTime = Date.now();

        // Remove hover popup if visible
        if (popup) {
          popup.remove();
          popup = null;
        }

        // Remove any existing action popup
        const existingPopup = document.querySelector('.place-action-popup');
        if (existingPopup) existingPopup.remove();

        // Create new popup with info and action buttons. maxWidth:
        // MapLibre's default is 240px, narrower than the three-button
        // action row (Edit / Alert / Share Destination), which would be
        // clipped. 'none' lets CSS own the sizing; place-popup-content
        // caps itself at 90vw so the popup still behaves on narrow
        // viewports.
        const actionPopup = new maplibregl.Popup({
          closeButton: true,
          closeOnClick: true,
          offset: 15,
          className: 'place-action-popup',
          maxWidth: 'none',
        })
          .setLngLat([place.lng, place.lat])
          .setHTML(`
            <div class="place-popup-content">
              <div class="place-popup-header">
                <span class="place-popup-icon" style="background: ${safeCssColor(place.color, '#2196F3')}">
                  ${getPlaceIconEmoji(place.icon)}
                </span>
                <div class="place-popup-info">
                  <div class="place-popup-name">${escapeHtml(place.name)}</div>
                  ${place.address ? `<div class="place-popup-address">${escapeHtml(place.address)}</div>` : ''}
                  ${place.notes ? `<div class="place-popup-notes">${escapeHtml(place.notes)}</div>` : ''}
                  ${(() => {
                    // One whole sentence per case (lib/placeSharedLine).
                    const line = placeSharedLine(t, {
                      viaShare: !!place.wrapViaCircle,
                      shareCircleName: recipientShareCircle?.name,
                      ownerName: ownerMember?.name,
                      fromOtherCircle: !!isSharedPlace,
                      fromCircleName: sharedFromCircle?.name,
                    });
                    return line ? `<div class="place-popup-shared">${escapeHtml(line)}</div>` : '';
                  })()}
                </div>
              </div>
              <div class="place-popup-actions">
                ${place.wrapViaCircle ? '' : `<button class="place-popup-btn" data-action="edit">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                  </svg>
                  ${escapeHtml(t('common.edit'))}
                </button>`}
                <button class="place-popup-btn" data-action="alert">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                    <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                  </svg>
                  ${escapeHtml(t('sidebar.alerts'))}
                </button>
                ${place.wrapViaCircle ? `<button class="place-popup-btn" data-action="report">${escapeHtml(t('reports.report'))}</button>` : ''}
                <button class="place-popup-btn primary" data-action="destination">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="12" r="10" />
                    <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
                  </svg>
                  ${escapeHtml(t('destinations.createDestination'))}
                </button>
              </div>
            </div>
          `)
          .addTo(map!);

        // Add event listeners to buttons after popup is added
        setTimeout(() => {
          const popupEl = actionPopup.getElement();
          if (popupEl) {
            popupEl.querySelector('[data-action="edit"]')?.addEventListener('click', () => {
              actionPopup.remove();
              handleEditPlace(place.id);
            });
            popupEl.querySelector('[data-action="alert"]')?.addEventListener('click', () => {
              actionPopup.remove();
              openPlaceAlerts(place);
            });
            popupEl.querySelector('[data-action="destination"]')?.addEventListener('click', () => {
              actionPopup.remove();
              handleSetPlaceAsDestination(place);
            });
            // Someone else's place: its name and notes are what a copy holds; the circle is the one it came through.
            popupEl.querySelector('[data-action="report"]')?.addEventListener('click', () => {
              actionPopup.remove();
              setReportSubject({ kind: 'place', circleId: place.wrapViaCircle, subjectId: place.id, copyText: placeCopyText(place.name, place.notes) });
            });
          }
        }, 0);
      });

      // Right-click context menu on place
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setContextMenuPosition({ x: e.clientX, y: e.clientY });
        setContextMenuTarget({ id: place.id, lat: place.lat, lng: place.lng, name: place.name });
        setContextMenuType('place');
      });

      placeMarkers.push(marker);
    });
  };

  const clearDestinationMarkers = () => {
    destinationMarkers.forEach(m => m.remove());
    destinationMarkers = [];
  };

  const addDestinationMarkers = () => {
    if (!map) return;
    clearDestinationMarkers();

    // Validate lat/lng are finite numbers, not just present. A destination
    // whose decrypt failed can still produce { lat: NaN, lng: NaN } which
    // passes a truthy `d.location` check; constructing a marker from that
    // throws "Invalid LngLat object: (NaN, NaN)" inside MapLibre's render
    // loop on the next flyTo, which then breaks click event dispatching
    // for the rest of the session.
    // Read the signal so hiding one re-runs this effect and the marker goes
    // immediately, rather than at the next unrelated destinations fetch.
    hiddenDestinationIds();
    const activeDestinations = destinationsStore.destinations().filter(d =>
      d.status === 'active'
      && d.location
      && isFinite(d.location.lat)
      && isFinite(d.location.lng)
      && !isDestinationHidden(d.id)
    );

    activeDestinations.forEach(dest => {
      if (!dest.location) return;

      const el = document.createElement('div');
      el.className = 'destination-marker';
      el.innerHTML = `<div class="destination-marker-circle">🎯</div>`;
      makeMarkerKeyboardReachable(el);
      applyMarkerLabel(el, dest.name || t('destinations.unnamedDestination'));

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([dest.location.lng, dest.location.lat])
        .addTo(map!);

      // Hover popup
      let popup: maplibregl.Popup | null = null;
      el.addEventListener('mouseenter', () => {
        const name = dest.name || t('destinations.unnamedDestination');
        // Creator attribution so the circle can tell whose destination this is
        // (mirrors track-android's "<Member>'s destination" marker label).
        const selfId = authStore.user()?.id;
        const creator = members().find(m => m.id === dest.userId);
        const creatorName = creator?.name;
        const ownerLine = dest.userId && dest.userId === selfId
          ? t('destinations.yourDestination')
          : creatorName
            ? t('destinations.namedDestination', { name: creatorName })
            : t('destinations.sharedByMember');
        // Kept active while they've paused or turned off sharing, so say why
        // it isn't moving.
        const creatorSharing = creator && !sameId(creator.id, selfId) ? memberSharingText(creator) : null;
        popup = new maplibregl.Popup({
          closeButton: false,
          closeOnClick: false,
          offset: 15,
          className: 'marker-popup-hover'
        })
          .setLngLat([dest.location!.lng, dest.location!.lat])
          .setHTML(`
            <div style="padding: 8px 12px; background: #222; color: white; border-radius: 6px; font-size: 13px;">
              <div style="font-weight: 600;">${escapeHtml(name)}</div>
              <div style="color: #aaa; font-size: 12px; margin-top: 2px;">${escapeHtml(ownerLine)}</div>
              ${creatorSharing ? `<div style="color: #ddd; font-size: 12px;">${escapeHtml(creatorSharing)}</div>` : ''}
            </div>
          `)
          .addTo(map!);
      });
      el.addEventListener('mouseleave', () => {
        if (popup) {
          popup.remove();
          popup = null;
        }
      });

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        lastMarkerClickTime = Date.now();
        if (dest.location) {
          map?.flyTo({ center: [dest.location.lng, dest.location.lat], zoom: 15 });
        }
      });

      // Right-click to ignore. Most destinations on this map belong to other
      // members and cannot be cancelled (the backend restricts that to the
      // creator), so hiding is the only way to clear one you don't need. It is
      // local to this browser and reversible from the destinations list, which
      // is where the hidden ones stay listed.
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const name = dest.name || t('destinations.unnamedDestination');
        if (!window.confirm(t('destinations.ignoreConfirm').replace('{name}', name))) return;
        hideDestination(dest.id, dest.circleId);
        notificationsStore.showToast(t('destinations.ignored'), undefined, 'success');
      });

      destinationMarkers.push(marker);
    });
  };

  // Constants for place icons (import from store)
  const PLACE_ICONS = placesStore.PLACE_ICONS;

  // Helper to get emoji for a place icon
  const getPlaceIconEmoji = (iconId: string | null): string => {
    const found = PLACE_ICONS.find(i => i.id === iconId);
    return found?.emoji || '📍';
  };

  // Filter places for current circle + personal places + shared places
  // (excluding invalid coordinates). The "Shared Places" map filter
  // intentionally does NOT apply here: the sidebar lists every place
  // the user has access to so they can still tap-to-zoom or edit a
  // received share even when the marker is hidden on the map.
  const filteredPlaces = () => {
    const circleId = selectedCircle();
    return placesStore.places().filter(p =>
      (p.circleId === circleId || !p.circleId ||
       (p.sharedCircles && p.sharedCircles.includes(circleId || ''))) &&
      typeof p.lat === 'number' && typeof p.lng === 'number' &&
      !isNaN(p.lat) && !isNaN(p.lng)
    );
  };

  // Zoom to a place on the map
  const zoomToPlace = (place: { lat: number; lng: number }) => {
    if (!map) return;
    // Guard against invalid coordinates
    if (typeof place.lat !== 'number' || typeof place.lng !== 'number' ||
        isNaN(place.lat) || isNaN(place.lng)) {
      console.warn('[MapView] Cannot zoom to place with invalid coordinates');
      return;
    }
    map.flyTo({ center: [place.lng, place.lat], zoom: 16 });
  };

  /** Where this person is, for a search to rank by; undefined when not known. */
  const ownPosition = () => {
    const p = personalLocation();
    return p && isFinite(p.lat) && isFinite(p.lng) ? { lat: p.lat, lng: p.lng } : undefined;
  };

  // Handle editing a place from the sidebar list (opens modal)
  const handleEditPlace = (placeId: string) => {
    const place = placesStore.places().find(p => p.id === placeId);
    if (place) {
      if (pickingPlaceSpot()) cancelPlaceSpot();
      setPlaceEditingPlace(place);
      setPlaceEditInitialLocation(null);
      setShowPlaceEditModal(true);
    }
  };

  // Handle creating a new place from map click or search (opens modal)
  const handleCreatePlace = (location: { lat: number; lng: number; address?: string; name?: string }) => {
    setPlaceEditingPlace(null);
    setPlaceEditInitialLocation(location);
    setShowPlaceEditModal(true);
  };

  /**
   * The spot clicked for the place being edited, with the map's line for it. The
   * dialog comes back with the answer; a lookup that takes longer than a few
   * seconds leaves it without a line, as for any spot nothing is known about.
   */
  const PLACE_SPOT_LOOKUP_MS = 5_000;
  let placeSpotPick = 0;
  const pickPlaceSpot = async (lat: number, lng: number) => {
    const pick = ++placeSpotPick;
    if (map) mapSearch.createSearchMarker(lat, lng, map);
    const line = geocodingStore.reverseGeocode(lat, lng)
      .then((result) => (result ? placardAddress(result, { withPoiName: true }) ?? '' : ''), () => '');
    const late = new Promise<string>((resolve) => setTimeout(() => resolve(''), PLACE_SPOT_LOOKUP_MS));
    const address = await Promise.race([line, late]);
    // Cancelled meanwhile, or another spot clicked: this one is not the answer.
    if (pick !== placeSpotPick) return;
    setPickedPlaceSpot({ lat, lng, address });
    setPickingPlaceSpot(false);
  };
  const cancelPlaceSpot = () => {
    placeSpotPick++;
    setPickingPlaceSpot(false);
    mapSearch.clearSearchMarker();
  };
  // The dialog opens on something else, or closes: nothing is being picked for it.
  createEffect(on([placeEditingPlace, placeEditInitialLocation], () => {
    placeSpotPick++;
    setPickingPlaceSpot(false);
  }, { defer: true }));

  // Handle closing the place edit modal
  const handleClosePlaceEditModal = () => {
    // The marker of a spot picked here and not saved.
    if (pickedPlaceSpot()) mapSearch.clearSearchMarker();
    setPickedPlaceSpot(null);
    setShowPlaceEditModal(false);
    setPlaceEditInitialLocation(null);
    setPlaceEditingPlace(null);
  };

  // Handle place saved (clear search marker)
  const handlePlaceSaved = () => {
    mapSearch.setSelectedLocation(null);
    mapSearch.clearSearchMarker();
  };

  // Close context menu
  const closeContextMenu = () => {
    setContextMenuPosition(null);
    setContextMenuType(null);
    setContextMenuTarget(null);
  };

  // Dismiss the two floating surfaces on an outside press, and the context menu
  // on Escape as well.
  //
  // The context menu closes on more than a click on the MapLibre canvas: a
  // press on a sidebar row, a search result or the bell would otherwise leave
  // it over whatever opens next. So does the notification centre: it is under
  // `.modal-overlay` by z-index and gets dimmed, but on a phone it would still
  // cover the top third of the screen while a dialog is open.
  //
  // `capture: true` so the press is seen before a handler that stops
  // propagation, and the toggle is in the keep list or the bell would dismiss
  // on pointerdown and re-open on the click that follows.
  createEffect(() => {
    if (!contextMenuPosition()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeContextMenu();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (shouldDismissPopover(e.target as Element | null, ['.context-menu'])) {
        closeContextMenu();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    onCleanup(() => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    });
  });

  // The circle's "More" menu. Focus goes to its first item when it opens;
  // arrows move (lib/menuKeys); Escape and Tab close it with focus back on
  // More. An outside press closes it too, as do a change of circle and the
  // sidebar closing. A chosen item closes it first, so its dialog gives focus
  // back to More.
  const [circleMenuOpen, setCircleMenuOpen] = createSignal(false);
  let circleMenuToggle: HTMLButtonElement | undefined;
  let circleMenuEl: HTMLDivElement | undefined;
  const circleMenuItems = (): HTMLButtonElement[] =>
    Array.from(circleMenuEl?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  const closeCircleMenu = (refocus: boolean) => {
    setCircleMenuOpen(false);
    if (refocus) circleMenuToggle?.focus();
  };
  const chooseCircleAction = (open: () => void) => {
    closeCircleMenu(true);
    open();
  };
  const onCircleMenuKey = (e: KeyboardEvent) => {
    const items = circleMenuItems();
    const to = menuKeyMove(e.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
    if (to === null) return;
    // Taken here: Escape must not go on to the page's own list.
    e.preventDefault();
    e.stopPropagation();
    if (to === 'close') closeCircleMenu(true);
    else items[to]?.focus();
  };
  createEffect(() => {
    if (!circleMenuOpen()) return;
    // The whole menu in view first, not only its first item: a circle low in
    // the list opens it past the bottom of the sidebar's scroll area, with
    // Transfer Ownership and Delete Circle under the footer.
    queueMicrotask(() => {
      circleMenuEl?.scrollIntoView({ block: 'nearest' });
      circleMenuItems()[0]?.focus();
    });
    const onPointerDown = (e: PointerEvent) => {
      // The wrapper holds More and the menu: a press on More is its own toggle.
      if (shouldDismissPopover(e.target as Element | null, ['.circle-actions'])) closeCircleMenu(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    onCleanup(() => document.removeEventListener('pointerdown', onPointerDown, true));
  });
  createEffect(() => {
    selectedCircle();
    sidebarOpen();
    setCircleMenuOpen(false);
  });

  createEffect(() => {
    if (!showNotificationCenter()) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        shouldDismissPopover(e.target as Element | null, [
          '.notification-center',
          '.notification-bell',
        ])
      ) {
        setShowNotificationCenter(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    onCleanup(() => document.removeEventListener('pointerdown', onPointerDown, true));
  });

  // Context menu handlers
  const handleContextAddPlace = () => {
    const target = contextMenuTarget();
    if (target) {
      setPlaceEditInitialLocation({ lat: target.lat, lng: target.lng });
      setPlaceEditingPlace(null);
      setShowPlaceEditModal(true);
    }
    closeContextMenu();
  };

  /** "Make a privacy zone here": the zone editor, its center on the point. */
  const handleContextPrivacyZone = () => {
    const target = contextMenuTarget();
    if (target) {
      setPrivacyZoneStartAt({ lat: target.lat, lng: target.lng });
      setShowPrivacyZonesModal(true);
    }
    closeContextMenu();
  };

  const handleContextShareDestination = async () => {
    const target = contextMenuTarget();
    if (target) {
      // Fetch address via reverse geocoding
      let address = '';
      try {
        const result = await geocodingStore.reverseGeocode(target.lat, target.lng);
        if (result?.text) {
          address = result.text;
        }
      } catch (e) {
        console.error('Failed to reverse geocode:', errorLine(e));
      }

      setDestinationFromPlace({
        lat: target.lat,
        lng: target.lng,
        name: '',
        address: address || undefined
      });
    }
    setShowDestinationModal(true);
    closeContextMenu();
  };

  const handleCopyAddress = async () => {
    const target = contextMenuTarget();
    if (target) {
      // The context menu carries only lat/lng, so resolve the address the same
      // way handleContextShareDestination does. Copying raw coordinates is not
      // useful to a person, and when the geocoder has nothing, say so rather
      // than pasting numbers under an "address" label.
      let address = '';
      try {
        const result = await geocodingStore.reverseGeocode(target.lat, target.lng);
        if (result?.text) {
          address = result.text;
        }
      } catch (e) {
        console.error('Failed to reverse geocode:', errorLine(e));
      }
      if (!address) {
        notificationsStore.showToast(t('contextMenu.addressUnavailable'), undefined, 'error');
        closeContextMenu();
        return;
      }
      try {
        await navigator.clipboard.writeText(address);
        notificationsStore.showToast(t('contextMenu.addressCopied'), undefined, 'success');
      } catch (e) {
        console.error('Failed to copy address:', errorLine(e));
      }
    }
    closeContextMenu();
  };

  const handleViewMemberHistory = () => {
    const target = contextMenuTarget();
    if (target && target.id) {
      // Switch to showing this member's history by selecting them
      const member = members().find(m => m.id === target.id);
      if (member) {
        // Focus map on member location: the whole of their area when it is
        // an approximate one.
        const area = memberArea(member);
        if (area !== null) {
          fitMemberArea(member, area);
        } else if (member.lat && member.lng && map) {
          map.flyTo({ center: [member.lng, member.lat], zoom: 16 });
        }
      }
    }
    closeContextMenu();
  };

  const handleContextEditPlace = () => {
    const target = contextMenuTarget();
    if (target && target.id) {
      handleEditPlace(target.id);
    }
    closeContextMenu();
  };

  const handleContextDeletePlace = async () => {
    const target = contextMenuTarget();
    if (target && target.id) {
      // Delete the place
      await placesStore.deletePlace(target.id);
    }
    closeContextMenu();
  };

  // Set a place as destination: opens the destination modal pre-filled
  const handleSetPlaceAsDestination = (place: Place) => {
    setDestinationFromPlace({ lat: place.lat, lng: place.lng, name: place.name, address: place.address || undefined });
    setShowDestinationModal(true);
  };

  const clearTrails = () => {
    if (!map) return;
    // Clear selected dot
    if (map.getLayer(SELECTED_DOT_LAYER_ID)) {
      map.removeLayer(SELECTED_DOT_LAYER_ID);
    }
    if (map.getSource(SELECTED_DOT_SOURCE_ID)) {
      map.removeSource(SELECTED_DOT_SOURCE_ID);
    }
    // Clear highlight layers
    if (map.getLayer(ARROW_LAYER_ID)) {
      map.removeLayer(ARROW_LAYER_ID);
    }
    if (map.getSource('chevron-points')) {
      map.removeSource('chevron-points');
    }
    if (map.getLayer(HIGHLIGHT_LAYER_ID + '-main')) {
      map.removeLayer(HIGHLIGHT_LAYER_ID + '-main');
    }
    if (map.getLayer(HIGHLIGHT_LAYER_ID)) {
      map.removeLayer(HIGHLIGHT_LAYER_ID);
    }
    if (map.getSource(HIGHLIGHT_SOURCE_ID)) {
      map.removeSource(HIGHLIGHT_SOURCE_ID);
    }
    // Clear dots layer
    if (map.getLayer(DOTS_LAYER_ID)) {
      map.removeLayer(DOTS_LAYER_ID);
    }
    if (map.getSource(DOTS_SOURCE_ID)) {
      map.removeSource(DOTS_SOURCE_ID);
    }
    // Clear main trail layers
    if (map.getLayer(TRAIL_LAYER_ID)) {
      map.removeLayer(TRAIL_LAYER_ID);
    }
    if (map.getSource(TRAIL_SOURCE_ID)) {
      map.removeSource(TRAIL_SOURCE_ID);
    }
  };

  let highlightAnimationFrame: number | null = null;
  let activeClickPopup: maplibregl.Popup | null = null;
  let dotHoverPopup: maplibregl.Popup | null = null;
  let lastMarkerClickTime = 0;

  const showHighlightedSegments = (data: PointData) => {
    if (!map) return;

    // Clear existing highlights and animation
    if (highlightAnimationFrame) {
      clearInterval(highlightAnimationFrame);
      highlightAnimationFrame = null;
    }
    if (activeClickPopup) {
      activeClickPopup.remove();
      activeClickPopup = null;
    }
    if (map.getLayer(SELECTED_DOT_LAYER_ID)) {
      map.removeLayer(SELECTED_DOT_LAYER_ID);
    }
    if (map.getSource(SELECTED_DOT_SOURCE_ID)) {
      map.removeSource(SELECTED_DOT_SOURCE_ID);
    }
    if (map.getLayer(ARROW_LAYER_ID)) {
      map.removeLayer(ARROW_LAYER_ID);
    }
    if (map.getSource('chevron-points')) {
      map.removeSource('chevron-points');
    }
    if (map.getLayer(HIGHLIGHT_LAYER_ID + '-main')) {
      map.removeLayer(HIGHLIGHT_LAYER_ID + '-main');
    }
    if (map.getLayer(HIGHLIGHT_LAYER_ID)) {
      map.removeLayer(HIGHLIGHT_LAYER_ID);
    }
    if (map.getSource(HIGHLIGHT_SOURCE_ID)) {
      map.removeSource(HIGHLIGHT_SOURCE_ID);
    }

    // Add enlarged selected dot (skip for live markers: the avatar is already
    // there)
    if (!data.isLiveMarker) {
      map.addSource(SELECTED_DOT_SOURCE_ID, {
        type: 'geojson',
        data: {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'Point',
            coordinates: data.coord,
          },
        },
      });

      map.addLayer({
        id: SELECTED_DOT_LAYER_ID,
        type: 'circle',
        source: SELECTED_DOT_SOURCE_ID,
        paint: {
          'circle-radius': 12,
          'circle-color': data.color,
          'circle-stroke-width': 3,
          'circle-stroke-color': '#ffffff',
        },
      });
    }

    // Show persistent popup with name and date/time (address shown in bottom panel)
    const timeStr = formatTime(data.timestamp);
    const dateStr = formatDate(data.timestamp);
    const today = new Date();
    const isToday = data.timestamp.toDateString() === today.toDateString();
    const displayTime = isToday ? timeStr : `${dateStr} ${timeStr}`;

    const popupOffset = data.isLiveMarker ? 28 : 18; // Larger offset for avatar markers
    // closeOnMove dismisses the popup as soon as the user pans, zooms, or
    // rotates; otherwise the name/time chip keeps its old pixel position
    // after the marker has scrolled off-screen. closeOnClick also
    // dismisses on a second map click. The bottom location panel stays
    // open so actions (Add to Places, View history, etc.) remain
    // reachable; this only closes the floating label.
    activeClickPopup = new maplibregl.Popup({ closeButton: false, closeOnClick: true, closeOnMove: true, offset: popupOffset, className: 'marker-popup' })
      .setLngLat(data.coord)
      .setHTML(`
        <div style="padding: 8px 12px; background: #222; color: white; border-radius: 6px; font-size: 13px;">
          <div style="font-weight: 600; margin-bottom: 2px;">${escapeHtml(data.memberName)}</div>
          ${data.approximate ? `<div style="color: #ddd; font-size: 12px;">${escapeHtml(t('circles.approximateLocation'))}</div>` : ''}
          <div style="color: #aaa; font-size: 12px;">${escapeHtml(displayTime)}</div>
        </div>
      `)
      .addTo(map);
    // Popup removes itself on closeOnMove, but `activeClickPopup` would
    // still point at the dead instance; the next click would then call
    // `.remove()` on a detached popup. Subscribing to the popup's close
    // event keeps the ref in sync so the "first clear stale state" block
    // at the top of showHighlightedSegments doesn't no-op against a ghost.
    activeClickPopup.on('close', () => {
      if (activeClickPopup) activeClickPopup = null;
    });

    const features: GeoJSON.Feature<GeoJSON.LineString>[] = [];

    // Add line from previous point to current (incoming)
    if (data.prevCoord) {
      features.push({
        type: 'Feature',
        properties: { direction: 'incoming' },
        geometry: {
          type: 'LineString',
          coordinates: [data.prevCoord, data.coord],
        },
      });
    }

    // Add line from current to next point (outgoing)
    if (data.nextCoord) {
      features.push({
        type: 'Feature',
        properties: { direction: 'outgoing' },
        geometry: {
          type: 'LineString',
          coordinates: [data.coord, data.nextCoord],
        },
      });
    }

    if (features.length === 0) {
      return;
    }

    map.addSource(HIGHLIGHT_SOURCE_ID, {
      type: 'geojson',
      data: {
        type: 'FeatureCollection',
        features,
      },
    });

    // Outer glow effect (static, not pulsing)
    map.addLayer({
      id: HIGHLIGHT_LAYER_ID,
      type: 'line',
      source: HIGHLIGHT_SOURCE_ID,
      layout: {
        'line-cap': 'round',
        'line-join': 'round',
      },
      paint: {
        'line-color': data.color,
        'line-width': 14,
        'line-opacity': 0.25,
      },
    });

    // Main highlighted line (slightly larger, solid color)
    map.addLayer({
      id: HIGHLIGHT_LAYER_ID + '-main',
      type: 'line',
      source: HIGHLIGHT_SOURCE_ID,
      layout: {
        'line-cap': 'round',
        'line-join': 'round',
      },
      paint: {
        'line-color': data.color,
        'line-width': 7,
        'line-opacity': 1,
      },
    });

    // Create chevron icon if it doesn't exist
    const chevronIconId = 'chevron-icon';
    if (!map.hasImage(chevronIconId)) {
      // Create a simple chevron/arrow SVG as an image
      const size = 20;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 3;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(6, 4);
        ctx.lineTo(14, 10);
        ctx.lineTo(6, 16);
        ctx.stroke();
        map.addImage(chevronIconId, { width: size, height: size, data: ctx.getImageData(0, 0, size, size).data });
      }
    }

    // Chevron layout is done in pixel space (not degrees) so spacing stays visually
    // constant across zoom levels. A fixed degree step would project to fewer and
    // fewer pixels on zoom-out, collapsing the chevrons into a solid white line.
    // Because getChevronPoints runs on every animation tick, zoom changes are
    // picked up on the next frame, and no explicit zoom listener is needed.
    const CHEVRON_SPACING_PX = 60;
    const MARKER_BUFFER_PX = 20;
    const getChevronPoints = (offsetPx: number): GeoJSON.Feature<GeoJSON.Point>[] => {
      const points: GeoJSON.Feature<GeoJSON.Point>[] = [];
      // Local alias so TypeScript's narrowing survives the nested closure.
      const m = map;
      if (!m) return points;

      features.forEach(feature => {
        const coords = feature.geometry.coordinates;
        if (coords.length < 2) return;

        const [startLng, startLat] = coords[0];
        const [endLng, endLat] = coords[1];

        // Rotation is computed in geographic space because the chevron layer uses
        // icon-rotation-alignment='map': the rendered rotation is interpreted
        // against the map's projected frame regardless of screen orientation.
        const mathAngle = Math.atan2(endLat - startLat, endLng - startLng) * (180 / Math.PI);
        const angle = -mathAngle;

        // Project endpoints to screen pixels for spacing math.
        const startPx = m.project(coords[0] as [number, number]);
        const endPx = m.project(coords[1] as [number, number]);
        const pxDx = endPx.x - startPx.x;
        const pxDy = endPx.y - startPx.y;
        const pxLength = Math.hypot(pxDx, pxDy);

        // When the segment is too short on screen to hold even one chevron with
        // its two marker buffers, skip it: chevrons that close together smear
        // into a line.
        const endLimitPx = pxLength - MARKER_BUFFER_PX;
        if (endLimitPx <= MARKER_BUFFER_PX) return;

        let tPx = MARKER_BUFFER_PX + (offsetPx % CHEVRON_SPACING_PX);
        while (tPx < endLimitPx) {
          const ratio = tPx / pxLength;
          const pt = m.unproject([startPx.x + pxDx * ratio, startPx.y + pxDy * ratio]);
          points.push({
            type: 'Feature',
            properties: { rotation: angle },
            geometry: { type: 'Point', coordinates: [pt.lng, pt.lat] }
          });
          tPx += CHEVRON_SPACING_PX;
        }
      });

      return points;
    };

    // Add chevron points source
    const chevronSourceId = 'chevron-points';
    map.addSource(chevronSourceId, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: getChevronPoints(0) }
    });

    // Chevron icons layer
    map.addLayer({
      id: ARROW_LAYER_ID,
      type: 'symbol',
      source: chevronSourceId,
      layout: {
        'icon-image': chevronIconId,
        'icon-size': 1,
        'icon-rotate': ['get', 'rotation'],
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
      paint: {
        'icon-opacity': 0.85,
      },
    });

    // Animate chevrons moving along the line. Offset is in pixels so motion speed
    // stays visually consistent at any zoom level (matching the spacing math above).
    let offsetPx = 0;
    const SPEED_PX_PER_FRAME = 2; // ~60px/s at 30fps
    const animateChevrons = () => {
      if (!map || !map.getSource(chevronSourceId)) return;
      offsetPx += SPEED_PX_PER_FRAME;
      const source = map.getSource(chevronSourceId) as maplibregl.GeoJSONSource;
      source.setData({ type: 'FeatureCollection', features: getChevronPoints(offsetPx) });
    };

    // Smooth animation at ~30fps
    const intervalId = setInterval(animateChevrons, 33);
    highlightAnimationFrame = intervalId as unknown as number;

  };

  const hideHighlightedSegments = () => {
    // Cancel animation interval
    if (highlightAnimationFrame) {
      clearInterval(highlightAnimationFrame);
      highlightAnimationFrame = null;
    }
    // Remove persistent popup
    if (activeClickPopup) {
      activeClickPopup.remove();
      activeClickPopup = null;
    }
    if (!map) return;
    // Remove selected dot
    if (map.getLayer(SELECTED_DOT_LAYER_ID)) {
      map.removeLayer(SELECTED_DOT_LAYER_ID);
    }
    if (map.getSource(SELECTED_DOT_SOURCE_ID)) {
      map.removeSource(SELECTED_DOT_SOURCE_ID);
    }
    if (map.getLayer(ARROW_LAYER_ID)) {
      map.removeLayer(ARROW_LAYER_ID);
    }
    // Remove chevron points source
    if (map.getSource('chevron-points')) {
      map.removeSource('chevron-points');
    }
    if (map.getLayer(HIGHLIGHT_LAYER_ID + '-main')) {
      map.removeLayer(HIGHLIGHT_LAYER_ID + '-main');
    }
    if (map.getLayer(HIGHLIGHT_LAYER_ID)) {
      map.removeLayer(HIGHLIGHT_LAYER_ID);
    }
    if (map.getSource(HIGHLIGHT_SOURCE_ID)) {
      map.removeSource(HIGHLIGHT_SOURCE_ID);
    }
  };

  // Filter location points based on time range. Reads from the standalone
  // circleMemberHistory signal first (a fetchMembers refresh doesn't clear
  // it) and falls back to member.locationHistory for anywhere that still sets
  // it.
  const getFilteredLocations = (member: MemberWithHistory): LocationPoint[] => {
    const history = circleMemberHistory().get(member.id) ?? member.locationHistory ?? [];
    if (history.length === 0) return [];

    const start = timeRange.startTime();
    const end = timeRange.endTime();
    const now = new Date();

    return history.filter(point => {
      const pointTime = point.timestamp.getTime();
      const startCheck = start ? pointTime >= start.getTime() : true;
      const endCheck = end ? pointTime <= end.getTime() : pointTime <= now.getTime();
      return startCheck && endCheck;
    });
  };

  // Check if "now" is within the current time range
  const isShowingLive = () => {
    const end = timeRange.endTime();
    return end === null; // null end time means "now"
  };

  // Store dot data for click/hover on native layer
  interface DotFeatureProps {
    memberId: string;
    memberName: string;
    color: string;
    pointIndex: number;
    totalPoints: number;
    timestamp: string;
    prevLng?: number;
    prevLat?: number;
    nextLng?: number;
    nextLat?: number;
  }

  const addTrailLines = () => {
    if (!map) return;

    // Don't show trails in pure live mode
    if (timeRange.isLive()) {
      console.log('[MapView] addTrailLines: Skipping - in live mode');
      return;
    }

    const lineFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = [];
    const dotFeatures: GeoJSON.Feature<GeoJSON.Point>[] = [];
    const showingLive = isShowingLive();

    // When the sidebar "view history" button was clicked for a specific
    // member, hide every other member's trails so the user isn't visually
    // competing with them. Also implicitly hides personal history unless
    // the filter is the current user.
    const filterMemberId = historyFilterMemberId();
    const viewerId = getCurrentUserId();

    // Your own trail must not be drawn twice.
    //
    // members() includes you, so without this your circle-key copy would be
    // drawn as a member trail (purple) at the same time as your self-key copy
    // is drawn as the personal trail (green). The circle copy carries fewer
    // points, so its line cuts straight across the gaps between them, and on
    // screen that reads as somebody else travelling through places they never
    // went.
    //
    // The personal trail wins because it is the denser record of the same
    // fixes. If it is not going to render (suppressed by a filter on somebody
    // else, or absent), the member copy is still your only trail and must
    // stay.
    const personalHistoryCount = personalLocationHistory().length;

    const visibleMembers = (filterMemberId
      ? members().filter(m => m.id === filterMemberId)
      : members()
    ).filter(m => !memberTrailIsRedundant({
      memberId: m.id,
      viewerId,
      filterMemberId,
      personalHistoryCount,
    }));

    console.log(`[MapView] addTrailLines: Processing ${visibleMembers.length} members (filter=${filterMemberId ?? 'none'}), showingLive=${showingLive}`);

    visibleMembers.forEach(member => {
      const points = getFilteredLocations(member);
      const color = isRecentlySeen(member.locationTimestamp) ? '#6d4aff' : '#6e6e6e';

      // Build coordinate list from history points
      const coords: [number, number][] = points.map(p => [p.lng, p.lat]);

      // Join the live position onto the trail only when that fix belongs in the
      // window being shown. Appended always, it would draw a segment from the
      // last history point to wherever the member was last seen, however stale,
      // and put no dot at the far end, because dots come from `points` and this
      // coordinate is not one of them. A member whose circle copy went quiet
      // days ago would get a line to a place they never went.
      if (livePositionJoinsTrail({
        showingLive,
        hasCoordinates: member.lat !== undefined && member.lng !== undefined,
        liveTimestamp: member.locationTimestamp,
        rangeStart: timeRange.startTime(),
      })) {
        coords.push([member.lng!, member.lat!]);
      }

      // Add dot features for history points
      points.forEach((point, index) => {
        const prevCoord = index > 0 ? coords[index - 1] : undefined;
        const nextCoord = index < coords.length - 1 ? coords[index + 1] : undefined;

        dotFeatures.push({
          type: 'Feature',
          properties: {
            memberId: member.id,
            memberName: member.name,
            color: color,
            pointIndex: index,
            totalPoints: coords.length,
            timestamp: point.timestamp.toISOString(),
            prevLng: prevCoord?.[0],
            prevLat: prevCoord?.[1],
            nextLng: nextCoord?.[0],
            nextLat: nextCoord?.[1],
          } as DotFeatureProps,
          geometry: {
            type: 'Point',
            coordinates: [point.lng, point.lat],
          },
        });
      });

      // Create individual straight line segments between consecutive points
      for (let i = 0; i < coords.length - 1; i++) {
        lineFeatures.push({
          type: 'Feature',
          properties: {
            memberId: member.id,
            color: color,
          },
          geometry: {
            type: 'LineString',
            coordinates: [coords[i], coords[i + 1]], // Just two points = straight line
          },
        });
      }
    });

    // Add personal location history trails (when no circle is selected)
    // Personal (self-tracking) trails are hidden when the single-member
    // history filter points at somebody other than the viewer; otherwise
    // the "view {friend}'s history" flow would still draw your own path
    // across the top.
    const personalHistory = personalLocationHistory();
    const personal = personalLocation();
    const currentUserId = viewerId;
    const suppressPersonal = filterMemberId != null && filterMemberId !== currentUserId;
    if (!suppressPersonal && (personalHistory.length > 0 || (personal && !timeRange.isLive()))) {
      const personalColor = '#4CAF50'; // Green for personal location

      // Filter personal history by time range
      const start = timeRange.startTime();
      const end = timeRange.endTime();
      const now = new Date();

      const filteredPersonalHistory = personalHistory.filter(point => {
        const pointTime = point.timestamp.getTime();
        const startCheck = start ? pointTime >= start.getTime() : true;
        const endCheck = end ? pointTime <= end.getTime() : pointTime <= now.getTime();
        return startCheck && endCheck;
      });

      console.log(`[MapView] addTrailLines: Personal history has ${filteredPersonalHistory.length} filtered points`);

      // Build coordinate list
      const personalCoords: [number, number][] = filteredPersonalHistory.map(p => [p.lng, p.lat]);

      // Add current position if showing live
      if (showingLive && personal) {
        personalCoords.push([personal.lng, personal.lat]);
      }

      // Add dot features for personal history
      filteredPersonalHistory.forEach((point, index) => {
        const prevCoord = index > 0 ? personalCoords[index - 1] : undefined;
        const nextCoord = index < personalCoords.length - 1 ? personalCoords[index + 1] : undefined;

        dotFeatures.push({
          type: 'Feature',
          properties: {
            memberId: 'personal',
            memberName: t('circles.you'),
            color: personalColor,
            pointIndex: index,
            totalPoints: personalCoords.length,
            timestamp: point.timestamp.toISOString(),
            prevLng: prevCoord?.[0],
            prevLat: prevCoord?.[1],
            nextLng: nextCoord?.[0],
            nextLat: nextCoord?.[1],
          } as DotFeatureProps,
          geometry: {
            type: 'Point',
            coordinates: [point.lng, point.lat],
          },
        });
      });

      // Create line segments for personal history
      for (let i = 0; i < personalCoords.length - 1; i++) {
        lineFeatures.push({
          type: 'Feature',
          properties: {
            memberId: 'personal',
            color: personalColor,
          },
          geometry: {
            type: 'LineString',
            coordinates: [personalCoords[i], personalCoords[i + 1]],
          },
        });
      }
    }

    // Add trail lines
    console.log(`[MapView] addTrailLines: Adding ${lineFeatures.length} line segments, ${dotFeatures.length} dots`);

    const trailData: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: lineFeatures };
    const dotsData: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: dotFeatures };

    // Update existing sources if they exist, otherwise create new ones
    const existingTrailSource = map.getSource(TRAIL_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    const existingDotsSource = map.getSource(DOTS_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;

    if (existingTrailSource) {
      existingTrailSource.setData(trailData);
    } else if (lineFeatures.length > 0) {
      map.addSource(TRAIL_SOURCE_ID, { type: 'geojson', data: trailData });
      map.addLayer({
        id: TRAIL_LAYER_ID,
        type: 'line',
        source: TRAIL_SOURCE_ID,
        layout: { 'line-cap': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 4,
          'line-opacity': 0.7,
        },
      });
    }

    if (existingDotsSource) {
      existingDotsSource.setData(dotsData);
    } else if (dotFeatures.length > 0) {
      map.addSource(DOTS_SOURCE_ID, { type: 'geojson', data: dotsData });
      map.addLayer({
        id: DOTS_LAYER_ID,
        type: 'circle',
        source: DOTS_SOURCE_ID,
        paint: {
          'circle-radius': 8,
          'circle-color': ['get', 'color'],
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      });
    }
  };

  // Setup dot interactions: called once when map loads
  const setupDotInteractions = () => {
    if (!map) return;

    // Hover shows cursor and popup
    map.on('mouseenter', DOTS_LAYER_ID, (e) => {
      if (!map) return;
      map.getCanvas().style.cursor = 'pointer';

      if (e.features && e.features[0]) {
        const rawProps = e.features[0].properties;
        const coords = (e.features[0].geometry as GeoJSON.Point).coordinates as [number, number];

        const memberName = String(rawProps?.memberName || t('history.unknownMember'));
        const timestamp = new Date(String(rawProps?.timestamp || ''));
        const timeStr = formatTime(timestamp);
        const dateStr = formatDate(timestamp);

        // Check if the timestamp is from a different day than today
        const today = new Date();
        const isToday = timestamp.toDateString() === today.toDateString();

        // Show hover popup with name and date/time (different class so we can distinguish)
        // Remove previous hover popup to prevent accumulation
        if (dotHoverPopup) dotHoverPopup.remove();
        dotHoverPopup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 15, className: 'marker-popup-hover' })
          .setLngLat(coords)
          .setHTML(`
            <div style="padding: 8px 12px; background: #222; color: white; border-radius: 6px; font-size: 13px;">
              <div style="font-weight: 600; margin-bottom: 2px;">${escapeHtml(memberName)}</div>
              <div style="color: #aaa; font-size: 12px;">${isToday ? escapeHtml(timeStr) : `${escapeHtml(dateStr)} ${escapeHtml(timeStr)}`}</div>
            </div>
          `)
          .addTo(map);
      }
    });

    map.on('mouseleave', DOTS_LAYER_ID, () => {
      if (!map) return;
      map.getCanvas().style.cursor = '';
      // Remove tracked hover popup via MapLibre API (proper cleanup)
      if (dotHoverPopup) {
        dotHoverPopup.remove();
        dotHoverPopup = null;
      }
    });

    // Click shows segment highlights and address
    map.on('click', DOTS_LAYER_ID, async (e) => {
      if (!map || pickingPlaceSpot()) return;

      if (e.features && e.features[0]) {
        // Drop any ad-hoc pin the user dropped earlier.
        //
        // Clicking blank map calls mapSearch.createSearchMarker() and puts a pin
        // there; clicking a history dot then replaces the panel's contents via
        // setSelectedLocation() below. The pin has to go with it, or the map
        // shows a pin at one place while the panel describes another, with
        // nothing to say which is selected.
        //
        // The same pairing as the member-marker handler (clearSearchMarker +
        // setSelectedLocation).
        //
        // Cleared here, before the await below, rather than next to either
        // setSelectedLocation call: the reverse geocode is a network round trip
        // that can be slow or throw, and the stale pin must not outlive the
        // click that replaced it in either case.
        mapSearch.clearSearchMarker();

        const rawProps = e.features[0].properties;
        const coords = (e.features[0].geometry as GeoJSON.Point).coordinates as [number, number];
        const color = String(rawProps?.color || '#6d4aff');

        // Parse prev/next coordinates: check for valid numbers (not NaN, not string "undefined")
        const parseProp = (val: unknown): number | undefined => {
          if (val === undefined || val === null || val === 'undefined' || val === '') return undefined;
          const num = Number(val);
          return isNaN(num) ? undefined : num;
        };

        const prevLng = parseProp(rawProps?.prevLng);
        const prevLat = parseProp(rawProps?.prevLat);
        const nextLng = parseProp(rawProps?.nextLng);
        const nextLat = parseProp(rawProps?.nextLat);

        // Show highlighted segments with arrows
        const data: PointData = {
          memberId: String(rawProps?.memberId || ''),
          memberName: String(rawProps?.memberName || t('history.unknownMember')),
          color: color,
          pointIndex: Number(rawProps?.pointIndex || 0),
          totalPoints: Number(rawProps?.totalPoints || 0),
          timestamp: new Date(String(rawProps?.timestamp || '')),
          coord: coords,
          prevCoord: prevLng !== undefined && prevLat !== undefined ? [prevLng, prevLat] : undefined,
          nextCoord: nextLng !== undefined && nextLat !== undefined ? [nextLng, nextLat] : undefined,
        };
        showHighlightedSegments(data);

        // Do reverse geocoding to show address in sidebar
        const [lng, lat] = coords;
        try {
          const result = await geocodingStore.reverseGeocode(lat, lng);
          if (result) {
            mapSearch.setSelectedLocation({
              lat,
              lng,
              // Street + "City, State" off the structured fields: `text` alone
              // may lack the locality. withPoiName is omitted: `name` below
              // gets its own row here.
              address: placardAddress(result),
              featureType: result.resultType === 'poi' ? 'place' : 'address',
              isLoading: false,
              city: result.city,
              state: result.state,
              postcode: result.postcode,
              name: result.name,
            });
          }
        } catch {
          // Geocoding failed, just show coordinates
          mapSearch.setSelectedLocation({
            lat,
            lng,
            address: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
            isLoading: false,
          });
        }

        // Stop propagation so the general click handler doesn't hide immediately
        e.originalEvent.stopPropagation();
      }
    });

    // Click elsewhere to hide highlights and show location popup
    map.on('click', (e) => {
      if (!map) return;

      // Close context menu on any click
      closeContextMenu();

      // Skip if a marker was just clicked (within 100ms: DOM events don't stop MapLibre events)
      if (Date.now() - lastMarkerClickTime < 100) {
        return;
      }

      // Check if click was on a dot: if so, don't hide (let the dot handler handle it)
      // Only check if the layer exists
      if (map.getLayer(DOTS_LAYER_ID)) {
        const features = map.queryRenderedFeatures(e.point, { layers: [DOTS_LAYER_ID] });
        if (features.length === 0) {
          hideHighlightedSegments();
        }
      } else {
        // No dots layer, just hide any highlights
        hideHighlightedSegments();
      }
    });

    // Right-click context menu on map
    map.on('contextmenu', (e) => {
      e.preventDefault();
      setContextMenuPosition({ x: e.originalEvent.clientX, y: e.originalEvent.clientY });
      setContextMenuTarget({ id: '', lat: e.lngLat.lat, lng: e.lngLat.lng });
      setContextMenuType('map');
    });
  };

  const addMemberMarkers = () => {
    if (!map) return;

    const showingLive = isShowingLive();

    const currentUserId = authStore.user()?.id;

    // Only show circle member markers when the members feature is visible; when
    // hidden the desired set stays empty and any existing markers are removed
    // in the reconcile pass below.
    const membersVisible = mapLayers.isFeatureVisible('members');
    // Each member as drawn: a frozen copy for one who turned real-time sharing
    // off here, so the fan-out below spreads it like any other.
    const drawnMembers = members().map(asDrawn);
    // --- Co-located fan-out ------------------------------------------------
    // HTML markers placed at the same coordinates stack exactly on top of one
    // another, leaving only the topmost one clickable. Spread members that
    // share a location into a small fixed-pixel ring around the shared point so
    // each stays individually tappable. Pixel offsets (not geographic) keep the
    // ring tight and stable across zoom; once members are far enough apart to
    // no longer overlap, the few-pixel offset is visually negligible. Mirrors
    // the intent of track-android's cluster fan-out, without a clustering
    // layer. The current user's own marker is drawn separately
    // (personalLocation), so it isn't part of this grouping.
    const metersBetween = (aLat: number, aLng: number, bLat: number, bLng: number): number => {
      const R = 6371000;
      const dLat = ((bLat - aLat) * Math.PI) / 180;
      const dLng = ((bLng - aLng) * Math.PI) / 180;
      const meanLat = (((aLat + bLat) / 2) * Math.PI) / 180;
      return R * Math.hypot(dLat, dLng * Math.cos(meanLat));
    };
    const COLOCATE_METERS = 25;
    const MARKER_PX = 52;
    const renderableForFan = membersVisible
      ? drawnMembers.filter(
          (m) =>
            !(m.id === currentUserId && personalLocation()) &&
            m.lat !== undefined &&
            m.lng !== undefined &&
            isFinite(m.lat) &&
            isFinite(m.lng)
        )
      : [];
    // Greedy single-link grouping, trivial for circle sizes (<= 50 members).
    const coLocGroups: { lat: number; lng: number; ids: string[] }[] = [];
    for (const m of renderableForFan) {
      const g = coLocGroups.find(
        (grp) => metersBetween(grp.lat, grp.lng, m.lat!, m.lng!) <= COLOCATE_METERS
      );
      if (g) g.ids.push(m.id);
      else coLocGroups.push({ lat: m.lat!, lng: m.lng!, ids: [m.id] });
    }
    // memberId -> [dx, dy] pixel offset; only co-located members get one.
    const markerOffsets = new Map<string, [number, number]>();
    for (const g of coLocGroups) {
      if (g.ids.length < 2) continue;
      const n = g.ids.length;
      // Ring radius so adjacent 52px avatars stay distinct: chord = 2R*sin(pi/n).
      const radius = Math.max(MARKER_PX * 0.7, (MARKER_PX * 0.9) / (2 * Math.sin(Math.PI / n)));
      g.ids.forEach((id, i) => {
        const angle = (2 * Math.PI * i) / n - Math.PI / 2; // first marker at top
        markerOffsets.set(id, [radius * Math.cos(angle), radius * Math.sin(angle)]);
      });
    }

    // Desired member-marker set (id -> render spec). Members skipped here (self
    // when personalLocation is set, invalid coords) never enter it, so their
    // markers, if any exist, are removed in the reconcile pass below.
    const desiredMembers = new Map<string, {
      member: MemberWithHistory;
      color: string;
      content: string;
      picture: string | null;
      gray: boolean;
      fontSize: string;
      ping: boolean;
      offset: [number, number] | null;
      /** Approximate sharing: the radius of the area drawn around the avatar, else null (a pin). */
      area: number | null;
      label: string | null;
    }>();
    if (membersVisible) {
      drawnMembers.forEach(member => {
        // Location is "live" if updated within the live window; a frozen
        // one never is, however recent.
        const locationIsLive = !member.frozen && isLocationLive(member.locationTimestamp);
        const isCurrentUser = member.id === currentUserId;

        // Skip rendering current user in circle members list: the personal marker handles
        // it
        if (isCurrentUser && personalLocation()) return;

        // Skip members with invalid coordinates
        if (!(member.lat !== undefined && member.lng !== undefined && isFinite(member.lat) && isFinite(member.lng))) return;

        // Their picture, over their letters and over the colour and icon chosen
        // for your own: its ring is the live colour or the gray.
        const picture = avatarsStore.pictureUrlOf(member.id);

        // Use custom marker color for current user if set
        const defaultColor = locationIsLive ? '#6d4aff' : '#6e6e6e';
        const color = isCurrentUser && markerColor() && locationIsLive && !picture
          ? markerColor()!
          : defaultColor;

        // Use custom marker icon for current user if set
        const customIcon = isCurrentUser ? markerIcon() : null;
        const content = customIcon && customIcon !== 'initials'
          ? customIcon
          : memberInitials().get(member.id) ?? getInitials(member.name);
        const fontSize = customIcon && customIcon !== 'initials' ? '22px' : '17px';

        // Sharing an approximate location: their avatar stays at the centre of
        // the area drawn below, and says so to assistive technology.
        const area = memberArea(member);

        desiredMembers.set(member.id, {
          member,
          color,
          content,
          picture,
          gray: !locationIsLive,
          fontSize,
          // Ping effect only for live locations (updated within the live window)
          ping: showingLive && locationIsLive,
          offset: markerOffsets.get(member.id) ?? null,
          area,
          label: member.frozen
            ? member.nameKnown
              ? t('sharingStatus.detailOff', { name: member.name })
              : t('sharingStatus.detailOffUnnamed')
            : area !== null ? t('circles.approximateMarkerLabel', { name: member.name }) : member.name,
        });
      });
    }

    // The areas of members sharing an approximate location, under their
    // avatars (the avatars are DOM markers, above every map layer).
    drawApproximateAreas([...desiredMembers.values()].flatMap((spec) =>
      spec.area === null
        ? []
        : [{ lng: spec.member.lng!, lat: spec.member.lat!, radiusMeters: spec.area, color: spec.color }]
    ));

    // Reconcile: remove markers whose member is no longer in the desired set.
    memberMarkers.forEach((entry, id) => {
      if (!desiredMembers.has(id)) {
        entry.marker.remove();
        memberMarkers.delete(id);
      }
    });

    // Reconcile: update existing markers in place; create markers for new members.
    desiredMembers.forEach((spec, id) => {
      const existing = memberMarkers.get(id);
      if (existing) {
        // Refresh the mutable holder the handlers read, then nudge only what
        // changed (position, fan-out offset, diffed avatar visuals). No DOM
        // teardown, no listener churn.
        existing.data.member = spec.member;
        existing.data.color = spec.color;
        existing.marker.setLngLat([spec.member.lng!, spec.member.lat!]);
        // Reapply the fan-out offset (members may have converged/separated);
        // [0,0] restores the anchor when no longer co-located.
        existing.marker.setOffset(spec.offset ?? [0, 0]);
        applyMarkerVisuals(existing.el, existing.applied, spec);
        return;
      }

      const size = 52;

      // Simple single element, no wrapper
      const el = document.createElement('div');
      el.className = 'map-marker';
      el.style.cssText = `
        width: ${size}px;
        height: ${size}px;
        border-radius: 50%;
        background: ${spec.color};
        border: 3px solid white;
        box-shadow: 0 2px 8px rgba(0,0,0,0.3);
        display: flex;
        align-items: center;
        justify-content: center;
        color: white;
        font-weight: 600;
        font-size: ${spec.fontSize};
        cursor: pointer;
      `;
      drawMarkerFace(el, spec);
      makeMarkerKeyboardReachable(el);
      if (spec.label) applyMarkerLabel(el, spec.label);

      // Add ping effect only for live locations (updated within the live window)
      if (spec.ping) {
        el.style.animation = 'marker-ping 2s ease-out infinite';
      }

      // Handlers read the mutable `data` holder (refreshed in place on later
      // ticks) so a reused marker always sees the member's current
      // location/name/color rather than a stale marker-creation closure.
      const data = { member: spec.member, color: spec.color };

      // Create popup variable for hover management
      let hoverPopup: maplibregl.Popup | null = null;

      // Show popup on hover (allow even when other markers have click popups),
      // and on keyboard focus: the marker is reachable by Tab, and the popup is
      // where a sighted keyboard user reads whose it is.
      const showHover = () => {
        if (hoverPopup) return;
        const member = data.member;
        // No address on hover. Resolving one here would fire a geocode for every
        // marker the pointer crosses; the address belongs to the click, which is
        // the deliberate "where is this person" the other platforms answer on tap.
        // Use location timestamp if available, otherwise fall back to lastSeen
        const timeDisplay = member.locationTimestamp ? formatRelativeTime(member.locationTimestamp) : member.lastSeen || t('circles.statusNoRecentLocation');
        const lastPingLabel = t('time.lastPing');
        const approximate = memberArea(member) !== null;
        hoverPopup = new maplibregl.Popup({
          closeButton: false,
          closeOnClick: false,
          offset: 25,
          className: 'marker-popup-hover'
        })
          .setLngLat([member.lng!, member.lat!])
          .setHTML(`
              <div style="padding: 8px 12px; background: #222; color: white; border-radius: 6px; font-size: 13px;">
                <div style="font-weight: 600; margin-bottom: 2px;">${escapeHtml(member.name)}</div>
                ${member.frozen ? `<div style="color: #ddd; font-size: 12px;">${escapeHtml(t('sharingStatus.off'))}</div>` : ''}
                ${approximate ? `<div style="color: #ddd; font-size: 12px;">${escapeHtml(t('circles.approximateLocation'))}</div>` : ''}
                <div style="color: #aaa; font-size: 12px;">${escapeHtml(lastPingLabel)} ${escapeHtml(timeDisplay || '')}</div>
              </div>
            `)
          .addTo(map!);
      };
      const hideHover = () => {
        if (hoverPopup) {
          hoverPopup.remove();
          hoverPopup = null;
        }
      };
      el.addEventListener('mouseenter', showHover);
      el.addEventListener('mouseleave', hideHover);
      el.addEventListener('focus', showHover);
      el.addEventListener('blur', hideHover);

      // Click to show trail highlight with persistent popup
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const member = data.member;
        const color = data.color;

        // Record click time to skip the concurrent map click event
        lastMarkerClickTime = Date.now();

        // Clear any ad-hoc search marker and selected location
        mapSearch.clearSearchMarker();
        mapSearch.setSelectedLocation(null);

        // Remove hover popup
        if (hoverPopup) {
          hoverPopup.remove();
          hoverPopup = null;
        }

        // Only show trail segment if not in pure live mode (history is visible)
        let prevCoord: [number, number] | undefined = undefined;
        if (!timeRange.isLive()) {
          const points = getFilteredLocations(member);
          const lastHistoryPoint = points.length > 0 ? points[points.length - 1] : null;
          prevCoord = lastHistoryPoint
            ? [lastHistoryPoint.lng, lastHistoryPoint.lat]
            : undefined;
        }

        const approximate = memberArea(member) !== null;
        // A frozen marker is not a live one; the panel says why it stands
        // still, and when they shared it.
        const sharingOff = member.frozen;
        if (!sharingOff) showHighlightedSegments({
          memberId: member.id,
          memberName: member.name,
          color: color,
          pointIndex: 0,
          totalPoints: 1,
          timestamp: member.locationTimestamp || new Date(),
          coord: [member.lng!, member.lat!],
          prevCoord: prevCoord,
          nextCoord: undefined,
          isLiveMarker: true,
          approximate,
        });

        // Sharing an approximate location: the panel says so and shows nothing
        // finer than the area. No address lookup, which would work out from
        // their point what they chose not to share.
        if (approximate) {
          mapSearch.setSelectedLocation({
            lat: member.lat!,
            lng: member.lng!,
            address: null,
            featureType: null,
            isLoading: false,
            memberId: member.id,
            memberName: member.name,
            sharingOff,
          });
          return;
        }

        // Show address in bottom panel with full details. `memberId`
        // is carried through so the action panel's "View history"
        // button (next to Add to Places / Share destination / Copy
        // coordinates) knows which member to filter the trail to.
        // `memberName` drives the "X's location" header so users can
        // distinguish a tapped member from a tapped address.
        mapSearch.setSelectedLocation({
          lat: member.lat!,
          lng: member.lng!,
          address: null,
          featureType: null,
          isLoading: true,
          memberId: member.id,
          memberName: member.name,
          sharingOff,
        });

        // Resolve the address for the member the user just clicked. This is the
        // only thing that geocodes a member's position (nothing runs in the
        // background), so the panel always opens in its loading state and fills
        // in when the lookup lands.
        geocodingStore.reverseGeocode(member.lat!, member.lng!).then((result) => {
          if (result) {
            mapSearch.setSelectedLocation({
              lat: member.lat!,
              lng: member.lng!,
              // withPoiName: once memberName is set the panel suppresses its POI
              // name row, so a member standing on one would otherwise lose it.
              address: placardAddress(result, { withPoiName: true }),
              featureType: result.resultType === 'poi' ? 'place' : 'address',
              isLoading: false,
              city: result.city,
              state: result.state,
              postcode: result.postcode,
              country: result.country,
              memberId: member.id,
              memberName: member.name,
              sharingOff,
            });
            mapSearch.setLocationDetailsExpanded(false);
          } else {
            // Lookup found nothing: clear the spinner rather than leaving the
            // panel loading forever.
            mapSearch.setSelectedLocation({
              lat: member.lat!,
              lng: member.lng!,
              address: null,
              featureType: null,
              isLoading: false,
              memberId: member.id,
              memberName: member.name,
              sharingOff,
            });
          }
        });
      });

      // Right-click context menu on member
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const member = data.member;
        setContextMenuPosition({ x: e.clientX, y: e.clientY });
        setContextMenuTarget({ id: member.id, lat: member.lat!, lng: member.lng!, name: member.name });
        setContextMenuType('member');
      });

      // Anchor at the member's true coords; apply the co-located fan-out offset.
      const marker = new maplibregl.Marker(
        spec.offset ? { element: el, offset: spec.offset } : { element: el }
      )
        .setLngLat([spec.member.lng!, spec.member.lat!])
        .addTo(map!);

      memberMarkers.set(id, {
        marker,
        el,
        data,
        applied: { color: spec.color, content: spec.content, picture: spec.picture, gray: spec.gray, fontSize: spec.fontSize, ping: spec.ping, label: spec.label },
      });
    });

    // Add personal location marker (always shown). Persistent like the member
    // markers: updated in place while present, removed when personalLocation
    // clears.
    const personal = personalLocation();
    // Validate coordinates before creating marker
    if (personal && isFinite(personal.lat) && isFinite(personal.lng)) {
      // Personal marker is the single source of truth for "you". The member
      // loop above already skips the current user when personalLocation() is
      // set, so there's no duplicate to avoid. Do not add a `!userInMembers`
      // guard here: combined with that skip it suppresses both markers whenever
      // the /latest endpoint returns the user's own location as a circle
      // member, which is common, since the Android client always sends
      // self-tracking alongside circle sharing.
      const isLive = isLocationLive(personal.timestamp);
      // Your picture, over the colour and the icon chosen for the marker: its
      // ring is everyone's live colour, or the gray.
      const ownPicture = avatarsStore.ownPictureUrl();
      const defaultPersonalColor = isLive ? (ownPicture ? '#6d4aff' : '#10b981') : '#6b7280';
      const personalColor = markerColor() && isLive && !ownPicture ? markerColor()! : defaultPersonalColor;
      const personalIcon = markerIcon() && markerIcon() !== 'initials' ? markerIcon()! : t('circles.you');
      const personalFontSize = markerIcon() && markerIcon() !== 'initials' ? '22px' : '13px';
      const personalVisuals: MarkerVisuals = {
        color: personalColor,
        content: personalIcon,
        picture: ownPicture,
        gray: !isLive,
        fontSize: personalFontSize,
        ping: showingLive && isLive,
        label: t('circles.yourLocationHeader'),
      };

      // Keep the mutable holder current for the click handler.
      personalMarkerData.personal = personal;
      personalMarkerData.color = personalColor;

      if (personalMarker && personalMarkerEl && personalMarkerApplied) {
        personalMarker.setLngLat([personal.lng, personal.lat]);
        applyMarkerVisuals(personalMarkerEl, personalMarkerApplied, personalVisuals);
      } else {
        const size = 52;

        const el = document.createElement('div');
        el.className = 'map-marker personal-marker';
        el.style.cssText = `
          width: ${size}px;
          height: ${size}px;
          border-radius: 50%;
          background: ${personalColor};
          border: 3px solid white;
          box-shadow: 0 2px 8px rgba(0,0,0,0.3);
          display: flex;
          align-items: center;
          justify-content: center;
          color: white;
          font-weight: 600;
          font-size: ${personalFontSize};
          cursor: pointer;
        `;
        drawMarkerFace(el, personalVisuals);
        makeMarkerKeyboardReachable(el);
        applyMarkerLabel(el, personalVisuals.label ?? null);

        if (personalVisuals.ping) {
          el.style.animation = 'marker-ping 2s ease-out infinite';
        }

        // Add click handler for personal marker. Reads the mutable holder so a
        // reused marker reflects the current personal location/color.
        el.addEventListener('click', async (e) => {
          e.stopPropagation();
          const p = personalMarkerData.personal;
          if (!p) return;
          lastMarkerClickTime = Date.now();

          // Tag the bottom panel as "yours" via memberId/memberName so
          // it gets the same "View history" action and the same
          // location header as clicking any other member's marker.
          // Without this, it is just an address panel with no person
          // context and no history shortcut.
          const selfId = getCurrentUserId() || 'self';
          const selfName = t('circles.you');

          // Show loading state in bottom panel while geocoding
          mapSearch.setSelectedLocation({
            lat: p.lat,
            lng: p.lng,
            address: null,
            featureType: null,
            isLoading: true,
            memberId: selfId,
            memberName: selfName,
          });

          // Get full address via reverse geocoding
          let address: string | undefined;
          try {
            const result = await geocodingStore.reverseGeocode(p.lat, p.lng);
            if (result) {
              // withPoiName: memberName is set below, which suppresses the
              // panel's own POI name row.
              address = placardAddress(result, { withPoiName: true }) ?? undefined;
              mapSearch.setSelectedLocation({
                lat: p.lat,
                lng: p.lng,
                address: address ?? null,
                featureType: result.resultType === 'poi' ? 'place' : 'address',
                isLoading: false,
                city: result.city,
                state: result.state,
                postcode: result.postcode,
                country: result.country,
                memberId: selfId,
                memberName: selfName,
              });
              mapSearch.setLocationDetailsExpanded(false);
            } else {
              mapSearch.setSelectedLocation({
                lat: p.lat,
                lng: p.lng,
                address: null,
                featureType: null,
                isLoading: false,
                memberId: selfId,
                memberName: selfName,
              });
            }
          } catch {
            mapSearch.setSelectedLocation({
              lat: p.lat,
              lng: p.lng,
              address: null,
              featureType: null,
              isLoading: false,
              memberId: selfId,
              memberName: selfName,
            });
          }

          showHighlightedSegments({
            memberId: 'self',
            memberName: t('circles.you'),
            color: personalMarkerData.color,
            pointIndex: 0,
            totalPoints: 1,
            timestamp: p.timestamp,
            coord: [p.lng, p.lat],
            prevCoord: undefined,
            nextCoord: undefined,
            isLiveMarker: true,
            address: address,
          });
        });

        personalMarker = new maplibregl.Marker({ element: el })
          .setLngLat([personal.lng, personal.lat])
          .addTo(map!);
        personalMarkerEl = el;
        personalMarkerApplied = personalVisuals;
      }
    } else if (personalMarker) {
      // Personal location cleared: remove the marker and reset its holders.
      personalMarker.remove();
      personalMarker = null;
      personalMarkerEl = null;
      personalMarkerData.personal = null;
      personalMarkerApplied = null;
    }

    // Add trail lines and history dots (using native MapLibre layers)
    addTrailLines();
  };

  // Track initial theme to avoid updating on first render
  let initialTheme: 'light' | 'dark' | null = themeStore.effectiveTheme();

  // Reactively update map style when theme changes (from account settings or system preference)
  createEffect(() => {
    const currentTheme = themeStore.effectiveTheme();
    // Skip the first run (initial render)
    if (initialTheme !== null && currentTheme === initialTheme) {
      initialTheme = null; // Clear after first check
      return;
    }
    initialTheme = null; // Ensure we don't skip future updates
    if (map) {
      const isDark = currentTheme === 'dark';
      getMapStyleAsync(isDark).then((style) => {
        map!.once('idle', () => {
          clearMarkers();
          clearTrails();
          addMemberMarkers();
        });
        map!.setStyle(style as maplibregl.StyleSpecification);
      }).catch((err) => {
        console.error('Failed to load map style:', errorLine(err));
        // No fallback: style loading failed, map may be unusable
      });
    }
  });

  const centerOnMembers = () => {
    if (!map) return;

    // Collect coordinates from circle members. Finite-checked, not truthy-checked:
    // `m.lat && m.lng` drops a member sitting on the equator or the prime meridian
    // (0 is falsy), who would be missing from the fit. A member sharing an
    // approximate location counts with the corners of their area, so the whole
    // area is in view (lib/approximateLocation).
    const coords = members()
      .filter(m => m.lat !== undefined && m.lng !== undefined && isFinite(m.lat) && isFinite(m.lng))
      .flatMap(m => fitPointsOf(m, sameId(m.id, getCurrentUserId())));

    // Also include personal location if available and valid
    const personal = personalLocation();
    if (personal && isFinite(personal.lat) && isFinite(personal.lng)) {
      coords.push([personal.lng, personal.lat]);
    }

    if (coords.length === 0) return;

    // Measure the floating sidebar's rendered footprint and pad the map
    // fit by that on the left (sidebar side) so members don't end up
    // hidden under it. A uniform 100px padding is not enough: it leaves
    // members on the leftmost edge of the bounds behind the 320px+16px
    // sidebar. Read from the DOM rather than hardcoding 336, so it
    // follows responsive layouts and width changes. Also guard against
    // the sidebar width exceeding the viewport on narrow devices.
    const baseSidePad = 100;
    const sidebarEl = document.querySelector('.floating-sidebar');
    let leftPad = baseSidePad;
    if (sidebarEl && !sidebarEl.classList.contains('collapsed')) {
      const rect = sidebarEl.getBoundingClientRect();
      const viewport = map.getContainer().getBoundingClientRect();
      // Outer edge of the sidebar relative to the map container + a small
      // breathing margin. Cap at half viewport width so on a phone-sized
      // window the bounds still has room to render the other padding.
      const sidebarReach = Math.max(0, (rect.right - viewport.left) + 24);
      leftPad = Math.min(sidebarReach, Math.floor(viewport.width / 2));
    }

    if (coords.length === 1) {
      // Offset the single-point flyTo by the sidebar too, so clicking
      // a circle with a single member doesn't drop the avatar behind
      // the sidebar either.
      const padded = { top: baseSidePad, bottom: baseSidePad, left: leftPad, right: baseSidePad };
      const bounds = new maplibregl.LngLatBounds(coords[0], coords[0]);
      map.fitBounds(bounds, { padding: padded, maxZoom: 15, duration: 1000 });
    } else {
      const bounds = new maplibregl.LngLatBounds();
      coords.forEach(coord => bounds.extend(coord));
      map.fitBounds(bounds, {
        padding: { top: baseSidePad, bottom: baseSidePad, left: leftPad, right: baseSidePad },
      });
    }
  };

  // "Needs attention": where the person is, as their phone last sent it,
  // drawn when "View on map" is chosen (the banner, the bell, a notification
  // click, the `?sos=` link or the "Location updated" toast). Their phone may
  // send a newer position while the alert is open, so the pin follows the
  // store's alert by id, and its label says when the fix was taken and how
  // sure it is. A fix less sure than 100 m is an area of that radius with the
  // label in it, never a pin. It goes when the alert is over or another
  // circle is shown.
  let attentionMarker: maplibregl.Marker | null = null;
  const [attentionOnMap, setAttentionOnMap] = createSignal<string | null>(null);
  /** The alert on the map, as the store holds it now; null once it has left the list. */
  const attentionShown = createMemo(() => {
    const id = attentionOnMap();
    return id ? needsAttentionStore.alerts().find((a) => a.id === id) ?? null : null;
  });
  const ATTENTION_AREA_SOURCE_ID = 'attention-area';
  const ATTENTION_AREA_FILL_LAYER_ID = 'attention-area-fill';
  const ATTENTION_AREA_LINE_LAYER_ID = 'attention-area-line';
  const clearAttentionArea = () => {
    if (!map) return;
    try {
      if (map.getLayer(ATTENTION_AREA_LINE_LAYER_ID)) map.removeLayer(ATTENTION_AREA_LINE_LAYER_ID);
      if (map.getLayer(ATTENTION_AREA_FILL_LAYER_ID)) map.removeLayer(ATTENTION_AREA_FILL_LAYER_ID);
      if (map.getSource(ATTENTION_AREA_SOURCE_ID)) map.removeSource(ATTENTION_AREA_SOURCE_ID);
    } catch {
      // A style still loading holds none of them.
    }
  };
  // As the approximate members' areas are drawn, in the alert's colour (a
  // map layer takes a colour, not a CSS variable).
  const drawAttentionArea = (area: AttentionArea) => {
    if (!map) return;
    const data: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [generateCirclePolygon(area.lng, area.lat, area.radiusMeters)],
    };
    const source = map.getSource(ATTENTION_AREA_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(data);
      return;
    }
    const colour = getComputedStyle(document.documentElement).getPropertyValue('--error').trim() || '#dc2626';
    try {
      map.addSource(ATTENTION_AREA_SOURCE_ID, { type: 'geojson', data });
      map.addLayer({
        id: ATTENTION_AREA_FILL_LAYER_ID,
        type: 'fill',
        source: ATTENTION_AREA_SOURCE_ID,
        paint: { 'fill-color': colour, 'fill-opacity': 0.15 },
      });
      map.addLayer({
        id: ATTENTION_AREA_LINE_LAYER_ID,
        type: 'line',
        source: ATTENTION_AREA_SOURCE_ID,
        paint: { 'line-color': colour, 'line-width': 2, 'line-opacity': 0.8, 'line-dasharray': [2, 2] },
      });
    } catch (err) {
      // A style still loading takes no layers; its `style.load` draws them.
      console.warn('[MapView] needs-attention area not drawn yet:', errorLine(err));
      clearAttentionArea();
    }
  };
  const viewAttentionOnMap = (alert: AttentionAlert) => {
    const now = needsAttentionStore.alerts().find((a) => a.id === alert.id) ?? alert;
    if (!now.point) return;
    // Not the first-load centring on our own position afterwards.
    setHasAutoCentered(true);
    const circle = circles().find((c) => sameId(c.id, now.circleId));
    if (circle && !sameId(selectedCircle(), circle.id)) setSelectedCircle(circle.id);
    setAttentionOnMap(now.id);
    const area = attentionArea(now);
    if (area) {
      // The whole area in view.
      const ring = generateCirclePolygon(area.lng, area.lat, area.radiusMeters).geometry.coordinates[0] as [number, number][];
      const bounds = ring.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(ring[0], ring[0]));
      map?.fitBounds(bounds, { padding: 80, maxZoom: 15 });
    } else {
      map?.flyTo({ center: [now.point.lng, now.point.lat], zoom: 15 });
    }
  };
  createEffect(() => {
    const id = attentionOnMap();
    const alert = attentionShown();
    const ready = mapStyleLoaded();
    const _styleLoads = styleLoads(); // A new style holds no area: draw it again
    attentionMarker?.remove();
    attentionMarker = null;
    if (!id || !ready || !map) {
      clearAttentionArea();
      return;
    }
    if (!alert || !sameId(selectedCircle(), alert.circleId)) {
      clearAttentionArea();
      setAttentionOnMap(null);
      return;
    }
    if (!alert.point) {
      clearAttentionArea();
      return;
    }
    const area = attentionArea(alert);
    if (area) drawAttentionArea(area);
    else clearAttentionArea();
    const lines = attentionPinLines(t, alert, attentionPersonName(alert, t('namedNotifications.aMember')));
    const el = document.createElement('div');
    el.className = 'attention-marker';
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', lines.join(', '));
    const text = document.createElement('div');
    text.className = 'attention-marker-label';
    text.textContent = lines[0];
    for (const line of lines.slice(1)) {
      const more = document.createElement('div');
      more.className = 'attention-marker-line';
      more.textContent = line;
      text.appendChild(more);
    }
    el.append(text);
    // A pin only for a fix sure to 100 m; an area's label sits at its centre.
    if (!area) {
      const dot = document.createElement('div');
      dot.className = 'attention-marker-dot';
      el.append(dot);
    }
    attentionMarker = new maplibregl.Marker({ element: el, anchor: area ? 'center' : 'bottom' })
      .setLngLat([alert.point.lng, alert.point.lat])
      .addTo(map);
  });
  onCleanup(() => attentionMarker?.remove());
  // A notification click, a bell row or the `?sos=` link: once the map and the
  // circles are up, and only for an alert that is still open and genuine by
  // the rules (one that is over, or can't be checked, shows nothing here).
  createEffect(() => {
    const id = needsAttentionStore.focusRequested();
    if (!id || !mapStyleLoaded() || circles().length === 0) return;
    needsAttentionStore.clearFocus();
    void (async () => {
      await needsAttentionStore.refresh();
      const alert = await needsAttentionStore.find(id);
      if (alert?.point && (alert.verdict === 'alarming' || alert.verdict === 'quiet')) viewAttentionOnMap(alert);
    })();
  });

  // Auto-center on personal location when first loaded after sign-in
  createEffect(() => {
    const loc = personalLocation();
    if (loc && isFinite(loc.lat) && isFinite(loc.lng) && map && !hasAutoCentered()) {
      setHasAutoCentered(true);
      map.flyTo({ center: [loc.lng, loc.lat], zoom: 15 });
    }
  });

  // Clear the single-member history filter when we flip to live mode or
  // change circles, since that filter only makes sense within a history
  // window on the current circle. Prevents a stale filter from hiding the
  // next circle's members after a switch.
  createEffect(() => {
    timeRange.isLive();
    selectedCircle();
    if (timeRange.isLive()) {
      setHistoryFilterMemberId(null);
    }
  });
  // The trail filter depends on `members()` identity: when a member leaves
  // a circle, clear the filter rather than leave a "Only {name}'s history"
  // chip for somebody who is gone.
  createEffect(() => {
    const filter = historyFilterMemberId();
    if (!filter) return;
    if (!members().some(m => m.id === filter)) {
      setHistoryFilterMemberId(null);
    }
  });

  // When the user picks a circle from the sidebar, zoom to fit all its
  // members once the member list arrives. setSelectedCircle kicks off an
  // async fetchMembers, and we can't call centerOnMembers inline because
  // members() is still the old list at click time. Recording the intent
  // and letting an effect run centerOnMembers on the next member update
  // lets it fire exactly once per click regardless of how many polling
  // ticks happen afterwards.
  //
  // The intent has to name the circle, not just say "pending". Setting it is a
  // signal write, so this effect re-runs on the click itself, when members() is
  // still the previous circle's list and personalLocation() alone, set for anyone
  // with self-tracking on, satisfies `hasCoords`. The zoom would run against the
  // wrong list and clear the flag, and the real member list would arrive to no
  // zoom at all. So it waits for membersCircleId to match.
  const [pendingCenterCircleId, setPendingCenterCircleId] = createSignal<string | null>(null);
  createEffect(() => {
    const want = pendingCenterCircleId();
    if (!want) return;
    const ms = members();
    if (membersCircleId() !== want) return;
    // Wait for at least one member with coordinates to avoid the "fresh
    // circle, no one has sent a location yet" case that centerOnMembers
    // early-returns on (which would leave the intent stuck).
    const hasCoords = ms.some(m => m.lat !== undefined && m.lng !== undefined)
      || (() => { const p = personalLocation(); return !!p && isFinite(p.lat) && isFinite(p.lng); })();
    if (!hasCoords) return;
    setPendingCenterCircleId(null);
    centerOnMembers();
  });

  // Re-render map features when feature visibility toggles or marker prefs change
  createEffect(() => {
    const _visibility = mapLayers.featureVisibility();
    const _color = markerColor();
    const _icon = markerIcon();
    if (!map || !mapStyleLoaded()) return;

    // Clear and re-add all features based on new visibility
    clearMarkers();
    clearPlaceMarkers();
    clearDestinationMarkers();
    clearBoundaryCircles();
    clearTrails();

    addMemberMarkers();
    addTrailLines();
    if (mapLayers.isFeatureVisible('places')) {
      addPlaceMarkers();
    }
    if (mapLayers.isFeatureVisible('boundaries')) {
      addBoundaryCircles();
    }
    if (mapLayers.isFeatureVisible('destinations')) {
      addDestinationMarkers();
    }
  });

  // Handle map click to query features (POIs, buildings, streets)
  const handleMapClick = async (e: maplibregl.MapMouseEvent) => {
    if (!map) return;

    // Whatever is drawn there: the spot is what was asked for.
    if (pickingPlaceSpot()) {
      void pickPlaceSpot(e.lngLat.lat, e.lngLat.lng);
      return;
    }

    // Skip if a member marker was just clicked (within 100ms: DOM events don't stop MapLibre
    // events)
    if (Date.now() - lastMarkerClickTime < 100) {
      return;
    }

    // Check if click was on a location dot: if so, don't place marker (let the dot handler handle
    // it)
    if (map.getLayer(DOTS_LAYER_ID)) {
      const dotFeatures = map.queryRenderedFeatures(e.point, { layers: [DOTS_LAYER_ID] });
      if (dotFeatures.length > 0) {
        return;
      }
    }

    const { lng, lat } = e.lngLat;

    // Create marker at clicked location
    mapSearch.createSearchMarker(lat, lng, map);

    // Show loading state
    mapSearch.setSelectedLocation({
      lat,
      lng,
      address: null,
      featureType: null,
      isLoading: true,
    });

    // Try reverse geocoding first (uses downloaded geocoding data)
    try {
      const result = await geocodingStore.reverseGeocode(lat, lng);
      if (result) {
        mapSearch.setSelectedLocation({
          lat,
          lng,
          // withPoiName: this path never passes `name` through, so the panel's
          // POI name row cannot render and the name has nowhere else to go.
          address: placardAddress(result, { withPoiName: true }),
          featureType: result.resultType === 'poi' ? 'place' : 'address',
          isLoading: false,
          city: result.city,
          state: result.state,
          postcode: result.postcode,
          country: result.country,
        });
        mapSearch.setLocationDetailsExpanded(false); // Reset expansion when new location selected
        return;
      }
    } catch {
      // Reverse geocoding failed, fall back to map features
    }

    // Fall back to querying map vector tile features
    const features = map.queryRenderedFeatures(e.point);

    // Helper to get feature name from various possible properties
    const getFeatureName = (props: Record<string, unknown>): string | null => {
      return (props.name as string) ||
             (props['name:en'] as string) ||
             (props['name:latin'] as string) ||
             null;
    };

    // Find the most relevant feature
    let featureName: string | null = null;
    let featureType: string | null = null;

    for (const feature of features) {
      const props = feature.properties || {};
      const layerId = (feature.layer?.id || '').toLowerCase();

      // Skip member markers and our custom layers
      if (layerId.includes('member') || layerId.includes('trail') || layerId.includes('dot')) {
        continue;
      }

      const name = getFeatureName(props);
      if (!name) continue;

      // POIs: highest priority (Protomaps uses 'pois')
      if (layerId.includes('pois')) {
        featureName = name;
        featureType = (props.class as string) || (props.subclass as string) || 'place';
        break;
      }

      // Place labels (Protomaps uses 'places_' and '_label')
      if (layerId.includes('places_') || layerId.includes('_label')) {
        featureName = name;
        featureType = (props.class as string) || (props.kind as string) || 'place';
        break;
      }

      // Roads (Protomaps uses 'roads_')
      if (layerId.includes('roads_')) {
        featureName = name;
        featureType = 'road';
        break;
      }

      // Buildings
      if (layerId.includes('buildings')) {
        featureName = name;
        featureType = 'building';
        break;
      }

      // Water features
      if (layerId.includes('water')) {
        featureName = name;
        featureType = 'water';
        break;
      }
    }

    // Show result (address from geocoding, map feature, or just coordinates)
    mapSearch.setSelectedLocation({
      lat,
      lng,
      address: featureName,
      featureType: featureType,
      isLoading: false,
    });
  };

  // Close location details
  const closeLocationDetails = () => {
    mapSearch.setSelectedLocation(null);
    mapSearch.clearSearchMarker();
  };

  // With changes waiting to sync, signing out says they won't be made. It
  // is information, one tap more; nothing to decide besides.
  const [confirmSignOut, setConfirmSignOut] = createSignal(false);
  const handleLogout = async () => {
    if (pendingChangesStore.count() > 0 && !confirmSignOut()) {
      setConfirmSignOut(true);
      return;
    }
    setConfirmSignOut(false);
    await authStore.logout();
  };

  const getInitials = (name: string) => {
    return name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2);
  };

  const handlePresetClick = (preset: TimePreset) => {
    timeRange.setTimePreset(preset);
    if (preset !== 'custom') {
      timeRange.setShowTimeDetails(false);
    }
  };

  const user = authStore.user();

  return (
    <>
      {/* Full-screen map */}
      <div class="map-wrapper">
        <div class="map" ref={mapContainer} />
        <Show when={!mapStyleLoaded() && !mapLoadError()}>
          <div class="map-loading-overlay">
            <div class="map-loading-spinner" />
            <div class="map-loading-text">{t('common.loading')}</div>
          </div>
        </Show>
        <Show when={mapLoadError()}>
          <div class="map-error-overlay">
            <div class="map-error-icon">
              <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>
            <div class="map-error-text">{t('map.loadError')}</div>
            <button
              class="map-error-retry-btn"
              onClick={() => {
                setMapLoadError(null);
                setMapErrorCount(0);
                if (map) {
                  // Map exists, style went bad: swap the style.
                  const isDark = themeStore.effectiveTheme() === 'dark';
                  getMapStyleAsync(isDark).then((style) => {
                    map?.setStyle(style as maplibregl.StyleSpecification);
                  });
                } else {
                  // Construction itself failed, so there is nothing to re-style:
                  // build the map. Without this branch Retry would do nothing
                  // here.
                  retryMapInit?.();
                }
              }}
            >
              {t('common.retry')}
            </button>
          </div>
        </Show>

        {/* Standing disclosure for an account somebody else set up and still
            holds the password to.

            Not part of the banner stack below. Those are dismissible prompts
            that ask for an action and then go away; this is a permanent
            condition, and among them it would be swiped off like them. It
            states the consequence rather than the arrangement ("managed by a
            guardian" reads as an administrative fact about who pays), and it
            names history, because a guardian sees where you have been as well
            as where you are.

            No dismiss: a disclosure you can turn off protects only the
            people who did not need it.

            Here only while the sidebar is closed; while it is open the line
            is in the sidebar, under its header (guardianLine).

            The map's top band is one stack: the line, then the banners' slot,
            which starts under it. In the slot the countdown, the push banner
            and its limit prompt flow as one column, in this order;
            the sync-error and attention banners lie over its top. So neither
            the line nor any banner covers another by accident, at any width.
            */}
        <div class="map-top-band">
        <Show when={authStore.user()?.guardian_managed && !sidebarOpen()}>
          {guardianLine(false)}
        </Show>
        <div class="map-banner-slot">

        {/* The countdown before older location history is destroyed. Sits
            above the push banner because it has a deadline and that one does
            not. Renders nothing unless the server is actually counting down. */}
        <HistoryExpiryBanner />
        <SyncErrorBanner />
        {/* Someone asked their circle to check on them: stays until answered. */}
        <NeedsAttentionBanner onViewOnMap={viewAttentionOnMap} />

        {/* Web Push notification permission banner */}
        <Show when={showPushBanner() && !pushBannerDismissed()}>
          <div class="push-banner">
            <div class="push-banner-content">
              <svg class="push-banner-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              <span class="push-banner-text">
                {t('push.bannerText')}
              </span>
            </div>
            <div class="push-banner-actions">
              <button
                class="push-banner-btn push-banner-enable"
                disabled={pushSubscribing()}
                onClick={async () => {
                  setPushSubscribing(true);
                  setPushLimit(null);
                  try {
                    const permission = await requestNotificationPermission();
                    if (permission === 'granted') {
                      const res = await subscribeToPush();
                      if (!res.ok) {
                        // Web push is free, so no tier gate should fire here.
                        // This branch stays because a 402 must not be swallowed
                        // silently, and the code surfaced is whatever the server
                        // sent, not an assumed premium_required_web_push.
                        if (res.status === 402 || res.errorCode || res.quota) {
                          setPushLimit({
                            errorCode: res.errorCode,
                            quota: res.quota,
                            error: res.error,
                          });
                        } else if (res.reason !== 'permission-denied') {
                          notificationsStore.showToast(
                            t('push.enableFailed'),
                            undefined,
                            'error'
                          );
                          // The line says Track tries again by itself: on the
                          // next 'online' or focus, and on every load.
                          retryPushSubscriptionLater();
                        }
                      }
                    }
                  } catch (err) {
                    console.error('[WebPush] Subscription failed:', errorLine(err));
                  } finally {
                    setPushSubscribing(false);
                    setShowPushBanner(false);
                  }
                }}
              >
                {pushSubscribing() ? t('common.loading') : t('push.enable')}
              </button>
              <button
                class="push-banner-btn push-banner-dismiss"
                onClick={() => {
                  setPushBannerDismissed(true);
                  setShowPushBanner(false);
                  sessionStorage.setItem('push_banner_dismissed', '1');
                }}
              >
                {t('push.notNow')}
              </button>
            </div>
          </div>
        </Show>

        {/* A limit the server reported while enabling push. Not a web-push tier
            gate: browser push is free on both tiers. This renders whatever the
            server actually sent rather than assuming a reason, so a 402 is never
            swallowed into a silent no-op. */}
        <Show when={pushLimit()}>
          {(li) => (
            <div class="push-limit-wrap">
              <LimitPrompt
                errorCode={li().errorCode}
                quota={li().quota}
                error={li().error}
                onDismiss={() => setPushLimit(null)}
              />
            </div>
          )}
        </Show>
        </div>
        </div>

        {/* No search here: users tap the map to select locations */}

        {/* Location details panel */}
        <Show when={mapSearch.selectedLocation()}>
          <div class="location-details-panel">
            <button class="location-close-btn" onClick={closeLocationDetails} title={t('circles.close')} aria-label={t('circles.close')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
            <div class="location-details-content">
              <Show when={mapSearch.selectedLocation()?.isLoading}>
                {(() => {
                  const downloads = geocodingStore.activeTileDownloads();
                  if (downloads.size > 0) {
                    // Get the first active download
                    const [, state] = [...downloads.entries()][0];
                    const progress = state.progress ?? 0;
                    let message = t('search.downloadingMapData');
                    if (progress >= 0.7) {
                      message = t('search.preparingData');
                    }
                    if (progress >= 0.9) {
                      message = t('search.almostReady');
                    }
                    return (
                      <div class="location-loading">
                        <div class="loading-message">{message}</div>
                        <div class="loading-progress-bar">
                          <div class="loading-progress-fill" style={{ width: `${Math.round(progress * 100)}%` }} />
                        </div>
                      </div>
                    );
                  }
                  return <div class="location-loading">{t('search.loadingLocation')}</div>;
                })()}
              </Show>
              <Show when={!mapSearch.selectedLocation()?.isLoading}>
                {/* "X's location" header when the panel was opened by
                    clicking a member's marker (including the viewer's
                    own). Timestamp is looked up from members() (or
                    personalLocation for self) at render time so it
                    auto-ticks with the sidebar: both read the same
                    signals plus timeTickCounter, so "2m ago" in the
                    header and "2m ago" in the member list row stay
                    in lockstep without extra wiring. */}
                <Show when={mapSearch.selectedLocation()?.memberName}>
                  {(() => {
                    const sel = mapSearch.selectedLocation()!;
                    const member = members().find(m => m.id === sel.memberId);
                    // Their frozen location, under the sentence that says why it
                    // stands still, with when they shared it.
                    const frozen = sel.sharingOff && member ? frozenFor(member) : null;
                    if (frozen && member) {
                      timeTickCounter();
                      return (
                        <>
                          <div class="location-poi-name">{t('circles.memberLocationHeader', { name: sel.memberName! })}</div>
                          <div class="location-sharing-off">
                            {member.nameKnown ? t('sharingStatus.detailOff', { name: member.name }) : t('sharingStatus.detailOffUnnamed')}
                          </div>
                          <div class="location-frozen-time">{t('time.lastPing')} {formatRelativeTime(frozen.timestamp)}</div>
                        </>
                      );
                    }
                    const ts = member?.locationTimestamp
                      ?? (sel.memberId === getCurrentUserId() ? personalLocation()?.timestamp : undefined);
                    // Opened before they stopped sharing: say so, not a stale time.
                    const notSharing = member && !sameId(member.id, getCurrentUserId()) ? memberSharingText(member) : null;
                    const rel = notSharing ?? (ts ? formatRelativeTime(ts) : null);
                    // For the viewer's own marker we use "Your location"
                    // rather than plugging the display name into the
                    // possessive template, which with the translated
                    // "You" would read "You's location".
                    const isSelf = sel.memberId === getCurrentUserId();
                    const header = isSelf
                      ? t('circles.yourLocationHeader')
                      : t('circles.memberLocationHeader', { name: sel.memberName! });
                    return (
                      <div class="location-poi-name">
                        {rel ? `${header} — ${rel}` : header}
                      </div>
                    );
                  })()}
                </Show>
                <Show when={mapSearch.selectedLocation()?.name && !mapSearch.selectedLocation()?.memberName}>
                  <div class="location-poi-name">{mapSearch.selectedLocation()?.name}</div>
                </Show>
                <Show when={mapSearch.selectedLocation()?.address && !panelIsApproximate()}>
                  <div class={`location-address-row ${(mapSearch.selectedLocation()?.name || mapSearch.selectedLocation()?.memberName) ? "location-address-secondary" : "location-name"}`}>
                    <span>{mapSearch.selectedLocation()?.address}</span>
                    <button
                      class="copy-icon-btn"
                      title={t('contextMenu.copyAddress')}
                      onClick={() => {
                        const addr = mapSearch.selectedLocation()?.address;
                        if (addr) {
                          navigator.clipboard.writeText(addr)
                            .then(() => notificationsStore.showToast(t('contextMenu.addressCopied'), undefined, 'success'))
                            .catch((e) => console.error('[MapView] clipboard write failed:', errorLine(e)));
                        }
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                    </button>
                  </div>
                </Show>
                {/* Someone sharing an approximate location: this, in place of
                    any address, never one worked out from their point. */}
                <Show when={panelIsApproximate()}>
                  <div class="location-address-secondary">{t('circles.approximateLocation')}</div>
                </Show>
                <Show when={!panelIsApproximate() && !mapSearch.selectedLocation()?.address && !mapSearch.selectedLocation()?.name}>
                  <div class="location-no-address">{t('search.noAddress')}</div>
                </Show>
                {/* Expandable details section */}
                {(() => {
                  const loc = mapSearch.selectedLocation();
                  // Nothing finer than the area for someone sharing an
                  // approximate location: no details, no coordinates, and
                  // no action that starts from their point.
                  const approximate = panelIsApproximate();
                  const hasDetails = !approximate && (loc?.city || loc?.state || loc?.postcode || loc?.country);
                  return (
                    <>
                      <Show when={hasDetails}>
                        <button
                          class={`location-details-toggle ${mapSearch.locationDetailsExpanded() ? 'expanded' : ''}`}
                          onClick={() => mapSearch.setLocationDetailsExpanded(!mapSearch.locationDetailsExpanded())}
                        >
                          <span>{mapSearch.locationDetailsExpanded() ? t('search.hideDetails') : t('search.showDetails')}</span>
                          <svg
                            class={`chevron ${mapSearch.locationDetailsExpanded() ? 'rotated' : ''}`}
                            width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                          >
                            <polyline points="6 9 12 15 18 9" />
                          </svg>
                        </button>
                      </Show>
                      <Show when={mapSearch.locationDetailsExpanded() && hasDetails}>
                        <div class="location-details-expanded">
                          <button
                            class="copy-full-details-btn"
                            onClick={() => {
                              const parts: string[] = [];
                              if (loc?.name) parts.push(loc.name);
                              if (loc?.address) parts.push(loc.address);
                              if (loc?.city) parts.push(`${t('search.city')}: ${loc.city}`);
                              if (loc?.state) parts.push(`${t('search.state')}: ${loc.state}`);
                              if (loc?.postcode) parts.push(`${t('search.postcode')}: ${loc.postcode}`);
                              if (loc?.country) parts.push(`${t('search.country')}: ${loc.country}`);
                              parts.push(`${t('search.coordinates')}: ${loc?.lat.toFixed(6)}, ${loc?.lng.toFixed(6)}`);
                              navigator.clipboard.writeText(parts.join('\n'))
                                .then(() => notificationsStore.showToast(t('contextMenu.detailsCopied'), undefined, 'success'))
                                .catch((e) => console.error('[MapView] clipboard write failed:', errorLine(e)));
                            }}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                            {t('contextMenu.copyFullDetails')}
                          </button>
                          <Show when={loc?.city}>
                            <div class="location-detail-row">
                              <span class="detail-label">{t('search.city')}</span>
                              <span class="detail-value">{loc?.city}</span>
                            </div>
                          </Show>
                          <Show when={loc?.state}>
                            <div class="location-detail-row">
                              <span class="detail-label">{t('search.state')}</span>
                              <span class="detail-value">{loc?.state}</span>
                            </div>
                          </Show>
                          <Show when={loc?.postcode}>
                            <div class="location-detail-row">
                              <span class="detail-label">{t('search.postcode')}</span>
                              <span class="detail-value">{loc?.postcode}</span>
                            </div>
                          </Show>
                          <Show when={loc?.country}>
                            <div class="location-detail-row">
                              <span class="detail-label">{t('search.country')}</span>
                              <span class="detail-value">{loc?.country}</span>
                            </div>
                          </Show>
                          <div class="location-detail-row">
                            <span class="detail-label">{t('search.coordinates')}</span>
                            <span class="detail-value">{loc?.lat.toFixed(6)}, {loc?.lng.toFixed(6)}</span>
                          </div>
                        </div>
                      </Show>
                      <Show when={!hasDetails && !approximate}>
                        <div class="location-coords">
                          {loc?.lat.toFixed(6)}, {loc?.lng.toFixed(6)}
                        </div>
                      </Show>
                      {/* Action buttons */}
                      <div class="location-action-buttons">
                        {/* Only offered when the bottom panel was opened
                            by a member marker click (memberId is present).
                            Search results, context menu taps, and history
                            dot clicks don't set memberId so the button
                            stays hidden. */}
                        <Show when={loc?.memberId}>
                          <button
                            class="location-action-btn"
                            onClick={() => {
                              const sel = mapSearch.selectedLocation();
                              if (sel?.memberId) viewMemberHistory(sel.memberId);
                            }}
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <circle cx="12" cy="12" r="10" />
                              <polyline points="12 6 12 12 16 14" />
                            </svg>
                            {t('circles.viewMemberHistory')}
                          </button>
                        </Show>
                        {/* A place or a destination made from an approximate
                            member's point would carry it, and its address. */}
                        <Show when={!approximate}>
                          <button
                            class="location-action-btn"
                            onClick={() => {
                              const loc = mapSearch.selectedLocation();
                              if (loc) {
                                handleCreatePlace({
                                  lat: loc.lat,
                                  lng: loc.lng,
                                  address: loc.address || undefined,
                                  name: loc.name,
                                });
                              }
                            }}
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                              <circle cx="12" cy="10" r="3" />
                            </svg>
                            {t('places.addToPlaces')}
                          </button>
                          {/* Not from a frozen location: it isn't where
                              they are now. */}
                          <Show when={!loc?.sharingOff}>
                          <button
                            class="location-action-btn"
                            onClick={() => {
                              const loc = mapSearch.selectedLocation();
                              if (loc) {
                                setDestinationFromPlace({
                                  lat: loc.lat,
                                  lng: loc.lng,
                                  name: loc.name || '',
                                  address: loc.address || undefined
                                });
                                setShowDestinationModal(true);
                              }
                            }}
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <circle cx="18" cy="5" r="3" />
                              <circle cx="6" cy="12" r="3" />
                              <circle cx="18" cy="19" r="3" />
                              <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                              <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                            </svg>
                            {t('contextMenu.shareDestination')}
                          </button>
                          </Show>
                        </Show>
                        {/* No "Copy Address" button here: the icon beside the
                            address already copies it, and
                            a third button would make the
                            action row wrap 2 + 1. The
                            icon sits on the thing it
                            copies; "Copy Full Details" in
                            the expanded section copies
                            more.
                            */}
                      </div>
                    </>
                  );
                })()}
              </Show>
            </div>
          </div>
        </Show>
      </div>

      {/* Toggle sidebar button (only visible when sidebar is closed) */}
      <button
        class={`toggle-sidebar-btn ${sidebarOpen() ? 'hidden' : ''}`}
        onClick={() => setSidebarOpen(true)}
        title={t('sidebar.openMenu')}
      >
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="3" y1="12" x2="21" y2="12" />
          <line x1="3" y1="6" x2="21" y2="6" />
          <line x1="3" y1="18" x2="21" y2="18" />
        </svg>
      </button>

      {/* Floating sidebar */}
      <aside class={`floating-sidebar ${sidebarOpen() ? '' : 'collapsed'}`}>
        <div class="sidebar-header">
          <h1>
            {t('app.name')}
            <span
              class={`tier-badge ${isPremium() ? 'tier-premium' : 'tier-free'}`}
              title={
                authStore.premiumSource() === 'circle'
                  ? t('settings.premiumFromCircleTitle')
                  : undefined
              }
            >
              {/* "Premium · Circle" is 15 uppercase characters in a pill beside
                  a 22px title, the bell and the close button: at 390px it
                  would wrap to two lines and squeeze both controls. The
                  provenance half is its own span so the phone rule can drop
                  it; the
                  `title` above still says where the premium comes from. */}
              {isPremium() ? t('settings.premiumBadge') : t('settings.freeBadge')}
              <Show when={isPremium() && authStore.premiumSource() === 'circle'}>
                <span class="tier-badge-scope"> · {t('settings.premiumBadgeScopeCircle')}</span>
              </Show>
            </span>
          </h1>
          <div class="header-actions">
            <button
              class="notification-bell"
              onClick={() => setShowNotificationCenter(!showNotificationCenter())}
              title={t('notifications')}
            >
              <span>{'\u{1F514}'}</span>
              <Show when={notificationsStore.unreadCount() > 0}>
                <span class="notification-badge">
                  {notificationsStore.unreadCount() > 99 ? '99+' : notificationsStore.unreadCount()}
                </span>
              </Show>
            </button>
            <button class="icon-btn" onClick={() => setSidebarOpen(false)} title={t('sidebar.closeMenu')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>

        {/* The guardian line while the sidebar is open: under the header, in
            the flow and outside the scrolling part, so nothing covers it and it
            never scrolls away. On the map while the sidebar is closed. */}
        <Show when={authStore.user()?.guardian_managed && sidebarOpen()}>
          {guardianLine(true)}
        </Show>

        {/* What the web app can and cannot do, said once, where the tier badge
            already sets expectations.
            
            The web client renders other people's locations but never uploads
            its own: there is no background geolocation to upload from a browser
            tab, so sharing takes a phone. Unsaid, a map that never shows you
            reads as a bug or a broken permission, and the self-tracking
            section's "No location data yet" invites you to keep waiting for
            something
            that is never coming. */}
        <p class="sidebar-view-only">{t('sidebar.viewOnlyNotice')}</p>

        <div class="sidebar-scroll" classList={{ 'has-more': sidebarHasMore() }}>
        <div class="sidebar-content" ref={watchSidebarScroll} onScroll={updateSidebarScrollCue}>
          {/* Time Range Section */}
          <div class="sidebar-section">
            <h2>{t('sidebar.timeRange')}</h2>
            {/* Single-member history filter chip. Renders only when the
                user clicked "View history" on a member so the other
                members' trails are hidden. Clicking the X clears the
                filter and brings everyone's trails back. */}
            <Show when={historyFilterMemberId()}>
              <div
                class="member-history-filter-chip"
                style="display: flex; align-items: center; gap: 8px; margin-bottom: 8px; padding: 6px 10px; background: rgba(var(--accent-rgb), 0.16); border-radius: 6px; font-size: 13px; color: var(--text-primary); border: 1px solid var(--accent-color);"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="10" />
                  <polyline points="12 6 12 12 16 14" />
                </svg>
                <span style="flex: 1;">
                  {/* Their name only when this page opened it: an empty name would read "Only 's history". */}
                  {(() => {
                    const member = members().find((m) => sameId(m.id, historyFilterMemberId()));
                    return member?.nameKnown
                      ? t('circles.viewingMemberHistory', { name: member.name })
                      : t('circles.viewingMemberHistoryUnnamed');
                  })()}
                </span>
                <button
                  class="icon-btn"
                  style="padding: 2px; background: transparent; border: none; cursor: pointer; color: inherit;"
                  onClick={() => {
                    // Clearing the filter returns to live mode. Wrapped
                    // in batch so the signal updates happen together:
                    // timeRange.setTimePreset('live') only resets the
                    // preset signal, and useTimeRange's internal effect
                    // (which drives the startTime/endTime) fires on a
                    // later microtask. In that gap, the
                    // personalLocation / members re-render effects
                    // could run with filter=null but the old (non-null)
                    // time window, and draw every member's history for
                    // the old window.
                    batch(() => {
                      setHistoryFilterMemberId(null);
                      timeRange.setTimePreset('live');
                      // Drop the cached history points immediately so
                      // the next render doesn't have stale data to
                      // redraw from. Otherwise the trails stay in the
                      // layer until the next poll re-runs the
                      // personalLocation effect and clears them.
                      setPersonalLocationHistory([]);
                      setCircleMemberHistory(new Map());
                    });
                    // Force an immediate clear+redraw of the trail
                    // layers. The reactive effects will fire on the
                    // signal updates above, but they go through async
                    // hops (the time-range effect's updateMarkersWith-
                    // History is an async function); this synchronous
                    // call removes the layers in the same frame as the
                    // click.
                    if (map) {
                      clearTrails();
                      clearMarkers();
                      addMemberMarkers();
                    }
                  }}
                  title={t('circles.showAllMembers')}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
              {/* Their history is hidden from this circle, so the empty
                  trail is their choice, not a failure. */}
              <Show when={historyFilterNote()}>
                {(line) => <p class="hint" role="status">{line()}</p>}
              </Show>
            </Show>
            <div class="time-range-control">
              <button
                class={`time-range-display ${timeRange.showTimeDetails() ? 'expanded' : ''}`}
                onClick={() => timeRange.setShowTimeDetails(!timeRange.showTimeDetails())}
              >
                <div class="time-range-summary">
                  <Show when={timeRange.isLive()} fallback={
                    <>
                      <span class="time-label">{formatRelativeTime(timeRange.startTime())}</span>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="5" y1="12" x2="19" y2="12" />
                        <polyline points="12 5 19 12 12 19" />
                      </svg>
                      <span class="time-label">{formatRelativeTime(timeRange.endTime())}</span>
                    </>
                  }>
                    <span class="live-indicator">
                      <span class="live-dot" />
                      {t('time.live')}
                    </span>
                  </Show>
                </div>
                <svg
                  class={`chevron ${timeRange.showTimeDetails() ? 'rotated' : ''}`}
                  width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                >
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>

              <Show when={timeRange.showTimeDetails()}>
                <div class="time-range-details">
                  <div class="time-presets">
                    <button
                      class={`preset-btn ${timeRange.timePreset() === 'live' ? 'active' : ''}`}
                      onClick={() => handlePresetClick('live')}
                    >
                      {t('time.live')}
                    </button>
                    <button
                      class={`preset-btn ${timeRange.timePreset() === 'last-hour' ? 'active' : ''}`}
                      onClick={() => handlePresetClick('last-hour')}
                    >
                      {t('time.lastHour')}
                    </button>
                    <button
                      class={`preset-btn ${timeRange.timePreset() === 'last-24h' ? 'active' : ''}`}
                      onClick={() => handlePresetClick('last-24h')}
                    >
                      {t('time.last24h')}
                    </button>
                    <button
                      class={`preset-btn ${timeRange.timePreset() === 'today' ? 'active' : ''}`}
                      onClick={() => handlePresetClick('today')}
                    >
                      {t('time.today')}
                    </button>
                    <button
                      class={`preset-btn ${timeRange.timePreset() === 'last-week' ? 'active' : ''}`}
                      onClick={() => handlePresetClick('last-week')}
                    >
                      {t('time.lastWeek')}
                    </button>
                  </div>

                  {/* Free-tier history limit note. Shown proactively for non-premium
                      users viewing history, and sharpened to a dismissible "clamped"
                      message once the backend reports a silently-shortened range
                      (history_days_allowed). Day count + billing link are dynamic. */}
                  <Show when={
                    !timeRange.isLive() &&
                    !historyNoteDismissed() &&
                    (historyClamped() || !isPremium())
                  }>
                    <div class="history-limit-note">
                      <span>
                        {historyClamped()
                          ? t('history.limitShowing', { days: historyDaysAllowed() ?? 2 })
                          : t('history.limitFree', { days: historyDaysAllowed() ?? 2 })}{' '}
                        {/* Each language puts the link on its own words (<a>…</a>). */}
                        {(() => {
                          const upgrade = t('history.upgradeForYear');
                          const parts = splitLinkMarkup(upgrade);
                          return parts
                            ? <>{parts.before}<a href={getBillingUrl()} target="_blank" rel="noopener noreferrer">{parts.link}</a>{parts.after}</>
                            : upgrade;
                        })()}
                      </span>
                      <button
                        type="button"
                        class="history-limit-dismiss"
                        aria-label={t('common.dismiss')}
                        onClick={() => setHistoryNoteDismissed(true)}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <line x1="18" y1="6" x2="6" y2="18" />
                          <line x1="6" y1="6" x2="18" y2="18" />
                        </svg>
                      </button>
                    </div>
                  </Show>

                  <div class="time-inputs">
                    <div class="time-input-group">
                      <label>{t('time.from')}</label>
                      <div class="custom-datetime-inputs">
                        <div class="date-input-wrapper">
                          <input
                            type="text"
                            class="date-input"
                            value={timeRange.startDateInput()}
                            onInput={(e) => timeRange.handleDateInputChange('start', e.currentTarget.value)}
                            placeholder={timeRange.datePlaceholder()}
                          />
                          <input
                            type="date"
                            class="native-date-picker"
                            value={timeRange.startTime() ? timeRange.toNativeDateFormat(timeRange.startTime()!) : ''}
                            onInput={(e) => timeRange.handleNativeDateChange('start', e.currentTarget.value)}
                          />
                          <button
                            type="button"
                            class="calendar-btn"
                            onClick={(e) => {
                              const input = e.currentTarget.parentElement?.querySelector('.native-date-picker') as HTMLInputElement;
                              input?.showPicker();
                            }}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                              <line x1="16" y1="2" x2="16" y2="6" />
                              <line x1="8" y1="2" x2="8" y2="6" />
                              <line x1="3" y1="10" x2="21" y2="10" />
                            </svg>
                          </button>
                        </div>
                        <TimeInput
                          value={timeRange.startTime()}
                          onChange={(date) => timeRange.setStartTimeFromPicker(date)}
                        />
                        <Show when={timeRange.startTime()}>
                          <button
                            class="clear-time-btn"
                            onClick={timeRange.clearStartTime}
                            title={t('time.now')}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <line x1="18" y1="6" x2="6" y2="18" />
                              <line x1="6" y1="6" x2="18" y2="18" />
                            </svg>
                          </button>
                        </Show>
                      </div>
                    </div>
                    <div class="time-input-group">
                      <label>{t('time.to')}</label>
                      <div class="custom-datetime-inputs">
                        <div class="date-input-wrapper">
                          <input
                            type="text"
                            class="date-input"
                            value={timeRange.endDateInput()}
                            onInput={(e) => timeRange.handleDateInputChange('end', e.currentTarget.value)}
                            placeholder={timeRange.datePlaceholder()}
                          />
                          <input
                            type="date"
                            class="native-date-picker"
                            value={timeRange.endTime() ? timeRange.toNativeDateFormat(timeRange.endTime()!) : ''}
                            onInput={(e) => timeRange.handleNativeDateChange('end', e.currentTarget.value)}
                          />
                          <button
                            type="button"
                            class="calendar-btn"
                            onClick={(e) => {
                              const input = e.currentTarget.parentElement?.querySelector('.native-date-picker') as HTMLInputElement;
                              input?.showPicker();
                            }}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                              <line x1="16" y1="2" x2="16" y2="6" />
                              <line x1="8" y1="2" x2="8" y2="6" />
                              <line x1="3" y1="10" x2="21" y2="10" />
                            </svg>
                          </button>
                        </div>
                        <TimeInput
                          value={timeRange.endTime()}
                          onChange={(date) => timeRange.setEndTimeFromPicker(date)}
                        />
                        <Show when={timeRange.endTime()}>
                          <button
                            class="clear-time-btn"
                            onClick={timeRange.clearEndTime}
                            title={t('time.now')}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <line x1="18" y1="6" x2="6" y2="18" />
                              <line x1="6" y1="6" x2="18" y2="18" />
                            </svg>
                          </button>
                        </Show>
                      </div>
                    </div>
                  </div>

                  {/* View Coordinates button */}
                  <Show when={!timeRange.isLive()}>
                    <button
                      class="view-coords-btn"
                      onClick={() => setShowCoordExportModal(true)}
                      title={t('time.viewCoordinates')}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="16 18 22 12 16 6" />
                        <polyline points="8 6 2 12 8 18" />
                      </svg>
                      {t('time.viewCoordinates')}
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          </div>

          {/* Your Location section, always shown */}
          <div class="sidebar-section self-tracking-section">
            <div class="section-header">
              <h2>{t('sidebar.selfTracking')}</h2>
            </div>
            <div class="self-tracking-content">
              <Show when={noUserKeys()}>
                <div class="self-tracking-empty">
                  <p>{t('sidebar.gettingReady')}</p>
                  <p class="hint">{t('sidebar.gettingReadyHint')}</p>
                </div>
              </Show>
              {/* "Loading location..." is only true until a poll has told us
                  why there is nothing to show. Once a notice is up it says the
                  same thing with an action attached, so don't stack both. */}
              <Show when={!noUserKeys() && !hasSelfKey() && personalPanel().noticeKey === null}>
                <div class="self-tracking-empty">
                  <p>{t('sidebar.loadingLocation')}</p>
                </div>
              </Show>
              {/* "No location data yet" is only true when the poll came back
                  clean and empty. When it came back with a fix we could not
                  open, saying "install the app on your phone" sends the user
                  to fix the one thing that is already working. */}
              <Show when={!noUserKeys() && hasSelfKey() && !selfReading() && personalPanel().noticeKey === null}>
                <div class="self-tracking-empty">
                  <p>{t('sidebar.noLocationYet')}</p>
                  <p class="hint">{t('sidebar.installAppHint')}</p>
                </div>
              </Show>
              <Show when={selfReading()}>
                {(shown) => (
                  <div
                    class="member-item self-tracking-item"
                    onClick={() => {
                      const loc = shown().reading;
                      if (map) map.flyTo({ center: [loc.lng, loc.lat], zoom: 16 });
                    }}
                  >
                    <Show
                      when={avatarsStore.ownPictureUrl()}
                      fallback={
                        <div class="member-avatar you-avatar">
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <circle cx="12" cy="8" r="4" />
                            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                          </svg>
                        </div>
                      }
                    >
                      {(picture) => (
                        <MemberAvatar
                          initials=""
                          picture={picture()}
                          live={!shown().stale && isLocationLive(shown().reading.timestamp)}
                        />
                      )}
                    </Show>
                    <div class="member-info">
                      <h4>{t('circles.you')}</h4>
                      {/* A bare relative time asserts the phone reported then.
                          Once the poll stops confirming that, or the fix is
                          simply older than the live window, the same value
                          has to be labelled as the last reading instead.
                          `stale` = unconfirmed, `aged` = confirmed but old:
                          each has its own class. */}
                      <p
                        classList={{
                          'self-tracking-stale': shown().stale,
                          'self-tracking-aged': shown().aged,
                        }}
                        data-reason={shown().stale ? 'unconfirmed' : shown().aged ? 'aged' : 'current'}
                      >
                        {shown().stale || shown().aged
                          ? t('sidebar.personalLastRead', {
                              time: formatRelativeTime(shown().reading.timestamp),
                            })
                          : formatRelativeTime(shown().reading.timestamp)}
                        {/* Name the source when it isn't the personal copy:
                            the reading is real, but it is the one that circle
                            receives, which is not always the exact point. */}
                        <Show when={shown().source === 'circle' && shown().circleName}>
                          <span class="self-tracking-source">
                            {t('sidebar.personalVia', { circle: shown().circleName! })}
                          </span>
                        </Show>
                      </p>
                    </div>
                    {/* Never green while the reading is unconfirmed: the dot is
                        the strongest "this is current" signal on the row. */}
                    <Show when={!shown().stale && isLocationLive(shown().reading.timestamp)}>
                      <span class="live-indicator"></span>
                    </Show>
                  </div>
                )}
              </Show>
              {/* "Your location" would claim more than a coarsened circle
                  point can support, so say so on the row itself rather
                  than only in the notice below. */}
              <Show when={selfReading()?.approximate}>
                <p class="self-tracking-approx">
                  {t('sidebar.personalFallbackApprox', {
                    circle: selfReading()?.circleName || t('circles.thisCircle'),
                  })}
                </p>
              </Show>
              <Show when={personalPanel().noticeKey}>
                {(noticeKey) => (
                  <div class={`self-tracking-notice ${personalPanel().severity}`} role="status">
                    <div class="self-tracking-notice-heading">
                      <p>{t(noticeKey())}</p>
                      <Show when={personalPanel().hintKey}>
                        {(hintKey) => (
                          <InfoPopover
                            title={t(noticeKey())}
                            text={t(hintKey())}
                            ariaLabel={t('common.aboutTopic', { topic: t(noticeKey()) })}
                          />
                        )}
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
              {/* Check-in is phone-only */}
            </div>
          </div>

          <div class="sidebar-section">
            <div class="section-header">
              <h2>{t('sidebar.myCircles')}</h2>
              <div class="section-actions">
                <Show when={circlesStore.receivedInvites().length > 0}>
                  <button class="received-invites-btn" onClick={() => setShowReceivedInvitesModal(true)} title={t('receivedInvites.title')}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
                      <polyline points="22,6 12,13 2,6" />
                    </svg>
                    <span class="received-invites-badge">{circlesStore.receivedInvites().length}</span>
                  </button>
                </Show>
                <button class="icon-btn small" onClick={() => setShowCreateModal(true)} title={t('circles.create')}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                </button>
              </div>
            </div>
            <div class="circle-list" ref={circleListRef}>
              <Show when={circles().length === 0}>
                <div class="empty-circles-guide" role="status">
                  {(() => {
                    // Loading, then a waiting invitation, then the guide.
                    const v = emptyCirclesView(t, circleListKnown(), circlesStore.receivedInvites());
                    if (v.kind === 'loading') return <p class="empty-hint">{v.line}</p>;
                    if (v.kind === 'invited') {
                      return (
                        <>
                          <p class="empty-hint" data-testid="first-run-invitation">{v.line}</p>
                          <button class="btn primary small" onClick={() => setShowReceivedInvitesModal(true)}>{v.button}</button>
                        </>
                      );
                    }
                    return (
                      <>
                        <p class="empty-hint">{v.title}</p>
                        <ol class="onboarding-steps">
                          <For each={v.steps}>{(step) => <li>{step}</li>}</For>
                        </ol>
                      </>
                    );
                  })()}
                </div>
              </Show>
              <For each={circles()}>
                {(circle) => (
                  <div
                    class={`circle-item ${selectedCircle() === circle.id ? 'selected' : ''} ${circleDrag.draggingKey() === circle.id ? 'dragging' : ''}`}
                    data-flip-key={circle.id}
                    style="touch-action: pan-y"
                    onPointerDown={(e) => circleDrag.start(e, circle.id)}
                    onClick={() => {
                      if (circleDrag.didDrag()) return;
                      // Clicking an already-selected circle short-circuits to an
                      // immediate zoom: setSelectedCircle wouldn't change
                      // anything, so fetchMembers wouldn't fire, so the
                      // pending-center effect would never wake up. Unless this
                      // circle's member list is still in flight (the first
                      // circle is auto-selected on load, so the very first click
                      // often lands mid-fetch); then record the intent and let
                      // the effect zoom when the members arrive, rather than
                      // fitting to a list that doesn't have them yet.
                      if (selectedCircle() === circle.id) {
                        if (membersCircleId() === circle.id) {
                          centerOnMembers();
                        } else {
                          setPendingCenterCircleId(circle.id);
                        }
                        return;
                      }
                      setSelectedCircle(circle.id);
                      setPendingCenterCircleId(circle.id);
                    }}
                  >
                    {/* Drag handle, mirrors the Places list (grip dots) */}
                    <div class="circle-drag-handle">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                        <circle cx="9" cy="6" r="2" />
                        <circle cx="15" cy="6" r="2" />
                        <circle cx="9" cy="12" r="2" />
                        <circle cx="15" cy="12" r="2" />
                        <circle cx="9" cy="18" r="2" />
                        <circle cx="15" cy="18" r="2" />
                      </svg>
                    </div>
                    <div class="circle-avatar">{circle.locked ? '🔒' : getInitials(circle.name)}</div>
                    <div class="circle-info">
                      <h3>
                        {/* The card's action for a keyboard: a click-only
                            div can't be reached by one, so no second circle could
                            be chosen. A real button, around the name only,
                            because the card holds other controls (the lock's ⓘ,
                            the note's link) that a button may not contain. It has
                            no handler of its own: its click, from Enter or Space
                            too, reaches the card's onClick. */}
                        <button
                          type="button"
                          class="circle-select-btn"
                          aria-current={selectedCircle() === circle.id ? 'true' : undefined}
                        >
                          {circle.name}
                        </button>
                        <Show when={circle.locked}>
                          <button
                            type="button"
                            class="circle-lock-info-btn"
                            title={t('circles.lockedInfoLabel')}
                            aria-label={t('circles.lockedInfoLabel')}
                            aria-expanded={lockInfoCircleId() === circle.id}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              setLockInfoCircleId(lockInfoCircleId() === circle.id ? null : circle.id);
                            }}
                          >
                            ⓘ
                          </button>
                        </Show>
                      </h3>
                      <p>
                        {(() => {
                          // Only people this browser shows: a member the server
                          // lists without a valid invitation is not counted either.
                          const count = circlesStore.membershipView(circle.id)?.shown.size ?? circle.memberCount;
                          return t(count === 1 ? 'sidebar.memberCountSingular' : 'sidebar.memberCount', { count });
                        })()}
                        {circle.isOwner && <span class="badge owner">{t('circles.owner')}</span>}
                      </p>
                      {/* Changes kept to go out once this browser catches up. */}
                      <PendingCount circleId={circle.id} />
                      {/* Why this circle cannot be read, and what to do, by
                          cause, never "wait for the owner" to the owner
                          */}
                      <Show when={circle.locked && circle.lockCause && lockInfoCircleId() === circle.id}>
                        <div class="self-tracking-notice warning circle-lock-note" role="note" onClick={(e) => e.stopPropagation()}>
                          <strong>{t(LOCKED_CAUSE_TEXT_KEY[circle.lockCause!].title)}</strong>
                          {/* The apps' wording names the circle; a circle this
                              browser cannot open has no readable name here, so it
                              is "this circle", as on the apps without a name. */}
                          <div class="hint">{lockNoteBody(circle)}</div>
                          <Show when={circle.lockCause === 'reset'}>
                            <a
                              class="hint"
                              href={`${getSafeAuthUiUrl().replace(/\/$/, '')}/settings`}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {t('circles.lockedOpenSettings')}
                            </a>
                          </Show>
                        </div>
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </div>

          <Show when={selectedCircle()}>

            {/* Ownership claims: an owner can refuse one here, as on the
                phones. Unanswered, the settle worker completes the claim after
                14 days. Sits above the roster because the person who can
                delete this circle is about to be somebody
                else, and that outranks who is online. */}
            {/* While a departed member still holds the live key, owners and
                admins are told so: the rotation that cuts them off can be held
                up by a member awaiting approval. */}
            <Show when={selectedCircleCanManageKeys() && removalExposure(selectedCircle()!)}>
              {(which) => (
                <div class="sidebar-section">
                  <div class="self-tracking-notice warning" role="status">
                    {which() === 'member_left' ? t('circles.rotationPendingLeft') : t('circles.rotationPendingRemoved')}
                  </div>
                </div>
              )}
            </Show>
            {/* People the server lists who weren't properly invited are not
                shown anywhere; owners and admins see that it happened, so a
                server attempt still leaves a visible trace. */}
            <Show when={(circlesStore.membershipView(selectedCircle()!)?.keptOut ?? 0) > 0}>
              <div class="sidebar-section">
                <div class="self-tracking-notice warning" role="status">
                  {t(circlesStore.membershipView(selectedCircle()!)!.keptOut === 1 ? 'circles.keptOutOne' : 'circles.keptOutMany', {
                    count: circlesStore.membershipView(selectedCircle()!)!.keptOut,
                    circle: readableCircleName(selectedCircle()) ?? t('circles.thisCircle'),
                  })}
                </div>
              </div>
            </Show>

            {/* What this browser keeps to do in this circle once it catches up,
                each with Cancel, and what wasn't done. */}
            <CirclePendingChanges circleId={selectedCircle()!} />

            <div class="sidebar-section">
              <OwnershipClaimPanel
                circleId={askingOwnership() && dialogCircle() ? dialogCircle()! : selectedCircle()!}
                isOwner={isOwnerOfSelectedCircle()}
                viewerUserId={getCurrentUserId()}
                claimantName={claimantDisplayName()}
                // Raised from the owner's row in the roster below, not from a
                // button of its own: the request is about that one person.
                askOpen={askingOwnership()}
                onAskClose={() => setAskingOwnership(false)}
              />
            </div>

            <div class="sidebar-section">
              <div class="section-header members-header">
                <h2>{t('sidebar.members')}</h2>
                {/* The circle's actions by name: a 20 px glyph's only name
                    would be a title, which a touch screen never shows. Two
                    labelled buttons and a labelled "More" menu; they wrap
                    under the heading rather than truncate. */}
                <div class="section-actions">
                  <Show when={mayManageMembersOfSelectedCircle() && invitesTakeEffectHere()}>
                    <button type="button" class="section-action-btn" onClick={() => openCircleDialog(setShowInviteModal)}>
                      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                        <circle cx="8.5" cy="7" r="4" />
                        <line x1="20" y1="8" x2="20" y2="14" />
                        <line x1="23" y1="11" x2="17" y2="11" />
                      </svg>
                      <span>{t('circles.inviteShort')}</span>
                    </button>
                  </Show>
                  <button type="button" class="section-action-btn" onClick={() => openCircleDialog(setShowPrivacyModal)}>
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                    </svg>
                    <span>{t('circles.privacyShort')}</span>
                  </button>
                  {/* The same shape for everyone: a plain member's "More" holds
                      Leave Circle alone. */}
                  <div class="circle-actions">
                    <button
                      type="button"
                      ref={circleMenuToggle}
                      class="section-action-btn"
                      aria-haspopup="menu"
                      aria-expanded={circleMenuOpen()}
                      onClick={() => setCircleMenuOpen(!circleMenuOpen())}
                    >
                      <span>{t('common.more')}</span>
                      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="6 9 12 15 18 9" />
                      </svg>
                    </button>
                    <Show when={circleMenuOpen()}>
                      <div class="context-menu circle-actions-menu" role="menu" aria-label={t('common.more')} ref={circleMenuEl} on:keydown={onCircleMenuKey}>
                        {/* Listing and withdrawing invitations stay on the roster's
                            word: neither hands anyone a key. */}
                        <Show when={mayManageMembersOfSelectedCircle()}>
                          <button type="button" role="menuitem" class="context-menu-item" onClick={() => chooseCircleAction(() => setShowCircleInvitesModal(true))}>
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                              <circle cx="18" cy="5" r="3" />
                              <circle cx="6" cy="12" r="3" />
                              <circle cx="18" cy="19" r="3" />
                              <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                              <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                            </svg>
                            {t('circleInvites.title')}
                          </button>
                        </Show>
                        <Show when={isOwnerOfSelectedCircle()}>
                          {/* A circle this page can't read names every member
                              "Member", so its owner couldn't tell whom they hand it to.
                              The item stays (disabled, focusable) with the reason. */}
                          <button
                            type="button"
                            role="menuitem"
                            class="context-menu-item"
                            aria-disabled={readableCircleName(selectedCircle()) === undefined ? 'true' : undefined}
                            aria-describedby={readableCircleName(selectedCircle()) === undefined ? transferWaitsId : undefined}
                            onClick={() => {
                              if (readableCircleName(selectedCircle()) === undefined) return;
                              chooseCircleAction(() => openCircleDialog(setShowTransferOwnershipModal));
                            }}
                          >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                              <path d="M2 5l4 9h12l4-9-6 5-4-6-4 6-6-5z" />
                              <line x1="6" y1="19" x2="18" y2="19" />
                            </svg>
                            {t('transferOwnership.title')}
                          </button>
                          <Show when={readableCircleName(selectedCircle()) === undefined}>
                            <span id={transferWaitsId} role="none" class="context-menu-note">{t('circles.transferWaitsForCircle')}</span>
                          </Show>
                        </Show>
                        <Show when={mayManageMembersOfSelectedCircle() || isOwnerOfSelectedCircle()}>
                          <div class="context-menu-divider" role="separator" />
                        </Show>
                        {/* A circle's name, reported by a member who didn't name it (its owner renames it instead).
                            It names nobody: any member may have sealed the name last. Not once Pingolin has hidden
                            the name: the neutral word is all that shows. */}
                        <Show when={!isOwnerOfSelectedCircle() && !getSelectedCircleObj()?.nameWithheld}>
                          <button
                            type="button"
                            role="menuitem"
                            class="context-menu-item"
                            onClick={() => chooseCircleAction(() => setReportSubject({
                              kind: 'circle',
                              circleId: selectedCircle(),
                              copyText: readableCircleName(selectedCircle()) ?? null,
                            }))}
                          >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                              <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" />
                              <line x1="4" y1="22" x2="4" y2="15" />
                            </svg>
                            {t('reports.reportCircleName')}
                          </button>
                        </Show>
                        <button type="button" role="menuitem" class="context-menu-item danger" onClick={() => chooseCircleAction(() => openCircleDialog(setShowEraseConfirm))}>
                          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M12 21s-6-5.5-6-10a6 6 0 0 1 12 0c0 4.5-6 10-6 10z" />
                            <line x1="9" y1="8" x2="15" y2="14" />
                            <line x1="15" y1="8" x2="9" y2="14" />
                          </svg>
                          {t('circles.eraseMine')}
                        </button>
                        <Show
                          when={isOwnerOfSelectedCircle()}
                          fallback={
                            <button type="button" role="menuitem" class="context-menu-item danger" onClick={() => chooseCircleAction(() => openCircleDialog(setShowLeaveConfirm))}>
                              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                                <polyline points="16 17 21 12 16 7" />
                                <line x1="21" y1="12" x2="9" y2="12" />
                              </svg>
                              {t('circles.leave')}
                            </button>
                          }
                        >
                          <button type="button" role="menuitem" class="context-menu-item danger" onClick={() => chooseCircleAction(() => openCircleDialog(setShowDeleteConfirm))}>
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                            </svg>
                            {t('circles.delete')}
                          </button>
                        </Show>
                      </div>
                    </Show>
                  </div>
                </div>
              </div>
              <div class="member-list">
                {/* Joined, but nobody this browser can show yet: the roster opens
                    once another member's app is online. An empty list would
                    read as "nobody is here". */}
                <Show when={memberListWaiting()}>
                  <p class="hint member-list-waiting" role="status">{t('circles.almostReadyBody')}</p>
                </Show>
                {/* The open circle's last positions read failed: said
                    where the times are read, until a read works again. */}
                <Show when={!!selectedCircle() && locationsStore.positionsFailedFor() === selectedCircle()}>
                  <p class="hint member-list-stale" role="status" data-testid="positions-stale">{t('circles.positionsStale')}</p>
                </Show>
                <For each={members()}>
                  {(member) => (
                    <>
                    <div
                      class="member-item"
                      title={memberSharingDetail(member) ?? undefined}
                      onClick={() => {
                        // Someone else not sharing with this circle: no marker
                        // to fly to, so the click shows why, under the row.
                        // Your own row flies to your marker as usual.
                        if (memberSharingDetail(member) !== null) {
                          setSharingNoteFor((id) => (id === member.id ? null : member.id));
                          return;
                        }
                        if (member.lat && member.lng && map) {
                          const area = memberArea(member);
                          if (area !== null) {
                            fitMemberArea(member, area);
                            return;
                          }
                          map.flyTo({ center: [member.lng, member.lat], zoom: 16 });
                        }
                      }}
                    >
                      {/* The same bubble the map draws for this member: same
                          picture or initials, and the live/offline colours the
                          marker builder uses, so the pin you are looking at
                          and
                          the row naming it visibly match. */}
                      <MemberAvatar
                        initials={memberInitials().get(member.id) ?? getInitials(member.name)}
                        picture={avatarsStore.pictureUrlOf(member.id)}
                        live={isLocationLive(member.locationTimestamp)}
                      />
                      <div class="member-info">
                        <h4>
                          {/* The row's action for a keyboard, as on the
                              circle card: its click reaches the row's onClick,
                              which shows the member on the map or opens why they
                              are not sharing. */}
                          <button
                            type="button"
                            class="member-select-btn"
                            aria-expanded={memberSharingDetail(member) !== null ? sharingNoteFor() === member.id : undefined}
                          >
                            {member.joining ? t('circles.memberJoining', { name: member.name }) : member.name}
                          </button>
                          {member.id === getCurrentUserId() && <span class="badge you">{t('circles.you')}</span>}
                        </h4>
                        <p>
                          {member.askedToUpdate
                            ? t('circles.memberAskedToUpdate', { name: member.name })
                            : memberSharingText(member) ?? memberLocationLine(member)}
                          {member.role === 'owner' && <span class="badge owner">{t('circles.owner')}</span>}
                          {member.role === 'admin' && <span class="badge admin">{t('circles.admin')}</span>}
                        </p>
                        {/* A minor decides who sees their location, member by
                            member: always here, never pointed at. */}
                        <Show when={authStore.user()?.minor && !sameId(member.id, getCurrentUserId())}>
                          <label class="member-location-choice" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={!member.sharing?.yourLocationHidden}
                              onChange={(e) => void chooseLocation(member.id, e.currentTarget.checked)}
                            />
                            {' '}{t('circles.seesYourLocation')}
                          </label>
                          <Show when={locationChoiceFailed() === member.id}>
                            <p class="error-message" role="alert">{t('locationChoice.saveFailed')}</p>
                          </Show>
                        </Show>
                      </div>
                      <button
                        class="icon-btn small"
                        onClick={(e) => {
                          e.stopPropagation();
                          viewMemberHistory(member.id);
                        }}
                        title={t('circles.viewMemberHistory')}
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <circle cx="12" cy="12" r="10" />
                          <polyline points="12 6 12 12 16 14" />
                        </svg>
                      </button>
                      {/* Safety-number check: this opens MemberDetailModal,
                          as the phone apps do from a
                          member's overflow menu. Hidden
                          for your own row (a safety
                          number is pairwise, and there is
                          no pair when both sides are you)
                          and for a member whose keys the
                          roster
                          hasn't served, where there is nothing to compute from. */}
                      <Show when={
                        member.id !== getCurrentUserId()
                        && member.sharingPublicKey
                        && member.signingPublicKey
                      }>
                        <button
                          class="icon-btn small"
                          onClick={(e) => {
                            e.stopPropagation();
                            setIdentityMember(member);
                          }}
                          title={t('circles.showIdentity')}
                        >
                          {/* A lock: what opens is the safety-number
                              check, and an info glyph would read as "about this
                              member" rather than "verify them". */}
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                          </svg>
                        </button>
                      </Show>
                      {/* Ask to take over the circle. On the owner's row,
                          because that is who the
                          request is about and who it
                          goes to.

                          Shown only while there is no live claim: once one
                          exists the panel above carries it, with refuse and
                          withdraw. Not gated on the viewer's cached role: the
                          server checks for admin and its refusal is what gets
                          shown, and a stale roster is the state a
                          circle with an absent owner drifts into. */}
                      <Show when={
                        rosterIsSelected()
                        && member.role === 'owner'
                        && !isOwnerOfSelectedCircle()
                        && !ownershipClaimsStore.claimFor(selectedCircle()!)
                      }>
                        <button
                          class="icon-btn small"
                          onClick={(e) => {
                            e.stopPropagation();
                            openOwnershipAsk();
                          }}
                          title={t('circles.askToTakeOver')}
                          aria-label={t('circles.askToTakeOver')}
                          data-testid="ask-ownership-claim"
                        >
                          {/* A crown with an arrow rising into it: claiming the
                              role, not handing it on. The section header's
                              plain crown is the owner-only transfer control, so
                              the two never appear together. */}
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 7l4 6h10l4-6-6 4-3-5-3 5-6-4z" />
                            <line x1="7" y1="17" x2="17" y2="17" />
                            <line x1="12" y1="22" x2="12" y2="19" />
                            <polyline points="9.5 20.5 12 18.5 14.5 20.5" />
                          </svg>
                        </button>
                      </Show>
                      {/* Promote / demote. Owner-only on the server. Without
                          it a circle run from a browser could not delegate
                          anything before its owner became unreachable.
                          Promoting grants rotation rights, which is what
                          removing a member and
                          re-keying both gate on. */}
                      <Show when={rosterIsSelected() && isOwnerOfSelectedCircle() && member.id !== getCurrentUserId() && roleChangesTakeEffectHere()}>
                        <button
                          class="icon-btn small"
                          onClick={(e) => {
                            e.stopPropagation();
                            void changeMemberRole(member.id, member.role === 'admin' ? 'member' : 'admin');
                          }}
                          title={member.role === 'admin' ? t('circles.demoteFromAdmin') : t('circles.promoteToAdmin')}
                          aria-label={member.role === 'admin' ? t('circles.demoteFromAdmin') : t('circles.promoteToAdmin')}
                        >
                          {/* A person with a gear: the control is about what
                              this member may do, and a star would read as
                              "favourite". The head fills in once they hold
                              the role. */}
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <circle cx="9" cy="7" r="4" fill={member.role === 'admin' ? 'currentColor' : 'none'} />
                            <path d="M3 21v-2a4 4 0 0 1 4-4h4" />
                            <circle cx="18" cy="16.5" r="3" />
                            <path d="M18 11v1.3M18 20.7V22M12.5 16.5h1.3M22.2 16.5h1.3M14.1 12.6l.9.9M21 19.5l.9.9M14.1 20.4l.9-.9M21 13.5l.9-.9" />
                          </svg>
                        </button>
                      </Show>
                      {/* Owner or admin; never yourself, never the owner (the server's
                          eject: "Cannot eject yourself", "The OWNER cannot be ejected"). */}
                      <Show when={rosterIsSelected() && mayManageMembersOfSelectedCircle() && member.id !== getCurrentUserId() && member.role !== 'owner'}>
                        <button
                          class="icon-btn small danger"
                          onClick={(e) => {
                            e.stopPropagation();
                            openRemoveConfirm(member.id);
                          }}
                          title={t('circles.removeMember')}
                        >
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </button>
                      </Show>
                      {/* Not on my own row. For everyone else the dot says what
                          this circle received: a recent fix of theirs came
                          out of it. My row is filled from my personal feed
                          (the circle poll drops rows naming me), and that
                          feed keeps flowing when I have paused this circle,
                          turned its real-time sharing off, or its own
                          uploads are failing. So a green "Sharing location
                          now" on it would claim something this page cannot
                          know. The row still shows when my device last
                          reported; whether a circle receives it is read
                          from
                          another member's screen, not from mine. */}
                      <Show
                        when={!sameId(member.id, getCurrentUserId())}
                        // Its space is kept, so my row's buttons stand in the
                        // same column as everyone else's.
                        fallback={<div class="status-dot" style={{ visibility: 'hidden' }} aria-hidden="true" />}
                      >
                        <div
                          class={`status-dot ${isRecentlySeen(member.locationTimestamp) ? '' : 'offline'}`}
                          role="img"
                          title={memberSharingText(member) ?? (isRecentlySeen(member.locationTimestamp) ? t('circles.statusSharingNow') : t('circles.statusNoRecentLocation'))}
                          aria-label={memberSharingText(member) ?? (isRecentlySeen(member.locationTimestamp) ? t('circles.statusSharingNow') : t('circles.statusNoRecentLocation'))}
                        />
                      </Show>
                    </div>
                    <Show when={sharingNoteFor() === member.id ? memberSharingDetail(member) : null}>
                      {(sentence) => <p class="member-sharing-note" role="status">{sentence()}</p>}
                    </Show>
                    {/* Making them an admin, kept until this browser catches up. */}
                    <PendingChangesFor
                      circleId={selectedCircle()!}
                      which={(c) => c.kind === 'promote' && String(c.inputs.userId).toLowerCase() === member.id.toLowerCase()}
                    />
                    </>
                  )}
                </For>
              </div>
            </div>
          </Show>
          {/* The menus scroll with the circles and members. Pinned in
              the footer they would take 288-296 px at rest (no member row visible
              on a phone), and with a panel open, all but the scroller's 104 px
              floor. */}
          <div class="sidebar-menu">
            {/* No "Notify my circle" here: raising one is phone-only. The web
                still receives them: see the notification centre and toasts. */}

            {/* Alert Rules */}
            <button
              class="settings-link"
              onClick={() => setShowSafetyRulesModal(true)}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3" />
                <line x1="1" y1="14" x2="7" y2="14" />
                <line x1="9" y1="8" x2="15" y2="8" />
                <line x1="17" y1="16" x2="23" y2="16" />
              </svg>
              {t('sidebar.safetyRules')}
            </button>

            <button
              class={`settings-link ${showPlacesList() ? 'active' : ''}`}
              onClick={() => {
                const opening = !showPlacesList();
                setShowPlacesList(opening);
                if (opening) {
                  setShowAlertsSection(false);
                  setShowTracksSettings(false);
                  placesStore.fetchPlaces();
                }
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                <circle cx="12" cy="10" r="3" />
              </svg>
              {t('places.title')}
              <svg class="chevron-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points={showPlacesList() ? "18 15 12 9 6 15" : "6 9 12 15 18 9"} />
              </svg>
            </button>
            {/* "+ New place" button: an entry point for
                creating a place by typing an address (no map tap
                required). Mirrors the Android Places tab + button.
                Always rendered when the section is open, so even users
                with zero places can find it. */}
            <Show when={showPlacesList()}>
              <button
                class="places-new-place-btn"
                onClick={() => setShowPlaceCreateModal(true)}
                type="button"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
                {t('places.newPlace')}
              </button>
            </Show>
            <Show when={showPlacesList() && filteredPlaces().length > 0}>
              <div class="places-section-panel">
                  <div class="places-quick-list" ref={placesListRef}>
                    <For each={filteredPlaces()}>
                      {(place) => (
                        <div
                          class={`place-quick-item ${placeDrag.draggingKey() === place.id ? 'dragging' : ''}`}
                          data-flip-key={place.id}
                          style="touch-action: pan-y"
                          onPointerDown={(e) => {
                            // Don't start a drag from the row's action buttons.
                            if ((e.target as HTMLElement).closest('.place-action-btn')) return;
                            placeDrag.start(e, place.id);
                          }}
                        >
                          {/* Drag handle */}
                          <div class="place-drag-handle">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                              <circle cx="9" cy="6" r="2" />
                              <circle cx="15" cy="6" r="2" />
                              <circle cx="9" cy="12" r="2" />
                              <circle cx="15" cy="12" r="2" />
                              <circle cx="9" cy="18" r="2" />
                              <circle cx="15" cy="18" r="2" />
                            </svg>
                          </div>
                          {/* Clickable area to zoom to place */}
                          <button
                            class="place-quick-main"
                            onClick={() => { if (placeDrag.didDrag()) return; zoomToPlace(place); }}
                          >
                            <span class="place-quick-icon" style={{ background: place.color || '#2196F3' }}>
                              {getPlaceIconEmoji(place.icon)}
                            </span>
                            {/* Stacked name + share badge. The badge sits
                                on its own line below the name so a long
                                place name can ellipsize cleanly without
                                being clipped by the badge sitting next
                                to it. wrap_via_circle is the recipient-
                                side hint set on envelope shares. */}
                            <span class="place-quick-text">
                              <span class="place-quick-name">{place.name}</span>
                              <Show when={place.wrapViaCircle}>
                                <span class="place-quick-shared-badge">{t('places.sharedBadge')}</span>
                              </Show>
                            </span>
                          </button>
                          {/* Action buttons */}
                          <div class="place-quick-actions">
                            {/* Edit is hidden on places another circle member
                                shared with this user: they don't own the
                                place's metadata, so editing it would either
                                fail or stomp the sharer's data. */}
                            <Show when={!place.wrapViaCircle}>
                              <button
                                class="place-action-btn"
                                onClick={(e) => { e.stopPropagation(); handleEditPlace(place.id); }}
                                title={t('contextMenu.editPlace')}
                              >
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                                </svg>
                              </button>
                            </Show>
                            <button
                              class={`place-action-btn ${placeAlertFor(place.id) ? 'has-alerts' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                openPlaceAlerts(place);
                              }}
                              title={placeAlertFor(place.id) ? t('placeAlerts.editAlert') : t('placeAlerts.createAlert')}
                              aria-label={placeAlertFor(place.id) ? t('placeAlerts.editAlert') : t('placeAlerts.createAlert')}
                            >
                              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                              </svg>
                            </button>
                            <button
                              class="place-action-btn"
                              onClick={(e) => { e.stopPropagation(); handleSetPlaceAsDestination(place); }}
                              title={t('destinations.createDestination')}
                            >
                              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <circle cx="12" cy="12" r="10" />
                                <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
              </div>
            </Show>
            <button
              class={`settings-link ${showTracksSettings() ? 'active' : ''}`}
              onClick={() => {
                const opening = !showTracksSettings();
                setShowTracksSettings(opening);
                if (opening) {
                  setShowAlertsSection(false);
                  setShowPlacesList(false);
                }
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
              {t('settings.trackSettings')}
              <svg class="chevron-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points={showTracksSettings() ? "18 15 12 9 6 15" : "6 9 12 15 18 9"} />
              </svg>
            </button>
            <Show when={showTracksSettings()}>
              <div class="settings-section-panel">
                {/* Display Name */}
                <div class="settings-quick-item">
                  <span class="settings-quick-label" id="display-name-label">{t('settings.displayName')}</span>
                  <Show
                    when={displayNameEditing()}
                    fallback={
                      /* A button, named "Display Name" + the name. */
                      <button type="button" class="settings-quick-value" aria-labelledby="display-name-label display-name-value" onClick={() => {
                        setDisplayNameDraft(displayName());
                        setDisplayNameEditing(true);
                      }}>
                        <span id="display-name-value">{displayName() || t('settings.noDisplayName')}</span>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                          <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                        </svg>
                      </button>
                    }
                  >
                    <div class="settings-quick-edit">
                      <input
                        type="text"
                        class="form-input form-input-sm"
                        /* A placeholder is not an accessible name: it disappears on
                           input and is not exposed as a label. */
                        aria-label={t('settings.displayName')}
                        placeholder={t('settings.displayNamePlaceholder')}
                        value={displayNameDraft()}
                        onInput={(e) => setDisplayNameDraft(e.currentTarget.value)}
                      />
                      {/* Cancel first, primary second, as in every
                          dialog in the
                          app.
                          */}
                      <div class="settings-quick-edit-actions">
                        <button
                          class="btn btn-secondary btn-xs"
                          onClick={() => {
                            setDisplayNameEditing(false);
                            setDisplayNameNotSaved(false);
                          }}
                        >
                          {t('common.cancel')}
                        </button>
                        <button
                          class="btn btn-primary btn-xs"
                          disabled={displayNameSaving()}
                          onClick={async () => {
                            const name = displayNameDraft().trim();
                            setDisplayNameSaving(true);
                            setDisplayNameNotSaved(false);
                            // Shown as saved only when it was: a refused or failed
                            // save leaves the field open.
                            const saved = await saveDisplayName(name);
                            if (saved) {
                              setDisplayName(name);
                              setDisplayNameEditing(false);
                            } else {
                              setDisplayNameNotSaved(true);
                            }
                            setDisplayNameSaving(false);
                          }}
                        >
                          {displayNameSaving() ? '...' : t('common.save')}
                        </button>
                      </div>
                      <Show when={displayNameNotSaved()}>
                        <p class="error-text" role="alert" data-testid="display-name-not-saved">{t('settings.displayNameNotSaved')}</p>
                      </Show>
                    </div>
                  </Show>
                </div>
                <div class="section-divider" />
                {/* Without the personal key in this tab there is nothing to save a photo with. */}
                <OwnPhotoSetting flow={ownPhoto} initials={getInitials(displayName() || t('circles.you'))} canChoose={hasSelfKey()} />
                <div class="section-divider" />
                {/* Theme Toggle: a button, so the keyboard and a screen reader reach it. */}
                <button type="button" class="settings-quick-item clickable" onClick={() => {
                  const newTheme = themeStore.isDark() ? 'light' : 'dark';
                  preferencesStore.setTheme(newTheme);
                }}>
                  <span class="settings-quick-label">{t('settings.theme')}</span>
                  <span class="settings-quick-value settings-quick-toggle">
                    <Show when={themeStore.isDark()} fallback={
                      <>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <circle cx="12" cy="12" r="5" />
                          <line x1="12" y1="1" x2="12" y2="3" />
                          <line x1="12" y1="21" x2="12" y2="23" />
                        </svg>
                        <span>{t('settings.lightMode')}</span>
                      </>
                    }>
                      <>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                        </svg>
                        <span>{t('settings.darkMode')}</span>
                      </>
                    </Show>
                  </span>
                </button>
                {/* Marker customization. A photo is drawn over the colour and the icon, so
                    these would do nothing while one is shown. */}
                <Show when={!avatarsStore.ownPictureUrl()}>
                  <div class="section-divider" />
                  <div class="marker-picker-section">
                    <button
                      type="button"
                      class="settings-quick-item clickable"
                      aria-expanded={colorPickerExpanded()}
                      onClick={() => setColorPickerExpanded(!colorPickerExpanded())}
                    >
                      <span class="settings-quick-label">{t('settings.markerColor')}</span>
                      <span class="marker-picker-preview">
                        <span
                          class="marker-color-swatch active"
                          aria-hidden="true"
                          style={{ background: markerColor() || '#6d4aff' }}
                        />
                        <span class="visually-hidden">{markerColorName(markerColor() || '#6d4aff')}</span>
                        <svg
                          class={`chevron ${colorPickerExpanded() ? 'rotated' : ''}`}
                          width="14" height="14" viewBox="0 0 24 24"
                          fill="none" stroke="currentColor" stroke-width="2"
                        >
                          <polyline points="6 9 12 15 18 9" />
                        </svg>
                      </span>
                    </button>
                    <Show when={colorPickerExpanded()}>
                      <div class="marker-picker-grid-container">
                        <div class="marker-color-grid">
                          <For each={MARKER_COLORS}>
                            {(color) => (
                              <button
                                type="button"
                                class={`marker-color-swatch ${markerColor() === color || (!markerColor() && color === '#6d4aff') ? 'active' : ''}`}
                                aria-label={markerColorName(color) ?? color}
                                aria-pressed={markerColor() === color || (!markerColor() && color === '#6d4aff')}
                                style={{ background: color }}
                                onClick={() => {
                                  setMarkerColor(color);
                                  saveMarkerPreferences(color, markerIcon());
                                  setColorPickerExpanded(false);
                                }}
                              />
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                  </div>
                  <div class="marker-picker-section">
                    <button
                      type="button"
                      class="settings-quick-item clickable"
                      aria-expanded={iconPickerExpanded()}
                      onClick={() => setIconPickerExpanded(!iconPickerExpanded())}
                    >
                      <span class="settings-quick-label">{t('settings.markerIcon')}</span>
                      <span class="marker-picker-preview">
                        <span class="marker-icon-option active" aria-hidden="true">
                          {(() => {
                            const currentIcon = MARKER_ICONS.find(i => i.id === (markerIcon() || 'initials'));
                            return currentIcon?.emoji || getInitials(displayName() || t('circles.you'));
                          })()}
                        </span>
                        <span class="visually-hidden">{MARKER_ICONS.find(i => i.id === (markerIcon() || 'initials'))?.label}</span>
                        <svg
                          class={`chevron ${iconPickerExpanded() ? 'rotated' : ''}`}
                          width="14" height="14" viewBox="0 0 24 24"
                          fill="none" stroke="currentColor" stroke-width="2"
                        >
                          <polyline points="6 9 12 15 18 9" />
                        </svg>
                      </span>
                    </button>
                    <Show when={iconPickerExpanded()}>
                      <div class="marker-picker-grid-container">
                        <div class="marker-icon-grid">
                          <For each={MARKER_ICONS}>
                            {(icon) => (
                              <button
                                type="button"
                                class={`marker-icon-option ${(markerIcon() === icon.id) || (!markerIcon() && icon.id === 'initials') ? 'active' : ''}`}
                                aria-label={icon.label}
                                aria-pressed={(markerIcon() === icon.id) || (!markerIcon() && icon.id === 'initials')}
                                onClick={() => {
                                  setMarkerIcon(icon.id);
                                  saveMarkerPreferences(markerColor(), icon.id);
                                  setIconPickerExpanded(false);
                                }}
                                title={icon.label}
                              >
                                {icon.emoji || getInitials(displayName() || t('circles.you'))}
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                  </div>
                </Show>
                {/* No "Location polling" choice: the map refreshes every 30 s
                    while it is on screen (lib/visibleRefresh). */}
                <div class="section-divider" />
                {/* Devices */}
                <button
                  class="section-item-btn"
                  onClick={() => setShowDevicesModal(true)}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
                    <line x1="12" y1="18" x2="12.01" y2="18" />
                  </svg>
                  <span>{t('sidebar.devices')}</span>
                </button>
                <div class="section-divider" />
                {/* My Encryption Keys: sits beside Devices because both are the
                    "Security & Devices" group on android/ios. */}
                <button
                  class="section-item-btn"
                  onClick={() => setShowMyKeysModal(true)}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M21 2l-9.6 9.6" />
                    <circle cx="7.5" cy="15.5" r="5.5" />
                    <path d="M15.5 7.5l3 3" />
                  </svg>
                  <span>{t('sidebar.myKeys')}</span>
                </button>
                <div class="section-divider" />
                {/* Privacy zones: one list for the account,
                    the same one the phones apply. */}
                <button
                  class="section-item-btn"
                  onClick={() => {
                    setPrivacyZoneStartAt(null);
                    setShowPrivacyZonesModal(true);
                  }}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="12" r="9" stroke-dasharray="3 3" />
                    <circle cx="12" cy="12" r="2.5" />
                  </svg>
                  <span>{t('privacyZones.title')}</span>
                </button>
                <div class="section-divider" />
                {/* Blocked people: who may not invite this
                    person to a circle. */}
                <button
                  class="section-item-btn"
                  onClick={() => setShowBlockedPeopleModal(true)}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="12" r="9" />
                    <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
                  </svg>
                  <span>{t('blockedPeople.title')}</span>
                </button>
                <div class="section-divider" />
                {/* Export Data */}
                <button
                  class="section-item-btn"
                  onClick={() => setShowExportModal(true)}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                  <span>{t('export.title')}</span>
                </button>
              </div>
            </Show>
            <a
              href={getSafeAuthUiUrl()}
              target="_blank"
              rel="noopener noreferrer"
              class="account-settings-link"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                <circle cx="12" cy="7" r="4" />
              </svg>
              {t('sidebar.accountSettings')}
              <svg class="external-link-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                <polyline points="15 3 21 3 21 9" />
                <line x1="10" y1="14" x2="21" y2="3" />
              </svg>
            </a>
            {/* Support by its name, last of the menus, right above the account
                row: a glyph in that row would be named only by a title, which a
                touch screen never shows. */}
            <button type="button" class="settings-link" onClick={() => setShowSupportModal(true)}>
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="10" />
                <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              {t('sidebar.support')}
            </button>
          </div>
        </div>
        <div class="sidebar-scroll-cue">
          <button
            type="button"
            class="sidebar-scroll-more"
            title={t('sidebar.moreBelow')}
            aria-label={t('sidebar.moreBelow')}
            onClick={() => {
              const el = sidebarContentRef;
              if (el) el.scrollBy({ top: Math.max(120, el.clientHeight * 0.6), behavior: 'smooth' });
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
        </div>
        </div>

        <div class="sidebar-footer">
          {/* Only the account row stays pinned. Alert Rules, Places,
              Track Settings and Account Settings scroll with the circles and
              members above (the end of .sidebar-content). */}
          {/* Account deletion is in the Account Settings page (auth service) */}
          <div class="user-row">
            <div class="user-info">
              <div class="user-avatar">
                <Show when={avatarsStore.ownPictureUrl()} fallback={user ? getInitials(user.email) : 'U'}>
                  {(src) => <img class="avatar-picture" src={src()} alt="" />}
                </Show>
              </div>
              {/* Truncated by CSS; the title adds the cut-off part, it doesn't repeat it. */}
              <div class="user-details" title={user?.email}>
                {user?.email || t('sidebar.userFallback')}
              </div>
            </div>
            {/* Sign out by its name: its visible words are its name, no title. */}
            <button type="button" class="signout-btn" onClick={handleLogout}>
              <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <polyline points="16 17 21 12 16 7" />
                <line x1="21" y1="12" x2="9" y2="12" />
              </svg>
              <span>{t('auth.signOut')}</span>
            </button>
          </div>
          {/* The policy and terms, from inside the product; the policy's US notice beside it (11 CCR 7012(f)).
              The legal notice (Impressum, DDG section 5) after them, one tap from anywhere in the app; then the
              regional information page, in the language shown (Australia's online safety codes, India's
              Grievance Officer: lib/legalLinks). */}
          <nav class="legal-links" aria-label={t('sidebar.privacyPolicy') + ', ' + t('sidebar.usPrivacyNotice') + ', ' + t('sidebar.terms') + ', ' + t('sidebar.legalNotice') + ', ' + t('sidebar.regionalInformation') + ', ' + t('sidebar.openSourceLicenses')}>
            <a href={legal().privacy} target="_blank" rel="noopener noreferrer">{t('sidebar.privacyPolicy')}</a>
            <span aria-hidden="true">·</span>
            <a href={legal().usPrivacyNotice} target="_blank" rel="noopener noreferrer">{t('sidebar.usPrivacyNotice')}</a>
            <span aria-hidden="true">·</span>
            <a href={legal().terms} target="_blank" rel="noopener noreferrer">{t('sidebar.terms')}</a>
            <span aria-hidden="true">·</span>
            <a href={legal().legalNotice} target="_blank" rel="noopener noreferrer">{t('sidebar.legalNotice')}</a>
            <span aria-hidden="true">·</span>
            <a href={regionalInformationUrl(locale())} target="_blank" rel="noopener noreferrer">{t('sidebar.regionalInformation')}</a>
            <span aria-hidden="true">·</span>
            <a href={licensesUrl(locale())} target="_blank" rel="noopener noreferrer">{t('sidebar.openSourceLicenses')}</a>
          </nav>
        </div>
      </aside>

      {/* SOS is phone-only, not shown on web */}

      {/* Address-search bar, toggled from the top-right map control. The
          input is bound to the same `useMapSearch` hook that drives the
          marker + bottom location panel; picking a result drops a pin
          and behaves like a deliberate map tap. */}
      <Show when={searchBarVisible()}>
        <div class="map-search-container">
          <div class="map-search-input-wrapper">
            <svg class="search-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              ref={searchInputEl}
              type="text"
              class="map-search-input"
              placeholder={t('map.searchPlaceholder')}
              value={mapSearch.searchQuery()}
              onInput={(e) => mapSearch.debouncedSearch(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSearchBarVisible(false);
                  mapSearch.clearSearch();
                } else if (e.key === 'Enter') {
                  // Search now; typing searches by itself after a short pause
                  // (hooks/useMapSearch).
                  e.preventDefault();
                  mapSearch.handleSearch(mapSearch.searchQuery());
                }
              }}
            />
            <Show when={mapSearch.searchQuery()}>
              <button
                class="search-clear-btn"
                onClick={() => {
                  mapSearch.clearSearch();
                  searchInputEl?.focus();
                }}
                title={t('common.clear')}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </Show>
            {/* The × (clear) and this ‹ (hide the bar) are different actions and
                sit side by side, so either could be pressed for
                the other. The × only renders when there is text;
                this one carries a divider so the pair reads as
                two
                controls rather than one pill. */}
            <button
              class="search-clear-btn search-collapse-btn"
              onClick={() => {
                setSearchBarVisible(false);
                mapSearch.clearSearch();
              }}
              title={t('common.close')}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
          </div>

          <Show when={mapSearch.showSearchResults() && mapSearch.searchResults().length > 0}>
            <div class="search-results-dropdown">
              {/* Rows found farther away (lib/geocoding/farther.ts): headed so, each with its distance from the map. */}
              <Show when={mapSearch.farther()}>
                <div role="heading" aria-level="3" style={{ padding: '10px 16px 4px', color: 'var(--text-muted)', 'font-size': '12px', 'font-weight': '600' }}>
                  {t('map.fartherAway')}
                </div>
              </Show>
              <For each={mapSearch.searchResults()}>
                {(result) => {
                  // Two-line layout so address rows show their locality
                  // (city, state) the same way POI rows do via the
                  // worker-built `text`: "900 East 11th Street" beside
                  // "The White Horse, Austin, TX". The primary line is
                  // the street/POI name; secondary is the locality.
                  //
                  // POI text from the worker already includes the
                  // locality (e.g. "The White Horse, Austin, TX"), so
                  // for POIs we surface `name` as primary to avoid
                  // duplicating the city in both lines. City rows
                  // (synthesized in useMapSearch) use the same split.
                  const isPoi = result.resultType === 'poi' || result.resultType === 'city';
                  const primary = isPoi && result.name ? result.name : result.text;
                  const localityParts = [result.city, result.state, result.country]
                    .filter((s): s is string => Boolean(s && s.length > 0));
                  // De-dupe the locality vs the primary line: for
                  // city-typed rows the name is already the city, and
                  // "Austin" + "Austin, TX, US" would say it twice.
                  const filteredLocality = localityParts.filter(
                    (p) => p.toLowerCase() !== primary.toLowerCase(),
                  );
                  // A place's street leads the secondary line, as it does in
                  // PlaceCreateModal: "star" near a town centre returns
                  // several rows named "Starbucks" in the same city, and
                  // without the street they are the same row twice.
                  const place =
                    result.resultType === 'poi' && result.address
                      ? [result.address, filteredLocality.join(', ')].filter(Boolean).join(' · ')
                      : filteredLocality.join(', ');
                  // A row found farther away says how far from the map it is: miles where people count in them.
                  const centre = mapSearch.farther() ? map?.getCenter() : undefined;
                  const away = centre
                    ? formatDistance(
                        haversineDistance(centre.lat, centre.lng, result.lat, result.lng),
                        ['US', 'LR', 'MM'].includes(homeCountry() ?? ''),
                      )
                    : '';
                  const secondary = [place, away].filter(Boolean).join(' · ');
                  return (
                    <button
                      class="search-result-item"
                      onClick={() => {
                        mapSearch.selectSearchResult(result, map ?? null);
                        setSearchBarVisible(false);
                      }}
                    >
                      <div class="search-result-text">
                        <div class="search-result-primary">{primary}</div>
                        <Show when={secondary.length > 0}>
                          <div class="search-result-secondary">
                            {secondary}
                          </div>
                        </Show>
                      </div>
                    </button>
                  );
                }}
              </For>
              {/* The area on screen, held back on a metered connection:
                  offered, never loaded unasked. */}
              <Show when={mapSearch.areaHeldBack()}>
                <button type="button" class="search-result-item" onClick={() => mapSearch.searchArea(mapSearch.searchQuery())}>
                  <div class="search-result-text">
                    <div class="search-result-primary">{t('map.searchAreaMetered')}</div>
                  </div>
                </button>
              </Show>
            </div>
          </Show>

          <Show when={mapSearch.isSearching()}>
            <div class="search-results-dropdown" style={{ padding: '14px 16px', color: 'var(--text-muted)' }}>
              {t(mapSearch.searchingFarther() ? 'map.searchingFarther' : 'map.searching')}
            </div>
          </Show>

          <Show
            when={
              !mapSearch.isSearching() &&
              mapSearch.showSearchResults() &&
              mapSearch.searchResults().length === 0 &&
              mapSearch.searchQuery().trim().length > 0
            }
          >
            {/* Nothing found, or, when the geocoder couldn't start, that
                the search can't run, never "Searching…" for ever. The wider
                search runs by itself, so no line
                sends people to Enter for it. */}
            <div class="search-results-dropdown" role="status" style={{ padding: '14px 16px', color: 'var(--text-muted)' }}>
              {/* "yet" while the area on screen is held back: the row under it says what is left. */}
              {mapSearch.unavailable()
                ? t(knownOffline() ? 'map.searchOffline' : 'map.searchUnavailable')
                : t(mapSearch.areaHeldBack() || mapSearch.fartherHeldBack() ? 'map.noPlacesFoundYet' : 'map.noPlacesFound')}
              <Show when={mapSearch.areaHeldBack()}>
                <button type="button" class="search-result-item" onClick={() => mapSearch.searchArea(mapSearch.searchQuery())}>
                  <div class="search-result-text">
                    <div class="search-result-primary">{t('map.searchAreaMetered')}</div>
                  </div>
                </button>
              </Show>
              {/* Farther away on a metered connection: offered, never loaded unasked (lib/geocoding/farther.ts), once the
                  area on screen has been searched: one row at a time. */}
              <Show when={mapSearch.fartherHeldBack() && !mapSearch.areaHeldBack()}>
                <button type="button" class="search-result-item" onClick={() => mapSearch.searchFarther(mapSearch.searchQuery())}>
                  <div class="search-result-text">
                    <div class="search-result-primary">{t('map.searchFartherMetered')}</div>
                  </div>
                </button>
              </Show>
            </div>
          </Show>
        </div>
      </Show>

      {/* Map controls (right side) */}
      <div class="map-controls">
        {/* Search button, toggles the map-search-container above */}
        <button
          class={`map-control-btn ${searchBarVisible() ? 'active' : ''}`}
          onClick={() => {
            const next = !searchBarVisible();
            setSearchBarVisible(next);
            if (next) {
              // Defer focus until the input is in the DOM.
              setTimeout(() => searchInputEl?.focus(), 0);
            } else {
              // Closed as by Escape or the bar's own close: a search still
              // pending after the pause would run, unseen (and on the server
              // path spend a token).
              mapSearch.clearSearch();
            }
          }}
          title={t('map.searchAddress')}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
        </button>

        <button
          class="map-control-btn"
          onClick={centerOnMembers}
          title={t('map.centerOnMembers')}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>

        {/* Compass button */}
        <button
          class={`map-control-btn compass-btn ${Math.abs(mapBearing()) > 0.5 ? 'rotated' : ''}`}
          onClick={() => {
            if (map) {
              map.easeTo({ bearing: 0, pitch: 0, duration: 300 });
            }
          }}
          title={t('map.resetNorth')}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            style={{ transform: `rotate(${-mapBearing()}deg)`, transition: 'transform 0.1s ease-out' }}
          >
            <polygon points="12 2 19 21 12 17 5 21 12 2" fill="currentColor" stroke="none" />
          </svg>
        </button>

        {/* Layer filter button */}
        <div class="layer-filter-container">
          <button
            class={`map-control-btn ${mapLayers.showLayerFilter() ? 'active' : ''}`}
            onClick={() => mapLayers.setShowLayerFilter(!mapLayers.showLayerFilter())}
            title={t('map.layerFilter')}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
            </svg>
          </button>

          <Show when={mapLayers.showLayerFilter()}>
            <div class="layer-filter-dropdown">
              <div class="layer-filter-header">{t('map.mapFeatures')}</div>
              <For each={FEATURE_CATEGORIES}>
                {(category) => (
                  <label class="layer-filter-item">
                    <input
                      type="checkbox"
                      checked={mapLayers.featureVisibility()[category.id] ?? true}
                      onChange={() => mapLayers.toggleFeatureCategory(category.id)}
                    />
                    <span>{t(category.nameKey)}</span>
                  </label>
                )}
              </For>
            </div>
          </Show>
        </div>

      </div>

      {/* Context Menu */}
      <Show when={contextMenuPosition() && contextMenuType()}>
        <div
          class="context-menu"
          style={{
            position: 'fixed',
            left: `${contextMenuPosition()!.x}px`,
            top: `${contextMenuPosition()!.y}px`,
          }}
        >
          <Show when={contextMenuType() === 'map'}>
            <button class="context-menu-item" onClick={handleContextAddPlace}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                <circle cx="12" cy="10" r="3" />
              </svg>
              {t('contextMenu.addPlaceHere')}
            </button>
            <button class="context-menu-item" onClick={handleContextPrivacyZone}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="9" stroke-dasharray="3 3" />
                <circle cx="12" cy="12" r="2.5" />
              </svg>
              {t('privacyZones.makeHere')}
            </button>
            <button class="context-menu-item" onClick={handleContextShareDestination}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="18" cy="5" r="3" />
                <circle cx="6" cy="12" r="3" />
                <circle cx="18" cy="19" r="3" />
                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
              </svg>
              {t('contextMenu.shareDestination')}
            </button>
            <div class="context-menu-divider" />
            <button class="context-menu-item" onClick={handleCopyAddress}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              {t('contextMenu.copyAddress')}
            </button>
          </Show>

          <Show when={contextMenuType() === 'member'}>
            <button class="context-menu-item" onClick={handleViewMemberHistory}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
              {t('contextMenu.viewHistory')}
            </button>
          </Show>

          <Show when={contextMenuType() === 'place'}>
            <button class="context-menu-item" onClick={handleContextEditPlace}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
              </svg>
              {t('contextMenu.editPlace')}
            </button>
            <div class="context-menu-divider" />
            <button class="context-menu-item danger" onClick={handleContextDeletePlace}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
              </svg>
              {t('contextMenu.deletePlace')}
            </button>
          </Show>
        </div>
      </Show>

      {/* Create Circle Modal */}
      <Show when={showCreateModal()}>
        <CreateCircleModal
          onClose={() => setShowCreateModal(false)}
          onSuccess={(circleId) => {
            listReads.joined();
            fetchCircles();
            setSelectedCircle(circleId);
          }}
        />
      </Show>


      {/* The guardian detail. With the other dialogs, outside .map-wrapper:
          inside it, its overlay (1000) would rank under the open sidebar (110),
          and the line opens it from the sidebar too. */}
      <Show when={showGuardianDetail()}>
        <div class="modal-overlay" onClick={() => setShowGuardianDetail(false)}>
          <Dialog class="modal guardian-managed-modal" labelledBy="guardian-detail-title" onEscape={() => setShowGuardianDetail(false)}>
            <h3 id="guardian-detail-title">{t('guardian.detailTitle')}</h3>
            <p>{t('guardian.detailWhat')}</p>
            <p>{t('guardian.detailNoSignal')}</p>
            <p>{t('guardian.detailEighteen')}</p>
            <Show when={handoverDue()}>
              <p class="guardian-handover-note">{t('guardian.handoverDetail')}</p>
            </Show>
            <p>{t('guardian.detailReport')}</p>
            <div class="modal-actions">
              <button class="btn primary" onClick={() => setShowGuardianDetail(false)}>
                {t('circles.gotIt')}
              </button>
            </div>
          </Dialog>
        </div>
      </Show>

      {/* Leave Circle Confirmation Modal */}
      <Show when={showLeaveConfirm()}>
        <div class="modal-overlay" onClick={() => { setShowLeaveConfirm(false); setLeaveError(null); setEraseOnLeave(false); }}>
          <Dialog class="modal" labelledBy="leave-circle-title" onEscape={() => { setShowLeaveConfirm(false); setLeaveError(null); setEraseOnLeave(false); }}>
            <h3 id="leave-circle-title">{t('circles.leave')}</h3>
            <p>{t('circles.leaveConfirmIn', { circle: readableCircleName(dialogCircle()) ?? t('circles.thisCircle') })}</p>
            <Show
              when={!isChildAccount()}
              fallback={<p class="hint-text">{t('circles.leaveChildErased')}</p>}
            >
              <label class="toggle-row">
                <input type="checkbox" checked={eraseOnLeave()} onChange={(e) => setEraseOnLeave(e.currentTarget.checked)} />
                <span>{t('circles.leaveAlsoErase')}</span>
              </label>
            </Show>
            <Show when={leaveError()}>
              <p class="error-text">{leaveError()}</p>
            </Show>
            <div class="modal-actions">
              <button class="btn secondary" onClick={() => { setShowLeaveConfirm(false); setLeaveError(null); }}>
                {t('circles.cancel')}
              </button>
              <button
                class="btn danger"
                onClick={leaveCircle}
                disabled={isLeaving()}
              >
                {isLeaving() ? t('circles.leaving') : t('circles.leave')}
              </button>
            </div>
          </Dialog>
        </div>
      </Show>

      {/* Delete My Locations Confirmation Modal */}
      <Show when={showEraseConfirm()}>
        <div class="modal-overlay" onClick={() => { setShowEraseConfirm(false); setEraseError(null); }}>
          <Dialog class="modal" labelledBy="erase-locations-title" onEscape={() => { setShowEraseConfirm(false); setEraseError(null); }}>
            <h3 id="erase-locations-title">{t('circles.eraseTitle')}</h3>
            <p>{t('circles.eraseBody')}</p>
            <Show when={eraseError()}>
              <p class="error-text">{eraseError()}</p>
            </Show>
            <div class="modal-actions">
              <button class="btn secondary" onClick={() => { setShowEraseConfirm(false); setEraseError(null); }}>
                {t('circles.cancel')}
              </button>
              <button class="btn danger" onClick={eraseMyLocations} disabled={isErasing()}>
                {t('circles.eraseConfirm')}
              </button>
            </div>
          </Dialog>
        </div>
      </Show>

      {/* Delete Circle Confirmation Modal */}
      <Show when={showDeleteConfirm()}>
        <div class="modal-overlay" onClick={() => { setShowDeleteConfirm(false); setDeleteCircleError(null); }}>
          <Dialog class="modal" labelledBy="delete-circle-title" onEscape={() => { setShowDeleteConfirm(false); setDeleteCircleError(null); }}>
            <h3 id="delete-circle-title">{t('circles.delete')}</h3>
            <p>{t('circles.deleteConfirmIn', { circle: readableCircleName(dialogCircle()) ?? t('circles.thisCircle') })}</p>
            <Show when={deleteCircleError()}>
              <p class="error-text">{deleteCircleError()}</p>
            </Show>
            <div class="modal-actions">
              <button class="btn secondary" onClick={() => { setShowDeleteConfirm(false); setDeleteCircleError(null); }}>
                {t('circles.cancel')}
              </button>
              <button
                class="btn danger"
                onClick={deleteCircle}
                disabled={isDeletingCircle()}
              >
                {isDeletingCircle() ? t('circles.deleting') : t('circles.delete')}
              </button>
            </div>
          </Dialog>
        </div>
      </Show>

      {/* Invite Member Modal */}
      {/* keyed: the callback receives a non-null snapshot of the circle id,
          so the modal's computations can't observe selectedCircle()→null
          (circle deleted / deselected by a background refresh) before
          <Show> disposes the subtree. The non-keyed form throws an
          uncaught TypeError on close. */}
      <Show when={showInviteModal() && dialogCircle()} keyed>
        {(circleId) => (
          <InviteModal
            circleId={circleId}
            // Only a name this browser actually decrypted travels in the
            // invite's clear text, never the "Locked circle" placeholder.
            circleName={readableCircleName(circleId)}
            onClose={() => setShowInviteModal(false)}
          />
        )}
      </Show>

      {/* Shown after a removal that could not re-key. The words are the
          server's, so web, Android and iPhone cannot drift into three
          different accounts of what just happened. */}
      <Show when={removeWarning()}>
        <div class="modal-overlay" onClick={() => { setRemoveWarning(null); setRemovedLine(null); }}>
          <Dialog class="modal" labelledBy="removed-without-rotate-title" onEscape={() => { setRemoveWarning(null); setRemovedLine(null); }}>
            <h3 id="removed-without-rotate-title">{t('circles.removedWithoutRotateTitle')}</h3>
            <Show when={removedLine() && removedLine() !== removeWarning()}>
              <p data-testid="removed-line">{removedLine()}</p>
            </Show>
            <p>{removeWarning()}</p>
            <div class="modal-actions">
              <button class="btn btn-primary" onClick={() => { setRemoveWarning(null); setRemovedLine(null); }}>{t('circles.gotIt')}</button>
            </div>
          </Dialog>
        </div>
      </Show>

      <Show when={confirmSignOut()}>
        <div class="modal-overlay" onClick={() => setConfirmSignOut(false)}>
          <Dialog class="modal" labelledBy="sign-out-title" onEscape={() => setConfirmSignOut(false)}>
            <h3 id="sign-out-title">{t('auth.signOut')}</h3>
            <p data-testid="sign-out-pending">{t('pending.signOut', { n: pendingChangesStore.count() })}</p>
            <div class="modal-actions">
              <button class="btn secondary" onClick={() => setConfirmSignOut(false)}>{t('circles.cancel')}</button>
              <button class="btn danger" onClick={() => void handleLogout()}>{t('auth.signOut')}</button>
            </div>
          </Dialog>
        </div>
      </Show>

      {/* The crop screen for a chosen photo. keyed: another photo starts over. */}
      <Show when={ownPhoto.photo()} keyed>
        {(photo) => (
          <AvatarCropModal
            photo={photo}
            saving={ownPhoto.saving()}
            error={ownPhoto.problem() ? t(OWN_PHOTO_TEXT_KEY[ownPhoto.problem()!]) : null}
            onSave={(rect) => void ownPhoto.save(rect)}
            onCancel={() => ownPhoto.cancel()}
          />
        )}
      </Show>

      <Show when={ownPhoto.asking()}>
        <div class="modal-overlay" onClick={() => ownPhoto.keep()}>
          <Dialog class="modal" labelledBy="remove-photo-title" onEscape={() => ownPhoto.keep()}>
            <h3 id="remove-photo-title">{t('photo.removeTitle')}</h3>
            <p>{t('photo.removeBody')}</p>
            <Show when={ownPhoto.notRemoved()}>
              <div class="photo-error" role="alert">{t('photo.notRemoved')}</div>
            </Show>
            <div class="modal-actions">
              <button class="btn secondary" disabled={ownPhoto.removing()} onClick={() => ownPhoto.keep()}>
                {t('common.cancel')}
              </button>
              <button class="btn danger" disabled={ownPhoto.removing()} onClick={() => void ownPhoto.remove()}>
                {t('photo.removeConfirm')}
              </button>
            </div>
          </Dialog>
        </div>
      </Show>

      {/* Remove Member Confirmation Modal */}
      <Show when={showRemoveConfirm()}>
        <div class="modal-overlay" onClick={() => setShowRemoveConfirm(null)}>
          <Dialog class="modal" labelledBy="remove-member-title" onEscape={() => setShowRemoveConfirm(null)}>
            <h3 id="remove-member-title">{t('circles.removeMember')}</h3>
            {/* Their name only when this page opened it, never the "Member" stand-in (the unnamed lines). */}
            <p>
              {(() => {
                const member = members().find((m) => sameId(m.id, showRemoveConfirm()));
                const circle = readableCircleName(dialogCircle()) ?? t('circles.thisCircle');
                return member?.nameKnown
                  ? t('circles.removeConfirmFrom', { name: member.name, circle })
                  : t('circles.removeConfirmUnnamed', { circle });
              })()}
            </p>
            <Show when={removeError()}>
              <p class="modal-error">{removeError()}</p>
            </Show>
            <div class="modal-actions">
              <button class="btn secondary" onClick={() => { setRemoveError(null); setShowRemoveConfirm(null); }}>
                {t('circles.cancel')}
              </button>
              <button
                class="btn danger"
                onClick={() => {
                  const memberId = showRemoveConfirm();
                  if (memberId) removeMember(memberId);
                }}
                disabled={isRemoving()}
              >
                {isRemoving() ? t('circles.removing') : removeError() ? t('circles.retry') : t('circles.removeMember')}
              </button>
            </div>
          </Dialog>
        </div>
      </Show>

      {/* Privacy Settings Modal */}
      {/* keyed: see InviteModal above */}
      <Show when={showPrivacyModal() && dialogCircle()} keyed>
        {(circleId) => (
          <PrivacySettingsModal
            circleId={circleId}
            members={dialogMembers()}
            onClose={() => {
              setShowPrivacyModal(false);
              // A pause or a switch changed here shows on my own row at once,
              // not at the next refresh (the others see it at theirs).
              if (membersCircleId() === circleId) {
                void refreshSharingStatuses(circleId).catch((err) => console.warn('[MapView] sharing status refresh failed:', errorLine(err)));
              }
            }}
          />
        )}
      </Show>

      {/* Notification Center */}
      <Show when={showNotificationCenter()}>
        <NotificationCenter
          onClose={() => setShowNotificationCenter(false)}
          onNavigate={(n) => {
            // An invitation's row opens Received Invites, which reads them on
            // open; there is no circle of yours to go to yet.
            if (n.notificationType === 'circle_invite') {
              setShowReceivedInvitesModal(true);
              return;
            }
            // Only a circle this person is still in: a row about one deleted
            // since, or one they were removed from, opens nothing.
            const circleId = listedCircle(n.circleId, circles().map((c) => c.id));
            if (n.circleId && !circleId) return;
            if (circleId) setSelectedCircle(circleId);
            // "Needs attention": where they were when they asked.
            const sosId = n.metadata?.sos_id;
            if (n.notificationType === 'sos_alert' && typeof sosId === 'string') needsAttentionStore.requestFocus(sosId);
            // A destination notification names the row it is about, so take the
            // user to it instead of just to the circle. Selecting the circle
            // above triggers the fetch; wait for the row to land rather than
            // assume it is already cached, and unhide it, since the user is
            // asking to see it.
            const destId = n.metadata?.destination_id;
            if (typeof destId === 'string' && destId && n.circleId) {
              void (async () => {
                const list = await destinationsStore.fetchCircleDestinations(n.circleId!);
                const dest = list.find(d => d.id === destId);
                if (!dest?.location) return;
                unhideDestination(destId);
                map?.flyTo({ center: [dest.location.lng, dest.location.lat], zoom: 15 });
              })();
            }
          }}
        />
      </Show>

      {/* Place Create Modal: address-search step before opening
          PlaceEditModal. Mirrors the Android create-place dialog.
          Only opened from the sidebar's "+ New place" button; the
          existing map-tap and context-menu flows still go straight
          to PlaceEditModal with their pre-resolved location. */}
      <PlaceCreateModal
        isOpen={showPlaceCreateModal()}
        onClose={() => setShowPlaceCreateModal(false)}
        userLocation={ownPosition()}
        mapFocus={(() => {
          const c = map?.getCenter();
          return c && isFinite(c.lat) && isFinite(c.lng) ? { lat: c.lat, lng: c.lng } : undefined;
        })()}
        onPicked={(loc) => {
          setShowPlaceCreateModal(false);
          handleCreatePlace(loc);
        }}
        onPickOnMap={() => {
          // "Pick on map" closes the modal and leaves the user to the
          // map-tap → location-details-panel → "Add to Places" flow.
          // Toast the hint, or the button would seem to do nothing.
          setShowPlaceCreateModal(false);
          notificationsStore.showToast(t('places.pickOnMapHint'), undefined, 'info');
        }}
      />

      {/* Place Edit Modal */}
      <PlaceEditModal
        isOpen={showPlaceEditModal()}
        onClose={handleClosePlaceEditModal}
        selectedCircleId={selectedCircle()}
        selectedCircleName={circles().find(c => c.id === selectedCircle())?.name || null}
        userId={authStore.user()?.id || null}
        initialLocation={placeEditInitialLocation()}
        editingPlace={placeEditingPlace()}
        onSaved={handlePlaceSaved}
        members={members().map(m => ({
          id: m.id,
          displayName: m.name,
          nameKnown: m.nameKnown,
        }))}
        circles={circles().map(c => ({ id: c.id, name: c.name }))}
        circlesComplete={circleListComplete()}
        userLocation={ownPosition()}
        onPickOnMap={() => {
          // On a phone the open sidebar covers the map.
          if (window.matchMedia('(max-width: 768px)').matches) setSidebarOpen(false);
          setPickingPlaceSpot(true);
        }}
        pickingOnMap={pickingPlaceSpot()}
        pickedOnMap={pickedPlaceSpot()}
      />
      <Show when={showPlaceEditModal() && pickingPlaceSpot()}>
        <div class="place-spot-bar" role="status">
          <span class="place-spot-bar-text">{t('common.labelColon', { label: t('places.pickOnMap') })} {placeEditingPlace()?.name}</span>
          <button type="button" class="btn btn-secondary btn-sm" onClick={cancelPlaceSpot}>{t('common.cancel')}</button>
        </div>
      </Show>

      {/* Place Alert Modal: create or edit */}
      <PlaceAlertModal
        isOpen={showPlaceAlertModal()}
        onClose={() => {
          setShowPlaceAlertModal(false);
          setPlaceAlertEditingAlert(null);
          setPlaceAlertSelectedPlace(null);
        }}
        place={placeAlertSelectedPlace() ? {
          id: placeAlertSelectedPlace()!.id,
          name: placeAlertSelectedPlace()!.name,
          circleId: placeAlertSelectedPlace()!.circleId,
        } : null}
        members={members().map(m => ({
          id: m.id,
          displayName: m.name,
        }))}
        editingAlert={placeAlertEditingAlert()}
        onSuccess={() => {
          setShowPlaceAlertModal(false);
          setPlaceAlertEditingAlert(null);
          setPlaceAlertSelectedPlace(null);
        }}
      />

      {/* Safety Rules Modal */}
      <SafetyRulesModal
        isOpen={showSafetyRulesModal()}
        onClose={() => setShowSafetyRulesModal(false)}
        circles={circles()}
        members={members().map(m => ({
          id: m.id,
          displayName: m.name,
        }))}
        currentUserId={authStore.user()?.id || null}
        onViewEvents={() => {
          setShowSafetyRulesModal(false);
          setShowAlertEventsModal(true);
        }}
      />

      {/* Member identity / safety number. keyed so switching members rebuilds
          the modal: its "verified" signal is read from storage at creation. */}
      <Show when={identityMember()} keyed>
        {(m) => (
          <MemberDetailModal
            circleId={selectedCircle()!}
            userId={m.id}
            memberName={m.name}
            sharingPubkeyHex={m.sharingPublicKey}
            signingPubkeyHex={m.signingPublicKey}
            initials={memberInitials().get(m.id) ?? getInitials(m.name)}
            live={isRecentlySeen(members().find((x) => x.id === m.id)?.locationTimestamp)}
            onClose={() => setIdentityMember(null)}
          />
        )}
      </Show>

      <Show when={reportSubject()} keyed>
        {(subject) => <ReportModal subject={subject} onClose={() => setReportSubject(null)} />}
      </Show>

      {/* My Encryption Keys Modal */}
      <MyKeysModal
        isOpen={showMyKeysModal()}
        onClose={() => setShowMyKeysModal(false)}
      />

      {/* Devices Modal */}
      <DevicesModal
        isOpen={showDevicesModal()}
        onClose={() => setShowDevicesModal(false)}
      />

      {/* Blocked people */}
      <BlockedPeopleModal
        isOpen={showBlockedPeopleModal()}
        onClose={() => setShowBlockedPeopleModal(false)}
        ownEmail={authStore.user()?.email ?? null}
      />

      {/* Privacy zones */}
      <PrivacyZonesModal
        isOpen={showPrivacyZonesModal()}
        onClose={() => {
          setShowPrivacyZonesModal(false);
          setPrivacyZoneStartAt(null);
        }}
        startAt={privacyZoneStartAt()}
        mapCenter={() => {
          const c = map?.getCenter().wrap();
          return c ? { lat: c.lat, lng: c.lng } : null;
        }}
      />

      {/* Alert Events Modal */}
      <AlertEventsModal
        isOpen={showAlertEventsModal()}
        onClose={() => setShowAlertEventsModal(false)}
        members={members().map(m => ({
          id: m.id,
          displayName: m.name,
        }))}
        currentUserId={authStore.user()?.id || null}
      />

      {/* Destination Modal */}
      <DestinationModal
        show={showDestinationModal()}
        circles={circles()}
        currentUserId={authStore.user()?.id || ''}
        onClose={() => {
          setShowDestinationModal(false);
          setDestinationFromPlace(null);
        }}
        currentLat={personalLocation()?.lat}
        currentLng={personalLocation()?.lng}
        prefillLocation={destinationFromPlace()}
      />

      {/* Circle Invites Modal */}
      <CircleInvitesModal
        isOpen={showCircleInvitesModal()}
        onClose={() => setShowCircleInvitesModal(false)}
        circles={circles()}
        circleId={selectedCircle()}
      />

      {/* Received Invites Modal */}
      <ReceivedInvitesModal
        isOpen={showReceivedInvitesModal()}
        onClose={() => setShowReceivedInvitesModal(false)}
        // The store's own refresh does not reach this list: see the prop's
        // comment. Without this the accepted circle only appears on reload.
        onAccepted={() => {
          listReads.joined();
          return fetchCircles();
        }}
      />

      {/* Export Data Modal */}
      <Show when={showExportModal()}>
        <ExportDataModal onClose={() => setShowExportModal(false)} />
      </Show>

      {/* Support Ticket Modal */}
      <Show when={showSupportModal()}>
        <SupportTicketModal onClose={() => setShowSupportModal(false)} />
      </Show>

      {/* Coordinate Export Modal */}
      <Show when={showCoordExportModal()}>
        <CoordinateExportModal
          members={members()}
          personalLocationHistory={personalLocationHistory()}
          currentUserName={displayName() || t('circles.you')}
          startTime={timeRange.startTime()}
          endTime={timeRange.endTime()}
          currentUserId={authStore.user()?.id || null}
          onClose={() => setShowCoordExportModal(false)}
        />
      </Show>

      {/* Transfer Ownership Modal */}
      {/* keyed: see InviteModal above */}
      <Show when={showTransferOwnershipModal() && dialogCircle()} keyed>
        {(circleId) => (
          <TransferOwnershipModal
            circleId={circleId}
            circleName={readableCircleName(circleId) ?? ''}
            members={members().map(m => ({ ...m, role: m.role || 'member' as const }))}
            currentUserId={authStore.user()?.id || ''}
            onClose={() => setShowTransferOwnershipModal(false)}
            onSuccess={() => {
              // Refresh data after transfer
              fetchCircles();
              if (selectedCircle()) {
                fetchMembers(selectedCircle()!);
              }
            }}
          />
        )}
      </Show>

      {/* Check-in is phone-only */}

      {/* Toast Container for popup notifications */}
      <ToastContainer />

    </>
  );
};

export default MapView;
