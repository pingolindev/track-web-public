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
 * Web Push notification management
 * Handles subscription/unsubscription and service worker registration
 */

import type { QuotaError } from './limits';
import { registerWebDevice, forgetWebDevice } from './webDevice';
import { vermontReport } from './vermont';
import { errorLine } from './errorLine';

/**
 * Outcome of a push-subscription attempt, with the reason it failed, so a
 * caller can surface an upgrade prompt on a server rejection (notably the
 * free-tier `premium_required_web_push` 402) instead of doing nothing when the
 * user clicks "Enable".
 */
export interface SubscribeResult {
  ok: boolean;
  /** HTTP status when the failure came from the server. */
  status?: number;
  /** Canonical gating code, e.g. `premium_required_web_push`. */
  errorCode?: string;
  /** Structured quota context from a gated 402, when present. */
  quota?: QuotaError;
  /** Human-readable message (server's, or a local reason). */
  error?: string;
  /** Coarse failure category for callers that don't inspect the fields above. */
  reason?: 'unsupported' | 'no-vapid' | 'permission-denied' | 'server' | 'exception';
}

/**
 * Encode raw subscription key bytes as UNPADDED base64url.
 *
 * RFC 8291 (and every web-push library that implements it) requires base64url
 * for `p256dh` and `auth`: alphabet `-` and `_`, no `=` padding. `btoa()`
 * produces standard base64 (`+`, `/`, `=`), so its output MUST be translated
 * before it is sent.
 *
 * The server stores the value verbatim, so a standard-base64 key is persisted
 * and then rejected by the sender when it builds the message ("request has
 * invalid cryptographic keys"), before any network request.
 */
function toBase64Url(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// Convert URL-safe base64 to Uint8Array
function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding)
    .replace(/-/g, '+')
    .replace(/_/g, '/');

  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);

  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

let vapidPublicKey: string | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;

/**
 * Check if push notifications are supported
 */
export function isPushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window;
}

/**
 * Get the VAPID public key from the server
 */
async function getVapidPublicKey(): Promise<string | null> {
  if (vapidPublicKey) return vapidPublicKey;

  try {
    const response = await fetch('/api/v1/push/vapid-public-key');
    if (!response.ok) return null;

    const data = await response.json();
    if (data.success && data.data?.public_key) {
      vapidPublicKey = data.data.public_key;
      return vapidPublicKey;
    }
    return null;
  } catch (error) {
    console.error('Failed to get VAPID public key:', errorLine(error));
    return null;
  }
}

/**
 * The worker's URL: public/sw.js, served extension-less (Dockerfile.ui `location
 * = /sw`). Cloudflare caches by extension and can hold /sw.js at the edge for
 * hours after a deploy, so an update check there would get the previous worker;
 * /sw comes back DYNAMIC. The scope stays '/', so registering it updates an
 * existing /sw.js registration in place, push subscription included.
 * `updateViaCache: 'none'` keeps the browser's own HTTP cache out of the update
 * check as well, as note-ui registers its worker.
 */
const SERVICE_WORKER_URL = '/sw';

/**
 * Register the service worker
 */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!isPushSupported()) {
    console.warn('Push notifications are not supported');
    return null;
  }

  if (swRegistration) return swRegistration;

  try {
    swRegistration = await navigator.serviceWorker.register(SERVICE_WORKER_URL, { updateViaCache: 'none' });
    console.log('Service worker registered');
    return swRegistration;
  } catch (error) {
    console.error('Failed to register service worker:', errorLine(error));
    return null;
  }
}

/**
 * Check if currently subscribed to push notifications
 */
export async function isSubscribed(): Promise<boolean> {
  const registration = await registerServiceWorker();
  if (!registration) return false;

  const subscription = await registration.pushManager.getSubscription();
  return !!subscription;
}

/**
 * Subscribe to push notifications.
 * Uses HttpOnly cookie authentication for security (no token exposed to JS).
 *
 * Returns a structured [SubscribeResult] rather than a bare boolean so the
 * caller can react to *why* it failed, in particular a free-tier
 * `premium_required_web_push` 402, which must surface an upgrade prompt instead
 * of failing silently.
 */
