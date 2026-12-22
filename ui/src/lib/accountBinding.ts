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
 * Every request this page sends to its own API with the cookie names the
 * account whose state the page holds. The header and its 409 are a
 * middleware in pingolin-auth-client, which track-backend links.
 *
 * The auth cookie is shared by every tab of this browser. A tab of A stays
 * open, or hidden, while someone signs in as B in another tab: its keys, pins,
 * records and waiting changes are still A's, and its timers keep sending under
 * B's cookie. Named, such a request is refused (409 account_mismatch) before
 * any handler runs; this page then sends nothing more, and is wiped and loaded
 * again as whoever is signed in now.
 *
 * It wraps the global `fetch` once, at start (index.tsx), so apiFetch,
 * apiRequest and every raw `fetch` of this page's own `/api/` go through it
 * alike. A request without the cookie (`credentials: 'omit'`) carries no
 * identity, and is left exactly as it is.
 */
import { canonicalIdOrNull } from './canonicalId';
import { appWords } from './i18n/appWords';
import { errorLine } from './errorLine';

export const ACCOUNT_HEADER = 'X-Pingolin-Account';
export const ACCOUNT_MISMATCH = 'account_mismatch';

/**
 * The language the page shows, on every call this page makes as its account
 * to its own API, auth's through the proxy included. auth keeps from it the
 * language the account's apps last used, and an invitation to someone with
 * no account goes out in the inviter's language. One of the eight codes
 * auth's preferences take; never on a request with no account held, without
 * the cookie, to another origin, or carrying an upload.
 */
export const LANGUAGE_HEADER = 'Pingolin-Language';
const LANGUAGES = ['en', 'es', 'fr', 'de', 'pt', 'ja', 'zh', 'ko'];

const ME_PATH = '/api/v1/auth/me';
const AUTH_PREFIX = '/api/v1/auth/';

/** Refused here, never sent: this page holds another account than the one signed in now. */
export class AccountChangedError extends Error {
  constructor() {
    super(appWords('auth.otherAccountHere'));
    this.name = 'AccountChangedError';
  }
}

let held: string | null = null;
let changed = false;
let onChange: () => void = () => {};
let send: typeof fetch | null = null;
let origin = '';
let pageLanguage: () => string | null = () => null;

/** The account this page holds from now on (its canonical id), or none: every request with the cookie names it. */
export function holdAccount(id: string | null | undefined): void {
  held = canonicalIdOrNull(id);
}

export function heldAccount(): string | null {
  return held;
}

/** True once another account was found signed in: nothing more goes out, and the page is going away. */
export function accountChanged(): boolean {
  return changed;
}

/**
 * Latched before the page's wipe runs, and never cleared: only the reload ends
 * it. Whatever the wipe sets off, and every timer after it, is refused here,
 * with or without an account held: a flow still holding key bytes the wipe
 * zeroes must send nothing.
 */
function latch(): void {
  if (changed) return;
  changed = true;
  try {
    onChange();
  } catch (e) {
    console.warn('[account] the wipe failed:', errorLine(e));
  }
}

/** The path of a request to this page's own API, or null for any other. */
function ownApiPath(input: RequestInfo | URL): string | null {
  try {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, origin);
    return url.origin === origin && url.pathname.startsWith('/api/') ? url.pathname : null;
  } catch {
    return null;
  }
}

const isRequest = (input: RequestInfo | URL): input is Request =>
  typeof Request !== 'undefined' && input instanceof Request;

const methodOf = (input: RequestInfo | URL, init?: RequestInit): string =>
  (init?.method ?? (isRequest(input) ? input.method : 'GET')).toUpperCase();

const credentialsOf = (input: RequestInfo | URL, init?: RequestInit): RequestCredentials | undefined =>
  init?.credentials ?? (isRequest(input) ? input.credentials : undefined);

/** An upload: a body that isn't text (bytes, a file, a form). It names no language. */
function isUpload(input: RequestInfo | URL, init?: RequestInit): boolean {
  const body = init?.body;
  if (body !== undefined && body !== null) return typeof body !== 'string';
  return isRequest(input) && input.body !== null;
}

/** The language to name, or null: the page's, when it is one auth takes. */
function languageFor(input: RequestInfo | URL, init?: RequestInit): string | null {
  if (isUpload(input, init)) return null;
  const language = pageLanguage();
  return language && LANGUAGES.includes(language) ? language : null;
}

