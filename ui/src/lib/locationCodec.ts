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
 * Packed binary encoding for the location plaintext: the bytes sealed by the
 * AEAD on every location write.
 *
 * This is the TypeScript twin of mobile-sdk `crates/mobile-sdk/src/location_codec.rs`.
 * The two MUST agree byte for byte: a location written by a phone is read by the
 * browser and vice versa, so a drift here means a row that decrypts but cannot be
 * understood. Both sides assert the same locked vectors: VECTOR_A_HEX / VECTOR_B_HEX
 * in `locationCodec.test.ts` and in the Rust `tests` module.
 *
 * Nothing here touches keys, nonces or AAD. This module only decides what bytes
 * go into the cipher; `crypto.ts` still chooses the key, generates the nonce and
 * selects the AAD exactly as before.
 *
 * # Wire layout (format version 1, magic 0xB1)
 *
 *   off  size  field
 *  ---  ----  -----------------------------------------------------------------
 *    0    1    magic/format version: 0xB1
 *    1    1    presence bitmap (FLAG_* below)
 *    2    4    latitude   i32 LE, degrees x 1e7
 *    6    4    longitude  i32 LE, degrees x 1e7
 *   10    8    timestamp  i64 LE, Unix milliseconds
 *  18   ...   present optional fields, in this order, nothing for absent ones:
 *               altitude  f32 LE (4)   if FLAG_ALTITUDE
 *               speed     f32 LE (4)   if FLAG_SPEED
 *               heading   f32 LE (4)   if FLAG_HEADING
 *               accuracy  f32 LE (4)   if FLAG_ACCURACY
 *               battery   u8     (1)   if FLAG_BATTERY
 *              is_charging carries no payload: its value is FLAG_IS_CHARGING_VALUE
 *              zone_locked carries no payload: it is FLAG_ZONE_LOCKED itself
 *
 * Minimum 18 bytes, maximum 35. The JSON document it replaces is 170-240 bytes.
 *
 * # Where the two languages differ
 *
 * 1. Rounding. Rust's `f64::round` rounds half away from zero; JavaScript's
 *    `Math.round` rounds half toward +Infinity. They disagree on negative half-values
 *    (Rust gives -1 for -0.5, JS gives -0), which would put a southern-hemisphere
 *    coordinate one 1e-7 step off on one platform only. Half-away-from-zero is
 *    implemented by hand below; do not replace it with `Math.round`.
 * 2. Float width. The four optional numbers are f32, not f64. `DataView.setFloat32`
 *    and Rust's `as f32` are both IEEE-754 round-to-nearest-even, so they agree, but
 *    a value read back is the f32 value, not the f64 that went in.
 *
 * # Reading older rows
 *
 * `isPackedLocation` distinguishes the two forms by the leading byte. 0xB1 is a
 * UTF-8 continuation byte, so it can never begin a well-formed UTF-8 string: a
 * packed payload and the legacy JSON document are unambiguous in both directions.
 * That is what lets `crypto.ts` hand every caller a JSON string regardless of
 * which form was on the wire.
 */

/** Format version / magic. A future layout change takes 0xB2. */
export const PACKED_LOCATION_MAGIC = 0xb1;

/** magic + bitmap + lat + lon + timestamp. */
const HEADER_LEN = 18;
/** Header plus every optional field present. */
const MAX_PACKED_LEN = HEADER_LEN + 4 + 4 + 4 + 4 + 1;

const FLAG_ALTITUDE = 0x01;
const FLAG_SPEED = 0x02;
const FLAG_HEADING = 0x04;
const FLAG_ACCURACY = 0x08;
const FLAG_BATTERY = 0x10;
const FLAG_IS_CHARGING = 0x20;
const FLAG_IS_CHARGING_VALUE = 0x40;
/**
 * The sender moved this fix to the center of one of its privacy zones. Decoders
 * from before the mark reject this bit, so nothing writes it until
 * ZONE_LOCKED_WRITE_ENABLED. No payload byte: a marked fix is as long as the same
 * fix unmarked. The last free bit; a further extension takes a new magic (0xB2).
 */
