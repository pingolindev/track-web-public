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
 * Centralized HTTP client for backend API calls.
 *
 * Consistent error handling, authentication and response parsing for every
 * store.
 */

import { noteTrackAnswer } from './trackSuspension';
import { appWords } from './i18n/appWords';

export interface ApiResult<T = unknown> {
  success: true;
  data: T;
}

/**
 * Structured quota context attached to a gated 402 response by the backend
 * (`pingolin_api::QuotaError`). `is_count_limit` distinguishes a hard count cap
 * (`current`/`limit` are meaningful) from a boolean feature gate (both 0).
 */
export interface QuotaError {
  resource: string;
  is_count_limit: boolean;
  current: number;
  limit: number;
  tier: string;
}

export interface ApiError {
  success: false;
  error: string;
  status?: number;
  /** Canonical machine-readable code from a gated response (pingolin_api::codes). */
  errorCode?: string;
  /** Structured quota context from a gated 402, when the backend supplies it. */
  quota?: QuotaError;
}

export type ApiResponse<T = unknown> = ApiResult<T> | ApiError;

interface ApiOptions {
  /** HTTP method (defaults to GET) */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Request body (will be JSON stringified) */
  body?: unknown;
  /** Additional headers */
  headers?: Record<string, string>;
  /** Request timeout in milliseconds (default: 30000) */
  timeout?: number;
  /** @internal One-shot guard: set after a 401-triggered refresh so the retry
   *  doesn't loop. */
  _retried?: boolean;
}

/** /auth/refresh endpoint: mirrors the `/api/v1` base the stores use, and the
 *  server's refresh_token cookie Path (`/api/v1/auth/refresh`). */
const AUTH_REFRESH_URL = `${import.meta.env.VITE_API_URL || '/api/v1'}/auth/refresh`;

const REFRESH_LOCK = 'track-session-refresh';
const LAST_REFRESH_KEY = 'track:last-session-refresh';
const MIN_REFRESH_GAP_MS = 60 * 1000; // skip if another tab refreshed this recently

// A session that ended while the page is open (lib/sessionEnd). A refused
// refresh is reported to whoever listens (the auth store checks /auth/me
// before it believes it); once the session has ended here, nothing more goes
// out, so the page stops polling a server that only answers 401. A request is
// then answered as if there were no connection (no status; apiFetch throws),
// never as a refusal: a change waiting to sync must wait for the same
// person's next sign-in, not be dropped as refused.
let refreshRefusedHandler: (() => void) | null = null;
let requestsEnded = false;

/** Told whenever the server refuses a refresh (a 401 or 403). */
export function onRefreshRefused(handler: (() => void) | null): void {
  refreshRefusedHandler = handler;
}

// A plan limit (402) anywhere: the plan may have changed since the page read it
// (lib/premiumRecheck). Whoever listens reads it again.
let paymentRequiredHandler: (() => void) | null = null;

/** Told whenever the server answers a request with 402 (a plan limit). */
export function onPaymentRequired(handler: (() => void) | null): void {
  paymentRequiredHandler = handler;
}

/** From now on no request leaves this page: the session has ended here. */
export function endRequests(): void {
  requestsEnded = true;
}

/** @internal Tests: requests go out again. */
export function __resumeRequestsForTests(): void {
  requestsEnded = false;
}

const signedOut = () => appWords('common.signedOut');

// Per-tab single-flight: collapse this tab's concurrent callers (proactive
// keepalive + a reactive 401) into one round-trip.
let refreshInFlight: Promise<boolean> | null = null;

/**
 * Slide the session forward by rotating tokens via `POST /auth/refresh`.
 *
 * Cookies are sent (the HttpOnly refresh_token cookie is Path-scoped to this
 * endpoint); the server rotates them and pushes `sessions.expires_at` forward.
 * Returns true if the refresh was accepted. Single-flight per tab and serialised
 * across tabs (see [runRefreshSerialized]).
 */
