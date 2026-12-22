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
 * Publishing a newly minted self key, in an order that survives a refusal.
 *
 * A refused publish must not leave the new key in use: installed before the
 * server's answer, it would seal data nobody else can open. MapView would then
 * only log the failure:
 *
 *   console.error('[MapView] Failed to store self key on server:', storeResponse.status)
 *
 * Every personal location sealed after that point would be unreadable by the
 * phone, by the account portal, and by this browser on its next load, and
 * nothing would say so. That is worse than the overwrite the server's refusal
 * (`TRACK_SELF_KEY_REPLACE_GUARD`) exists to prevent.
 *
 * The order is: mint, publish, and install only if the server took it. A refusal
 * leaves the browser with no self key: the account's history is sealed under the
 * key the server kept, and this browser cannot read or extend it until it
 * obtains that one.
 *
 * What a refusal means: `409` + `key_self_key_in_use`: the server holds a self
 * key and something is encrypted under it, so it refused to replace it. The data
 * is intact under the key the server kept. The device that holds that key has to
 * re-publish it (track-android: Settings → My Encryption Keys → Re-publish, plus
 * an automatic hourly-capped heal, and a wake when a device reports it cannot
 * use the copy), after which this page picks it up by itself.
 *
 * Deliberately not retried and not worked around. A refusal is the server
 * declining to destroy key material; sending it again with `replace: true` is
 * the destruction it declined, and no automatic path should ever choose that on
 * the user's behalf.
 */
import { prepareSelfKey, commitSelfKey, discardSelfKey, ensureMlDsa } from './crypto';
import { pqSealWritersEnabled, pqSealAloneWritersEnabled } from './pqWriters';
import { accountHeldToPairs, accountReadsSealAlone } from './accountReadiness';
import { errorLine } from './errorLine';

/** `ErrorCode::KEY_SELF_KEY_IN_USE` in crates/track-backend/src/error_codes.rs. */
export const KEY_SELF_KEY_IN_USE = 'key_self_key_in_use';

export type SelfKeyPublishResult =
  /** The server accepted the key and it is now installed locally. */
  | { status: 'published' }
  /**
   * The server refused: it holds a self key that is protecting data. Nothing is
   * installed locally, and nothing on the server changed.
   */
  | { status: 'refused' }
  /**
   * Anything else: a network error, a 5xx, a malformed reply. Nothing is
   * installed locally either way; "we could not publish" and "we were told no"
   * differ only in what the user should be told, never in what we keep.
   */
  | { status: 'failed'; httpStatus?: number };

/**
 * Mint a self key, publish it, and install it only if the server took it.
 *
 * `replace` is not sent: this is the mint path, and it must be refusable. The
 * flag exists for a device re-publishing a key it already holds. The one
 * exception is `overPreResetCopy`: the copy the server holds opens only
 * through an identity from before a password reset, which no device of this
 * account uses any more. It is kept here, retired, to read the history sealed
 * under it; there is nothing to lose, so the new key goes over it rather than
 * waiting for a device that no longer exists.
 *
 * `rotateForSealsAlone` is the other: this browser holds the key in use, the published copy is it
 * but still has a classical wrap, and every session of the account reads a seal alone. A new key
 * goes over it as a seal alone, never as a classical copy (`failed` without minting anything
 * otherwise); the server keeps the replaced copy, retired, and `storeSelfKey` keeps the old key
 * here to read with.
 *
 * `ownerUserId` lets the wrap go out signed by the account's own signing key
 * (when the real one is loaded). Once they hold a self key, our other devices
 * refuse an unsigned replacement, because an unsigned "own" wrap is exactly
 * what a server substituting its own key would send.
 */
