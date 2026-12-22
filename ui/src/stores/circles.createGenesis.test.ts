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

import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * A circle created on the web comes with its genesis. The real store, with
 * crypto, the API and the records engine scripted: the id reserved first, the
 * genesis built for it, both sent with the create, and the genesis taken only
 * once the server made the circle under that id; every other answer creates
 * nothing here, and the screen never shows the server's words or why.
 * lib/refreshBuild's own tests (in refreshImport.test.ts and
 * refreshBuild.webVectors.test.ts) run the builder.
 */

const {
  apiGetMock, apiPostMock, apiPutMock, finalizeNewSpy, noteLegacySpy, currentKeySpy, takeKeySpy, signInSpy, keysState, engine, order, SELF_ID, RESERVED, RESERVED_2, SERVER_ID,
} = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-4111-8111-111111111111',
  RESERVED: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  RESERVED_2: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  SERVER_ID: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  apiPutMock: vi.fn(),
  finalizeNewSpy: vi.fn((_tempId: string, _circleId: string) => true),
  noteLegacySpy: vi.fn(),
  currentKeySpy: vi.fn(async (): Promise<string | null> => null),
  takeKeySpy: vi.fn(async (_hex: string) => false),
  signInSpy: vi.fn(),
  order: [] as string[],
  keysState: { real: true, known: new Set<string>(), temps: 0, materialThrows: false, installable: true },
  engine: {
    refuse: null as string | null,
    prepared: [] as Array<{ circleId: string; sender: string; now: number; material: { tempId: string } }>,
    took: [] as Array<[string, unknown]>,
    takeAnswer: true,
    current: null as unknown,
    mine: null as unknown,
    another: null as unknown,
  },
}));

