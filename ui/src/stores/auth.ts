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

import { accountPqOnlyServed, noteAccountPqOnly, noteAccountPqOnlyPublish, noteAccountTrackReads, setAccountHeldToPairs } from '../lib/accountReadiness';
import { pqReadsToReport, sendPqReads } from '../lib/pqWriters';
import { createSignal } from 'solid-js';
import {
  initCrypto,
  clearAllKeys,
  hasUserKeys,
  restoreKeysFromStorage,
  restoreKeysFromServer,
  hasPersistedKeys,
  getLocalClientKey,
  persistKeysToStorage,
  restoreFromSessionStorage,
  persistToSessionStorage,
  installSigningKeyFromSharingKey,
  installRealSigningKey,
  installPqRoot,
  keepPqRootIfTheAccounts,
  hasPqRoot,
  keepOwnPqOnly,
  ownHeldToPairs,
  sealedSigningPublicKeyHex,
  hasSigningKey,
  hasAuthoritativeSigningKey,
  clearSessionStorage,
  loadPinnedKeysFromStorage,
  getMyPublicKeyHex,
  getSigningPublicKeyHex,
} from '../lib/crypto';
import { resetCircleKeyHeal } from '../lib/circleKeyHeal';
import { resetLockedCircleProbe } from '../lib/lockedCircle';
import { resetPreviousIdentities } from '../lib/previousIdentities';
import { clearHiddenDestinations } from '../lib/hiddenDestinations';
import {
  accountHasKeys,
  getClientKeyFromServer,
  type ClientKeyResponse,
} from './authHelpers';
import { getSafeAuthUiUrl } from './config';
import { apiGet, endRequests, isApiSuccess, refreshSession } from '../lib/apiClient';
import { announceSessionEnd, hearSessionEnds, sessionIsGone, type SessionEnd } from '../lib/sessionEnd';
import { forgetWaitingChanges } from '../lib/forgetAccount';
import { locationsStore } from './locations';
import { avatarsStore } from './avatars';
import { privacyZonesStore } from './privacyZones';
import { clearPMTilesCache } from '../lib/pmtilesCaching';
import { endBrowserPushSubscription, unsubscribeFromPush } from '../lib/webpush';
import { forgetVermont } from '../lib/vermont';
import { takeUpBrowserWideDeviceId } from '../lib/webDevice';
import { wipePendingChanges } from '../lib/pending/storage';
import { markSignedOutHere, takeSignedOutHere } from '../lib/storeHealth';
import { resetUnreadableRecordState } from '../lib/refreshState';
import { resetUnreadableTrust } from '../lib/deliveryApprovals';
import { resetUnreadableLedger } from '../lib/refreshLedger';
import { canonicalIdOrNull } from '../lib/canonicalId';
import { checkSignedInAccount, holdAccount } from '../lib/accountBinding';
import { appWords } from '../lib/i18n/appWords';
import { LAST_ACCOUNT, PER_BROWSER, PER_BROWSER_DATABASES, TAB_ACCOUNT, TAB_STATE } from '../lib/localState';
import { releaseDurableArtifacts } from '../lib/durableArtifacts';
import { parentGate, registrationGate } from '../lib/registrationGate';
import { errorLine } from '../lib/errorLine';

interface SubscriptionInfo {
  service: string;
  plan: string;
  status: string;
  product_slug?: string;
}

interface User {
  id: string;
  email: string;
  display_name?: string | null;
  subscriptions?: SubscriptionInfo[];
  /**
   * The products this account is entitled to, bundles already expanded (auth
   * /me: "the ONLY field a client should gate features on"). A Note-only plan
   * names `note`, not `track`.
   */
  entitled_products?: string[];
  /** 'approved' | 'pending' (assisted-lane account awaiting admin review) | 'rejected' */
  registration_status?: string;
  /** A child's account; null for an adult. */
  minor?: { age_group?: string; state?: string; approved_by?: string | null } | null;
  /** Somebody else set this account up and holds its password: a guardian who
   *  created it for a young person. Drives the standing line on the map.
   *
   *  The account's own user has to be told here too: whoever holds the
   *  password can see where they are, which is more exposing than their notes.
   */
  guardian_managed?: boolean;
  /** The day the creating guardian named as the handover, if they named one.
   *  Compared to today on the client: there is no server sweep and no email,
   *  because a guardian-held account's address is the guardian's, so mail would
   *  reach the watcher rather than the person it is for. */
  guardian_handover_date?: string | null;
}

const [user, setUser] = createSignal<User | null>(null);
const [isLoggedIn, setIsLoggedIn] = createSignal(false);
const [isReady, setIsReady] = createSignal(false);
const [keysLoaded, setKeysLoadedSignal] = createSignal(false);

// The X-Wing key /auth/me last said is published for this account.
let lastMeKem: unknown = null;

/**
 * This account's own post-quantum-only statement, when /auth/me served one, verified under the
 * keys this tab holds itself and kept for good (lib/crypto keepOwnPqOnly). Tried once the keys
 * are loaded; without the root or the real signing key nothing is verified and nothing kept, and
 * the next load tries again.
 */
// What this browser has kept for the signed-in account decides whether it is held to pairs.
// Asked each time a copy is written (lib/accountReadiness accountHeldToPairs), so a statement
// kept a moment ago counts.
setAccountHeldToPairs(() => {
  const account = canonicalIdOrNull(user()?.id);
  return !!account && ownHeldToPairs(account);
});

async function keepOwnPqOnlyStatement(): Promise<void> {
  const account = canonicalIdOrNull(user()?.id);
  const served = accountPqOnlyServed();
  if (!account || !served || !hasPqRoot()) return;
  try {
    const outcome = await keepOwnPqOnly(account, served);
    if (outcome !== 'kept' && outcome !== 'already' && outcome !== 'not-pinned') {
      console.warn(`[auth] this account's post-quantum-only statement was not kept: ${outcome}`);
    }
  } catch (e) {
    console.warn("[auth] this account's post-quantum-only statement was not kept:", errorLine(e));
  }
}

/**
 * This account's signed statement for Track goes to auth. `refused` for an answer auth gave that
 * is not a yes (409: a session of the account is not ready, or the route is closed; 400: it did
 * not verify there); `failed` when no answer came. Nothing is kept from this request: the
 * statement is kept only from the /auth/me that serves it back (`rereadOwnPqOnly`).
 */
async function putOwnPqOnly(signed: { signatureB64: string; mldsaSignatureB64: string }): Promise<'stored' | 'refused' | 'failed'> {
  try {
    const response = await fetch(`${API_URL}/auth/pq-only`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ product: 'track', signature: signed.signatureB64, mldsa_signature: signed.mldsaSignatureB64 }),
    });
    await response.text();
    if (response.ok) return 'stored';
    return response.status >= 400 && response.status < 500 ? 'refused' : 'failed';
  } catch {
    return 'failed';
  }
}

/**
 * Read /auth/me again for what it says about this account's statement, readiness and opt-in,
 * and keep a statement it serves. False when no answer came for the account signed in here:
 * what was known before stays, and a caller that needed a fresh answer goes no further.
 */
async function rereadOwnPqOnly(): Promise<boolean> {
  const account = canonicalIdOrNull(user()?.id);
  if (!account) return false;
  try {
    const response = await fetch(`${API_URL}/auth/me`, { credentials: 'include' });
    if (!response.ok) {
      await response.text();
      return false;
    }
    const me = await response.json();
    if (canonicalIdOrNull(me?.data?.id) !== account || canonicalIdOrNull(user()?.id) !== account) return false;
    noteAccountTrackReads(me?.data?.pq_reads?.track);
    noteAccountPqOnly(me?.data?.pq_only?.track);
    noteAccountPqOnlyPublish(me?.data?.pq_only_publish);
    await keepOwnPqOnlyStatement();
    return true;
  } catch {
    return false;
  }
}

/** The tab's keys are loaded, or not. When they are, a post-quantum root the
 *  tab holds is kept only if it is the account's,
 *  and the tab says what it reads. */
function setKeysLoaded(loaded: boolean): void {
  setKeysLoadedSignal(loaded);
  if (loaded) {
    keepPqRootIfTheAccounts(lastMeKem);
    void reportPqReadsOnce();
    void keepOwnPqOnlyStatement();
  }
}

