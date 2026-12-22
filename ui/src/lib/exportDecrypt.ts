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
 * The export's decrypter: the file the server serves for this account
 * (ExportDataModal), made readable here, section by section. Out of the
 * component so it runs on its own.
 */

import {
  decryptWithPlaceKeyV2,
  unwrapPlaceKey,
  hasCircleKey,
  openAvatar,
  unwrapAvatarKeyForSelf,
  openExportFileKeys,
  eraseExportFileKeys,
  decryptExportField,
  SELF_CIRCLE_ID,
  type EncryptedData,
  type ExportFileKeys,
} from './crypto';
import { base64ToBytes, bytesToBase64 } from './base64Utils';
import { canonicalIdOrNull, circleIdFromServer } from './canonicalId';
import { isReceivablePicture } from './jpeg';
import { buildExportedCheckInRows, buildExportedLocationRows } from './restoreExport';

export const UNAVAILABLE = '[unavailable]';

/**
 * One row's reads: `unverified` once a field of it opened only with the file's
 * own key (the server's word, since the export's wraps carry no signer).
 */
interface RowReads {
  unverified: boolean;
}

/** `key_unverified: true` on a row a field of which only the file's own key opened; the restore skips such a row. */
const unverifiedMark = (row: RowReads) => (row.unverified ? { key_unverified: true } : {});

/**
 * Try to decrypt an encrypted blob using a circle/self key: every key held
 * here, then the file's own. An envelope row (wrapped_msg_key from the
 * mobile SDK) the same way. Returns the plaintext string or a placeholder if
 * no key opens it; `row` learns when only the file's key did.
 */
function tryDecrypt(file: ExportFileKeys, circleId: string, encrypted: EncryptedData, fieldTag: string, row?: RowReads): string {
  try {
    const out = decryptExportField(file, circleId, encrypted, fieldTag);
    if (out.fromFile && row) row.unverified = true;
    return out.text;
  } catch {
    return UNAVAILABLE;
  }
}

/**
 * Try to decrypt and JSON-parse a location payload.
 * Returns the parsed object with lat/lng/accuracy or a placeholder.
 */
function tryDecryptLocation(file: ExportFileKeys, circleId: string, encrypted: EncryptedData, row?: RowReads): any {
  const plaintext = tryDecrypt(file, circleId, encrypted, 'location', row);
  if (plaintext === UNAVAILABLE) return { raw: UNAVAILABLE };
  try {
    return JSON.parse(plaintext);
  } catch {
    return { raw: plaintext };
  }
}

/**
 * This account's photo as the file carries it: the picture itself, as a JPEG
 * data URL, or the placeholder when it doesn't open here. Never the ciphertext
 * or its key, which read nothing in a readable file. `account`: whose photo it
 * must be (it is bound to its owner).
 */
function readOwnPhoto(avatar: any, account: string | null | undefined): any {
  let photo = UNAVAILABLE;
  try {
    const owner = canonicalIdOrNull(account);
    if (owner) {
      const key = unwrapAvatarKeyForSelf(owner, avatar.avatar_id, base64ToBytes(avatar.owner_wrap_nonce), base64ToBytes(avatar.owner_wrapped_key));
      const ciphertext = base64ToBytes(avatar.ciphertext);
      const picture = openAvatar(key, owner, avatar.avatar_id, base64ToBytes(avatar.nonce), ciphertext);
      if (isReceivablePicture(picture)) photo = `data:image/jpeg;base64,${bytesToBase64(picture)}`;
    }
  } catch { /* not with the keys held here */ }
  return { avatar_id: avatar.avatar_id, updated_at: avatar.updated_at, photo };
}

/**
 * Decrypt the full export data, producing readable plaintext fields.
 * `account`: the account signed in here.
 *
 * The circles' keys the file carries are this account's membership wraps,
 * with no signer (export.rs CircleMembershipExport): the server's word. They
 * read this file and nothing else (a file-only key store, wiped when the
 * file is read), and never enter the key store this browser seals, delivers
 * and signs from.
 */
export function decryptExportData(data: any, account?: string | null): any {
  // Only rows that name a circle, each by its canonical id: the export's
  // circles are memberships, never the personal key's slot, whose key no row
  // here may be read into.
  const circles: any[] | null = Array.isArray(data.circles)
    ? data.circles.flatMap((c: any) => {
        const id = circleIdFromServer(c?.circle_id);
        return id === null ? [] : [{ ...c, circle_id: id }];
      })
    : null;
  const file = openExportFileKeys((circles ?? [])
    .filter((c) => c.encrypted_circle_key && c.ephemeral_public_key)
    .map((c) => ({ circleId: c.circle_id, version: c.key_version, wrap: c.encrypted_circle_key, ephemeralPublicKey: c.ephemeral_public_key })));
  try {
    return readExport(data, circles, file, account);
  } finally {
    eraseExportFileKeys(file);
  }
}

