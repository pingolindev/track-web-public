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
 * What this web app keeps in the browser, by whose it is: the one list the
 * sign-in (stores/auth) and the forget route (lib/forgetAccount) both read,
 * so neither misses what the other names. Kept free of imports: the forget
 * route runs without the app, and loads nothing it doesn't need.
 *
 * Every key a build of this app has written, for its storage area, is in
 * exactly one of these lists or in OWNERLESS.
 */

/** The account a tab's state was kept for (canonical), beside it in sessionStorage. */
export const TAB_ACCOUNT = 'pingolin_tab_account';

/**
 * A tab's state (sessionStorage): the decrypted sharing key, the signing pair
 * and its source, the sealed copy with its wrapping key (lib/crypto's
 * TAB_KEY_STORAGE), the key copy's id, the person's own location, the
 * federation guards.
 */
export const TAB_STATE: readonly string[] = [
  'pingolin_session_key',
  'pingolin_session_signing_secret',
  'pingolin_session_signing_public',
  'pingolin_session_signing_source',
  'pingolin_encrypted_keys',
  'pingolin_keys_nonce',
  'pingolin_keys_client_key',
  'pingolin_ck_blob',
  'pingolin_personal_location',
  'e2ee-fork-attempted',
  'e2ee-reload-attempted',
  'e2ee-key-invalidated',
];

/** The last account signed in on this browser (canonical): the recorded owner of what follows. */
export const LAST_ACCOUNT = 'pingolin.last_account';

/**
 * What this browser keeps for whoever is signed in, with no account in it: hidden destinations, the
 * map camera, the name typed before federation, the polling settings older pages copied from the
 * account (the setting is gone; they are still cleared), and the legacy localStorage copy of the
 * person's location. With them go the location-derived offline tiles (PER_BROWSER_DATABASES, the
 * PMTiles cache), and which kinds of notification this browser plays without a sound
 * (PER_BROWSER_DATABASES, lib/notificationSounds).
 */
export const PER_BROWSER: readonly string[] = [
  'pingolin_hidden_destinations',
  'pingolin_hidden_destination_circles',
  'track_map_position',
  'pingolin_pending_display_name',
  'location-polling-enabled',
  'location-polling-interval',
  'pingolin_personal_location',
];
export const PER_BROWSER_DATABASES: readonly string[] = ['geocoding-tiles', 'geocoding-regions', 'track-notification-sounds'];

/**
 * The per-account stores (localStorage): `<prefix>.<account id>`, and the
 * `.premerge` copies of them.
 */
export const PER_ACCOUNT_PREFIXES: readonly string[] = [
  'pingolin.circle_refresh_records',
  'pingolin.refresh_ledger',
  'pingolin.circle_delivery_approvals',
  'pingolin.circle_trust_pin_seed',
  'pingolin.pinned_keys',
  'pingolin.circle_key_memory',
  'pingolin.personal_copy_state',
  'pingolin.personal_copy_reported',
  'pingolin.personal_copy_republished_at',
  'pingolin.invite_renewal_waits',
  'pingolin.signed_out_here',
  'pingolin.track.web_device_id',
  'pingolin.member_verified_by',
  'pingolin.member_hidden_photo',
  'pingolin.self_admission_sent',
  'pingolin.attention_marks',
  'pingolin.late_joiner_answers',
];

/**
 * Per-account stores kept as one localStorage entry per item, `<prefix>.<…>.<account id>.<item>`,
 * so that two tabs never write each other's entries away. lib/pqOnlyKept: the identities whose
 * post-quantum-only statement the account verified (`pingolin.pq_only.v1.track.<account>.<member>.
 * <signing key>`). An account's erasure removes its entries (lib/forgetAccount `accountOfKey`);
 * sign-out keeps them, as it keeps the pins.
 */
export const PER_ACCOUNT_ENTRY_PREFIXES: readonly string[] = ['pingolin.pq_only.v1'];

/**
 * What older builds kept with no account in its key, whose owner only
 * LAST_ACCOUNT can tell (localStorage): the un-namespaced pin blob and its old
 * nonce, key memory and personal-copy state, the anonymous renewal waits, the
 * browser-wide device id, the sealed copy and the geocoder token builds before
 * sessionStorage kept there, and the switch of the server-side lookup. Plus
 * LEGACY_PREFIXES' ticks (no viewer, no keys).
 */
export const LEGACY: readonly string[] = [
  'pingolin.pinned_keys',
  'pingolin.pinned_keys.nonce',
  'pingolin.circle_key_memory',
  'pingolin.personal_copy_state',
  'pingolin.invite_renewal_waits.anon',
  'pingolin.track.web_device_id',
  'pingolin_encrypted_keys',
  'pingolin_keys_nonce',
  'pingolin_keys_client_key',
  'geocoder-token',
  'geocoder-token-expires-at',
  // The switch of the server-side lookup, no longer used (stores/geocoding drops it when it loads).
  'geocoding-use-server',
];
export const LEGACY_PREFIXES: readonly string[] = ['pingolin.member_verified.'];
/** An older build's per-tab copy of the pin wrapping key (sessionStorage). */
export const LEGACY_TAB: readonly string[] = ['pingolin.pinned_keys.client_key'];

/** Nobody's: device settings and UI marks, left to any account. */
export const OWNERLESS: readonly string[] = [
  'pingolin-theme',
  'history_expiry_banner_dismissed_on',
  'track:last-session-refresh',
  'push_banner_dismissed',
  // The lists of well-known places are to be downloaded (lib/geocoding/service LANDMARKS_WANTED).
  'pingolin.landmark_lists_wanted',
];
