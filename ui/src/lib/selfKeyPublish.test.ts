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

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import {
  __deletePersonalKeyForTests,
  initCrypto, importPrivateKey, hasSelfKey, hasCircleKeyInUse, encryptData, decryptData,
  storeCircleKey, SELF_CIRCLE_ID, importSigningPrivateKey, installPqRoot,
} from './crypto';
import { publishNewSelfKey, KEY_SELF_KEY_IN_USE } from './selfKeyPublish';
import { noteAccountTrackReads, setAccountHeldToPairs } from './accountReadiness';

/**
 * A self key must not be installed locally until the server has taken it.
 *
 * `prepareSelfKey()` only mints. Installed before the server's answer, a refused
 * key would stay in `circleKeys` and web would go on sealing every new personal
 * location under a key the server does not hold and no other device can obtain,
 * silently and for good.
 *
 * These use the real crypto module rather than mocks, because the property is
 * about state: after a refusal there must be no usable self key in this
 * browser, and a test against a mocked `commitSelfKey` would pass even if the
 * key were still sitting in the map.
 */

/** localStorage stands in under vitest's `node` environment. */
function installStorage() {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
}

let sodium: typeof import('libsodium-wrappers-sumo').default;

/** What the POST body carried, so a test can reopen the wrap the server got. */
interface PublishedWrap {
  encrypted_self_key: { nonce: string; ciphertext: string };
  ephemeral_public_key: string;
}

const sent: PublishedWrap[] = [];

/** A fetch that records the wrap and answers with `reply`. */
function serverAnswering(reply: Partial<Response> & { json?: () => Promise<unknown> }) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return reply as Response;
  });
}

const REFUSAL = {
  ok: false,
  status: 409,
  json: async () => ({
    success: false,
    error: 'A self key is already stored for this account and data exists under it.',
    error_code: KEY_SELF_KEY_IN_USE,
  }),
};

const ACCEPTED = { ok: true, status: 200, json: async () => ({ success: true }) };