export async function subscribeToPush(): Promise<SubscribeResult> {
  const registration = await registerServiceWorker();
  if (!registration) return { ok: false, reason: 'unsupported' };

  const publicKey = await getVapidPublicKey();
  if (!publicKey) {
    console.error('VAPID public key not available');
    return { ok: false, reason: 'no-vapid', error: 'Notifications are unavailable right now.' };
  }

  try {
    // Request notification permission if not already granted
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      console.log('Notification permission denied');
      return { ok: false, reason: 'permission-denied' };
    }

    // Create push subscription
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
    });

    // Send subscription to server using cookie auth (not Bearer token)
    const response = await fetch('/api/v1/push/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include', // Send HttpOnly cookies for authentication
      body: JSON.stringify({
        endpoint: subscription.endpoint,
        keys: {
          p256dh: toBase64Url(subscription.getKey('p256dh')!),
          auth: toBase64Url(subscription.getKey('auth')!),
        },
        user_agent: navigator.userAgent,
        // A minor's browser in Vermont (lib/vermont.ts); absent for anyone else.
        vermont: vermontReport(),
      }),
    });

    if (!response.ok) {
      // Surface a gated 402 (error_code + quota) so the caller can prompt to
      // upgrade. Roll back the local browser subscription the server rejected so
      // the app doesn't report itself as "subscribed" with no server record.
      let errorCode: string | undefined;
      let quota: QuotaError | undefined;
      let error: string | undefined;
      try {
        const data = await response.json();
        errorCode = data.error_code;
        quota = data.quota;
        error = data.error;
      } catch {
        /* non-JSON error body */
      }
      try {
        await subscription.unsubscribe();
      } catch {
        /* best-effort cleanup */
      }
      console.error('Failed to save subscription to server', response.status, errorCode);
      return { ok: false, reason: 'server', status: response.status, errorCode, quota, error };
    }

    // Now that this browser has an endpoint the server accepted, register it as
    // a device. That is what puts it in the user's device list and unlocks the
    // device-gated endpoints (see lib/webDevice.ts). Deliberately awaited but
    // not fatal: the push subscription above already succeeded and must be
    // reported as such.
    await registerWebDevice(subscription.endpoint);

    console.log('Push subscription successful');
    return { ok: true };
  } catch (error) {
    console.error('Failed to subscribe to push:', errorLine(error));
    return {
      ok: false,
      reason: 'exception',
      error: error instanceof Error ? error.message : undefined,
    };
  }
}

/**
 * Unsubscribe from push notifications.
 * Uses HttpOnly cookie authentication for security (no token exposed to JS).
 */
export async function unsubscribeFromPush(): Promise<boolean> {
  const registration = await registerServiceWorker();
  if (!registration) return false;

  try {
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return true; // Already unsubscribed

    // Unsubscribe from push manager
    await subscription.unsubscribe();

    // Remove from server using cookie auth (not Bearer token)
    await fetch('/api/v1/push/unsubscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include', // Send HttpOnly cookies for authentication
      body: JSON.stringify({
        endpoint: subscription.endpoint,
      }),
    });

    // The device row was keyed on the endpoint that just went away, so the id
    // we were holding no longer resolves. Drop it rather than leave a stale one
    // that would make the UI offer an action the server will 404.
    forgetWebDevice();

    console.log('Push unsubscription successful');
    return true;
  } catch (error) {
    console.error('Failed to unsubscribe from push:', errorLine(error));
    return false;
  }
}

/**
 * Another account signed in on this browser: the push subscription this browser
 * holds was registered for the previous one. It is ended here, in the browser
 * only: the push service then answers the server's next send to the previous
 * account's row with 410, and the server deletes that row. Nothing is sent as
 * the account signed in now, which has no row for this endpoint to end. The
 * account signed in now subscribes afresh, with an endpoint of its own
 * (ensurePushSubscription, when its notifications are on). An existing service
 * worker only: none registered means nothing to end.
 */
export async function endBrowserPushSubscription(): Promise<void> {
  if (!isPushSupported()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/sw.js');
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription) await subscription.unsubscribe();
  } catch (error) {
    console.warn('[WebPush] Could not end the previous account\'s subscription:', errorLine(error));
  }
}

/**
 * Request notification permission from the user.
 * Returns the permission state: 'granted', 'denied', or 'default'.
 */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (!('Notification' in window)) {
    return 'denied';
  }
  return Notification.requestPermission();
}

/**
 * Get the current notification permission state without prompting.
 */