// The classical path: this file's mocks know no seals, and the writers' own tests cover sealing.
vi.mock('../lib/pqWriters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/pqWriters')>()),
  pqSealWritersEnabled: () => false,
  pqSealAloneWritersEnabled: () => false,
}));
vi.mock('../lib/refreshRecords', async () => {
  const { RecordRefused } = await vi.importActual<typeof import('../lib/refreshBuild')>('../lib/refreshBuild');
  const { encodeBody, parseWire, uuidToBytes } = await vi.importActual<typeof import('../lib/refreshRecord')>('../lib/refreshRecord');
  // A well-formed genesis's wire bytes: the store only sends them.
  const code = new Uint8Array(32).fill(0x5c);
  const body = encodeBody({
    format: 2, kind: 'genesis', circleId: uuidToBytes(RESERVED), version: 1, prevVersion: 0, prevChain: new Uint8Array(32), linkTo: 0,
    signerCode: code, issuedAt: 1_790_000_000n, entries: [{ code, state: 'included', role: 'owner', commitment: new Uint8Array(32).fill(3) }],
  });
  const wire = parseWire(new Uint8Array([...body, ...new Uint8Array(32).fill(0x7a)]));
  // One engine per signed-in account, as lib/refreshRecords keeps it.
  const engineOf = (who: string) => ({
    who,
    sealingDecision: () => ({ kind: 'unknown' }),
    prepareGenesis: (req: (typeof engine.prepared)[number]) => {
      order.push(`genesis ${req.circleId}`);
      engine.prepared.push(req);
      if (engine.refuse) throw new RecordRefused(engine.refuse);
      return { kind: 'genesis', version: 1, linkTo: 0, wire, signature: new Uint8Array(64).fill(0x51), wrapTo: [] };
    },
    takeGenesis: (circleId: string, built: unknown) => {
      order.push(`take ${circleId} (${who})`);
      engine.took.push([circleId, built]);
      return engine.takeAnswer;
    },
  });
  engine.mine = engineOf('mine');
  engine.another = engineOf('another account');
  engine.current = engine.mine;
  return {
    anyUndecided: () => false,
    importAfterRosterPass: () => {},
    importRefreshRecords: vi.fn(async () => null),
    noteOwnLink: () => {},
    noteCircleCreatedWithoutRecords: (circleId: string) => {
      order.push(`no records ${circleId}`);
      noteLegacySpy(circleId);
    },
    refreshRecords: () => engine.current,
  };
});

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  initCrypto: async () => {},
  hasUserKeys: () => true,
  hasAuthoritativeSigningKey: () => keysState.real,
  prepareCircleCreation: () => {
    const tempCircleId = `temp_${++keysState.temps}`;
    order.push(`mint ${tempCircleId}`);
    return { tempCircleId, encryptedCircleKey: { nonce: 'kn', ciphertext: 'kc' }, ephemeralPublicKey: 'ep' };
  },
  recordMaterial: (tempId: string) => {
    if (keysState.materialThrows) throw new Error('This browser has no signing key that other members can check');
    return { tempId, ownSharing: new Uint8Array(32), ownSigning: new Uint8Array(32), keyTag: () => new Uint8Array(32), sign: () => new Uint8Array(64), newKeySecret: () => new Uint8Array(32) };
  },
  circleIdKnownHere: (circleId: string) => keysState.known.has(circleId),
  newCircleInstallable: () => keysState.installable,
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  finalizeNewCircle: (tempId: string, circleId: string) => {
    order.push(`install ${tempId} as ${circleId}`);
    return finalizeNewSpy(tempId, circleId);
  },
  deleteCircleKey: (tempId: string) => {
    order.push(`drop ${tempId}`);
    return true;
  },
  refreshKeyViews: (ids?: string[]) => {
    order.push(`views ${ids?.join(',')}`);
  },
  hasCircleKeyInUse: () => false,
  hasCircleKey: () => true,
  getMyPublicKeyHex: () => '11'.repeat(32),
  getSigningPublicKeyHex: () => '12'.repeat(32),
  createKeyChainLinkDown: () => null,
  newestHeldKeyVersion: () => 1,
  createKeyChainLink: () => null,
  decryptDataV2: () => 'Family',
  wrapCircleKeyForMember: () => null,
  finalizeCircleCreation: () => true,
  pinMemberKeys: () => ({ state: 'Matched' }),
  checkMemberKeys: () => ({ state: 'Matched', previousPinnedAt: 1 }),
  approveMemberKeyChange: () => {},
  getPinnedKeys: () => null,
  getPinnedKeysOrIdentity: () => null,
  getIdentityPin: () => null,
  computeSafetyNumber: () => '',
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => [],
  signMembershipStatement: () => 'ab'.repeat(64),
  verifyMembershipStatementSignature: () => false,
  membershipStatementMldsaHalfStands: () => true,
  retainMemberPins: () => 0,
  forgetCircle: () => {},
  signOwnWrap: () => null,
  verifyWrap: () => false,
  getActiveKeyVersion: () => 1,
  noteCircleKeyVersion: () => {},
  storeCircleKey: () => {},
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  apiPut: apiPutMock,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e instanceof Error ? e.message : e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: {
    user: () => ({ id: SELF_ID, email: 'me@example.com' }),
    keysLoaded: () => true,
    retryKeyHandoff: async () => true,
    currentSigningPublicKeyHex: currentKeySpy,
    takeCurrentSigningKey: takeKeySpy,
  },
}));

vi.mock('../lib/storeHealth', async (original) => ({
  ...(await original<typeof import('../lib/storeHealth')>()),
  noteSignInNeeded: signInSpy,
}));

// The trust records live in the browser.
vi.hoisted(() => {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
});

