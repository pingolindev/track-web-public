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

import { describe, it, expect, beforeAll } from 'vitest';
import {
  initCrypto,
  storeSelfKey,
  encryptDataV2,
  encryptLocationV2,
  decryptDataV2,
  SELF_CIRCLE_ID,
} from './crypto';

/**
 * The packed location plaintext, through the real cipher.
 *
 * locationCodec.test.ts pins the byte layout. This pins that a location sealed
 * by this client comes back out of the AEAD as the JSON document every reader in
 * the app expects, and that stored rows with a JSON plaintext still open.
 *
 * Uses real libsodium, no mocks, so the AEAD, the key and the AAD are the real
 * ones. Nothing here changes any of those; only the bytes inside them differ.
 */

const LOCATION = {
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

/** XChaCha20-Poly1305 ciphertext is plaintext + a 16-byte tag, so the hex
 *  ciphertext measures the sealed plaintext exactly. */
const sealedPlaintextLength = (hexCiphertext: string) => hexCiphertext.length / 2 - 16;

describe('packed location plaintext through the real cipher', () => {
  beforeAll(async () => {
    await initCrypto();
    const sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
    storeSelfKey(sodium.randombytes_buf(32));
  });

  it('seals 35 bytes where the JSON document would have been 168+', () => {
    const sealed = encryptLocationV2(SELF_CIRCLE_ID, LOCATION, 'location');
    expect(sealedPlaintextLength(sealed.ciphertext)).toBe(35);
    expect(JSON.stringify(LOCATION).length).toBeGreaterThan(150);
  });

  it('reads its own packed write back as the JSON document readers expect', () => {
    const sealed = encryptLocationV2(SELF_CIRCLE_ID, LOCATION, 'location');
    const plaintext = decryptDataV2(SELF_CIRCLE_ID, sealed, 'location');

    // Every consumer does JSON.parse on this, so it must be valid JSON.
    const decoded = JSON.parse(plaintext);
    expect(decoded.latitude).toBe(LOCATION.latitude);
    expect(decoded.longitude).toBe(LOCATION.longitude);
    expect(decoded.altitude).toBe(LOCATION.altitude);
    expect(decoded.speed).toBe(LOCATION.speed);
    expect(decoded.heading).toBe(LOCATION.heading);
    expect(decoded.accuracy).toBe(LOCATION.accuracy);
    expect(decoded.timestamp).toBe(LOCATION.timestamp);
    expect(decoded.battery_level).toBe(LOCATION.battery_level);
    expect(decoded.is_charging).toBe(true);
  });

  it('still opens a legacy JSON location, which is what every existing row is', () => {
    const legacy = JSON.stringify(LOCATION);
    const sealed = encryptDataV2(SELF_CIRCLE_ID, legacy, 'location');
    expect(sealedPlaintextLength(sealed.ciphertext)).toBe(legacy.length);

    const plaintext = decryptDataV2(SELF_CIRCLE_ID, sealed, 'location');
    expect(plaintext).toBe(legacy);
    expect(JSON.parse(plaintext).latitude).toBe(LOCATION.latitude);
  });

  it('opens the web `{lat,lng}` shape a phone never wrote', () => {
    // Older rows use short names. The packed reader must leave these readable:
    // it only intercepts payloads whose first byte is the packed magic.
    const legacy = JSON.stringify({ lat: 51.5, lng: -0.1, timestamp: 1757203200000 });
    const sealed = encryptDataV2(SELF_CIRCLE_ID, legacy, 'location');
    expect(decryptDataV2(SELF_CIRCLE_ID, sealed, 'location')).toBe(legacy);
  });

  it('leaves every non-location plaintext untouched', () => {
    // The packed-location detection sits in the shared byte-to-string step, so
    // prove it cannot corrupt the other things sealed under a circle key.
    const cases: [string, string][] = [
      ['timestamp', '1787458765476'],
      ['user_id', '11111111-1111-1111-1111-111111111111'],
      ['name', 'Family'],
      ['message', 'on my way — running late 🙂'],
      ['device_state', JSON.stringify({ battery: 42, charging: false })],
      ['event_type', 'arrival'],
    ];
    for (const [tag, value] of cases) {
      const sealed = encryptDataV2(SELF_CIRCLE_ID, value, tag);
      expect(decryptDataV2(SELF_CIRCLE_ID, sealed, tag)).toBe(value);
    }
  });

  it('round-trips a location with no optional fields at all', () => {
    const minimal = {
      latitude: -33.8688197,
      longitude: 151.2092955,
      timestamp: 1757203200000,
    };
    const sealed = encryptLocationV2(SELF_CIRCLE_ID, minimal, 'location');
    expect(sealedPlaintextLength(sealed.ciphertext)).toBe(18);

    const decoded = JSON.parse(decryptDataV2(SELF_CIRCLE_ID, sealed, 'location'));
    expect(decoded.latitude).toBe(minimal.latitude);
    expect(decoded.longitude).toBe(minimal.longitude);
    expect(decoded.timestamp).toBe(minimal.timestamp);
    expect(decoded.altitude).toBeNull();
    expect(decoded.battery_level).toBeNull();
    expect(decoded.is_charging).toBeNull();
  });
});