const FLAG_ZONE_LOCKED = 0x80;

/**
 * Mirrors mobile-sdk's ZONE_LOCKED_WRITE_ENABLED (location_codec.rs). Off until
 * every app that reads locations decodes the mark: an older decoder rejects the
 * whole payload. The browser writes no zone-locked fix today; this keeps both
 * encoders under the same rule.
 */
const ZONE_LOCKED_WRITE_ENABLED = false;

/**
 * A decoded location. Field names match the Rust `Location` struct (snake_case),
 * which is what every existing reader in this app accepts: they all read
 * `decrypted.lat ?? decrypted.latitude`. Absent optionals are `null`, matching
 * what `serde_json` produced for `None` and so keeping export files byte-stable.
 */
export interface PackedLocation {
  latitude: number;
  longitude: number;
  altitude: number | null;
  speed: number | null;
  heading: number | null;
  accuracy: number | null;
  timestamp: number;
  battery_level: number | null;
  is_charging: boolean | null;
  /**
   * Present (true) only on a fix moved to a privacy zone's center; absent
   * otherwise, as the SDK's JSON leaves it out, so a document without the mark is
   * unchanged. A place alert lets such a fix change nothing.
   */
  zone_locked?: true;
}

/** What `encodeLocation` accepts. Optionals may be omitted or null. */
export interface LocationInput {
  latitude: number;
  longitude: number;
  timestamp: number;
  altitude?: number | null;
  speed?: number | null;
  heading?: number | null;
  accuracy?: number | null;
  battery_level?: number | null;
  is_charging?: boolean | null;
  zone_locked?: boolean | null;
}

/** True when these bytes are a packed location rather than a UTF-8 document. */
export function isPackedLocation(bytes: Uint8Array): boolean {
  return bytes.length > 0 && bytes[0] === PACKED_LOCATION_MAGIC;
}

/**
 * Round half away from zero, as Rust's `f64::round` does. Not `Math.round`, which
 * rounds half toward +Infinity and would disagree at negative half-values.
 */
