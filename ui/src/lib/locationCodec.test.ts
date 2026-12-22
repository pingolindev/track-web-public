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

import { describe, it, expect } from 'vitest';
import {
  encodeLocation,
  encodeLocationWith,
  decodeLocation,
  isPackedLocation,
  packedLocationToJson,
  PACKED_LOCATION_MAGIC,
  type LocationInput,
} from './locationCodec';

// Cross-language parity guard for the packed location plaintext.
//
// These two vectors are locked on the Rust side in mobile-sdk
// crates/mobile-sdk/src/location_codec.rs (VECTOR_A_HEX / VECTOR_B_HEX, asserted
// by cross_language_vector_a_all_fields_present and
// cross_language_vector_b_no_optional_fields). If a change on either side broke
// byte parity, a location written by a phone would be unreadable in the browser
// and vice versa.
const VECTOR_A_HEX = 'b17fcf244e16c0753bb700f87821990100000000f4410000a03f00c089430000904057';
const VECTOR_B_HEX = 'b1003b07d0eb1bb5205a00f8782199010000';
// Vector C (cross_language_vector_c_zone_marked on the Rust side): a fix moved to
// a privacy zone's center, with the zone mark (bit 7); and the same fix unmarked,
// which is what both encoders write while the mark's writing is off.
const VECTOR_C_HEX = 'b198f7d64d1fc69bfd0700f87821990100000000fa4340';
const VECTOR_C_UNMARKED_HEX = 'b118f7d64d1fc69bfd0700f87821990100000000fa4340';

const hex = (u: Uint8Array) => Buffer.from(u).toString('hex');
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));

const vectorA: LocationInput = {
  latitude: 37.4219983,
  longitude: -122.084,
  altitude: 30.5,
  speed: 1.25,
  heading: 275.5,
  accuracy: 4.5,
  timestamp: 1757203200000,
  battery_level: 87,
  is_charging: true,
};

const vectorB: LocationInput = {
  latitude: -33.8688197,
  longitude: 151.2092955,
  altitude: null,
  speed: null,
  heading: null,
  accuracy: null,
  timestamp: 1757203200000,
  battery_level: null,
  is_charging: null,
};

describe('packed location plaintext — cross-language vectors', () => {
  it('vector A (every optional field present) is 35 bytes and matches Rust', () => {
    const encoded = encodeLocation(vectorA);
    expect(hex(encoded)).toBe(VECTOR_A_HEX);
    expect(encoded.length).toBe(35);
  });

  it('vector B (no optional fields) is 18 bytes and matches Rust', () => {
    const encoded = encodeLocation(vectorB);
    expect(hex(encoded)).toBe(VECTOR_B_HEX);
    expect(encoded.length).toBe(18);
  });

  it('decodes the Rust-side bytes back to the original values', () => {
    expect(decodeLocation(unhex(VECTOR_A_HEX))).toEqual({
      latitude: 37.4219983,
      longitude: -122.084,
      altitude: 30.5,
      speed: 1.25,
      heading: 275.5,
      accuracy: 4.5,
      timestamp: 1757203200000,
      battery_level: 87,
      is_charging: true,
    });
    expect(decodeLocation(unhex(VECTOR_B_HEX))).toEqual({
      latitude: -33.8688197,
      longitude: 151.2092955,
      altitude: null,
      speed: null,
      heading: null,
      accuracy: null,
      timestamp: 1757203200000,
      battery_level: null,
      is_charging: null,
    });
  });
});