/** The request, naming `account` and the page's language: set, never appended (a second value is refused as malformed). */
function named(input: RequestInfo | URL, init: RequestInit | undefined, account: string): [RequestInfo | URL, RequestInit] {
  const headers = new Headers(init?.headers ?? (isRequest(input) ? input.headers : undefined));
  headers.set(ACCOUNT_HEADER, account);
  const language = languageFor(input, init);
  if (language) headers.set(LANGUAGE_HEADER, language);
  else headers.delete(LANGUAGE_HEADER);
  return [input, { ...init, headers }];
}

async function jsonOf(res: Response): Promise<{ error_code?: unknown; data?: { id?: unknown } } | null> {
  if (typeof res.clone !== 'function') return null;
  try {
    return await res.clone().json();
  } catch {
    return null;
  }
}

async function isAccountMismatch(res: Response): Promise<boolean> {
  return res.status === 409 && (await jsonOf(res))?.error_code === ACCOUNT_MISMATCH;
}

/**
 * auth-api may not check the header yet. Until it does, an auth-api call that
 * carries this account's state (a sign-out, the key copy's id, a setting, a
 * session named) goes out only after /auth/me names the account this page
 * holds. Who is signed in (GET /auth/me: its answer is compared instead), the
 * session's own refresh and a verification mail to an address carry none.
 */
function carriesAccountState(path: string, method: string): boolean {
  if (!path.startsWith(AUTH_PREFIX)) return false;
  if (path === ME_PATH && method === 'GET') return false;
  return path !== '/api/v1/auth/refresh' && path !== '/api/v1/auth/resend-verification';
}

export type SignedInCheck = 'same' | 'other' | 'nobody' | 'unknown';

/**
 * Is the account signed in now the one this page holds? One /auth/me read.
 * 'other' has latched already (the page is being wiped and loaded again);
 * 'nobody' is a session that's gone (401/403 with the API's JSON); 'unknown'
 * is an answer that can't tell, or no account held.
 */
export async function checkSignedInAccount(): Promise<SignedInCheck> {
  if (changed) return 'other';
  const account = held;
  if (account === null) return 'unknown';
  let res: Response;
  let body: { error_code?: unknown; data?: { id?: unknown } } | null = null;
  try {
    const language = languageFor(ME_PATH);
    res = await (send ?? globalThis.fetch)(ME_PATH, {
      credentials: 'include',
      headers: { [ACCOUNT_HEADER]: account, ...(language ? { [LANGUAGE_HEADER]: language } : {}) },
    });
    body = await res.json().catch(() => null);
  } catch {
    return 'unknown';
  }
  if (res.status === 409 && body?.error_code === ACCOUNT_MISMATCH) {
    latch();
    return 'other';
  }
  if (res.ok) {
    const id = canonicalIdOrNull(body?.data?.id);
    if (id === null) return 'unknown';
    if (id === account) return 'same';
    latch();
    return 'other';
  }
  const apiAnswer = body !== null && !!res.headers?.get?.('content-type')?.includes('application/json');
  return (res.status === 401 || res.status === 403) && apiAnswer ? 'nobody' : 'unknown';
}

async function boundFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const base = send!;
  const path = ownApiPath(input);
  if (path === null || credentialsOf(input, init) === 'omit') return base(input, init);
  if (changed) throw new AccountChangedError();
  const account = held;
  if (account === null) return base(input, init);
  const method = methodOf(input, init);
  if (carriesAccountState(path, method)) {
    const now = await checkSignedInAccount();
    if (now === 'other') throw new AccountChangedError();
    if (now === 'unknown') throw new TypeError(appWords('auth.accountNotConfirmed'));
  }
  if (changed) throw new AccountChangedError();
  const res = await base(...named(input, init, account));
  // Never retried, never handed on: a caller reading any 409 as its own
  // answer ("already there", "refused for good") would change this account's
  // kept state over a request that had no effect at all.
  if (await isAccountMismatch(res)) {
    latch();
    throw new AccountChangedError();
  }
  if (path === ME_PATH && method === 'GET' && res.ok) {
    const id = canonicalIdOrNull((await jsonOf(res))?.data?.id);
    if (id !== null && id !== account) {
      latch();
      throw new AccountChangedError();
    }
  }
  return res;
}

/**
 * Once, at start, before any account is held: wraps the global `fetch`.
 * `onChange` wipes this page's state and loads it again; `language` reads the
 * language the page shows, for the Pingolin-Language header.
 */
export function installAccountBinding(opts: {
  origin: string;
  onChange: () => void;
  fetch?: typeof fetch;
  language?: () => string | null;
}): void {
  if (send) return;
  send = opts.fetch ?? globalThis.fetch.bind(globalThis);
  origin = opts.origin;
  onChange = opts.onChange;
  if (opts.language) pageLanguage = opts.language;
  globalThis.fetch = boundFetch as typeof fetch;
}