describe('publishNewSelfKey', () => {
  beforeAll(async () => {
    installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
  });

  beforeEach(() => {
    sent.length = 0;
    // A fresh sharing keypair per test: the wrap is to our own public key, so
    // this is the identity the published key is sealed for.
    importPrivateKey(
      sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL),
    );
    __deletePersonalKeyForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __deletePersonalKeyForTests();
  });

  it('installs the key the server accepted, and it is the key that was published', async () => {
    vi.stubGlobal('fetch', serverAnswering(ACCEPTED));

    await expect(publishNewSelfKey()).resolves.toEqual({ status: 'published' });
    expect(hasSelfKey()).toBe(true);

    // Seal something with the installed key, then reopen the wrap the server was
    // given (the same path a fresh tab takes when the server serves the key
    // back) and read it. If commit installed anything other than what was
    // published, the two sides have diverged and this cannot decrypt.
    const sealed = encryptData(SELF_CIRCLE_ID, 'a personal fix');
    __deletePersonalKeyForTests();
    storeCircleKey(SELF_CIRCLE_ID, sent[0].encrypted_self_key, sent[0].ephemeral_public_key, { keyVersion: 1 });
    expect(decryptData(SELF_CIRCLE_ID, sealed)).toBe('a personal fix');
  });

  it('leaves NO self key behind when the server refuses it (409 key_self_key_in_use)', async () => {
    vi.stubGlobal('fetch', serverAnswering(REFUSAL));

    await expect(publishNewSelfKey()).resolves.toEqual({ status: 'refused' });

    // The state after the refusal, not merely that a handler ran. A key here
    // would be one the server does not hold: everything sealed under it would be
    // unreadable by every other device and by this browser on its next load.
    expect(hasSelfKey()).toBe(false);
    expect(hasCircleKeyInUse(SELF_CIRCLE_ID)).toBe(false);
    expect(() => encryptData(SELF_CIRCLE_ID, 'a personal fix')).toThrow(
      /Circle key not found/,
    );
  });

  it('still refuses cleanly when the 409 body cannot be read', async () => {
    // A proxy that eats the body must not downgrade a refusal to a generic
    // failure: on this endpoint 409 has exactly one cause, and the difference is
    // the only thing that tells the user what to do about it.
    vi.stubGlobal('fetch', serverAnswering({
      ok: false,
      status: 409,
      json: async () => { throw new Error('not json'); },
    }));

    await expect(publishNewSelfKey()).resolves.toEqual({ status: 'refused' });
    expect(hasSelfKey()).toBe(false);
  });

  it('leaves no self key behind on a 500 either', async () => {
    vi.stubGlobal('fetch', serverAnswering({
      ok: false,
      status: 500,
      json: async () => ({ success: false, error: 'Failed to store self key' }),
    }));

    await expect(publishNewSelfKey()).resolves.toEqual({ status: 'failed', httpStatus: 500 });
    expect(hasSelfKey()).toBe(false);
    expect(hasCircleKeyInUse(SELF_CIRCLE_ID)).toBe(false);
  });

  it('leaves no self key behind when the request never lands', async () => {
    // The request may or may not have reached the server. Keeping the key on the
    // chance that it did is the wrong trade: a key the server does not hold is
    // unrecoverable, an extra mint on the next load is not.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));

    await expect(publishNewSelfKey()).resolves.toEqual({ status: 'failed' });
    expect(hasSelfKey()).toBe(false);
    expect(hasCircleKeyInUse(SELF_CIRCLE_ID)).toBe(false);
  });

  it('never sends replace: true — being refusable is the point of the mint path', async () => {
    vi.stubGlobal('fetch', serverAnswering(REFUSAL));
    await publishNewSelfKey();

    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('replace');
  });

  it('goes over a copy that only an identity from before a reset opens', async () => {
    vi.stubGlobal('fetch', serverAnswering(ACCEPTED));
    await expect(publishNewSelfKey(undefined, { overPreResetCopy: true })).resolves.toEqual({ status: 'published' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveProperty('replace', true);
  });

  it('a refusal does not disturb a self key this browser already holds', async () => {
    // Not the MapView path (it only mints when there is no key), but the module
    // must not be a way to lose a good key. discardSelfKey() erases the pending
    // key, and nothing else.
    vi.stubGlobal('fetch', serverAnswering(ACCEPTED));
    await publishNewSelfKey();
    const sealed = encryptData(SELF_CIRCLE_ID, 'sealed before the refusal');

    vi.stubGlobal('fetch', serverAnswering(REFUSAL));
    await expect(publishNewSelfKey()).resolves.toEqual({ status: 'refused' });

    expect(hasSelfKey()).toBe(true);
    expect(decryptData(SELF_CIRCLE_ID, sealed)).toBe('sealed before the refusal');
  });
});

describe('publishNewSelfKey for seals alone', () => {
  const ME = '11111111-1111-1111-1111-111111111111';
  beforeAll(async () => {
    installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
  });
  beforeEach(() => {
    sent.length = 0;
    installStorage();
    localStorage.setItem('pq-seal-writers', 'true');
    const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);
    importPrivateKey(b64(sodium.randombytes_buf(32)));
    importSigningPrivateKey(b64(sodium.randombytes_buf(32)));
    const clientKey = sodium.randombytes_buf(32);
    const nonce = sodium.randombytes_buf(24);
    expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(sodium.randombytes_buf(32), nonce, clientKey)), b64(nonce))).toBe(true);
    __deletePersonalKeyForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    noteAccountTrackReads(0);
    __deletePersonalKeyForTests();
  });

  it('goes over the stored copy (replace) as a seal alone, and installs the new key', async () => {
    noteAccountTrackReads(13);
    vi.stubGlobal('fetch', serverAnswering(ACCEPTED));
    await expect(publishNewSelfKey(ME, { rotateForSealsAlone: true })).resolves.toEqual({ status: 'published' });
    const body = sent[0] as unknown as Record<string, unknown>;
    expect(body.replace).toBe(true);
    expect(body.encrypted_self_key).toBeUndefined();
    expect(body.ephemeral_public_key).toBeUndefined();
    expect(typeof body.pq_wrap).toBe('string');
    expect(hasSelfKey()).toBe(true);
  });

  it('mints nothing and sends nothing while not every session reads a seal alone, or with the writers off', async () => {
    const fetch = serverAnswering(ACCEPTED);
    vi.stubGlobal('fetch', fetch);
    noteAccountTrackReads(5);
    await expect(publishNewSelfKey(ME, { rotateForSealsAlone: true })).resolves.toEqual({ status: 'failed' });
    noteAccountTrackReads(13);
    localStorage.setItem('pq-seal-alone-writers', 'false');
    await expect(publishNewSelfKey(ME, { rotateForSealsAlone: true })).resolves.toEqual({ status: 'failed' });
    expect(fetch).not.toHaveBeenCalled();
    expect(hasSelfKey()).toBe(false);
  });

  // The writers' rule for an account held to pairs.
  describe('from an account held to pairs', () => {
    afterEach(() => setAccountHeldToPairs(() => false));

    it('the personal copy is a seal signed by both halves, alone, whatever readiness and the switches say', async () => {
      setAccountHeldToPairs(() => true);
      noteAccountTrackReads(0);
      localStorage.setItem('pq-seal-writers', 'false');
      localStorage.setItem('pq-seal-alone-writers', 'false');
      vi.stubGlobal('fetch', serverAnswering(ACCEPTED));
      await expect(publishNewSelfKey(ME)).resolves.toEqual({ status: 'published' });
      const body = sent[0] as unknown as Record<string, unknown>;
      expect(body.encrypted_self_key).toBeUndefined();
      expect(body.ephemeral_public_key).toBeUndefined();
      expect(body.wrap_signature).toBeUndefined();
      expect(typeof body.pq_wrap).toBe('string');
      expect(typeof body.pq_wrap_signature).toBe('string');
      expect(typeof body.pq_wrap_signature_mldsa).toBe('string');
    });

    it('is not written at all when the seal cannot be made: never the classical copy in its place', async () => {
      setAccountHeldToPairs(() => true);
      const fetch = serverAnswering(ACCEPTED);
      vi.stubGlobal('fetch', fetch);
      // No account id, so nothing can be signed and no seal is made.
      await expect(publishNewSelfKey()).resolves.toEqual({ status: 'failed' });
      expect(fetch).not.toHaveBeenCalled();
      expect(hasSelfKey()).toBe(false);
      // The same call from an account that is not held goes out as before, classical.
      setAccountHeldToPairs(() => false);
      await expect(publishNewSelfKey()).resolves.toEqual({ status: 'published' });
      expect((sent[0] as unknown as Record<string, unknown>).encrypted_self_key).toBeDefined();
    });
  });
});