describe('packed location plaintext — precision', () => {
  // A coordinate already on the 1e-7 grid must come back exactly. This is the
  // property that makes fixed-point safe for coordinates.
  it('round-trips grid coordinates exactly', () => {
    const cases: [number, number][] = [
      [0, 0],
      [37.4219983, -122.084],
      [-33.8688197, 151.2092955],
      [89.9999999, 179.9999999],
      [-89.9999999, -179.9999999],
      [-0.0000001, 0.0000001],
      [51.5074, -0.1278],
    ];
    for (const [latitude, longitude] of cases) {
      const decoded = decodeLocation(encodeLocation({ latitude, longitude, timestamp: 0 }));
      expect(decoded.latitude).toBe(latitude);
      expect(decoded.longitude).toBe(longitude);
    }
  });

  // An arbitrary f64 coordinate lands within half a grid step: 5e-8 degrees,
  // about 5.5mm. Far below any GPS fix's own error.
  it('keeps off-grid coordinates within half a grid step', () => {
    const cases: [number, number][] = [
      [37.42199827194214, -122.08400123456789],
      [-33.86881970123456, 151.20929551234567],
      [1 / 3, -2 / 7],
    ];
    for (const [latitude, longitude] of cases) {
      const decoded = decodeLocation(encodeLocation({ latitude, longitude, timestamp: 1 }));
      expect(Math.abs(decoded.latitude - latitude)).toBeLessThanOrEqual(5e-8);
      expect(Math.abs(decoded.longitude - longitude)).toBeLessThanOrEqual(5e-8);
    }
  });

  // Rust rounds half away from zero; Math.round rounds half toward +Infinity.
  // A southern/western coordinate exactly on a half-step is where they would
  // diverge, so pin it explicitly rather than trusting the helper.
  it('rounds negative half-steps away from zero, like Rust', () => {
    const encoded = encodeLocation({ latitude: -0.00000015, longitude: 0.00000015, timestamp: 0 });
    const view = new DataView(encoded.buffer);
    expect(view.getInt32(2, true)).toBe(-2);
    expect(view.getInt32(6, true)).toBe(2);
  });
});

describe('packed location plaintext — optional fields', () => {
  it('round-trips all 64 present/absent combinations at the right length', () => {
    for (let mask = 0; mask < 64; mask++) {
      const source: LocationInput = {
        latitude: 12.3456789,
        longitude: -98.7654321,
        timestamp: -1757203200000,
        altitude: mask & 1 ? -30.5 : null,
        speed: mask & 2 ? 1.25 : null,
        heading: mask & 4 ? 275.5 : null,
        accuracy: mask & 8 ? 4.5 : null,
        battery_level: mask & 16 ? 87 : null,
        is_charging: mask & 32 ? mask % 3 === 0 : null,
      };
      const encoded = encodeLocation(source);
      const floatCount = [1, 2, 4, 8].filter((b) => mask & b).length;
      expect(encoded.length).toBe(18 + 4 * floatCount + (mask & 16 ? 1 : 0));

      const decoded = decodeLocation(encoded);
      expect(decoded.latitude).toBe(source.latitude);
      expect(decoded.longitude).toBe(source.longitude);
      expect(decoded.timestamp).toBe(source.timestamp);
      expect(decoded.altitude).toBe(source.altitude);
      expect(decoded.speed).toBe(source.speed);
      expect(decoded.heading).toBe(source.heading);
      expect(decoded.accuracy).toBe(source.accuracy);
      expect(decoded.battery_level).toBe(source.battery_level);
      expect(decoded.is_charging).toBe(source.is_charging);
    }
  });

  it('keeps is_charging absent, false and true distinct', () => {
    const states: (boolean | null)[] = [null, false, true];
    const encodings = states.map((is_charging) => {
      const encoded = encodeLocation({ latitude: 1, longitude: 2, timestamp: 7, is_charging });
      expect(decodeLocation(encoded).is_charging).toBe(is_charging);
      return hex(encoded);
    });
    expect(new Set(encodings).size).toBe(3);
  });

  it('treats an omitted optional the same as an explicit null', () => {
    const omitted = encodeLocation({ latitude: 1, longitude: 2, timestamp: 7 });
    const explicit = encodeLocation({
      latitude: 1,
      longitude: 2,
      timestamp: 7,
      altitude: null,
      speed: null,
      heading: null,
      accuracy: null,
      battery_level: null,
      is_charging: null,
    });
    expect(hex(omitted)).toBe(hex(explicit));
  });
});

describe('packed location plaintext — format discrimination', () => {
  // The magic byte cannot begin valid UTF-8, so a packed payload and a legacy
  // JSON payload can never be mistaken for one another. crypto.ts relies on this
  // to route every plaintext correctly.
  it('never confuses a packed payload with a JSON one', () => {
    const packed = encodeLocation(vectorA);
    expect(isPackedLocation(packed)).toBe(true);
    expect(PACKED_LOCATION_MAGIC).not.toBe('{'.charCodeAt(0));

    const legacyJson = new TextEncoder().encode(
      '{"latitude":37.4219983,"longitude":-122.084,"timestamp":1757203200000}',
    );
    expect(isPackedLocation(legacyJson)).toBe(false);
    expect(isPackedLocation(new Uint8Array(0))).toBe(false);

    // And the packed bytes really are not decodable as text.
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(packed)).toThrow();
  });

  it('renders a packed payload as the JSON document readers expect', () => {
    const json = JSON.parse(packedLocationToJson(encodeLocation(vectorA)));
    expect(json.latitude).toBe(37.4219983);
    expect(json.longitude).toBe(-122.084);
    expect(json.timestamp).toBe(1757203200000);
    expect(json.battery_level).toBe(87);
    expect(json.is_charging).toBe(true);
    // Readers do `decrypted.lat ?? decrypted.latitude`, so latitude must be present.
    expect(json.lat).toBeUndefined();
  });
});

