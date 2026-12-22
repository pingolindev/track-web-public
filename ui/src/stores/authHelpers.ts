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
 * What stores/auth asks the server about the account's keys: whether it has
 * any, and this browser's sealed copy of them.
 */

import { refreshSession } from '../lib/apiClient';

/** A standard-base64 32-byte public key, as /auth/me writes it. */
const PUBLIC_KEY_B64 = /^[A-Za-z0-9+/]{43}=$/;

/**
 * Does /auth/me say this account has keys to restore here? Its public sharing
 * key says so: at the top level, or where /me carries it today (inside
 * `encrypted_keys`). Never the presence of the password-wrapped master key,
 * which the web never opens.
 */
export function accountHasKeys(me: unknown): boolean {
  if (!me || typeof me !== 'object') return false;
  const m = me as { sharing_public_key?: unknown; encrypted_keys?: { sharing_public_key?: unknown } | null };
  const key = m.sharing_public_key ?? m.encrypted_keys?.sharing_public_key;
  return typeof key === 'string' && PUBLIC_KEY_B64.test(key);
}

/**
 * Response from client-key endpoint with encrypted private key for cross-origin E2EE
 */
export interface ClientKeyResponse {
  client_key: string | null;
  encrypted_private_key?: string;
  encrypted_private_key_nonce?: string;
  // The account portal also seals the user's real Ed25519 signing seed
  // under client_key. Cross-origin clients load it so share/key-wrap
  // signatures verify against the directory's signing_public_key.
  encrypted_signing_private_key?: string;
  encrypted_signing_private_key_nonce?: string;
  /** The account's post-quantum root, sealed under client_key by the account site. */
  encrypted_pq_root?: string;
  encrypted_pq_root_nonce?: string;
  /**
   * Server says: you asked for a blob by name and it does not exist.
   *
   * Distinct from "not written yet", which looks identical on the wire (both are
   * an empty 200, so a sibling origin racing the portal's write retries rather
   * than failing). A blob that will never appear must not be retried: the
   * portal's write was refused (e.g. the 20/hour cap) and no amount of waiting
   * produces it.
   */
  blob_missing?: boolean;
}

/**
 * Retrieve client key and encrypted private key from server. The
 * encrypted private key enables cross-origin E2EE.
 *
 * @param apiUrl - Base API URL
 * @returns Client key data or null if not found
 */
export async function getClientKeyFromServer(
  apiUrl: string = '',
  blobId?: string | null,
): Promise<ClientKeyResponse | null> {
  try {
    // Name the blob this browser's wrapping key opens. Omitted when we don't
    // have an id (portal on an older bundle), in which case the server
    // returns the legacy single blob.
    const query = blobId ? `?blob_id=${encodeURIComponent(blobId)}` : '';
    const url = `${apiUrl}/auth/client-key${query}`;
    let response = await fetch(url, { credentials: 'include' });
    // Refused: the session can have moved past this tab's token. The account
    // page, framed for the key handoff, refreshes the session as it loads and
    // is removed before that reply lands, so its new cookies never arrive.
    // Refresh now, even if this tab did a moment ago, and ask once more.
    if (response.status === 401 && (await refreshSession({ force: true }))) {
      response = await fetch(url, { credentials: 'include' });
    }

    if (response.ok) {
      const data = await response.json();
      // The server does not store the wrapping key, so client_key is always
      // null here. Gate on the ciphertext instead: the wrapping key arrives
      // via the redirect fragment, the iframe handoff or sessionStorage, never
      // from the server.
      if (data.data?.encrypted_private_key) {
        return {
          client_key: data.data.client_key ?? null,
          encrypted_private_key: data.data.encrypted_private_key,
          encrypted_private_key_nonce: data.data.encrypted_private_key_nonce,
          encrypted_signing_private_key: data.data.encrypted_signing_private_key,
          encrypted_signing_private_key_nonce: data.data.encrypted_signing_private_key_nonce,
          encrypted_pq_root: data.data.encrypted_pq_root,
          encrypted_pq_root_nonce: data.data.encrypted_pq_root_nonce,
        };
      }
      // No ciphertext. Still report a named blob that does not exist, so the
      // caller can stop retrying something that will never arrive. Callers gate
      // on `encrypted_private_key`, so this object is still falsy for them.
      if (data.data?.blob_missing) {
        return { client_key: null, blob_missing: true };
      }
    }

    return null;
  } catch {
    return null;
  }
}

