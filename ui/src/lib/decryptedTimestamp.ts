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
 * Turn a decrypted timestamp into a Date, whichever way it was written.
 *
 *
 * Every phone seals a timestamp as epoch milliseconds in a decimal string:
 * `timestampMs.toString()` on Android (SosRepository.kt, CheckInRepository.kt),
 * `String(nowMs)` on iOS (SOSManager.swift, CheckInManager.swift). `new
 * Date(str)` can't read that:
 *
 *     new Date("1787458765476")   // Invalid Date
 *
 * `new Date` parses a string as a date string, never as a millisecond count; only
 * a number argument is epoch millis. Raising a circle notification is phone-only,
 * so without this every emergency alert on the web would show "Invalid Date" as
 * its time.
 *
 * A caller's day-bucket fallback would not catch it, because an Invalid Date
 * object is truthy: `if (timestamp)` passes, and `.toLocaleString()` on it returns
 * the string "Invalid Date" rather than throwing.
 *
 * So anything unusable returns `null`, which lets a caller's fallback run.
 *
 * Both forms are accepted, for good: older versions of the web app wrote
 * `toISOString()` for their own check-ins, and those rows must keep opening. The
 * number form is accepted too because the SDK's location envelope carries
 * `timestamp` as an i64, which lands here as a JSON number.
 */
export function parseDecryptedTimestamp(
  raw: string | number | null | undefined
): Date | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'number') {
    return finiteDate(raw);
  }

  const trimmed = raw.trim();
  if (trimmed === '') return null;

  // Digits only: epoch millis. This MUST come before `new Date`, which would
  // make it the Invalid Date above.
  if (/^-?\d+$/.test(trimmed)) {
    return finiteDate(Number(trimmed));
  }

  // Anything else is a date string: ISO-8601 from the web app's own older rows,
  // RFC 3339 from the server. Date parses both.
  return validOrNull(new Date(trimmed));
}

/**
 * Encode a timestamp for the wire: epoch milliseconds, as a decimal string.
 *
 * This is the format both phones already write, and the one the whole product
 * standardises on for a sealed `encrypted_timestamp`. Use it for every new
 * ciphertext; `parseDecryptedTimestamp` keeps the old ISO rows readable.
 *
 * String, not number, because the field is a sealed scalar: `encryptDataV2`
 * takes a plaintext string. The SDK's location envelope is different: its
 * `timestamp` is a JSON number inside a JSON object, so write `Date.getTime()`
 * there directly rather than this.
 */
export function encodeTimestampForWire(when: Date): string {
  return String(when.getTime());
}

function finiteDate(ms: number): Date | null {
  // Guards NaN, ±Infinity, and any value beyond the ±8.64e15 ms Date can hold:
  // all of them produce an Invalid Date rather than an error.
  if (!Number.isFinite(ms)) return null;
  return validOrNull(new Date(ms));
}

function validOrNull(d: Date): Date | null {
  return Number.isNaN(d.getTime()) ? null : d;
}