function roundHalfAwayFromZero(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

/** Degrees onto the 1e-7 fixed-point grid, guarding the i32 range. */
function toE7(degrees: number, limit: number, field: string): number {
  if (typeof degrees !== 'number' || !Number.isFinite(degrees)) {
    throw new Error(`encodeLocation: ${field} is not a finite number`);
  }
  const clamped = Math.min(Math.max(degrees, -limit), limit);
  return roundHalfAwayFromZero(clamped * 1e7);
}

/** A finite number, or null. A non-finite optional is treated as absent, as the
 * JSON encoding did (it wrote `null`, which read back as None). */
function finite(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Encode a location into its packed plaintext bytes (the zone mark only while writing it is on). */
export function encodeLocation(location: LocationInput): Uint8Array {
  return encodeLocationWith(location, ZONE_LOCKED_WRITE_ENABLED);
}

/** `encodeLocation`, saying whether the zone mark is written. Exported for the vector test. */
export function encodeLocationWith(location: LocationInput, writeZoneMark: boolean): Uint8Array {
  const latE7 = toE7(location.latitude, 90, 'latitude');
  const lonE7 = toE7(location.longitude, 180, 'longitude');

  if (!Number.isFinite(location.timestamp) || !Number.isSafeInteger(Math.trunc(location.timestamp))) {
    throw new Error('encodeLocation: timestamp is not a safe integer number of milliseconds');
  }

  const altitude = finite(location.altitude);
  const speed = finite(location.speed);
  const heading = finite(location.heading);
  const accuracy = finite(location.accuracy);
  const battery = finite(location.battery_level);
  const charging =
    location.is_charging === null || location.is_charging === undefined
      ? null
      : Boolean(location.is_charging);

  let flags = 0;
  if (altitude !== null) flags |= FLAG_ALTITUDE;
  if (speed !== null) flags |= FLAG_SPEED;
  if (heading !== null) flags |= FLAG_HEADING;
  if (accuracy !== null) flags |= FLAG_ACCURACY;
  if (battery !== null) flags |= FLAG_BATTERY;
  if (charging !== null) {
    flags |= FLAG_IS_CHARGING;
    if (charging) flags |= FLAG_IS_CHARGING_VALUE;
  }
  if (writeZoneMark && location.zone_locked === true) flags |= FLAG_ZONE_LOCKED;

  const optionalCount = [altitude, speed, heading, accuracy].filter((v) => v !== null).length;
  const length = HEADER_LEN + 4 * optionalCount + (battery !== null ? 1 : 0);

  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  view.setUint8(0, PACKED_LOCATION_MAGIC);
  view.setUint8(1, flags);
  view.setInt32(2, latE7, true);
  view.setInt32(6, lonE7, true);
  view.setBigInt64(10, BigInt(Math.trunc(location.timestamp)), true);

  let offset = HEADER_LEN;
  for (const value of [altitude, speed, heading, accuracy]) {
    if (value === null) continue;
    view.setFloat32(offset, value, true);
    offset += 4;
  }
  if (battery !== null) {
    // The Rust field is a u8, so only 0-255 is representable on either side.
    view.setUint8(offset, Math.min(Math.max(roundHalfAwayFromZero(battery), 0), 255));
    offset += 1;
  }
  return out;
}

/** Decode packed location bytes. Throws on anything malformed. */
export function decodeLocation(bytes: Uint8Array): PackedLocation {
  if (!isPackedLocation(bytes)) {
    throw new Error('decodeLocation: not a packed location payload');
  }
  if (bytes.length < HEADER_LEN) {
    throw new Error('decodeLocation: shorter than its fixed header');
  }
  if (bytes.length > MAX_PACKED_LEN) {
    throw new Error('decodeLocation: longer than any valid payload');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint8(1);

  const latitude = view.getInt32(2, true) / 1e7;
  const longitude = view.getInt32(6, true) / 1e7;

  const timestampBig = view.getBigInt64(10, true);
  const timestamp = Number(timestampBig);
  if (!Number.isSafeInteger(timestamp)) {
    throw new Error('decodeLocation: timestamp is outside the safe integer range');
  }

  let offset = HEADER_LEN;
  const readOptional = (flag: number): number | null => {
    if ((flags & flag) === 0) return null;
    if (offset + 4 > bytes.length) {
      throw new Error('decodeLocation: truncated mid-field');
    }
    const value = view.getFloat32(offset, true);
    offset += 4;
    return value;
  };

  const altitude = readOptional(FLAG_ALTITUDE);
  const speed = readOptional(FLAG_SPEED);
  const heading = readOptional(FLAG_HEADING);
  const accuracy = readOptional(FLAG_ACCURACY);

  let battery_level: number | null = null;
  if ((flags & FLAG_BATTERY) !== 0) {
    if (offset + 1 > bytes.length) {
      throw new Error('decodeLocation: truncated before battery_level');
    }
    battery_level = view.getUint8(offset);
    offset += 1;
  }

  const is_charging =
    (flags & FLAG_IS_CHARGING) !== 0 ? (flags & FLAG_IS_CHARGING_VALUE) !== 0 : null;

  // A payload longer than its bitmap describes is malformed, not something to
  // read the prefix of and ignore the rest.
  if (offset !== bytes.length) {
    throw new Error('decodeLocation: trailing bytes');
  }

  return {
    latitude,
    longitude,
    altitude,
    speed,
    heading,
    accuracy,
    timestamp,
    battery_level,
    is_charging,
    ...((flags & FLAG_ZONE_LOCKED) !== 0 ? { zone_locked: true as const } : {}),
  };
}

/**
 * A packed payload rendered as the equivalent JSON document.
 *
 * `crypto.ts` calls this so that every existing caller, all of which
 * `JSON.parse` the decrypt result, keeps working without knowing which form was
 * on the wire. The key names match what the SDK's JSON encoder produced, so an
 * export file or a re-seal built from this is unchanged from before.
 */
export function packedLocationToJson(bytes: Uint8Array): string {
  return JSON.stringify(decodeLocation(bytes));
}