import { circlesStore } from './circles';
import { readCircleTrust, recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

type Answer = Record<string, unknown>;
const NEUTRAL = 'The circle could not be created.';

/** The server: reservations and creates answered in turn (by default a fresh id, and a create under the id it was given). */
function server(opts: { reservations?: Answer[]; creates?: Array<Answer | ((body: Answer) => Answer)> } = {}) {
  const reservations = [...(opts.reservations ?? [])];
  const creates = [...(opts.creates ?? [])];
  apiPostMock.mockImplementation((url: string, body: Answer) => {
    if (url === '/api/v1/circles/reserve-id') {
      return Promise.resolve(reservations.shift() ?? { success: true, data: { circle_id: RESERVED, expires_at: '2026-09-28T12:00:00Z' } });
    }
    if (url === '/api/v1/circles') {
      const next = creates.shift();
      const answer = typeof next === 'function' ? next(body) : next;
      return Promise.resolve(answer ?? { success: true, data: { id: (body.circle_id as string | undefined) ?? SERVER_ID } });
    }
    return Promise.resolve({ success: true, data: {} });
  });
}

const posted = (path: string) => apiPostMock.mock.calls.filter((c) => c[0] === path).map((c) => c[1] as Answer);
const reserved = (id: string) => ({ success: true, data: { circle_id: id, expires_at: '2026-09-28T12:00:00Z' } });
const notReserved = { success: false, status: 409, errorCode: 'circle_id_not_reserved', error: 'That circle id is not reserved for you.' };

describe('a circle created on the web comes with its genesis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A fresh browser: no trust record from an earlier create (an answer is
    // refused when it names a circle this browser already keeps one for).
    localStorage.clear();
    order.length = 0;
    keysState.real = true;
    keysState.known = new Set();
    keysState.temps = 0;
    keysState.materialThrows = false;
    keysState.installable = true;
    engine.refuse = null;
    engine.prepared = [];
    engine.took = [];
    engine.takeAnswer = true;
    engine.current = engine.mine;
    apiGetMock.mockResolvedValue({ success: true, data: { items: [] } });
    apiPutMock.mockResolvedValue({ success: true, data: {} });
    server();
  });

  it('with the real signing key: the id reserved first, the genesis built for it, both sent with the create, and taken once the server made the circle', async () => {
    const before = Math.floor(Date.now() / 1000);
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: true, circleId: RESERVED });
    expect(apiPostMock.mock.calls.map((c) => c[0]).slice(0, 2)).toEqual(['/api/v1/circles/reserve-id', '/api/v1/circles']);
    expect(engine.prepared).toHaveLength(1);
    expect(engine.prepared[0]).toMatchObject({ circleId: RESERVED, sender: SELF_ID, material: { tempId: 'temp_1' } });
    expect(engine.prepared[0].now).toBeGreaterThanOrEqual(before);
    expect(engine.prepared[0].now, 'in seconds').toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 1);
    expect(Number.isInteger(engine.prepared[0].now)).toBe(true);
    const [body] = posted('/api/v1/circles');
    expect(body.circle_id).toBe(RESERVED);
    expect(body.genesis).toEqual({ record: expect.stringMatching(/^[0-9a-f]+$/), signature: '51'.repeat(64) });
    expect(body.location_consent).toEqual({ client_notice_version: 'v3', surface: 'web' });
    expect(body.encrypted_circle_key).toEqual({ nonce: 'kn', ciphertext: 'kc' });
    expect(order).toEqual([
      'mint temp_1',
      `genesis ${RESERVED}`,
      `install temp_1 as ${RESERVED}`,
      `take ${RESERVED} (mine)`,
      `views ${RESERVED}`,
    ]);
    expect(noteLegacySpy, 'a circle with its genesis is never noted as having no records').not.toHaveBeenCalled();
  });

  it('with a stand-in signing key, or no records engine: as before, no reservation, no genesis, and an id new here noted as having no records', async () => {
    keysState.real = false;
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: true, circleId: SERVER_ID });
    expect(posted('/api/v1/circles/reserve-id')).toHaveLength(0);
    const [body] = posted('/api/v1/circles');
    expect(body).not.toHaveProperty('circle_id');
    expect(body).not.toHaveProperty('genesis');
    expect(engine.prepared).toHaveLength(0);
    expect(order).toEqual(['mint temp_1', `install temp_1 as ${SERVER_ID}`, `no records ${SERVER_ID}`]);

    vi.clearAllMocks();
    localStorage.clear();
    order.length = 0;
    keysState.real = true;
    engine.current = null;
    server();
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: true, circleId: SERVER_ID });
    expect(posted('/api/v1/circles/reserve-id')).toHaveLength(0);
    expect(posted('/api/v1/circles')[0]).not.toHaveProperty('genesis');
  });

  it('no id reserved (refused, unanswered, or no id in the answer): nothing created, the new key dropped, and the server\'s words never on screen', async () => {
    for (const answer of [
      { success: false, status: 429, errorCode: 'rate_limit_exceeded', error: 'Too many circles being created at once. Try again in a few minutes.' },
      { success: false, error: 'Network error' },
      { success: true, data: {} },
    ]) {
      vi.clearAllMocks();
      order.length = 0;
      keysState.temps = 0;
      server({ reservations: [answer] });
      expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
      expect(posted('/api/v1/circles'), JSON.stringify(answer)).toHaveLength(0);
      expect(engine.prepared).toHaveLength(0);
      expect(order).toEqual(['mint temp_1', 'drop temp_1']);
    }
  });

  it('a reserved id this browser knows, a genesis the builder refuses, or no signing material: nothing created, the new key dropped, and the reason only in the log', async () => {
    keysState.known.add(RESERVED);
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(engine.prepared, 'a known id: no genesis built').toHaveLength(0);
    expect(posted('/api/v1/circles')).toHaveLength(0);
    expect(order).toEqual(['mint temp_1', 'drop temp_1']);

    keysState.known = new Set();
    engine.refuse = 'the kept record state can\'t be read: no new circle now';
    order.length = 0;
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(posted('/api/v1/circles')).toHaveLength(0);
    expect(order).toEqual(['mint temp_2', `genesis ${RESERVED}`, 'drop temp_2']);

    engine.refuse = null;
    keysState.materialThrows = true;
    order.length = 0;
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(posted('/api/v1/circles')).toHaveLength(0);
    expect(order).toEqual(['mint temp_3', 'drop temp_3']);
  });

  it('a reservation that ran out: one more, once, with a new key; refused again, nothing is created', async () => {
    server({ reservations: [reserved(RESERVED), reserved(RESERVED_2)], creates: [notReserved] });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: true, circleId: RESERVED_2 });
    expect(posted('/api/v1/circles').map((b) => b.circle_id)).toEqual([RESERVED, RESERVED_2]);
    expect(order).toEqual([
      'mint temp_1', `genesis ${RESERVED}`, 'drop temp_1',
      'mint temp_2', `genesis ${RESERVED_2}`, `install temp_2 as ${RESERVED_2}`, `take ${RESERVED_2} (mine)`, `views ${RESERVED_2}`,
    ]);

    vi.clearAllMocks();
    localStorage.clear();
    order.length = 0;
    keysState.temps = 0;
    server({ reservations: [reserved(RESERVED), reserved(RESERVED_2), reserved(RESERVED)], creates: [notReserved, notReserved] });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(posted('/api/v1/circles/reserve-id'), 'once more, not again').toHaveLength(2);
    expect(order).toEqual(['mint temp_1', `genesis ${RESERVED}`, 'drop temp_1', 'mint temp_2', `genesis ${RESERVED_2}`, 'drop temp_2']);
  });

  it('any other refusal of the create: not tried again, the new key dropped, the server\'s words only in the log', async () => {
    server({ creates: [{ success: false, status: 400, errorCode: 'key_refresh_record_invalid', error: 'The genesis record does not hold together.' }] });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(posted('/api/v1/circles')).toHaveLength(1);
    expect(order).toEqual(['mint temp_1', `genesis ${RESERVED}`, 'drop temp_1']);
    // A record-less create refused the same way (the switch on): the same words.
    keysState.real = false;
    order.length = 0;
    server({ creates: [{ success: false, status: 400, errorCode: 'key_refresh_record_required', error: 'This circle needs a refresh record.' }] });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(order).toEqual(['mint temp_2', 'drop temp_2']);
  });

  it('a genesis refused under the account\'s current signing key: the key is read again, and a key the page can\'t open asks for a sign-in', async () => {
    currentKeySpy.mockResolvedValue('56'.repeat(32));
    takeKeySpy.mockResolvedValue(false);
    server({ creates: [{ success: false, status: 400, errorCode: 'key_refresh_record_invalid', error: 'the signature does not verify under your current signing key' }] });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(takeKeySpy).toHaveBeenCalledWith('56'.repeat(32));
    expect(signInSpy).toHaveBeenCalledTimes(1);
    // Refused for anything else: the key isn't read again.
    currentKeySpy.mockClear();
    server({ creates: [{ success: false, status: 409, errorCode: 'conflict', error: 'no' }] });
    await circlesStore.createCircle('Family', 'v3');
    expect(currentKeySpy).not.toHaveBeenCalled();
  });

  it('the server making the circle under another id than the one reserved: nothing installed', async () => {
    server({ creates: [{ success: true, data: { id: SERVER_ID } }] });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(order).toEqual(['mint temp_1', `genesis ${RESERVED}`, 'drop temp_1']);
    expect(finalizeNewSpy).not.toHaveBeenCalled();
    // The same id in another case is the same id.
    vi.clearAllMocks();
    order.length = 0;
    server({ creates: [{ success: true, data: { id: RESERVED.toUpperCase() } }] });
    expect((await circlesStore.createCircle('Family', 'v3')).success).toBe(true);
    expect(engine.took).toHaveLength(1);
  });

  it('another account signed in while the create or the reservation was on its way: nothing installed, taken or noted here', async () => {
    server({ creates: [(body) => {
      engine.current = engine.another;
      return { success: true, data: { id: body.circle_id } };
    }] });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(order).toEqual(['mint temp_1', `genesis ${RESERVED}`, 'drop temp_1']);
    expect(engine.took).toHaveLength(0);

    // Without a genesis too: nothing noted for the other account.
    engine.current = engine.mine;
    keysState.real = false;
    order.length = 0;
    server({ creates: [() => {
      engine.current = engine.another;
      return { success: true, data: { id: SERVER_ID } };
    }] });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(order).toEqual(['mint temp_2', 'drop temp_2']);
    expect(noteLegacySpy).not.toHaveBeenCalled();

    // During the reservation: no genesis is built, nothing is created.
    vi.clearAllMocks();
    engine.current = engine.mine;
    keysState.real = true;
    order.length = 0;
    apiPostMock.mockImplementation((url: string) => {
      if (url === '/api/v1/circles/reserve-id') {
        engine.current = engine.another;
        return Promise.resolve(reserved(RESERVED));
      }
      return Promise.resolve({ success: true, data: { id: RESERVED } });
    });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(posted('/api/v1/circles')).toHaveLength(0);
    expect(order).toEqual(['mint temp_3', 'drop temp_3']);
  });

  it('while the kept records can\'t be read, no circle is made on the server, with or without a genesis', async () => {
    keysState.installable = false;
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    keysState.real = false;
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(apiPostMock, 'no reservation, no create').not.toHaveBeenCalled();
    expect(order, 'no key minted').toEqual([]);
  });

  it('a known id refused at install takes no genesis; a genesis the engine doesn\'t take leaves the circle to the next import', async () => {
    finalizeNewSpy.mockReturnValueOnce(false);
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(engine.took).toHaveLength(0);
    expect(order).not.toContain(`views ${RESERVED}`);

    order.length = 0;
    engine.takeAnswer = false;
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: true, circleId: RESERVED });
    expect(order.slice(-2)).toEqual([`take ${RESERVED} (mine)`, `views ${RESERVED}`]);
    expect(noteLegacySpy, 'never noted as having no records').not.toHaveBeenCalled();
  });
});