// Post-quantum readiness: a tab that holds the account root reads Track's X-Wing wraps
// (storeCircleKey) beside a classical wrap and alone, and asks for the latter
// (sealAloneQuery), so it reports bits 1 | 4 | 8 for its session, once a page load and
// account, and 32 where it writes seals, which then all carry their ML-DSA half
// (lib/pqWriters pqReadsToReport).
let pqReadsReportedFor: string | null = null;
async function reportPqReadsOnce(): Promise<void> {
  const account = canonicalIdOrNull(user()?.id);
  if (!account || pqReadsReportedFor === account || !hasPqRoot()) return;
  pqReadsReportedFor = account;
  try {
    await sendPqReads(API_URL, pqReadsToReport());
  } catch {
    // Not reported: the next page load tries again.
  }
}

/**
 * True when the E2EE key handoff has failed for this tab: the iframe could not
 * federate, the portal fork was already tried, and the app runs with circle
 * names as "Circle" and places and members undecryptable. Reactive so a
 * component (which, unlike a store, can translate) can tell the user why.
 */
const [keysUnavailable, setKeysUnavailable] = createSignal(false);
/**
 * The session ended while the page was open: signed out elsewhere, expired, or
 * the account erased in another tab. Set once; the page then shows why instead
 * of the app (lib/sessionEnd).
 */
const [sessionEnd, setSessionEnd] = createSignal<SessionEnd | null>(null);
// Effective premium entitlement (own subscription or circle-derived) and its
// source, fetched from track-backend. Drives premium gating and the tier badge.
const [effectivePremium, setEffectivePremium] = createSignal(false);
const [premiumSource, setPremiumSource] = createSignal<'own' | 'circle' | 'none'>('none');

const API_URL = import.meta.env.VITE_API_URL || '/api/v1';

// --- Sliding-session keepalive ------------------------------------------------
// The browser access token lives the full session window, so a purely reactive
// (on-401) refresh would only fire once the token, and thus the session, has
// already expired. Refresh ahead of that instead: once when auth is confirmed
// (covers "user reopened the app") and on an interval while the tab stays open
// (covers long-lived tabs). Each refresh rotates the token and pushes
// sessions.expires_at forward, so a session in use is not logged out. Idle past
// the session window still expires: the refresh is then denied server-side.
const SESSION_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6h, well inside any window
let sessionRefreshTimer: ReturnType<typeof setInterval> | null = null;

function startSessionRefresh() {
  if (sessionRefreshTimer !== null) return; // already running
  void refreshSession(); // slide immediately
  sessionRefreshTimer = setInterval(() => void refreshSession(), SESSION_REFRESH_INTERVAL_MS);
}

function stopSessionRefresh() {
  if (sessionRefreshTimer !== null) {
    clearInterval(sessionRefreshTimer);
    sessionRefreshTimer = null;
  }
}

/** Track's product slug, as track-backend asks auth about it (circle_quota.rs `"product_slug": "track"`). */
const TRACK_PRODUCT = 'track';

/** Returns 'Premium' if the user's own plan includes Track, else 'Free': any other
 *  product's plan (Note's) is not Track's Premium. auth's entitlement list,
 *  not the subscriptions' statuses, says which products a plan holds.
 *  For gating, prefer effectivePremium() which also counts circle-derived premium. */
const subscriptionTier = () => (user()?.entitled_products?.includes(TRACK_PRODUCT) ? 'Premium' : 'Free');

/**
 * Fetch effective premium entitlement from track-backend. Premium can be the
 * user's own subscription or circle-derived (any member of a circle they're in
 * is subscribed); `source` distinguishes them. Gate premium controls on
 * effectivePremium() to match the server, and label circle-derived premium via
 * premiumSource().
 */
const fetchPremiumStatus = async () => {
  // Track's answer, so never asked for an account the server hasn't approved:
  // Track refuses its token, and every load (and every return to the tab)
  // would cost one refused request and a refresh. The gate screens start
  // nothing of Track's, as the phones' do.
  if (registrationGate(user()?.registration_status)) return;
  try {
    const resp = await apiGet<{ has_premium: boolean; source: 'own' | 'circle' | 'none' }>(
      '/api/v1/users/me/premium'
    );
    if (isApiSuccess(resp)) {
      setEffectivePremium(resp.data.has_premium);
      setPremiumSource(resp.data.source);
    }
  } catch {
    /* leave previous values on transient failure */
  }
};

/** What `checkAuth` learned: see there. Only 'signedOut' is a reason to leave for sign-in. */
export type AuthCheck = 'signedIn' | 'signedOut' | 'unreachable';

/**
 * A federated wrapping key and the opaque id of the server-side blob it opens.
 *
 * `blobId` is null when the portal is on an older bundle; every consumer then
 * falls back to the legacy request, which the server still answers. Blobs are
 * per browser because with one shared blob a login in any browser strands all
 * the others.
 */
export interface FederatedKey {
  ck: string;
  blobId: string | null;
}

/**
 * The blob id belongs to the wrapping key, so it has to survive alongside it:
 * a page refresh restores keys from sessionStorage and then re-fetches the
 * signing seed, which needs to name the same blob.
 */
const BLOB_ID_STORAGE = 'pingolin_ck_blob';

function rememberBlobId(blobId: string | null): void {
  try {
    if (blobId) sessionStorage.setItem(BLOB_ID_STORAGE, blobId);
    else sessionStorage.removeItem(BLOB_ID_STORAGE);
  } catch { /* storage unavailable: fall back to the legacy request */ }
}

function recallBlobId(): string | null {
  try {
    return sessionStorage.getItem(BLOB_ID_STORAGE);
  } catch {
    return null;
  }
}

/**
 * Read the wrapping key the account portal handed us in the redirect URL
 * fragment (`#ck=<encodeURIComponent(base64)>`). Fragments are never sent to the
 * server, so this is how a sibling origin receives the key without the server
 * ever seeing it. URLSearchParams reverses the portal's encodeURIComponent
 * (%2B→+, %2F→/, %3D→=), yielding the original-variant base64 the crypto helpers
 * expect. Returns null when no `ck` fragment is present.
 */
function readClientKeyFromFragment(): FederatedKey | null {
  try {
    const hash = window.location.hash;
    if (!hash || hash.length < 2) return null;
    const params = new URLSearchParams(hash.slice(1));
    const ck = params.get('ck');
    if (!ck || ck.length === 0) return null;
    // `cb` names which server-side blob this key opens. Absent from a portal on
    // an older bundle; we then ask for the legacy shared blob.
    const blobId = params.get('cb');
    return { ck, blobId: blobId && blobId.length > 0 ? blobId : null };
  } catch {
    return null;
  }
}

/**
 * Strip the wrapping key from the URL immediately after reading it, so
 * it never lingers in the address bar or browser history. Both track-ui and the
 * account portal use path-based (not hash-based) routing, so dropping the whole
 * fragment is safe.
 */
