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

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

// Circle-key self-heal. A circle joined after this tab loaded has no key in the
// in-memory map, and every guard that calls hasCircleKeyInUse() then fails, for
// example when saving a place after accepting an invite on the phone.
// ensureCircleKey() pulls keys at the guard, so nobody has to reload.
//
// The properties that matter are the ones that stop it becoming a request storm:
// N simultaneous misses must share one fetch, and a miss that stays missing must
// not re-fetch on every keystroke.

const { storeCircleKeyMock, importKeyChainMock, hasCircleKeyInUseMock, hasUserKeysMock, holdsMock } =
  vi.hoisted(() => ({
    storeCircleKeyMock: vi.fn(),
    importKeyChainMock: vi.fn(),
    hasCircleKeyInUseMock: vi.fn(),
    hasUserKeysMock: vi.fn(),
    // Whether this browser holds or remembers a key for the circle: false
    // makes the next key its first.
    holdsMock: vi.fn(),
  }));

vi.mock('./crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: hasCircleKeyInUseMock,
  storeCircleKey: storeCircleKeyMock,
  importKeyChain: importKeyChainMock,
  hasUserKeys: hasUserKeysMock,
  signOwnWrap: vi.fn(() => null),
  heldBeforeThisLoad: vi.fn(() => false),
  holdsOrRemembersCircleKey: holdsMock,
  loadPinnedKeysFromStorage: vi.fn(),
  CircleKeyRefusedError: class CircleKeyRefusedError extends Error {
    constructor(message: string, readonly retryAfterRoster: boolean) { super(message); }
  },
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  // The personal-copy follow-up. No self key is held here and the bundles
  // carry no recorded pseudonym, so it reports and re-publishes nothing in
  // these tests.
  heldSelfKeyPseudonym: vi.fn(() => null),
  selfKeyTakenOnTrust: vi.fn(() => false),
  personalCopyVerdict: vi.fn(() => 'nothing-recorded'),
  checkPublishedPersonalCopy: vi.fn(() => 'no-key-here'),
  hasAuthoritativeSigningKey: vi.fn(() => false),
  wrapCircleKeyForMember: vi.fn(),
  getMyPublicKeyHex: vi.fn(() => ''),
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
}));

import {
  awaitCircleKey,
  CIRCLE_NOT_OPEN_HERE,
  notOpenHere,
  PERSONAL_NOT_OPEN_HERE,
  ensureCircleKey,
  importCircleKeysFromServer,
  configureCircleKeyHeal,
  resetCircleKeyHeal,
} from './circleKeyHeal';
import { CircleKeyRefusedError, checkPublishedPersonalCopy, hasAuthoritativeSigningKey, heldBeforeThisLoad, personalCopyVerdict, selfKeyTakenOnTrust, signOwnWrap } from './crypto';

const CIRCLE = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SELF_ID = '00000000-0000-0000-0000-000000000000';
const ME = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function keyBundle(circleId = CIRCLE) {
  return {
    circle_id: circleId,
    encrypted_circle_key: { nonce: 'n', ciphertext: 'c' },
    ephemeral_public_key: 'ep',
    sender_user_id: ME,
    wrap_signature: 'sig',
    key_version: 3,
    key_chain: [],
  };
}

function mockKeysResponse(bundles: unknown[]) {
  return vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, data: bundles }),
  });
}

