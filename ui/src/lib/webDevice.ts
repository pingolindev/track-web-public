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
 * This browser's device identity.
 *
 * Device-gated endpoints require a `device_id` the caller owns, verified
 * server-side as
 *
 *     EXISTS(SELECT 1 FROM push_device_tokens
 *             WHERE device_id = $1 AND user_id = $2 AND is_active = TRUE)
 *
 *   `POST /api/v1/push/subscribe` writes only
 *   `web_push_subscriptions`, a different table, so with
 *   that alone a browser could never satisfy the check.
 *
 *   Registering here is what opens them, and what puts
 *   this browser in the user's device list. The ownership
 *   check stays as it is; this gives the browser a device
 *   of its own.
 *
 * Not for "Notify my circle": raising one is phone-only, and nothing in the
 * web app calls `POST /api/v1/sos`. Receiving one does not need any of this:
 * web push is delivered from `web_push_subscriptions` by track-backend
 * itself (`send_web_push_to_user`), not through `push_device_tokens`.
 *
 * The push coupling
 *   `push_device_tokens` cannot hold a row with no way to reach it:
 *   push_token_bridge refuses a `webpush` row without a `push_endpoint`, and a
 *   registration with no push type writes nothing at all while still answering
 *   201 (a device_id that every device-gated endpoint then rejects). So a
 *   browser only gets a device once it has a push subscription.
 *
 * One per account
 *   The id is kept per account
 *   (`pingolin.track.web_device_id.<canonical id>`): the next account signed
 *   in on this browser registers a device of its own, never the previous
 *   account's. The id an older build kept for the whole browser is taken up
 *   only by the account it was kept for (see `takeUpBrowserWideDeviceId`).
 */
import { canonicalIdOrNull } from './canonicalId';
import { heldAccount } from './accountBinding';
import { errorLine } from './errorLine';

/** An older build's one id for the whole browser. */
const BROWSER_DEVICE_ID_KEY = 'pingolin.track.web_device_id';

/** Where `account`'s device id is kept. */
const deviceIdKey = (account: string): string => `${BROWSER_DEVICE_ID_KEY}.${account}`;

/**
 * The device id this browser registered for `account` (by default the account
 * this page holds), or null if it has none yet.
 *
 * Synchronous and cheap so a component can gate on it during render.
 */
export function getWebDeviceId(account: string | null = heldAccount()): string | null {
  const who = canonicalIdOrNull(account);
  if (!who) return null;
  try {
    return localStorage.getItem(deviceIdKey(who));
  } catch {
    // Private-mode / storage-disabled browsers. Treated as "no device", which
    // degrades to the same disabled-button path as never having registered.
    return null;
  }
}

function rememberWebDeviceId(account: string, id: string): void {
  try {
    localStorage.setItem(deviceIdKey(account), id);
  } catch {
    /* nothing we can do; the next registration will mint a fresh one */
  }
}

/**
 * At sign-in: the id an older build kept for the whole browser is `account`'s
 * when the browser's last account was this one (`same`), and taken up as its
 * own if it has none; otherwise whose it is can't be told, and it goes.
 */
export function takeUpBrowserWideDeviceId(account: string, same: boolean): void {
  try {
    const kept = localStorage.getItem(BROWSER_DEVICE_ID_KEY);
    if (kept === null) return;
    const who = canonicalIdOrNull(account);
    if (same && who && localStorage.getItem(deviceIdKey(who)) === null) localStorage.setItem(deviceIdKey(who), kept);
    localStorage.removeItem(BROWSER_DEVICE_ID_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Register this browser as a device against the push endpoint it just
 * subscribed with, and remember the id.
 *
 * Idempotent: the id is generated once and reused, and the server upserts on
 * `(user_id, push_type, push_endpoint)`, so re-registering the same browser
 * refreshes its row rather than accumulating new ones.
 *
 * Best-effort. A failure here must not fail the push subscription that
 * triggered it: the notifications still work, and only this browser is missing
 * from the device list, and from any device-gated endpoint, until the next
 * successful attempt.
 *
 * @param endpoint the push subscription endpoint just accepted by the server
 */
export async function registerWebDevice(endpoint: string): Promise<string | null> {
  // The account this page holds: its own id, never another account's.
  const account = heldAccount();
  if (!account) return null;
  // Reuse the existing id if we have one, so a re-subscribe updates this
  // browser's row instead of leaving an orphan behind.
  const existing = getWebDeviceId(account);
  const deviceId = existing ?? crypto.randomUUID();

  try {
    const response = await fetch('/api/v1/devices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        device_id: deviceId,
        // The server calls a browser push endpoint "webpush" but accepts it
        // under the name "unifiedpush" (`map_push_type` in
        // push_token_bridge). Sending "webpush" here is rejected as an
        // unknown type, which silently writes no token row.
        push_type: 'unifiedpush',
        push_endpoint: endpoint,
        // The server cannot work it out from `push_type`: a de-Googled
        // Android phone registers a UnifiedPush endpoint too. `POST
        // /api/v1/sos` refuses platform 'web' (raising a circle notification
        // is phone-only), so this is what makes that refusal land on browsers
        // only.
        platform: 'web',
        // Empty placeholders: the server validates these blobs but discards
        // them (no device name or type is sent), and omitting them entirely
        // fails validation on older parsers.
        encrypted_device_name: { nonce: '', ciphertext: '' },
        encrypted_device_type: { nonce: '', ciphertext: '' },
      }),
    });

    if (!response.ok) {
      console.error('[webDevice] registration failed', response.status);
      return null;
    }

    const body = await response.json();
    const id = body?.data?.id ?? deviceId;
    rememberWebDeviceId(account, id);
    return id;
  } catch (err) {
    console.error('[webDevice] registration error', errorLine(err));
    return null;
  }
}

/** Forget `account`'s device here (by default the account this page holds), on unsubscribe. */
export function forgetWebDevice(account: string | null = heldAccount()): void {
  const who = canonicalIdOrNull(account);
  if (!who) return;
  try {
    localStorage.removeItem(deviceIdKey(who));
  } catch {
    /* ignore */
  }
}