export function getNotificationPermission(): NotificationPermission | null {
  if (!('Notification' in window)) {
    return null;
  }
  return Notification.permission;
}

/**
 * POST a subscription this browser already holds back to the server.
 *
 * The upsert behind `/api/v1/push/subscribe` is `ON CONFLICT (user_id,
 * endpoint) DO UPDATE ... is_active = TRUE, failed_count = 0`, the one
 * statement that revives a deactivated row. So re-sending an unchanged
 * subscription is not a no-op: it is the only thing that can undo a server-side
 * deactivation.
 *
 * Returns false when the server refused (e.g. the free-tier
 * `premium_required_web_push` 402), so the caller can tell "the server has a
 * live row for this browser" from "it does not".
 */
async function resendSubscription(subscription: PushSubscription): Promise<boolean> {
  try {
    const response = await fetch('/api/v1/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        endpoint: subscription.endpoint,
        keys: {
          p256dh: toBase64Url(subscription.getKey('p256dh')!),
          auth: toBase64Url(subscription.getKey('auth')!),
        },
        user_agent: navigator.userAgent,
        // A minor's browser in Vermont (lib/vermont.ts); absent for anyone else.
        vermont: vermontReport(),
      }),
    });
    return response.ok;
  } catch (error) {
    console.warn('[WebPush] Could not refresh the subscription:', errorLine(error));
    return false;
  }
}

/**
 * Ensure the service worker is registered and push subscription is active.
 * Call this silently when notifications are already granted.
 * Returns true if subscription is active.
 */
export async function ensurePushSubscription(): Promise<boolean> {
  if (!isPushSupported()) return false;

  const permission = getNotificationPermission();
  if (permission !== 'granted') return false;

  // Check if already subscribed
  const registration = await registerServiceWorker();
  if (!registration) return false;

  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    // A browser subscription is not evidence that the server can reach it.
    //
    // The server deactivates a subscription after three failed sends (a timeout
    // counts), and nothing about that reaches the browser: `getSubscription()`
    // keeps returning the same live-looking object. Returning true on sight of
    // it would leave a deactivated browser (a laptop asleep through three
    // alerts, say) without web push until the user toggled notifications off
    // and on.
    //
    // Re-POSTing it is cheap (one idempotent upsert per app load) and it is the
    // only self-healing there is, because the deactivation is invisible from
    // here. If the server refuses, fall through and rebuild the subscription
    // from scratch rather than report a subscription the server has no row for.
    if (await resendSubscription(existing)) return true;

    console.warn('[WebPush] Server rejected the stored subscription, re-subscribing');
    try {
      await existing.unsubscribe();
    } catch {
      /* best-effort: subscribeToPush replaces it either way */
    }
  }

  // Permission is granted but no subscription exists: subscribe silently
  return (await subscribeToPush()).ok;
}

/** The retry waiting now, if any: one per page is enough. */
let pendingRetry: (() => void) | null = null;

/**
 * After a subscribe that failed although permission was granted (MapView's
 * "Couldn't turn on notifications just now. Track will try again by itself."):
 * try again by itself when the browser is back online or the page gets focus
 * again, until one works or permission is withdrawn. Every load tries anyway
 * (MapView's start-up `ensurePushSubscription()`). Returns how to stop.
 */
export function retryPushSubscriptionLater(deps: {
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  permission?: () => NotificationPermission | null;
  ensure?: () => Promise<boolean>;
} = {}): () => void {
  if (pendingRetry) return pendingRetry;
  const target = deps.target !== undefined ? deps.target : typeof window === 'undefined' ? null : window;
  if (!target) return () => {};
  const permission = deps.permission ?? getNotificationPermission;
  const ensure = deps.ensure ?? ensurePushSubscription;
  let running = false;
  const stop = () => {
    target.removeEventListener('online', attempt);
    target.removeEventListener('focus', attempt);
    if (pendingRetry === stop) pendingRetry = null;
  };
  const attempt = async () => {
    if (running) return;
    if (permission() !== 'granted') {
      stop();
      return;
    }
    running = true;
    try {
      if (await ensure()) stop();
    } catch {
      // The next 'online' or focus tries again.
    } finally {
      running = false;
    }
  };
  target.addEventListener('online', attempt);
  target.addEventListener('focus', attempt);
  pendingRetry = stop;
  return stop;
}