export function refreshSession(opts: { force?: boolean } = {}): Promise<boolean> {
  // Forced: for a token the server has just refused. It neither skips because
  // a refresh happened a moment ago nor joins one in flight that may have.
  if (opts.force) return runRefreshSerialized(true);
  if (!refreshInFlight) {
    refreshInFlight = runRefreshSerialized().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

// Cross-tab single-flight. The refresh rotates the refresh token, and the server
// treats a replayed (already-rotated) token as a breach and revokes the session,
// so two tabs sharing the cookie and refreshing at once would log each other
// out. The Web Locks API serialises refreshes across all tabs; each serialised
// call then sends the freshly-rotated cookie, so none looks like a replay. Falls
// back to an uncoordinated call where Web Locks is unavailable (older browsers).
function runRefreshSerialized(force = false): Promise<boolean> {
  const locks =
    typeof navigator !== 'undefined'
      ? (navigator as unknown as {
          locks?: { request?: <T>(name: string, cb: () => Promise<T>) => Promise<T> };
        }).locks
      : undefined;
  if (locks?.request) {
    return locks.request(REFRESH_LOCK, () => postRefresh(force));
  }
  return postRefresh(force);
}

async function postRefresh(force = false): Promise<boolean> {
  if (requestsEnded) return false;
  // If another tab just refreshed, the shared cookie is already fresh: skip.
  // Not when forced: the server has just refused the cookie this tab holds.
  if (!force) {
    try {
      const last = Number(localStorage.getItem(LAST_REFRESH_KEY) || '0');
      if (last && Date.now() - last < MIN_REFRESH_GAP_MS) return true;
    } catch {
      /* localStorage unavailable: fall through and refresh */
    }
  }
  try {
    const res = await fetch(AUTH_REFRESH_URL, { method: 'POST', credentials: 'include' });
    if (res.status === 401 || res.status === 403) refreshRefusedHandler?.();
    if (res.ok) {
      try {
        localStorage.setItem(LAST_REFRESH_KEY, String(Date.now()));
      } catch {
        /* ignore */
      }
    }
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Make an API request with standardized error handling.
 *
 * @param url - API endpoint path (e.g., '/api/v1/circles')
 * @param options - Request options
 * @returns Promise resolving to ApiResponse
 */
/**
 * `fetch` with the same one-shot refresh-and-retry `apiRequest` does, returning
 * the raw `Response` so existing call sites keep reading `.ok` / `.status` /
 * `.json()` unchanged.
 *
 * Auth mints an auth-only token (`aud: ["auth"]`) until an account is both
 * email-verified and approved, and upgrades the audience on the next
 * `/auth/refresh`. Every call through `apiRequest` therefore heals itself: it
 * sees the 401, refreshes, retries, and gets the upgraded token.
 *
 * A bare `fetch` does none of that: on an account that signed in before its
 * email was verified it would get a 401 forever while the rest of the app
 * recovers.
 *
 * Anything hitting `/api/v1` from a signed-in page should use this rather than
 * `fetch`, so that a recoverable auth state cannot present as a permanent data
 * failure.
 */
export async function apiFetch(
  url: string,
  init: RequestInit = {},
  _retried = false,
): Promise<Response> {
  if (requestsEnded) throw new TypeError(signedOut());
  const response = await fetch(url, { credentials: 'include', ...init });
  if (response.status === 402) paymentRequiredHandler?.();

  if (response.status === 401 && !_retried && !url.includes('/auth/refresh')) {
    const refreshed = await refreshSession();
    if (refreshed) return apiFetch(url, init, true);
  }

  return response;
}

export async function apiRequest<T = unknown>(
  url: string,
  options: ApiOptions = {}
): Promise<ApiResponse<T>> {
  if (requestsEnded) return { success: false, error: signedOut() };
  const { method = 'GET', body, headers = {}, timeout = 30000 } = options;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const fetchOptions: RequestInit = {
      method,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      signal: controller.signal,
    };

    if (body !== undefined && method !== 'GET') {
      fetchOptions.body = JSON.stringify(body);
    }

    const response = await fetch(url, fetchOptions);
    clearTimeout(timeoutId);
    if (response.status === 402) paymentRequiredHandler?.();

    // Access token expired mid-session? Do a one-shot refresh and retry once.
    // The auth store's proactive keepalive normally prevents this; this is the
    // reactive safety net. Never recurse on the refresh endpoint itself.
    if (
      response.status === 401 &&
      !options._retried &&
      !url.includes('/auth/refresh')
    ) {
      const refreshed = await refreshSession();
      if (refreshed) {
        return apiRequest<T>(url, { ...options, _retried: true });
      }
    }

    // Handle non-JSON responses
    const contentType = response.headers.get('content-type');
    if (!contentType?.includes('application/json')) {
      if (!response.ok) {
        return {
          success: false,
          error: appWords('common.requestFailedStatus', { status: response.status }),
          status: response.status,
        };
      }
      // For non-JSON success responses, return empty data
      return { success: true, data: {} as T };
    }

    const data = await response.json();
    // Track access suspended after a report, or Track answering again (lib/trackSuspension).
    noteTrackAnswer(url, response.status, data?.error_code);

    // Handle HTTP errors. Gated 402s carry `error_code` + `quota` (see
    // pingolin_api); surface them so callers can render a subscription prompt
    // instead of a bare string.
    if (!response.ok) {
      return {
        success: false,
        error: data.error || appWords('common.requestFailedStatus', { status: response.status }),
        status: response.status,
        errorCode: data.error_code,
        quota: data.quota,
      };
    }

    // Handle API-level errors (success: false in response body)
    if (data.success === false) {
      return {
        success: false,
        error: data.error || appWords('common.requestFailed'),
        status: response.status,
        errorCode: data.error_code,
        quota: data.quota,
      };
    }

    // Return successful response
    return {
      success: true,
      data: data.data !== undefined ? data.data : data,
    };
  } catch (err) {
    clearTimeout(timeoutId);

    if (err instanceof Error) {
      if (err.name === 'AbortError') {
        return { success: false, error: appWords('common.requestTimedOut') };
      }
      return { success: false, error: err.message };
    }

    return { success: false, error: appWords('common.networkError') };
  }
}

/**
 * GET request helper
 */
export function apiGet<T = unknown>(
  url: string,
  options: Omit<ApiOptions, 'method' | 'body'> = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(url, { ...options, method: 'GET' });
}

/**
 * POST request helper
 */
export function apiPost<T = unknown>(
  url: string,
  body?: unknown,
  options: Omit<ApiOptions, 'method' | 'body'> = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(url, { ...options, method: 'POST', body });
}

/**
 * PUT request helper
 */
export function apiPut<T = unknown>(
  url: string,
  body?: unknown,
  options: Omit<ApiOptions, 'method' | 'body'> = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(url, { ...options, method: 'PUT', body });
}

/**
 * PATCH request helper
 */
export function apiPatch<T = unknown>(
  url: string,
  body?: unknown,
  options: Omit<ApiOptions, 'method' | 'body'> = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(url, { ...options, method: 'PATCH', body });
}

/**
 * DELETE request helper
 */
export function apiDelete<T = unknown>(
  url: string,
  options: Omit<ApiOptions, 'method'> = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(url, { ...options, method: 'DELETE' });
}

/**
 * Format an error from any source into a user-friendly message.
 */
export function formatApiError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === 'string') {
    return err;
  }
  return appWords('common.unexpectedError');
}

/**
 * Type guard to check if response is successful.
 */
export function isApiSuccess<T>(response: ApiResponse<T>): response is ApiResult<T> {
  return response.success === true;
}

/**
 * Type guard to check if response is an error.
 */
export function isApiError<T>(response: ApiResponse<T>): response is ApiError {
  return response.success === false;
}

/**
 * Whether a failed call is worth repeating exactly as it was: nothing came back
 * (the network, or a timeout), the server failed (5xx), or it asked us to slow
 * down (429). Any other 4xx is the server's answer about this request, and it
 * would give it again.
 */
export function isTransientFailure<T>(response: ApiResponse<T>): boolean {
  if (response.success) return false;
  const status = response.status;
  return status === undefined || status === 0 || status === 429 || status >= 500;
}

/**
 * Run `call` until it succeeds or fails in a way repeating cannot fix, waiting
 * `delaysMs[i]` before the (i+2)th try. The app retries on its own instead of
 * asking the person to "try again". Returns the last answer.
 */
export async function withRetries<T>(
  call: () => Promise<ApiResponse<T>>,
  delaysMs: number[] = [1000, 3000, 8000],
): Promise<ApiResponse<T>> {
  let response = await call();
  for (const delay of delaysMs) {
    if (!isTransientFailure(response)) return response;
    await new Promise((resolve) => setTimeout(resolve, delay));
    response = await call();
  }
  return response;
}