export async function publishNewSelfKey(
  ownerUserId?: string,
  opts: { overPreResetCopy?: boolean; rotateForSealsAlone?: boolean } = {},
): Promise<SelfKeyPublishResult> {
  if (opts.rotateForSealsAlone && (!ownerUserId || !pqSealWritersEnabled() || !pqSealAloneWritersEnabled() || !accountReadsSealAlone())) {
    return { status: 'failed' };
  }
  let wrap: ReturnType<typeof prepareSelfKey>;
  // The seal goes with its ML-DSA half once that code is loaded; without it, the Ed25519 half
  // alone.
  if (pqSealWritersEnabled()) {
    try {
      await ensureMlDsa();
    } catch {
      // A crypto module without it (a test's stand-in), or a chunk that did not load.
    }
  }
  try {
    // Post-quantum: the same key sealed to this account's own X-Wing key beside the wrap.
    wrap = prepareSelfKey(ownerUserId, { pqSeal: pqSealWritersEnabled() });
  } catch (err) {
    console.error('[selfKeyPublish] Failed to generate a self key:', errorLine(err));
    discardSelfKey();
    return { status: 'failed' };
  }

  const alone = !!wrap.pqWrap && !!wrap.pqWrapSignature && pqSealAloneWritersEnabled() && accountReadsSealAlone();
  // The writers' rule: from an account held to pairs the personal copy is a seal signed by both
  // halves, alone, or it is not written.
  if (accountHeldToPairs() && !(alone && wrap.pqWrapSignatureMldsa)) {
    console.info('[selfKeyPublish] no personal copy published: only a seal may go and none could be made');
    discardSelfKey();
    return { status: 'failed' };
  }
  if (opts.rotateForSealsAlone && !alone) {
    // No seal could be made here (no root, or no real signing key): the rotation is for nothing.
    discardSelfKey();
    return { status: 'failed' };
  }
  let response: Response;
  try {
    response = await fetch('/api/v1/users/me/self-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        // A seal alone when every session of the account reads one: no classical copy.
        ...(alone ? {} : {
          encrypted_self_key: wrap.encryptedSelfKey,
          ephemeral_public_key: wrap.ephemeralPublicKey,
          // Omitted, not empty, when unsigned: an older server ignores the field
          // either way, and a newer one stores exactly what it is given.
          ...(wrap.wrapSignature ? { wrap_signature: wrap.wrapSignature } : {}),
        }),
        // The recorded pseudonym is the published copy's, stored with these
        // bytes.
        ...(wrap.userPseudonym ? { user_pseudonym: wrap.userPseudonym } : {}),
        ...(wrap.pqWrap && wrap.pqWrapSignature ? { pq_wrap: wrap.pqWrap, pq_wrap_signature: wrap.pqWrapSignature } : {}),
        ...(wrap.pqWrap && wrap.pqWrapSignature && wrap.pqWrapSignatureMldsa ? { pq_wrap_signature_mldsa: wrap.pqWrapSignatureMldsa } : {}),
        ...(opts.overPreResetCopy || opts.rotateForSealsAlone ? { replace: true } : {}),
      }),
    });
  } catch (err) {
    // The request may or may not have reached the server. Keeping the key on the
    // chance that it did is the wrong trade: a key the server does not hold is
    // unrecoverable, an extra mint next load is not.
    console.error('[selfKeyPublish] Failed to reach the server:', errorLine(err));
    discardSelfKey();
    return { status: 'failed' };
  }

  if (response.ok) {
    commitSelfKey();
    console.log('[selfKeyPublish] Self key published and installed');
    return { status: 'published' };
  }

  // Nothing is installed from here down. The branches below only decide what to
  // tell the user; the key is gone in all of them.
  discardSelfKey();

  // The error code when the body gives us one, the status when it does not.
  // `409` on this endpoint has exactly one cause (`store_self_key` answers with
  // the guard's conflict or with 400/500), so a body we cannot parse must not
  // downgrade a refusal into a generic failure, which would lose the one piece
  // of information that makes it actionable.
  let errorCode: string | undefined;
  try {
    errorCode = (await response.json())?.error_code;
  } catch {
    // Body unreadable; the status still decides below.
  }

  if (errorCode === KEY_SELF_KEY_IN_USE || response.status === 409) {
    console.warn(
      '[selfKeyPublish] Server refused the self key: one is stored and holding data. ' +
        'Nothing was installed locally; the device holding that key must re-publish it.',
    );
    return { status: 'refused' };
  }

  console.error('[selfKeyPublish] Failed to store self key on server:', response.status);
  return { status: 'failed', httpStatus: response.status };
}