/**
 * A create's answer names a new circle. Never the personal key's slot or an id
 * that isn't a UUID, and never a circle this browser knew before it asked,
 * listed or with a trust record kept (a circle left keeps its records and may
 * hold no key): a new key installed over it, marked as made here, would widen
 * who is handed its key.
 */
describe('the create\'s answer names a new circle', () => {
  const NIL = '00000000-0000-0000-0000-000000000000';
  const OTHER = '22222222-2222-4222-8222-222222222222';

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    order.length = 0;
    keysState.real = true;
    keysState.known = new Set();
    keysState.temps = 0;
    keysState.materialThrows = false;
    keysState.installable = true;
    engine.refuse = null;
    engine.prepared = [];
    engine.took = [];
    engine.takeAnswer = true;
    engine.current = engine.mine;
    apiGetMock.mockResolvedValue({ success: true, data: { items: [] } });
    apiPutMock.mockResolvedValue({ success: true, data: {} });
    circlesStore.replaceCircles([]);
    server();
  });

  it('an answer naming the personal key\'s slot, in any spelling, or no UUID: nothing installed or adopted', async () => {
    keysState.real = false; // the server chooses the id
    for (const id of [NIL, NIL.replace(/-/g, ''), `{${NIL}}`, 'circle-x']) {
      order.length = 0;
      keysState.temps = 0;
      server({ creates: [{ success: true, data: { id } }] });
      expect(await circlesStore.createCircle('Family', 'v3'), id).toEqual({ success: false, error: NEUTRAL });
      expect(posted('/api/v1/circles').length, id).toBeGreaterThan(0);
      expect(order, id).toEqual(['mint temp_1', 'drop temp_1']);
      expect(readCircleTrust(SELF_ID, id).createdHere, id).toBeUndefined();
    }
    expect(finalizeNewSpy).not.toHaveBeenCalled();
  });

  it('a reservation naming the personal key\'s slot, or no UUID: no genesis, nothing created', async () => {
    for (const id of [NIL, NIL.replace(/-/g, ''), 'circle-x']) {
      vi.clearAllMocks();
      order.length = 0;
      keysState.temps = 0;
      server({ reservations: [reserved(id)] });
      expect(await circlesStore.createCircle('Family', 'v3'), id).toEqual({ success: false, error: NEUTRAL });
      expect(posted('/api/v1/circles'), id).toHaveLength(0);
      expect(order, id).toEqual(['mint temp_1', 'drop temp_1']);
    }
  });

  it('an answer naming a circle listed before the create: nothing installed, not marked as made here', async () => {
    keysState.real = false;
    circlesStore.replaceCircles([{ id: SERVER_ID, name: 'Old', memberCount: 2, isOwner: true, keyRotationNeeded: false, keyVersion: 3, canRotateKeys: true }]);
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(posted('/api/v1/circles'), 'the server answered').toHaveLength(1);
    expect(order).toEqual(['mint temp_1', 'drop temp_1']);
    expect(readCircleTrust(SELF_ID, SERVER_ID).createdHere).toBeUndefined();
  });

  it('an answer, or a reservation, naming a circle this browser keeps a trust record for: nothing installed, not marked as made here', async () => {
    // Kept under another spelling of the id (as a record keyed by its trimmed,
    // lower-cased id may be): still the same circle.
    updateCircleTrust(SELF_ID, SERVER_ID.replace(/-/g, '').toUpperCase(), (t) => recordApproval(t, OTHER, { origin: 'own' }));
    updateCircleTrust(SELF_ID, RESERVED, (t) => recordApproval(t, OTHER, { origin: 'own' }));
    keysState.real = false;
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(posted('/api/v1/circles'), 'the server answered').toHaveLength(1);
    expect(order).toEqual(['mint temp_1', 'drop temp_1']);
    expect(readCircleTrust(SELF_ID, SERVER_ID).createdHere).toBeUndefined();

    vi.clearAllMocks();
    order.length = 0;
    keysState.temps = 0;
    keysState.real = true;
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: false, error: NEUTRAL });
    expect(posted('/api/v1/circles')).toHaveLength(0);
    expect(order, 'no genesis for a reservation this browser knows').toEqual(['mint temp_1', 'drop temp_1']);
    expect(readCircleTrust(SELF_ID, RESERVED).createdHere).toBeUndefined();
  });

  it('the control: a new id listed by the page\'s poll while the create was on its way is still ours, and made here', async () => {
    keysState.real = false;
    server({
      creates: [() => {
        circlesStore.replaceCircles([{ id: SERVER_ID, name: 'Family', memberCount: 1, isOwner: true, keyRotationNeeded: false, keyVersion: 1, canRotateKeys: true }]);
        updateCircleTrust(SELF_ID, SERVER_ID, () => {});
        return { success: true, data: { id: SERVER_ID.toUpperCase() } };
      }],
    });
    expect(await circlesStore.createCircle('Family', 'v3')).toEqual({ success: true, circleId: SERVER_ID });
    expect(order).toContain(`install temp_1 as ${SERVER_ID}`);
    expect(readCircleTrust(SELF_ID, SERVER_ID).createdHere).toBe(true);
  });
});