function stripClientKeyFragment(): void {
  try {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch {
    /* leaving the fragment is undesirable but not fatal */
  }
}

// --- Iframe federation (hidden-iframe + postMessage key handoff) ------------
// The postMessage messages shared with the account portal's /federate responder.
// This page posts REQUEST_TYPE and the responder replies RESPONSE_TYPE with the
// wrapping key (or null). The portal uses the same strings, so keep them in
// sync.
const FEDERATE_REQUEST_TYPE = 'pingolin-ck-request';
const FEDERATE_RESPONSE_TYPE = 'pingolin-ck';
// Tell the portal a wrapping key is dead. We only send this having proved it:
// the ciphertext was fetched and the key did not decrypt it.
const FEDERATE_INVALIDATE_TYPE = 'pingolin-ck-invalidate';
const FEDERATE_INVALIDATED_TYPE = 'pingolin-ck-invalidated';
// Once per tab. If the key we get after re-authenticating also fails, the cause
// is not staleness and asking for the password again would just loop.
const INVALIDATE_GUARD = 'e2ee-key-invalidated';

/**
 * A message to the portal's /federate responder, naming the account this page
 * is signed in as (its canonical /auth/me id): the portal hands over a key, or
 * drops one, only when it was sealed for that account, so a stale tab of A
 * never gets or drops B's. With none named it answers ck:null, and the page
 * takes the redirect fork.
 */
function toPortal(type: string): { type: string; account?: string } {
  const account = canonicalIdOrNull(user()?.id);
  return account ? { type, account } : { type };
}

/**
 * Ask the account portal to drop the wrapping key it just gave us.
 *
 * Without this a key that cannot decrypt the ciphertext is handed back by both
 * federation routes until its 12h TTL expires, so the user sits on "encrypted
 * features unavailable until next portal login" with no way to reach that login;
 * the session is still valid, so the portal just redirects them back. Dropping
 * it means the next fork finds no key, and the portal asks for the password,
 * which re-seals and fixes it.
 *
 * Best-effort and time-boxed: if the portal never answers we carry on and end up
 * where we would have anyway.
 */
function invalidateFederatedKey(accountOrigin: string, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let iframe: HTMLIFrameElement | null = null;
    let retryTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (retryTimer !== null) clearInterval(retryTimer);
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      window.removeEventListener('message', onMessage);
      if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe);
      iframe = null;
      resolve();
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== accountOrigin) return;
      const data = event.data as { type?: unknown } | null;
      if (!data || data.type !== FEDERATE_INVALIDATED_TYPE) return;
      finish();
    };

    try {
      window.addEventListener('message', onMessage);
      iframe = document.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('title', 'pingolin-federate-invalidate');
      iframe.style.display = 'none';
      iframe.src = `${accountOrigin}/federate`;
      const send = () => {
        try { iframe?.contentWindow?.postMessage(toPortal(FEDERATE_INVALIDATE_TYPE), accountOrigin); } catch { /* ignore */ }
      };
      iframe.addEventListener('load', () => {
        send();
        retryTimer = setInterval(send, 300);
      });
      document.body.appendChild(iframe);
      timeoutTimer = setTimeout(finish, timeoutMs);
    } catch {
      finish();
    }
  });
}

/**
 * Return a trusted auth-UI base URL for full-page login/logout redirects (and
 * the iframe-federation origin).
 *
 * authUiUrl is delivered by the server (/api/config → config store), so a
 * tampered config (backend compromise / TLS MitM) could otherwise send users
 * to a phishing portal. The config store validates the configured origin
 * against the same-environment allowlist and otherwise derives the portal from
 * the page's own hostname (stores/config.ts getSafeAuthUiUrl), so a page whose
 * config fetch failed still logs its user in on its own environment.
 */
function safeAuthUiUrl(): string {
  return getSafeAuthUiUrl();
}

/**
 * Derive the account portal's origin (scheme+host, no path) from the configured
 * auth-UI URL, used as the iframe src base and as the strict targetOrigin /
 * accepted response-origin for the postMessage handoff. Falls back to the
 * portal of the page's own environment, to match the redirect fork. Returns
 * null only if the value can't be parsed.
 */
function getAccountOrigin(): string | null {
  try {
    return new URL(safeAuthUiUrl()).origin;
  } catch {
    return null;
  }
}

/**
 * Iframe federation: request the cross-origin wrapping key from the account
 * portal via a hidden iframe + postMessage, with no navigation, so the key
 * never touches a URL, address bar, or history entry. Resolves the key on
 * success, or null on refusal/timeout/error (caller then falls back to the
 * redirect fork).
 *
 * SECURITY: the request targetOrigin and the accepted response `event.origin`
 * are both pinned to the exact account origin: a message from any other origin
 * is ignored, and the browser refuses to deliver our request to any other
 * origin. The key is never logged.
 */
/**
 * One line per rung of the key-restore ladder.
 *
 * The ladder ends with setKeysLoaded(true) even when no key was recovered, so
 * the app stays usable with undecryptable names. The cost is that "E2EE keys
 * not available" surfaces later, at whatever action needed a key, with nothing
 * explaining which rung failed. These lines say which.
 *
 * Never logs key material: booleans, lengths and timings only.
 */
function fedLog(step: string, detail?: Record<string, unknown>): void {
  try {
    console.info(`[e2ee-fed] ${step}`, detail ? JSON.stringify(detail) : '');
  } catch { /* logging must never break the ladder */ }
}

function requestKeyViaIframe(accountOrigin: string, timeoutMs = 4000): Promise<FederatedKey | null> {
  return new Promise((resolve) => {
    let settled = false;
    let iframe: HTMLIFrameElement | null = null;
    let retryTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const onMessage = (event: MessageEvent) => {
      // Only trust a reply from the exact account origin.
      if (event.origin !== accountOrigin) return;
      const data = event.data as { type?: unknown; ck?: unknown; blobId?: unknown } | null;
      if (!data || data.type !== FEDERATE_RESPONSE_TYPE) return;
      const ck = typeof data.ck === 'string' && data.ck.length > 0 ? data.ck : null;
      // The responder names the blob its key opens; null from a portal still
      // on an older bundle.
      const blobId = typeof data.blobId === 'string' && data.blobId.length > 0 ? data.blobId : null;
      finish(ck ? { ck, blobId } : null);
    };

    const cleanup = () => {
      if (retryTimer !== null) clearInterval(retryTimer);
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      window.removeEventListener('message', onMessage);
      if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe);
      iframe = null;
    };

    const finish = (val: FederatedKey | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    try {
      window.addEventListener('message', onMessage);
      iframe = document.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('title', 'pingolin-federate');
      iframe.style.display = 'none';
      iframe.src = `${accountOrigin}/federate`;

      const sendRequest = () => {
        // targetOrigin pinned to the account origin: dropped by the browser if
        // the frame isn't (yet) on that origin, so nothing leaks pre-navigation.
        try { iframe?.contentWindow?.postMessage(toPortal(FEDERATE_REQUEST_TYPE), accountOrigin); } catch { /* ignore */ }
      };

      // The responder installs its listener on mount, which can be after the
      // iframe's load event: send once on load, then retry until we get a reply
      // or time out. The request carries no state, so retries are safe.
      iframe.addEventListener('load', () => {
        sendRequest();
        retryTimer = setInterval(sendRequest, 300);
      });

      document.body.appendChild(iframe);
      timeoutTimer = setTimeout(() => finish(null), timeoutMs);
    } catch {
      finish(null);
    }
  });
}

/**
 * The silent key handoff again, after page load: set by `checkAuth` once its
 * restore path exists, so a later retry uses the very same decrypt-and-persist
 * code. Null until then.
 */
let silentHandoff: (() => Promise<boolean>) | null = null;
let handoffInFlight: Promise<boolean> | null = null;
let lastHandoffAtMs = 0;
/** One silent handoff a minute at most: each one frames the account portal. */
const HANDOFF_RETRY_GAP_MS = 60_000;
/**
 * Bumped whenever a later handoff brings the keys. `hasUserKeys()` is not a
 * signal, so a view that shows "no keys yet" reads this to update when they
 * arrive.
 */
const [keyHandoffs, setKeyHandoffs] = createSignal(0);

/**
 * Try the hidden-iframe key handoff again for a tab that has no keys, instead
 * of telling the person to sign out and back in (which is what the handoff
 * does anyway, with a click). Rate limited and single-flight.
 *
 * A failure leaves the "Unlock" notice as the person left it (shown, or
 * dismissed) unless `remind` says they just asked for something that needs
 * the keys. A passkey needs the person's click on the account page, which
 * software cannot do for them.
 */
async function retryKeyHandoff(opts: { remind?: boolean } = {}): Promise<boolean> {
  const ok = await attemptKeyHandoff();
  if (!ok && opts.remind) setKeysUnavailable(true);
  return ok;
}

/**
 * This browser holds the account's keys but only the stand-in signing key,
 * which other members' apps do not accept for changes. Ask the account page
 * for its copy again, silently (the same hidden handoff as rung 4a): every
 * account-page sign-in seals the real signing seed into that copy. At most
 * once a minute. True when the real signing key is loaded now.
 */