function readExport(data: any, circles: any[] | null, file: ExportFileKeys, account: string | null | undefined): any {
  const result: any = { metadata: data.metadata };
  // place_id -> the circle it belongs to, and place_id -> its unwrapped key
  // where it has one. Populated while decrypting places, consumed by
  // boundary_events, which arrive sealed to the same key.
  const placeCircleById = new Map<string, string>();
  const placeKeyById = new Map<string, string>();

  // Decrypt devices (names encrypted with self key)
  if (data.devices) {
    result.devices = data.devices.map((d: any) => ({
      id: d.id,
      name: tryDecrypt(file, SELF_CIRCLE_ID, d.encrypted_name, 'device_name'),
      device_type: d.device_type,
      day_bucket: d.day_bucket,
    }));
  }

  // Decrypt circles (names encrypted with circle key)
  if (circles) {
    result.circles = circles.map((c: any) => {
      const row: RowReads = { unverified: false };
      return {
        circle_id: c.circle_id,
        // Format 1.13: a name Pingolin hid is not in the file: no name, and the mark says why.
        name: c.name_withheld ? null : tryDecrypt(file, c.circle_id, c.encrypted_name, 'name', row),
        ...(c.name_withheld ? { name_withheld: true } : {}),
        role: c.role,
        key_version: c.key_version,
        joined_day_bucket: c.joined_day_bucket,
        ...unverifiedMark(row),
      };
    });
  }

  // Decrypt places. A personal place is sealed under a per-place key, not
  // under a circle key: unwrap it from the owner-side wrap the export
  // carries. Without that wrap such a place would be written to the file as
  // "[encrypted - key unavailable]" and a restore would have nothing to put
  // back. Legacy circle-owned rows have no wrap and decrypt under the circle
  // key.
  if (data.places) {
    result.places = data.places.map((p: any) => {
      const circleId = p.circle_id || SELF_CIRCLE_ID;
      let placeKey: string | null = null;
      // Remembered for boundary_events below, which are sealed to the place
      // they belong to and would otherwise have no way to resolve a key.
      placeCircleById.set(p.id, circleId);
      if (p.wrapped_key && p.wrapped_key_nonce && hasCircleKey(SELF_CIRCLE_ID)) {
        try {
          placeKey = unwrapPlaceKey(SELF_CIRCLE_ID, p.wrapped_key, p.wrapped_key_nonce);
        } catch {
          // Fall through to the circle-key path, as the places store does:
          // a populated wrap on a row that is actually legacy is survivable.
        }
      }
      if (placeKey) placeKeyById.set(p.id, placeKey);
      const row: RowReads = { unverified: false };
      const field = (blob: EncryptedData, tag: string) => {
        if (!placeKey) return tryDecrypt(file, circleId, blob, tag, row);
        try {
          return decryptWithPlaceKeyV2(placeKey, blob, tag);
        } catch {
          return UNAVAILABLE;
        }
      };
      const locationText = field(p.encrypted_location, 'location');
      let location: any;
      if (locationText === UNAVAILABLE) location = { raw: UNAVAILABLE };
      else {
        try {
          location = JSON.parse(locationText);
        } catch {
          location = { raw: locationText };
        }
      }
      const name = field(p.encrypted_name, 'name');
      return {
        id: p.id,
        circle_id: p.circle_id,
        name,
        location,
        radius_meters: p.radius_meters,
        created_day_bucket: p.created_day_bucket,
        ...unverifiedMark(row),
      };
    });
  }

  // Decrypt check-ins. A check-in with no circle (personal, or one whose
  // circle was deleted) is sealed under the self key, exactly like a personal
  // place. The writer resolves that, and lives beside the reader for the same
  // reason the locations writer does.
  if (data.check_ins) {
    result.check_ins = buildExportedCheckInRows(data.check_ins, {
      message: (circleId, encrypted) => tryDecrypt(file, circleId, encrypted, 'message'),
      point: (circleId, encrypted) => tryDecryptLocation(file, circleId, encrypted),
    });
  }

  // Decrypt locations (payload encrypted with circle key). The row shape is
  // built by the module that also reads it back, so the file cannot quietly
  // stop carrying a field the restore path needs.
  if (data.locations) {
    result.locations = buildExportedLocationRows(data.locations, {
      point: (circleId, encrypted) => tryDecryptLocation(file, circleId, encrypted),
      timestamp: (circleId, encrypted) => tryDecrypt(file, circleId, encrypted, 'timestamp'),
    });
  }

  // Config sections pass through as they arrive. They are the part a restore
  // actually reads, and they are already plaintext apart from the encrypted
  // target ids. Those stay encrypted deliberately: a decrypted copy in a
  // file on disk would show who a rule watches.
  //
  // Copied by name, not by spreading `data`: this function builds its result
  // from scratch so that a section it does not understand cannot leak an
  // undecrypted blob into a file the user believes is readable. Adding a
  // section to the export means adding it here too.
  for (const key of ['alerts', 'alert_rules', 'inactivity_alerts', 'privacy', 'preferences'] as const) {
    if (data[key] !== undefined) result[key] = data[key];
  }

  // The sections the server sends whole, only carried across; one left out
  // here would be missing from the file. Nothing in them is encrypted: a
  // profile row, an invitation, an alert that fired, a browser push
  // registration. The exception is the wrapped key in place_shares, which
  // stays wrapped on purpose: it is key material, not content, and unwrapping
  // it into a plaintext file would put a place's key in a document people
  // email to themselves.
  for (const key of [
    'profile',
    'circle_invites',
    'alert_events',
    'place_shares',
    'web_push_subscriptions',
    // Format 1.5. notification_history is the notifications delivered to you,
    // with the title and body the server itself composed, so they are
    // readable here. circle_activity is your own actions in the circle log;
    // the server deliberately withholds the rows where somebody acted on you,
    // because those name the other person.
    'notification_history',
    'circle_activity',
    // Format 1.9. The addresses you block from inviting you to a circle, as
    // your own list shows them. Nothing in it is sealed, and it says nothing
    // of who blocks you: the server never serves that.
    'blocked_people',
  ] as const) {
    if (data[key] !== undefined) result[key] = data[key];
  }

  // Format 1.10. This account's own photo, opened with its personal key.
  if (data.avatar) result.avatar = readOwnPhoto(data.avatar, account);

  // Destinations: a journey you set. Everything that says where you were
  // going is sealed under the destination's circle key, so decrypt what we
  // can and leave the rest as it stands.
  if (data.destinations) {
    result.destinations = data.destinations.map((d: any) => {
      const row: RowReads = { unverified: false };
      return {
        ...d,
        destination: d.encrypted_destination
          ? tryDecryptLocation(file, d.circle_id, d.encrypted_destination, row)
          : null,
        dest_name: d.encrypted_dest_name
          ? tryDecrypt(file, d.circle_id, d.encrypted_dest_name, 'dest_name', row)
          : null,
        eta: d.encrypted_eta ? tryDecrypt(file, d.circle_id, d.encrypted_eta, 'eta', row) : null,
        encrypted_destination: undefined,
        encrypted_dest_name: undefined,
        encrypted_eta: undefined,
        ...unverifiedMark(row),
      };
    });
  }

  // Circle notifications you raised. The position it carried is sealed to the
  // circle it went to; the device state alongside it is sealed the same way.
  if (data.circle_notifications) {
    result.circle_notifications = data.circle_notifications.map((n: any) => {
      const row: RowReads = { unverified: false };
      return {
        ...n,
        location: n.encrypted_location
          ? tryDecryptLocation(file, n.circle_id, n.encrypted_location, row)
          : null,
        device_state: n.encrypted_device_state
          ? tryDecrypt(file, n.circle_id, n.encrypted_device_state, 'device_state', row)
          : null,
        encrypted_location: undefined,
        encrypted_device_state: undefined,
        ...unverifiedMark(row),
      };
    });
  }

  // boundary_events are your own arrivals at and departures from your places.
  // The row is plaintext apart from two fields, which are sealed to the place
  // they belong to, so they decrypt with the key that place resolved above.
  if (data.boundary_events) {
    result.boundary_events = data.boundary_events.map((b: any) => {
      const placeKey = placeKeyById.get(b.place_id) || null;
      const circleId = placeCircleById.get(b.place_id) || SELF_CIRCLE_ID;
      const row: RowReads = { unverified: false };
      const field = (blob: EncryptedData | null | undefined, tag: string) => {
        if (!blob) return null;
        if (!placeKey) return tryDecrypt(file, circleId, blob, tag, row);
        try {
          return decryptWithPlaceKeyV2(placeKey, blob, tag);
        } catch {
          return UNAVAILABLE;
        }
      };
      return {
        id: b.id,
        place_id: b.place_id,
        event_type: field(b.encrypted_event_type, 'boundary_event_type'),
        device_id: field(b.encrypted_device_id, 'boundary_device_id'),
        day_bucket: b.day_bucket,
        occurred_at_ms: b.occurred_at_ms,
        ...unverifiedMark(row),
      };
    });
  }

  return result;
}