describe('ensureCircleKey', () => {
  beforeEach(() => {
    vi.resetAllMocks(); // not clearAllMocks: that keeps implementations
    resetCircleKeyHeal();
    hasUserKeysMock.mockReturnValue(true);
    holdsMock.mockReturnValue(true);
    configureCircleKeyHeal({ currentUserId: () => ME });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not touch the network when the key is already there', async () => {
    hasCircleKeyInUseMock.mockReturnValue(true);
    const fetchMock = mockKeysResponse([keyBundle()]);
    vi.stubGlobal('fetch', fetchMock);

    await expect(ensureCircleKey(CIRCLE)).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches once and re-checks — the circle joined on another device', async () => {
    // Missing on the way in, present after the import stores it.
    hasCircleKeyInUseMock.mockReturnValueOnce(false).mockReturnValue(true);
    const fetchMock = mockKeysResponse([keyBundle()]);
    vi.stubGlobal('fetch', fetchMock);

    await expect(ensureCircleKey(CIRCLE)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(storeCircleKeyMock).toHaveBeenCalledTimes(1);
  });

  it('names the recipient on the wrap, or a self-signed rotation slot is rejected', async () => {
    hasCircleKeyInUseMock.mockReturnValueOnce(false).mockReturnValue(true);
    vi.stubGlobal('fetch', mockKeysResponse([keyBundle()]));

    await ensureCircleKey(CIRCLE);

    // storeCircleKey treats sender === recipient as self-signed and verifies it
    // against our own signing key. Drop recipientUserId and the self slot a
    // rotation writes reads as an unpinned signer and is refused.
    expect(storeCircleKeyMock).toHaveBeenCalledWith(
      CIRCLE,
      { nonce: 'n', ciphertext: 'c' },
      'ep',
      expect.objectContaining({ senderUserId: ME, recipientUserId: ME, keyVersion: 3 }),
    );
  });

  it('shares one request across simultaneous misses', async () => {
    hasCircleKeyInUseMock.mockReturnValue(false);
    const fetchMock = mockKeysResponse([keyBundle()]);
    vi.stubGlobal('fetch', fetchMock);

    // Five guards missing at once: a modal opening while the map polls, say.
    await Promise.all([
      ensureCircleKey(CIRCLE),
      ensureCircleKey(CIRCLE),
      ensureCircleKey(CIRCLE),
      ensureCircleKey(CIRCLE),
      ensureCircleKey(CIRCLE),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not re-fetch for a key the server genuinely does not have', async () => {
    hasCircleKeyInUseMock.mockReturnValue(false);
    const fetchMock = mockKeysResponse([]);
    vi.stubGlobal('fetch', fetchMock);

    expect(await ensureCircleKey(CIRCLE)).toBe(false);
    expect(await ensureCircleKey(CIRCLE)).toBe(false);
    expect(await ensureCircleKey(CIRCLE)).toBe(false);

    // Retyping a name must not mean three round-trips.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses without a request when no account keys are loaded', async () => {
    // The account-key failure. Fetching circle keys cannot fix it: the restore
    // ladder in stores/auth owns that, and it ends at "sign in again".
    hasCircleKeyInUseMock.mockReturnValue(false);
    hasUserKeysMock.mockReturnValue(false);
    const fetchMock = mockKeysResponse([keyBundle()]);
    vi.stubGlobal('fetch', fetchMock);

    await expect(ensureCircleKey(CIRCLE)).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('survives a failing refresh instead of throwing into the caller', async () => {
    hasCircleKeyInUseMock.mockReturnValue(false);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));

    await expect(ensureCircleKey(CIRCLE)).resolves.toBe(false);
  });

  it('lets the next session heal immediately after a reset', async () => {
    hasCircleKeyInUseMock.mockReturnValue(false);
    const fetchMock = mockKeysResponse([]);
    vi.stubGlobal('fetch', fetchMock);

    await ensureCircleKey(CIRCLE);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Sign-out clears the cooldown; the next user must not inherit it.
    resetCircleKeyHeal();
    await ensureCircleKey(CIRCLE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('awaitCircleKey', () => {
  // Saving a place, sending a check-in: the person just asked for something, so
  // a key that is still on its way (keys still loading, or another member's app
  // handing the circle over) is waited for, not answered with "reload and try
  // again". Each look past the first may skip the cooldown that keeps the
  // background heal quiet; the number of looks is bounded.
  beforeEach(() => {
    vi.resetAllMocks();
    resetCircleKeyHeal();
    hasUserKeysMock.mockReturnValue(true);
    holdsMock.mockReturnValue(true);
    configureCircleKeyHeal({ currentUserId: () => ME });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps looking until the key arrives, past the heal cooldown', async () => {
    let arrived = false;
    hasCircleKeyInUseMock.mockImplementation(() => arrived);
    // Nothing for this circle on the first two imports; the third finds it.
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 3) arrived = true;
      return { ok: true, json: async () => ({ success: true, data: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(awaitCircleKey(CIRCLE, [1, 1, 1])).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up after the last look, for the caller to say so in plain words', async () => {
    hasCircleKeyInUseMock.mockReturnValue(false);
    const fetchMock = mockKeysResponse([]);
    vi.stubGlobal('fetch', fetchMock);

    await expect(awaitCircleKey(CIRCLE, [1, 1, 1])).resolves.toBe(false);
    // One look, then one per delay: bounded, never a loop.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('asks the server nothing when the key is already here', async () => {
    hasCircleKeyInUseMock.mockReturnValue(true);
    const fetchMock = mockKeysResponse([]);
    vi.stubGlobal('fetch', fetchMock);

    await expect(awaitCircleKey(CIRCLE, [1, 1, 1])).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('importCircleKeysFromServer', () => {
  beforeEach(() => {
    vi.resetAllMocks(); // not clearAllMocks: that keeps implementations
    resetCircleKeyHeal();
    hasUserKeysMock.mockReturnValue(true);
    holdsMock.mockReturnValue(true);
    configureCircleKeyHeal({ currentUserId: () => ME });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps importing after one bad wrap', async () => {
    const good = keyBundle('cccccccc-cccc-cccc-cccc-cccccccccccc');
    storeCircleKeyMock
      .mockImplementationOnce(() => { throw new Error('wrap signature INVALID'); })
      .mockImplementationOnce(() => undefined);
    vi.stubGlobal('fetch', mockKeysResponse([keyBundle(), good]));

    const result = await importCircleKeysFromServer();

    // One circle with a tampered wrap must not cost the user every other circle.
    expect(result.imported).toBe(1);
  });

  it('reports no USABLE self key when the self wrap does not open', async () => {
    storeCircleKeyMock.mockImplementation(() => { throw new Error('undecryptable'); });
    vi.stubGlobal('fetch', mockKeysResponse([keyBundle(SELF_ID)]));

    const result = await importCircleKeysFromServer();

    // Reporting true here would suppress recovery forever and leave personal
    // tracking dead. It does not mean "mint a replacement" on its own (see
    // selfKeyServed): an unopenable wrap can be a perfectly good key
    // belonging to a keypair this browser does not have, and overwriting
    // that is unrecoverable.
    expect(result.hasSelfKeyFromServer).toBe(false);
  });

  it('imports the key chain so historical data still decrypts', async () => {
    const withChain = { ...keyBundle(), key_chain: [{ version: 1, key: 'k1' }] };
    vi.stubGlobal('fetch', mockKeysResponse([withChain]));

    await importCircleKeysFromServer();

    expect(importKeyChainMock).toHaveBeenCalledWith(CIRCLE, [{ version: 1, key: 'k1' }]);
  });

  it('returns empty on a non-ok response rather than throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }));

    await expect(importCircleKeysFromServer()).resolves.toEqual({
      imported: 0,
      hasSelfKeyFromServer: false,
      selfKeyRetired: false,
      selfKeyServed: false,
      lookupOk: false,
      authFailed: false,
    });
  });

  /**
   * A refused lookup is not a statement about this account's keys.
   *
   * An account that signed in before its email was verified holds an auth-only
   * token (`aud: ["auth"]`), so every track call is a 401, including this one.
   * Read as "no self key", it would tell the user to sign out and reload
   * encryption keys that are fine; the fault is the audience claim.
   *
   * `authFailed` exists so the caller can tell "nothing could be read" apart
   * from "this account has no key", which need opposite responses.
   */
  it('reports authFailed on a 401 that survived the refresh', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) }));

    const r = await importCircleKeysFromServer();
    expect(r.authFailed).toBe(true);
    // And says nothing about keys: claiming either would be a guess.
    expect(r.selfKeyServed).toBe(false);
    expect(r.hasSelfKeyFromServer).toBe(false);
    expect(r.lookupOk).toBe(false);
  });

  it('reports authFailed on a 403 too', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({}) }));
    await expect(importCircleKeysFromServer()).resolves.toMatchObject({ authFailed: true });
  });

  it('does NOT report authFailed for a server error', async () => {
    // A 5xx is transient and already covered by lookupOk:false. Conflating it
    // with an auth refusal would suppress the correct "no key" message on a
    // blip.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }));
    await expect(importCircleKeysFromServer()).resolves.toMatchObject({ authFailed: false });
  });

  /**
   * The flags only mean anything if the lookup happened. A failed fetch reports
   * selfKeyServed=false for the same reason an empty account does, and the
   * caller uses that to decide whether to overwrite live key material, so one
   * dropped connection must not read as "this account has no self key".
   */
  it('does not claim the account has no self key when the lookup failed', async () => {
    for (const failure of [
      { ok: false, json: async () => ({}) },
      { ok: true, json: async () => ({ success: false }) },
    ]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(failure));
      const result = await importCircleKeysFromServer();
      expect(result.lookupOk, JSON.stringify(await failure.json())).toBe(false);
    }

    vi.stubGlobal('fetch', mockKeysResponse([]));
    expect((await importCircleKeysFromServer()).lookupOk, 'a real empty answer').toBe(true);
  });

  /**
   * "The account has a self key" and "we can read it" are different facts. A
   * caller that mints a replacement whenever the wrap does not open is right
   * for a corrupt wrap and destroys a good key belonging to a keypair this
   * browser does not have. POST /users/me/self-key is an upsert, and Android
   * deliberately never mints one back, so the original would be gone for good.
   */
  it('reports a self key that was SERVED but would not open', async () => {
    storeCircleKeyMock.mockImplementation(() => { throw new Error('undecryptable'); });
    vi.stubGlobal('fetch', mockKeysResponse([keyBundle(SELF_ID)]));

    const result = await importCircleKeysFromServer();

    expect(result.selfKeyServed, 'the account HAS a self key').toBe(true);
    expect(result.hasSelfKeyFromServer, 'but we could not read it').toBe(false);
  });

  /**
   * The copy opened, but with an identity from before a reset: its key is
   * kept to read with and is not the key in use, so the page decides about a
   * new key exactly as for a copy that did not open.
   */
  it("reports no usable self key when the copy is a restored identity's, kept to read with", async () => {
    storeCircleKeyMock.mockImplementation(() => 'retired');
    vi.stubGlobal('fetch', mockKeysResponse([keyBundle(SELF_ID)]));

    const result = await importCircleKeysFromServer();

    expect(result.selfKeyServed).toBe(true);
    expect(result.hasSelfKeyFromServer).toBe(false);
    expect(result.selfKeyRetired).toBe(true); // a new key goes over it
  });

  it('a self key that opened as the key in use, or did not open, is not a retired one', async () => {
    storeCircleKeyMock.mockImplementation(() => 'stored');
    vi.stubGlobal('fetch', mockKeysResponse([keyBundle(SELF_ID)]));
    expect((await importCircleKeysFromServer()).selfKeyRetired).toBe(false);

    storeCircleKeyMock.mockImplementation(() => { throw new Error('undecryptable'); });
    vi.stubGlobal('fetch', mockKeysResponse([keyBundle(SELF_ID)]));
    expect((await importCircleKeysFromServer()).selfKeyRetired).toBe(false);
  });

  it('reports no self key at all when the server serves none', async () => {
    // The only case where minting a fresh key is unambiguously right.
    vi.stubGlobal('fetch', mockKeysResponse([keyBundle()]));

    const result = await importCircleKeysFromServer();

    expect(result.selfKeyServed).toBe(false);
    expect(result.hasSelfKeyFromServer).toBe(false);
  });
});

/**
 * A circle's first key: taken only from a member this browser confirms, checked
 * against the circle's name sealed under that very version. When nothing here
 * can be confirmed yet, it is taken on trust once, then anchored on its sender.
 * A copy this browser will not take asks the other members' apps for one it
 * can.
 */
describe('importCircleKeysFromServer: the first key for a circle', () => {
  // The mocked module's class, so `instanceof` in the heal still matches.
  const RefusedError = (msg: string, retry: boolean) => new CircleKeyRefusedError(msg, retry);
  const confirmMock = vi.fn<(circleId: string) => Promise<{ complete: boolean; anchored: boolean }>>();
  const anchorMock = vi.fn<(circleId: string, senderUserId: string | undefined) => void>();
  const requestMock = vi.fn<(circleId: string) => Promise<void>>();

  /** GET /circles/keys, then GET /circles (the sealed names). */
  function server(bundles: unknown[], circles: unknown[]) {
    return vi.fn((url: string) => Promise.resolve({
      ok: true,
      status: 200,
      json: async () => (String(url).endsWith('/api/v1/circles')
        ? { success: true, data: { items: circles } }
        : { success: true, data: bundles }),
    }));
  }

  beforeEach(() => {
    vi.resetAllMocks();
    resetCircleKeyHeal();
    hasUserKeysMock.mockReturnValue(true);
    holdsMock.mockReturnValue(false);
    confirmMock.mockResolvedValue({ complete: true, anchored: true });
    requestMock.mockResolvedValue(undefined);
    configureCircleKeyHeal({
      currentUserId: () => ME,
      confirmCircleRoster: confirmMock,
      anchorOnFirstKey: anchorMock,
      requestAccess: requestMock,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hands the circle name sealed under the SAME version to the store, and no other', async () => {
    const sealed = { nonce: 'nn', ciphertext: 'cc' };
    vi.stubGlobal('fetch', server(
      [keyBundle(), keyBundle('cccccccc-cccc-cccc-cccc-cccccccccccc')],
      [
        { id: CIRCLE, encrypted_name: sealed, name_key_version: 3 },
        { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', encrypted_name: sealed, name_key_version: 2 },
      ],
    ));
    await importCircleKeysFromServer();
    const opts = (id: string) => storeCircleKeyMock.mock.calls.find((c) => c[0] === id)?.[3];
    expect(opts(CIRCLE)).toMatchObject({ sealedName: sealed, allowFirstContact: undefined });
    // Sealed under v2, delivered at v3: the check is skipped.
    expect(opts('cccccccc-cccc-cccc-cccc-cccccccccccc')?.sealedName).toBeUndefined();
  });

  it('a first key from nobody confirmed is retried after the roster; still refused → nothing stored, access asked for', async () => {
    storeCircleKeyMock.mockImplementation(() => { throw RefusedError('not signed by a member this browser confirmed', true); });
    vi.stubGlobal('fetch', server([keyBundle()], []));

    const result = await importCircleKeysFromServer();

    expect(confirmMock).toHaveBeenCalledWith(CIRCLE);
    expect(storeCircleKeyMock).toHaveBeenCalledTimes(2);
    // Anchored: the retry may NOT take it on trust.
    expect(storeCircleKeyMock.mock.calls[1][3].allowFirstContact).toBe(false);
    expect(result.imported).toBe(0);
    expect(anchorMock).not.toHaveBeenCalled();
    expect(requestMock).toHaveBeenCalledWith(CIRCLE);
  });

  it('with nothing to confirm, the retry takes it on trust once and anchors on its sender', async () => {
    confirmMock.mockResolvedValue({ complete: true, anchored: false });
    storeCircleKeyMock
      .mockImplementationOnce(() => { throw RefusedError('not signed by a member this browser confirmed', true); })
      .mockImplementationOnce(() => undefined);
    vi.stubGlobal('fetch', server([keyBundle()], []));

    const result = await importCircleKeysFromServer();

    expect(storeCircleKeyMock.mock.calls[1][3].allowFirstContact).toBe(true);
    expect(anchorMock).toHaveBeenCalledWith(CIRCLE, ME);
    expect(result.imported).toBe(1);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('a roster that cannot be read in full takes nothing on trust', async () => {
    confirmMock.mockResolvedValue({ complete: false, anchored: false });
    storeCircleKeyMock.mockImplementation(() => { throw RefusedError('not signed by a member this browser confirmed', true); });
    vi.stubGlobal('fetch', server([keyBundle()], []));

    await importCircleKeysFromServer();

    expect(storeCircleKeyMock).toHaveBeenCalledTimes(1);
    expect(anchorMock).not.toHaveBeenCalled();
    expect(requestMock).toHaveBeenCalledWith(CIRCLE);
  });

  it('a circle already held is never a first key: no names fetched, never on trust', async () => {
    holdsMock.mockReturnValue(true);
    const fetchMock = server([keyBundle()], []);
    vi.stubGlobal('fetch', fetchMock);

    await importCircleKeysFromServer();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(storeCircleKeyMock.mock.calls[0][3]).toMatchObject({ allowFirstContact: undefined, sealedName: undefined });
  });

  // The personal key comes only under the nil id spelled exactly so; any other
  // bundle must name a circle.
  it('a bundle naming no circle (the nil id in another spelling, or no UUID) is dropped: nothing stored, chained, confirmed or asked for; a circle\'s is kept by its canonical id', async () => {
    storeCircleKeyMock.mockImplementation(() => { throw RefusedError('not signed by a member this browser confirmed', true); });
    const bare = SELF_ID.replace(/-/g, '');
    const upper = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    vi.stubGlobal('fetch', server(
      [keyBundle(SELF_ID), keyBundle(bare), keyBundle(`{${SELF_ID}}`), keyBundle('circle-x'), keyBundle(upper.toUpperCase())],
      [],
    ));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await importCircleKeysFromServer();
      expect(result.selfKeyServed, 'the personal key\'s own bundle is still the personal key').toBe(true);
      expect(warn).toHaveBeenCalledWith('[circleKeyHeal] dropped 3 key bundle(s) that name no circle');
    } finally {
      warn.mockRestore();
    }
    expect(Array.from(new Set(storeCircleKeyMock.mock.calls.map((c) => c[0])))).toEqual([SELF_ID, upper]);
    expect(confirmMock.mock.calls.map((c) => c[0])).toEqual([upper]);
    expect(requestMock.mock.calls.map((c) => c[0])).toEqual([upper]);
    expect(importKeyChainMock).not.toHaveBeenCalled();
  });

  it('the sealed names are kept by the circle\'s canonical id, as the bundles are', async () => {
    const sealed = { nonce: 'nn', ciphertext: 'cc' };
    vi.stubGlobal('fetch', server(
      [keyBundle()],
      [{ id: CIRCLE.toUpperCase(), encrypted_name: sealed, name_key_version: 3 }, { id: SELF_ID, encrypted_name: sealed, name_key_version: 3 }],
    ));
    await importCircleKeysFromServer();
    expect(storeCircleKeyMock.mock.calls.find((c) => c[0] === CIRCLE)?.[3]).toMatchObject({ sealedName: sealed });
  });
});

describe('notOpenHere', () => {
  it('names the personal record for the self key and the circle otherwise — the self key is no circle', () => {
    expect(notOpenHere(SELF_ID)).toBe(PERSONAL_NOT_OPEN_HERE);
    expect(notOpenHere(CIRCLE)).toBe(CIRCLE_NOT_OPEN_HERE);
    expect(PERSONAL_NOT_OPEN_HERE).not.toMatch(/circle/i);
  });
});

/**
 * The personal copy's report and republish limits are kept by the account's
 * canonical id, and what was kept under another spelling of it is adopted.
 */
describe('the personal copy\'s limits across spellings of the account', () => {
  const REPORTED = (account: string) => `pingolin.personal_copy_reported.${account}`;
  const REPUBLISHED = (account: string) => `pingolin.personal_copy_republished_at.${account}`;
  const selfBundle = {
    ...keyBundle(SELF_ID),
    encrypted_circle_key: { nonce: 'aa'.repeat(24), ciphertext: 'bb'.repeat(48) },
    ephemeral_public_key: 'cc'.repeat(32),
  };
  let storage: Map<string, string>;

  beforeEach(() => {
    vi.resetAllMocks();
    resetCircleKeyHeal();
    hasUserKeysMock.mockReturnValue(true);
    holdsMock.mockReturnValue(true);
    configureCircleKeyHeal({ currentUserId: () => ME });
    storage = new Map();
    vi.stubGlobal('localStorage', {
      get length() { return storage.size; },
      clear: () => storage.clear(),
      getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
      key: (i: number) => Array.from(storage.keys())[i] ?? null,
      removeItem: (k: string) => { storage.delete(k); },
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** The keys lookup serves the personal copy; a report is answered 200. */
  const serve = () => {
    const fetchMock = vi.fn(async (url: string) => (String(url).includes('/self-key/unreadable')
      ? { ok: true, status: 200, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => ({ success: true, data: [selfBundle] }) }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const reports = (f: ReturnType<typeof serve>) => f.mock.calls.filter(([u]) => String(u).includes('/self-key/unreadable')).length;

  it('a copy reported under another spelling of the account is not reported again: the spelling is adopted and removed', async () => {
    vi.mocked(personalCopyVerdict).mockReturnValue('cannot-open');
    storeCircleKeyMock.mockImplementation(() => { throw new Error('undecryptable'); });
    // Nothing reported yet: reported once, under the canonical id.
    let f = serve();
    await importCircleKeysFromServer();
    await vi.waitFor(() => expect(reports(f)).toBe(1));
    await vi.waitFor(() => expect(storage.get(REPORTED(ME))).toBeTruthy());
    const reported = storage.get(REPORTED(ME))!;
    // A fresh page, the same report kept only under another spelling.
    storage.clear();
    storage.set(REPORTED(ME.toUpperCase()), reported);
    resetCircleKeyHeal();
    f = serve();
    await importCircleKeysFromServer();
    await vi.waitFor(() => expect(storage.get(REPORTED(ME))).toBe(reported));
    expect(reports(f)).toBe(0);
    expect(storage.has(REPORTED(ME.toUpperCase()))).toBe(false);
  });

  it('an unsigned wrap of ours is signed whatever spelling the server gives its sender; another sender\'s, or one that isn\'t a UUID, never', async () => {
    vi.mocked(signOwnWrap).mockReturnValue('ab'.repeat(64));
    vi.mocked(heldBeforeThisLoad).mockReturnValue(true);
    storeCircleKeyMock.mockImplementation(() => 'stored');
    const signedFor = async (sender: string) => {
      resetCircleKeyHeal();
      const bundle = { ...keyBundle(), sender_user_id: sender, wrap_signature: '' };
      const fetchMock = vi.fn(async (url: string) => (String(url).includes('/wrap-signature')
        ? { ok: true, status: 200, json: async () => ({}) }
        : { ok: true, status: 200, json: async () => ({ success: true, data: [bundle] }) }));
      vi.stubGlobal('fetch', fetchMock);
      await importCircleKeysFromServer();
      await new Promise((r) => setTimeout(r, 20));
      return fetchMock.mock.calls.filter(([u]) => String(u).includes('/wrap-signature')).length;
    };
    for (const spelling of [ME, ME.toUpperCase(), ME.replace(/-/g, '')]) {
      expect(await signedFor(spelling), spelling).toBe(1);
    }
    expect(await signedFor('cccccccc-0000-4000-8000-00000000cccc'), 'another sender').toBe(0);
    expect(await signedFor('not-a-uuid'), 'not a UUID').toBe(0);
  });

  it('a republish recorded under another spelling holds: none again within the hour; with none recorded, one now', async () => {
    vi.mocked(personalCopyVerdict).mockReturnValue('own-copy-matches');
    vi.mocked(checkPublishedPersonalCopy).mockReturnValue('cannot-open');
    vi.mocked(hasAuthoritativeSigningKey).mockReturnValue(true);
    vi.mocked(selfKeyTakenOnTrust).mockReturnValue(false);
    storeCircleKeyMock.mockImplementation(() => 'stored');
    const recent = Date.now() - 10 * 60 * 1000;
    storage.set(REPUBLISHED(ME.replace(/-/g, '')), JSON.stringify(recent));
    serve();
    await importCircleKeysFromServer();
    await vi.waitFor(() => expect(storage.get(REPUBLISHED(ME))).toBe(JSON.stringify(recent)));
    expect(storage.has(REPUBLISHED(ME.replace(/-/g, '')))).toBe(false);

    storage.clear();
    resetCircleKeyHeal();
    serve();
    await importCircleKeysFromServer();
    await vi.waitFor(() => expect(Number(storage.get(REPUBLISHED(ME)))).toBeGreaterThan(recent + 5 * 60 * 1000));
  });
});