let lastSigningUpgradeAt = 0;
async function upgradeSigningKey(): Promise<boolean> {
  if (hasAuthoritativeSigningKey()) return true;
  if (!hasUserKeys() || Date.now() - lastSigningUpgradeAt < 60_000) return false;
  lastSigningUpgradeAt = Date.now();
  const accountOrigin = getAccountOrigin();
  if (!accountOrigin) return false;
  try {
    const federated = await requestKeyViaIframe(accountOrigin);
    if (!federated) return false;
    const data = await getClientKeyFromServer(API_URL, federated.blobId);
    if (!data?.encrypted_signing_private_key || !data.encrypted_signing_private_key_nonce) return false;
    if (!installRealSigningKey(federated.ck, data.encrypted_signing_private_key, data.encrypted_signing_private_key_nonce)) {
      return false;
    }
    installPqRoot(federated.ck, data.encrypted_pq_root, data.encrypted_pq_root_nonce);
    persistToSessionStorage();
    return hasAuthoritativeSigningKey();
  } catch (e) {
    console.info('[auth] signing key upgrade failed:', errorLine(e));
    return false;
  }
}

/**
 * The account's current public signing key (hex), as /auth/me serves it now
 * (the top-level `signing_public_key`): the key the server checks a
 * record's signature under. Null when it can't be read.
 */