describe('packed location plaintext — the zone mark', () => {
  const vectorC: LocationInput = {
    latitude: 52.5194999,
    longitude: 13.4060998,
    accuracy: 500,
    timestamp: 1_757_203_200_000,
    battery_level: 64,
    zone_locked: true,
  };

  it('matches the Rust vector C byte for byte when the mark is written', () => {
    expect(hex(encodeLocationWith(vectorC, true))).toBe(VECTOR_C_HEX);
    expect(decodeLocation(unhex(VECTOR_C_HEX))).toEqual({
      latitude: 52.5194999,
      longitude: 13.4060998,
      altitude: null,
      speed: null,
      heading: null,
      accuracy: 500,
      timestamp: 1_757_203_200_000,
      battery_level: 64,
      is_charging: null,
      zone_locked: true,
    });
  });

  it('is not written while writing it is off, and an unmarked fix has no zone_locked key', () => {
    expect(hex(encodeLocation(vectorC))).toBe(VECTOR_C_UNMARKED_HEX);
    const unmarked = decodeLocation(unhex(VECTOR_C_UNMARKED_HEX));
    expect('zone_locked' in unmarked).toBe(false);
    expect('zone_locked' in decodeLocation(unhex(VECTOR_A_HEX))).toBe(false);
    expect(hex(encodeLocationWith({ ...vectorC, zone_locked: false }, true))).toBe(VECTOR_C_UNMARKED_HEX);
  });
});

describe('packed location plaintext — malformed input', () => {
  it('rejects truncated, over-long and reserved-bit payloads', () => {
    const good = encodeLocation(vectorA);

    expect(() => decodeLocation(good.subarray(0, 17))).toThrow();
    expect(() => decodeLocation(good.subarray(0, 20))).toThrow();

    const trailing = new Uint8Array(good.length + 1);
    trailing.set(good);
    expect(() => decodeLocation(trailing)).toThrow();

    // The zone mark's bit reads.
    const marked = Uint8Array.from(good);
    marked[1] |= 0x80;
    expect(decodeLocation(marked).zone_locked).toBe(true);

    expect(() => decodeLocation(Uint8Array.of(PACKED_LOCATION_MAGIC))).toThrow();
    expect(() => decodeLocation(new TextEncoder().encode('{"latitude":1}'))).toThrow();
  });

  it('refuses a non-finite coordinate rather than writing a broken row', () => {
    expect(() => encodeLocation({ latitude: NaN, longitude: 1, timestamp: 0 })).toThrow();
    expect(() => encodeLocation({ latitude: 1, longitude: Infinity, timestamp: 0 })).toThrow();
  });

  it('drops a non-finite optional, matching what the JSON encoder did', () => {
    const decoded = decodeLocation(
      encodeLocation({ ...vectorA, altitude: NaN, speed: -Infinity }),
    );
    expect(decoded.altitude).toBeNull();
    expect(decoded.speed).toBeNull();
    expect(decoded.heading).toBe(275.5);
  });
});

describe('packed location plaintext — size', () => {
  it('is a fraction of the JSON document it replaces', () => {
    const realistic: LocationInput = {
      latitude: 37.42199827194214,
      longitude: -122.08400123456789,
      altitude: 30.512340545654297,
      speed: 1.2534000873565674,
      heading: 275.5123291015625,
      accuracy: 4.512000560760498,
      timestamp: 1757203200123,
      battery_level: 87,
      is_charging: true,
    };
    const jsonLength = JSON.stringify(realistic).length;
    const packedLength = encodeLocation(realistic).length;
    expect(packedLength).toBe(35);
    expect(jsonLength).toBeGreaterThan(150);
    expect(packedLength * 4).toBeLessThan(jsonLength);
  });
});