async function currentSigningPublicKeyHex(): Promise<string | null> {
  try {
    const response = await fetch(`${API_URL}/auth/me`, { credentials: 'include' });
    if (!response.ok) return null;
    const key = (await response.json())?.data?.signing_public_key;
    if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)) return null;
    return Array.from(atob(key), (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

/**
 * A record of ours refused under the account's current signing key: a key
 * change on another device. The account page's copy for this browser is read
 * again, with the wrapping key this page keeps, else by the silent handoff
 * (at most once a minute), and its signing key is taken when it is
 * `currentHex`, the account's current one; a copy with any other is never
 * taken. False when neither has it: only the password seals a fresh copy
 * then.
 */
let lastSigningRefreshAt = 0;
async function takeCurrentSigningKey(currentHex: string): Promise<boolean> {
  const take = (ck: string, data: Awaited<ReturnType<typeof getClientKeyFromServer>>): boolean => {
    const enc = data?.encrypted_signing_private_key;
    const nonce = data?.encrypted_signing_private_key_nonce;
    if (!enc || !nonce || sealedSigningPublicKeyHex(ck, enc, nonce) !== currentHex.toLowerCase()) return false;
    if (!installRealSigningKey(ck, enc, nonce)) return false;
    installPqRoot(ck, data?.encrypted_pq_root, data?.encrypted_pq_root_nonce);
    persistToSessionStorage();
    return hasAuthoritativeSigningKey();
  };
  try {
    const localClientKey = getLocalClientKey();
    if (localClientKey && take(localClientKey, await getClientKeyFromServer(API_URL, recallBlobId()))) return true;
    if (Date.now() - lastSigningRefreshAt < 60_000) return false;
    lastSigningRefreshAt = Date.now();
    const accountOrigin = getAccountOrigin();
    const federated = accountOrigin ? await requestKeyViaIframe(accountOrigin) : null;
    return !!federated && take(federated.ck, await getClientKeyFromServer(API_URL, federated.blobId));
  } catch (e) {
    console.info('[auth] reading the signing key again failed:', errorLine(e));
    return false;
  }
}

/**
 * The one question left, the password, asked in place: on the account page's
 * own prompt ("Enter your password to continue", rung 4b), which checks it
 * on the session this browser already has, with no new sign-in and no second
 * step, and then comes straight back here.
 *
 * The account page's copy for this browser is dropped first, so it asks and
 * seals a fresh copy with the real signing key; this tab's quick-restore
 * copy is dropped too, so the fresh copy is the one restored on the way back.
 * Nothing else is touched: the account stays signed in everywhere.
 */
async function unlockSigningAtAccountPage(): Promise<void> {
  const accountOrigin = getAccountOrigin();
  if (!accountOrigin) return;
  await invalidateFederatedKey(accountOrigin);
  rememberBlobId(null);
  clearSessionStorage();
  sessionStorage.removeItem('e2ee-fork-attempted');
  window.location.href = `${safeAuthUiUrl()}/login?redirect=${encodeURIComponent(window.location.href)}`;
}

async function attemptKeyHandoff(): Promise<boolean> {
  if (hasUserKeys()) return true;
  if (!silentHandoff) return false;
  if (handoffInFlight) return handoffInFlight;
  if (Date.now() - lastHandoffAtMs < HANDOFF_RETRY_GAP_MS) return false;
  lastHandoffAtMs = Date.now();
  handoffInFlight = silentHandoff()
    .catch(() => false)
    .finally(() => {
      handoffInFlight = null;
    });
  const ok = await handoffInFlight;
  if (!ok || !hasUserKeys()) return false;
  setKeysUnavailable(false);
  setKeysLoaded(true);
  setKeyHandoffs((n) => n + 1);
  return true;
}

// --- The tab's state is its account's ---
// The cookie is shared by every tab of this browser, so it can sign in someone else
// while a tab keeps A's keys: in another tab through the portal, or through the
// sign-in a failed check sends this one to.

// The account this tab's state was kept for (TAB_ACCOUNT), and everything
// this tab keeps for it (TAB_STATE: its keys, the key copy's id, the person's
// own location, the federation guards) are listed in lib/localState, which
// the forget route reads too.

function tabAccount(): string | null {
  try {
    return canonicalIdOrNull(sessionStorage.getItem(TAB_ACCOUNT));
  } catch {
    return null;
  }
}

function tabHoldsState(): boolean {
  try {
    return TAB_STATE.some((k) => sessionStorage.getItem(k) !== null);
  } catch {
    return false;
  }
}

/** Every key in memory (pins and circle keys too), and all this tab keeps for an account, its account with it. */
function forgetTabState(): void {
  clearAllKeys();
  resetPreviousIdentities();
  resetCircleKeyHeal();
  resetLockedCircleProbe();
  silentHandoff = null;
  lastHandoffAtMs = 0;
  locationsStore.clearLocations();
  avatarsStore.reset();
  privacyZonesStore.reset();
  for (const k of [...TAB_STATE, TAB_ACCOUNT]) {
    try { sessionStorage.removeItem(k); } catch { /* ignore */ }
  }
}

/**
 * At sign-in, before any rung: this tab's state is used only for the account
 * it was kept for. Kept for another account, or with none (an older build),
 * all of it goes, with every key in memory, before anything is read or sent;
 * the rungs then run as in a fresh tab, and A's fork guard can't stop B's
 * federation. The tab is this account's from here.
 */
function bindTabTo(account: string): void {
  const bound = tabAccount();
  if (bound !== account && (bound !== null || tabHoldsState() || hasUserKeys())) {
    fedLog('tab state kept for another account: wiped');
    forgetTabState();
  }
  try { sessionStorage.setItem(TAB_ACCOUNT, account); } catch { /* storage unavailable: nothing is kept either */ }
}

/** A standard-base64 32-byte public key, as /auth/me writes it, in hex; null for anything else. */
function publicKeyHex(key: unknown): string | null {
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)) return null;
  return Array.from(atob(key), (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

/**
 * The keys this tab restored are /auth/me's account's: the sharing key's
 * public half is the account's, and so is a real signing key's when /me serves
 * one; a shortcut signing key is derived from the sharing key. No key served
 * to compare with: not.
 */
function tabKeysAreTheAccounts(me: unknown): boolean {
  const m = (me ?? {}) as {
    sharing_public_key?: unknown;
    signing_public_key?: unknown;
    encrypted_keys?: { sharing_public_key?: unknown; signing_public_key?: unknown } | null;
  };
  const sharing = publicKeyHex(m.sharing_public_key ?? m.encrypted_keys?.sharing_public_key);
  try {
    if (sharing === null || !hasUserKeys() || getMyPublicKeyHex() !== sharing) return false;
    const signing = publicKeyHex(m.signing_public_key ?? m.encrypted_keys?.signing_public_key);
    return !hasAuthoritativeSigningKey() || signing === null || getSigningPublicKeyHex() === signing;
  } catch {
    return false;
  }
}

/**
 * Keys this tab restored that aren't the account's (a copy from before a key
 * change on another device): they go, from memory and from the tab, and the
 * next rungs fetch the account's. The rest of the tab's state is this
 * account's, its fork guard included, so a failed fork can't loop.
 */
function dropTabKeys(): void {
  clearAllKeys();
  rememberBlobId(null);
}

/**
 * What this browser keeps for whoever is signed in, with no account in it:
 * hidden destinations, the map camera, the name typed before federation, the
 * polling settings copied from the account, and the location-derived offline
 * tiles. It goes when another account signs in here, and when none is
 * recorded yet (the first sign-in on this build): whose it is can't be told
 * then. True when it went: another account's browser, as far as this one can
 * tell.
 */
function forgetAnotherAccountsItems(account: string): boolean {
  let last: string | null = null;
  try { last = canonicalIdOrNull(localStorage.getItem(LAST_ACCOUNT)); } catch { /* unreadable: another's */ }
  takeUpBrowserWideDeviceId(account, last === account);
  if (last === account) return false;
  clearHiddenDestinations();
  for (const k of PER_BROWSER) {
    try { localStorage.removeItem(k); } catch { /* ignore */ }
  }
  try { void clearPMTilesCache(); } catch { /* ignore */ }
  for (const db of PER_BROWSER_DATABASES) {
    try { indexedDB.deleteDatabase(db); } catch { /* ignore */ }
  }
  try { localStorage.setItem(LAST_ACCOUNT, account); } catch { /* ignore */ }
  return true;
}

/** How long a sign-in waits for the previous account's push subscription to end. */
const END_PUSH_WAIT_MS = 3000;

/**
 * The session is over on this page (lib/sessionEnd): nothing more goes out,
 * the keep-alive stops, pushes stop reaching this browser, and the keys and
 * everything this tab held for the account go, as at a confirmed signed-out
 * start-up (the durable caches too). The changes waiting to sync stay, for
 * the same person signing back in, as they do then; an erased account's go,
 * since nothing can ever send them. The page then shows why, with "Sign in"
 * back to the same place.
 */
function endSessionHere(kind: SessionEnd): void {
  if (sessionEnd()) return;
  const account = canonicalIdOrNull(user()?.id);
  endRequests();
  stopSessionRefresh();
  // In the browser only (no request), as at an account change: the push
  // service answers the server's next send with 410 and the server drops the
  // row. Signed back in, the map subscribes afresh (ensurePushSubscription).
  void endBrowserPushSubscription().catch(() => { /* best-effort */ });
  // Whether this browser is in Vermont was asked for this account (a minor's); the next one asks again.
  forgetVermont();
  setSessionEnd(kind);
  forgetTabState();
  authStore.clearLocalState();
  authStore.clearDurableArtifacts();
  // Once no pass over them is running (lib/pending/lock); the forget route deletes them too.
  if (kind === 'erased' && account) void forgetWaitingChanges(account);
}

/**
 * The server refused a refresh: believed only when /auth/me then says, in
 * JSON, that nobody is signed in (another tab may just have rotated the
 * cookie; a WAF page or no answer says nothing). Only for a page that is
 * signed in: at start-up checkAuth decides. main.tsx hands it to the API
 * client's `onRefreshRefused`.
 */
let checkingSession = false;
async function confirmSessionGone(): Promise<void> {
  if (sessionEnd() || checkingSession || !isLoggedIn()) return;
  checkingSession = true;
  try {
    if (await sessionIsGone(() => fetch(`${API_URL}/auth/me`, { credentials: 'include' }))) endSessionHere('signedOut');
  } finally {
    checkingSession = false;
  }
}

export const authStore = {
  user,
  /** See `putOwnPqOnly`. */
  putOwnPqOnly,
  /** See `rereadOwnPqOnly`. */
  rereadOwnPqOnly,
  /** See `retryKeyHandoff`. */
  retryKeyHandoff,
  /** See `upgradeSigningKey`. */
  upgradeSigningKey,
  currentSigningPublicKeyHex,
  takeCurrentSigningKey,
  /** See `unlockSigningAtAccountPage`. */
  unlockSigningAtAccountPage,
  /** See `keyHandoffs`. */
  keyHandoffs,
  subscriptionTier,
  /** Effective premium: true if own subscription or a circle grants it. */
  effectivePremium,
  /** 'own' | 'circle' | 'none': lets the UI label circle-derived premium. */
  premiumSource,
  refreshPremiumStatus: fetchPremiumStatus,

  isAuthenticated: () => isLoggedIn(),

  /** Degraded: signed in, but no E2EE keys; see setKeysUnavailable. */
  keysUnavailable,
  /** Why the session ended while the page was open, or null (lib/sessionEnd). */
  sessionEnd,
  /** See `confirmSessionGone`: what a refused refresh asks before the page believes it. */
  confirmSessionGone,
  /**
   * Hear this browser's other Track tabs say this account signed out or was
   * erased, and end the session here too. Called once, by main.tsx; returns
   * the stop.
   */
  listenForSessionEnds: (): (() => void) =>
    hearSessionEnds((kind, account) => {
      const mine = canonicalIdOrNull(user()?.id);
      if (mine && canonicalIdOrNull(account) === mine) endSessionHere(kind);
    }),
  dismissKeysUnavailable: () => setKeysUnavailable(false),
  /** The validated account-portal URL. Exposed so the unlock link cannot
   *  re-derive it and skip the origin allowlist. */
  authUiUrl: safeAuthUiUrl,

  // An account the server hasn't approved: an assisted-lane account awaiting an
  // admin's review ('pending'), or one refused ('rejected'). The app then shows
  // only that screen (lib/registrationGate). Track is blocked server-side
  // anyway (the JWT audience excludes "track" until approval), so there's
  // nothing functional to show. Cleared once an admin approves (the next /me).
  registrationGate: () => registrationGate(user()?.registration_status) ?? parentGate(user()?.minor),
  /**
   * Reads /auth/me's `minor` again (Track refused a circle as `parent_approval_needed`, or the
   * screen that waits for a parent looks again): the gate follows what it says. False when it
   * couldn't be read.
   */
  recheckMinor: async (): Promise<boolean> => {
    try {
      const response = await fetch(`${API_URL}/auth/me`, { credentials: 'include' });
      if (!response.ok) return false;
      const me = (await response.json())?.data;
      const current = user();
      if (!current || canonicalIdOrNull(me?.id) !== current.id) return false;
      setUser({ ...current, minor: me?.minor ?? null });
      return true;
    } catch {
      return false;
    }
  },

  // Returns true once auth check has completed (success or failure)
  // Use this to guard API calls that should wait until auth status is known
  isReady: () => isReady(),

  // Returns true when E2EE keys have been successfully loaded
  // Use this reactive signal in effects that depend on encryption keys being available
  keysLoaded: () => keysLoaded(),

  // Clear local auth state without calling the server logout endpoint.
  // Used when auth check fails (e.g., network error, API unreachable)
  // to avoid clearing the shared auth cookie which would log out other apps.
  clearLocalState: () => {
    stopSessionRefresh();
    // No account is held: nothing more names one.
    holdAccount(null);
    clearAllKeys();
    // The key copy's id and the tab's account go with the keys; the sealed
    // copy goes in clearAllKeys.
    rememberBlobId(null);
    try { sessionStorage.removeItem(TAB_ACCOUNT); } catch { /* ignore */ }
    // The identities recovered from before a reset are this account's keys
    // too: wiped with the rest, a look still in flight stores nothing, and the
    // next session loads its own rather than this one's answer.
    resetPreviousIdentities();
    // A cooldown left over from the previous session would suppress the first
    // heal the next user needs, on an account whose keys have nothing to do
    // with the one that set it.
    resetCircleKeyHeal();
    resetLockedCircleProbe();
    // The next session sets its own handoff; this one's must not run for it.
    silentHandoff = null;
    lastHandoffAtMs = 0;
    // Hidden destinations are a per-account preference; the next user must
    // not inherit them.
    clearHiddenDestinations();
    // Drop decrypted member locations and the per-member replay-guard
    // timestamps so nothing (including a stale last-accepted timestamp that
    // would wrongly reject the next user's genuine locations) leaks across a
    // logout / account switch that doesn't reload the page.
    locationsStore.clearLocations();
    // Every decrypted picture, and whatever is on its way. The members somebody
    // hid stay, per account (lib/memberHiddenPhoto).
    avatarsStore.reset();
    // The privacy zones read in this tab: zone centers say where someone lives.
    privacyZonesStore.reset();
    // Wipe decrypted-at-rest artifacts that would otherwise outlive the session:
    // - 'pingolin_personal_location': own decrypted lat/lng that MapView caches
    //   (PERSONAL_LOCATION_CACHE_KEY) for resilience against API hiccups. It lives in
    //   sessionStorage (session-scoped, not persisted at rest); the localStorage remove
    //   clears any value left by an older build.
    // - 'geocoder-token' / 'geocoder-token-expires-at': a server-geocoder bearer token
    //   from older builds; harmless if already absent.
    localStorage.removeItem('pingolin_personal_location');
    try { sessionStorage.removeItem('pingolin_personal_location'); } catch { /* ignore */ }
    localStorage.removeItem('geocoder-token');
    localStorage.removeItem('geocoder-token-expires-at');
    // Location-derived, at-rest artifact that would otherwise outlive the
    // session (leaking the previous account's last map camera to the next user
    // on a shared browser). Cheap to re-derive, so it's cleared on every path
    // including a transient error. Best-effort. 'track_map_position' is the
    //  last map camera (lat/lng/zoom) MapView persists.
    try { localStorage.removeItem('track_map_position'); } catch { /* ignore */ }
    // Plaintext display name the user typed pre-federation, stashed to survive the
    // account-portal redirect (set/consumed in MapView). If that flow is interrupted
    // it lingers at rest; wipe it on logout / account switch so the previous account's
    // name can't outlive the session on a shared browser. Best-effort.
    try { localStorage.removeItem('pingolin_pending_display_name'); } catch { /* ignore */ }
    setUser(null);
    setIsLoggedIn(false);
    setKeysLoaded(false);
    setEffectivePremium(false);
    setPremiumSource('none');
  },

  /**
   * The server refused a request of this page for another account (409
   * account_mismatch), or /auth/me named another account than the one this
   * page holds: someone else signed in on this browser since it loaded.
   * lib/accountBinding has latched, so nothing more goes out. This tab's state
   * and every key in memory go, and the page loads again as whoever is signed
   * in now, through the normal sign-in.
   */
  reloadAsSignedInAccount: () => {
    forgetTabState();
    authStore.clearLocalState();
    try { window.location.reload(); } catch { /* no page to load again */ }
  },

  // Durable, expensive-to-rebuild / cross-account artifacts, kept out of
  // clearLocalState and wiped only on an explicit logout or a confirmed
  // not-authenticated (401) response. After a transient network error the cookie
  // is preserved and the same user resumes, so they would only have to download
  // the offline geocoding tiles / PMTiles cache again.
  // PMTiles Cache-API entries + the geocoding IndexedDB tile/region stores. The
  //  safety-number ticks are not here: they are kept per viewing account, for
  // the keys compared (lib/memberVerification), across a sign-out as the pins
  // are, and the account's erasure takes them.
  clearDurableArtifacts: () => {
    // The geocoder lets go first (stores/geocoding): its open database would leave the delete below
    // waiting until the page goes, and its workers hold the account's tiles and lists in memory,
    // which a session ending here (no page load) would keep for as long as the page stays.
    releaseDurableArtifacts();
    // Purges the range cache older builds of this app wrote. Nothing fills it
    // now: the map reads tiles, which land in the ordinary browser HTTP cache
    // and cannot be cleared from script. See MapView for why no interceptor is
    // installed.
    try { void clearPMTilesCache(); } catch { /* ignore */ }
    try { indexedDB.deleteDatabase('geocoding-tiles'); } catch { /* ignore */ }
    try { indexedDB.deleteDatabase('geocoding-regions'); } catch { /* ignore */ }
    // Which kinds this browser plays without a sound (lib/notificationSounds): the account's choice, gone with it.
    try { indexedDB.deleteDatabase('track-notification-sounds'); } catch { /* ignore */ }
  },

  /**
   * Who /auth/me says is signed in, and how sure that is: 'signedIn';
   * 'signedOut' only on a confirmed answer (a JSON 401/403 after the retry, or
   * an answer naming no account); 'unreachable' for a server or network failure
   * (5xx, 429, a non-JSON 401/403 such as a WAF page, no connection), which
   * says nothing about the session. Only 'signedOut' may send the page to sign
   * in: the portal hands a signed-in visitor straight back, so leaving on a
   * failure would bounce the tab between the two.
   */
  checkAuth: async (): Promise<AuthCheck> => {
    try {
      // Auth uses HttpOnly cookies, so we just need to call /me
      // The cookie will be sent automatically via credentials: 'include'
      let response = await fetch(`${API_URL}/auth/me`, {
        credentials: 'include',
      });
      // Single retry on 401/403: absorbs the brief window right after
      // an SRP login redirect when the Set-Cookie header from
      // /auth/srp/step2 hasn't been committed to the cookie jar by the
      // time this page's first /me call leaves the browser. Without it,
      // the user is sent back to the login page after a successful
      // login. 200 ms is enough for the cookie store to settle and
      // short enough not to be noticed by a user who is signed in.
      if (!response.ok && (response.status === 401 || response.status === 403)) {
        await new Promise((r) => setTimeout(r, 200));
        response = await fetch(`${API_URL}/auth/me`, {
          credentials: 'include',
        });
      }
      if (response.ok) {
        const userData = await response.json();
        lastMeKem = userData?.data?.kem_public_key ?? null;
        // What every session of the account reads (seals alone), for this account's own copies.
        noteAccountTrackReads(userData?.data?.pq_reads?.track);
        // This account's own post-quantum-only statement, verified and kept once the keys are
        // loaded.
        noteAccountPqOnly(userData?.data?.pq_only?.track);
        // Whether the account is opted in to publishing one: only `true` is yes.
        noteAccountPqOnlyPublish(userData?.data?.pq_only_publish);
        // The account as this browser keys everything by: its canonical id.
        // Another spelling of the same account reads the same stores, and can't
        // open a fresh, empty one; an id that isn't a UUID signs nobody in, and
        // nothing is loaded or cleared.
        const signedIn = canonicalIdOrNull(userData?.data?.id);
        if (!signedIn) {
          console.warn('[auth] /auth/me named no account id this browser can key by; not signed in');
          setUser(null);
          setIsLoggedIn(false);
          setIsReady(true);
          return 'signedOut';
        }
        // Before anything is read or sent: this tab's state is used only for
        // the account it was kept for, what this browser keeps with no
        // account in it goes at an account change, and every request from
        // here names this account.
        bindTabTo(signedIn);
        const anotherAccountsBrowser = forgetAnotherAccountsItems(signedIn);
        holdAccount(signedIn);
        // The previous account's push subscription ends before this account's
        // page subscribes: re-sent for this account, the same endpoint would
        // keep the previous account's notifications reaching this browser.
        // Waited for, but not for long.
        if (anotherAccountsBrowser) {
          await Promise.race([endBrowserPushSubscription(), new Promise((r) => setTimeout(r, END_PUSH_WAIT_MS))]);
        }
        // The first sign-in after this browser's own sign-out is the explicit
        // one: kept records that still don't decode, or only their entries
        // that still don't read in full, are replaced now, and only now,
        // before anything reads them. A read that throws replaces nothing.
        if (takeSignedOutHere(signedIn)) {
          resetUnreadableRecordState(signedIn);
          resetUnreadableTrust(signedIn);
          resetUnreadableLedger(signedIn);
        }
        setUser({ ...userData.data, id: signedIn });
        setIsLoggedIn(true);
        // Fetch effective (own or circle-derived) premium in the background.
        void fetchPremiumStatus();

        // Keep the session sliding forward while the app is open so an active
        // user is never force-logged-out at the session timeout.
        startSessionRefresh();

        // Install the user's signing key. Prefer the real Ed25519 seed the
        // account portal sealed under client_key (so our wrap signatures
        // verify against the directory's signing_public_key); fall back to the
        // legacy X25519 shortcut only when the real seed isn't available
        // (account not yet re-logged-in via the portal). Persist the result so
        // a page refresh keeps the same key. Idempotent: does nothing if a
        // signing key is already loaded (e.g. restored from sessionStorage).
        const installSigningKeyIfPossible = (clientKeyData?: ClientKeyResponse | null) => {
          if (hasUserKeys() && !hasSigningKey()) {
            try {
              const ck = clientKeyData;
              const realLoaded = !!(
                ck?.client_key &&
                ck.encrypted_signing_private_key &&
                ck.encrypted_signing_private_key_nonce
              ) && installRealSigningKey(
                ck!.client_key as string,
                ck!.encrypted_signing_private_key as string,
                ck!.encrypted_signing_private_key_nonce as string
              );
              if (!realLoaded) installSigningKeyFromSharingKey();
              // Save the installed signing key so restoreFromSessionStorage()
              // keeps it on the next page refresh instead of reverting to the
              // shortcut.
              persistToSessionStorage();
            } catch (e) {
              console.warn('[auth] failed to install signing key:', errorLine(e));
            }
          }
          // The post-quantum root rides in the same blob: taken whenever this tab holds keys
          // and no root yet, not only when its signing key is new here. setKeysLoaded then
          // keeps it only if it is the account's.
          if (hasUserKeys() && !hasPqRoot() && clientKeyData?.client_key) {
            try {
              if (installPqRoot(clientKeyData.client_key, clientKeyData.encrypted_pq_root, clientKeyData.encrypted_pq_root_nonce)) {
                persistToSessionStorage();
              }
            } catch (e) {
              console.warn('[auth] failed to take the post-quantum root:', errorLine(e));
            }
          }
          // Rehydrate any persisted TOFU pin records for this user (the id
          // namespaces the durable localStorage blob).
          try { loadPinnedKeysFromStorage(user()?.id); } catch { /* non-fatal */ }
        };

        // Decrypt the server-stored client-key ciphertext with a wrapping key
        // `ck` (from the URL fragment or the hidden-iframe handoff) and persist
        // the keys locally. Returns true on success. Shared by the fragment
        // reader and the iframe federation so they use one identical
        // decrypt/persist path. We hold `ck` in memory, so the ciphertext fetch
        // can retry without the fragment/iframe (the portal writes the ciphertext
        // before handing off the key, but tolerate brief propagation).
        const restoreKeysWithClientKey = async (federated: FederatedKey): Promise<boolean> => {
          const { ck, blobId } = federated;
          for (let attempt = 0; attempt < 5; attempt++) {
            // Ask for this key's own blob. Without the id the server can only
            // return the shared legacy ciphertext, which after a login in any
            // other browser is sealed under a different key ("wrong secret key
            // for the given ciphertext").
            const clientKeyData = await getClientKeyFromServer(API_URL, blobId);
            // A blob that does not exist will not appear by waiting. The portal
            // minted this id and its write was refused (the 20/hour cap returns
            // 429 and the redirect happens anyway), so retrying just delays the
            // real outcome by five seconds and then reports it somewhere else.
            if (clientKeyData?.blob_missing) {
              fedLog('blob NAMED BY THE KEY DOES NOT EXIST — not retrying', {
                attempt,
                hint: 'the portal\'s client-key write was refused (see auth-api rate-limit warn)',
              });
              return false;
            }
            if (
              clientKeyData?.encrypted_private_key &&
              clientKeyData.encrypted_private_key_nonce
            ) {
              const restored = await restoreKeysFromServer(
                ck,
                clientKeyData.encrypted_private_key,
                clientKeyData.encrypted_private_key_nonce
              );
              if (restored) {
                // Install the signing key with the same wrapping key (never a server
                // client_key). The portal sealed the signing seed under it. The whole
                // answer goes in, with the key that opens it, so that the post-quantum
                // root comes along.
                installSigningKeyIfPossible({ ...clientKeyData, client_key: ck });
                // Persist locally so a refresh of this tab works without the
                // server: the wrapping key kept in sessionStorage is `ck`.
                persistKeysToStorage(ck);
                rememberBlobId(blobId);
                persistToSessionStorage();
                setKeysUnavailable(false);
                return true;
              }
              // Ciphertext present but the key didn't decrypt it. Retrying the
              // fetch cannot help, but the key can be replaced: tell the portal
              // to drop it and re-arm the fork, so the next hop finds no key and
              // asks for the password (which re-seals and fixes it) instead of
              // sending us back empty.
              const accountOrigin = getAccountOrigin();
              if (accountOrigin && !sessionStorage.getItem(INVALIDATE_GUARD)) {
                sessionStorage.setItem(INVALIDATE_GUARD, '1');
                console.warn('[auth] federated key does not decrypt the ciphertext — invalidating it');
                rememberBlobId(null);
                await invalidateFederatedKey(accountOrigin);
                // The fork guard was set on the way in; clear it so the ladder
                // may fork once more, now that the portal has nothing stale to
                // hand back.
                sessionStorage.removeItem('e2ee-fork-attempted');
              }
              return false;
            }
            // Ciphertext not there yet: wait and retry.
            if (attempt < 4) {
              await new Promise(r => setTimeout(r, 1000));
            }
          }
          return false;
        };

        // Later retries (`retryKeyHandoff`) take the same path as rung 4a below.
        silentHandoff = async () => {
          const accountOrigin = getAccountOrigin();
          if (!accountOrigin) return false;
          await initCrypto();
          const key = await requestKeyViaIframe(accountOrigin);
          const ok = !!key && await restoreKeysWithClientKey(key);
          // As rung 4a: a later keyless state may federate again.
          if (ok) sessionStorage.removeItem('e2ee-fork-attempted');
          return ok;
        };

        // Check if keys are already loaded (shouldn't happen on page refresh,
        // but handle it). Only this account's are kept.
        if (hasUserKeys() && !tabKeysAreTheAccounts(userData.data)) {
          fedLog('keys held are not this account\'s: dropped');
          dropTabKeys();
        }
        if (hasUserKeys()) {
          installSigningKeyIfPossible();
          sessionStorage.removeItem('e2ee-reload-attempted');
          sessionStorage.removeItem('e2ee-fork-attempted');
          setKeysLoaded(true);
          setIsReady(true);
          return 'signedIn';
        }

        // Does this account have keys to restore? Its public key says so,
        // never the presence of /me's password-wrapped master key, which this
        // web never opens.
        if (accountHasKeys(userData.data)) {
          await initCrypto();

          // 1. Try sessionStorage first (instant, survives page refresh)
          //    Only if they are this account's keys; if not, they go
          //    and the next rungs fetch the account's.
          const restoredFromSession = await restoreFromSessionStorage();
          const sessionKeysTheirs = restoredFromSession && tabKeysAreTheAccounts(userData.data);
          fedLog('sessionStorage', { restored: restoredFromSession, theAccounts: sessionKeysTheirs });
          if (restoredFromSession && !sessionKeysTheirs) dropTabKeys();
          if (sessionKeysTheirs) {
            installSigningKeyIfPossible();
            setKeysLoaded(true);
            setIsReady(true);
            return 'signedIn';
          }

          // 2. Cross-origin fragment handoff. The account portal appended the
          //    wrapping key to the redirect URL fragment (#ck=...); fragments
          //    never reach the server. Read it, strip it from the URL immediately,
          //    then fetch the ciphertext and decrypt. We hold the key in memory,
          //    so the ciphertext fetch can retry without the fragment (the portal
          //    writes the ciphertext before redirecting, but tolerate brief
          //    propagation).
          const fragmentKey = readClientKeyFromFragment();
          fedLog('fragment', { present: !!fragmentKey });
          if (fragmentKey) {
            stripClientKeyFragment();
            const fragOk = await restoreKeysWithClientKey(fragmentKey);
            fedLog('fragment restore', { ok: fragOk });
            if (fragOk) {
              // Handoff succeeded: reset the guard so a future keyless state
              // (e.g. cleared storage) can federate again.
              sessionStorage.removeItem('e2ee-fork-attempted');
              setKeysLoaded(true);
              setIsReady(true);
              return 'signedIn';
            }
          }

          // 3. This tab's sessionStorage: decrypt the locally-stored ciphertext
          //    with the locally-stored wrapping key (never the server). Populated
          //    by a prior handoff in this tab.
          fedLog('kept copy', { hasPersisted: hasPersistedKeys() });
          if (hasPersistedKeys()) {
            const localClientKey = getLocalClientKey();
            if (localClientKey) {
              // Only if it is this account's key.
              const restored = await restoreKeysFromStorage(localClientKey);
              const sealedKeyTheirs = restored && tabKeysAreTheAccounts(userData.data);
              fedLog('kept copy restore', { ok: restored, theAccounts: sealedKeyTheirs });
              if (restored && !sealedKeyTheirs) dropTabKeys();
              if (sealedKeyTheirs) {
                // Also persist to sessionStorage for future page refreshes
                persistToSessionStorage();
                // Reload the signing seed from the server ciphertext, unwrapped
                // with the local wrapping key (still never a server client_key).
                const clientKeyData = await getClientKeyFromServer(API_URL, recallBlobId());
                installSigningKeyIfPossible({ ...(clientKeyData ?? {}), client_key: localClientKey });
                setKeysLoaded(true);
                setIsReady(true);
                return 'signedIn';
              }
            }
          }

          // 4. Session is valid but we have no keys and no fragment or stored
          //    key, e.g. this is the first time this product is opened while the
          //    user is already logged in at the account portal.
          //
          //    4a. First try the hidden-iframe + postMessage handoff (iframe
          //    federation): frame the account portal's /federate responder and
          //    ask it for the wrapping key. No navigation: the key never touches
          //    a URL/address bar/history and there's no login-page flash. Reuses
          //    the same decrypt /persist path as the fragment reader.
          const accountOrigin = getAccountOrigin();
          fedLog('rung4a iframe start', { hasAccountOrigin: !!accountOrigin });
          if (accountOrigin) {
            const t0 = Date.now();
            const iframeKey = await requestKeyViaIframe(accountOrigin);
            fedLog('rung4a iframe result', {
              gotKey: !!iframeKey,
              hasBlobId: !!iframeKey?.blobId,
              ms: Date.now() - t0,
            });
            const ifOk = !!iframeKey && await restoreKeysWithClientKey(iframeKey);
            if (iframeKey) fedLog('rung4a iframe restore', { ok: ifOk });
            if (ifOk) {
              sessionStorage.removeItem('e2ee-fork-attempted');
              setKeysLoaded(true);
              setIsReady(true);
              return 'signedIn';
            }
          }

          //    4b. Iframe handoff unavailable (portal not logged in / no key /
          //    framing blocked / timeout): fall back to the full-page redirect
          //    fork. Go once through the (cookie-)logged-in portal, which
          //    redirects back with the key in the #ck= fragment, with no
          //    password and no key held by the server. Guarded so a portal that
          //    can't federate (its local key was cleared) degrades instead of
          //    looping.
          const forkAttempted = sessionStorage.getItem('e2ee-fork-attempted');
          fedLog('rung4b fork', { alreadyAttempted: !!forkAttempted });
          if (!forkAttempted) {
            sessionStorage.setItem('e2ee-fork-attempted', '1');
            const authUiUrl = safeAuthUiUrl();
            const returnUrl = encodeURIComponent(window.location.href);
            console.warn('E2EE keys not available — federating via account portal');
            window.location.href = `${authUiUrl}/login?redirect=${returnUrl}`;
            return 'signedIn'; // Navigating away to the portal
          }
          // Portal couldn't federate a key (e.g. its localStorage was cleared):
          // give up; a fresh portal login will re-seal + hand one off.
          fedLog('GAVE UP — no key recovered; keysLoaded will be set anyway', { hasUserKeys: hasUserKeys() });
          console.warn('Could not federate E2EE keys via portal — encrypted features unavailable until next portal login');
          // Say so on screen: without the keys circle names render as "Circle"
          // and places and members don't open. The flag is reactive and the
          // message lives in a component, because stores cannot translate (i18n
          // here is hook-only).
          setKeysUnavailable(true);
        }
        // Mark keys as loaded even if restoration failed: this unblocks
        // circle fetching and other features. Names will show as "Circle"
        // instead of decrypted names, but the app remains functional.
        setKeysLoaded(true);
        setIsReady(true);
        return 'signedIn';
      } else {
        // Only a confirmed not-authenticated response (401/403 after the retry above)
        // means the session is gone. fetch() does not throw on a 5xx/429, so those
        // land here too and are treated like the network-error catch below: the cookie
        // is preserved and the same user resumes, so their E2EE keys and the durable
        // offline/verification caches stay. A Cloudflare/WAF HTML challenge also
        // returns 401/403, but with an HTML body, so require the response to be our
        // JSON API error.
        const isJsonError =
          response.headers.get('content-type')?.includes('application/json') ?? false;
        const unauthenticated =
          (response.status === 401 || response.status === 403) && isJsonError;
        if (unauthenticated) {
          // Clear local state but don't call the logout endpoint, to avoid
          // clearing the shared auth cookie (which would log out other apps).
          // Genuinely logged out, so also wipe the durable artifacts.
          authStore.clearLocalState();
          authStore.clearDurableArtifacts();
          setIsReady(true);
          return 'signedOut';
        }
        // Transient server error (5xx/429), or a 401/403 whose body is not JSON
        // (e.g. an HTML WAF challenge): reflect logged-out in memory but preserve
        // keys and durable caches; the next check retries.
        setUser(null);
        setIsLoggedIn(false);
        setIsReady(true);
        return 'unreachable';
      }
    } catch {
      // Transient network/API error: the cookie is preserved and the same user
      // will resume, so clear only in-memory/light state. Do NOT wipe the durable
      // geocoding/PMTiles caches or SAS markers.
      authStore.clearLocalState();
      setIsReady(true);
      return 'unreachable';
    }
  },

  redirectToLogin: () => {
    const returnUrl = encodeURIComponent(window.location.href);
    const authUiUrl = safeAuthUiUrl();
    window.location.href = `${authUiUrl}/login?redirect=${returnUrl}`;
  },

  logout: async () => {
    // auth-api doesn't refuse a request named for another account: a sign-out
    // from a page that holds another account than the one signed in now would
    // sign that one out, and wipe what this browser keeps for it. Nothing is
    // signed out; the page loads again as that account.
    if ((await checkSignedInAccount()) === 'other') return;
    // The next sign-in of this account here is an explicit one (storeHealth).
    markSignedOutHere(user()?.id);
    // This browser's other Track tabs hold the same session: they end it too,
    // at once, rather than at their next refused request (lib/sessionEnd).
    const signingOut = canonicalIdOrNull(user()?.id);
    // Best-effort: tear down this browser's web-push subscription so the server
    // stops fanning notifications to a device that just logged out (and the
    // browser drops the PushManager registration). Non-fatal on failure.
    try {
      await unsubscribeFromPush();
    } catch {
      // Ignore errors
    }
    try {
      // Call logout endpoint to clear the cookie
      await fetch(`${API_URL}/auth/logout`, {
        method: 'POST',
        credentials: 'include',
      });
    } catch {
      // Ignore errors
    }
    authStore.clearLocalState();
    // Explicit logout: also wipe the durable offline/verification artifacts.
    authStore.clearDurableArtifacts();
    // And the changes waiting to sync on this browser, here and only here:
    // `clearDurableArtifacts` also runs when a session merely expires, and
    // then the same person signing back in finds them waiting.
    await wipePendingChanges();
    if (signingOut) announceSessionEnd('signedOut', signingOut);
    const authUiUrl = safeAuthUiUrl();
    window.location.href = `${authUiUrl}/login`;
  },

  // Check if user has crypto keys loaded (for E2EE features)
  hasCryptoKeys: () => hasUserKeys(),

  // Resend verification email (for unauthenticated users)
  resendVerificationEmail: async (email: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const response = await fetch(`${API_URL}/auth/resend-verification`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
        credentials: 'include',
      });

      const data = await response.json();
      return { success: data.success, error: data.error };
    } catch {
      return { success: false, error: appWords('common.networkError') };
    }
  },
};
