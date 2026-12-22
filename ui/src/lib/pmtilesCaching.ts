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

import { errorLine } from './errorLine';

/**
 * PMTiles range cache: a wrapper of the browser's Cache API for caching PMTiles byte-range
 * requests.
 *
 * Standard browser caching doesn't handle range requests well because they key by URL only,
 * not URL + Range header. This module creates a custom cache that includes the Range header
 * in the cache key, enabling efficient local caching of PMTiles tile data.
 *
 * Cache behavior:
 * - Only caches requests to .pmtiles files with Range headers
 * - Uses URL + Range header as cache key
 * - LRU-style eviction when cache exceeds maxEntries
 * - Cached entries valid for 7 days
 *
 * Usage: Call installPMTilesCaching() once at app startup, before creating the map.
 */

const CACHE_NAME = 'pmtiles-range-cache-v1';
const CACHE_VALIDITY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_CACHE_ENTRIES = 5000; // Max number of cached range requests

let installed = false;
let originalFetch: typeof globalThis.fetch | null = null;

// Cache statistics for monitoring
let cacheHits = 0;
let cacheMisses = 0;
let requestCount = 0;

/**
 * Generate a cache key from URL and Range header.
 * Includes the range in the URL as a query param for Cache API compatibility.
 */
function generateCacheKey(url: string, range: string | null): string {
  if (!range) return url;
  // Cache API keys by URL, so we encode the range in a query param
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}__range__=${encodeURIComponent(range)}`;
}

/**
 * Evict oldest entries if cache is over capacity.
 * Uses cache entry order (first in = oldest) for LRU-style eviction.
 */
async function evictIfNeeded(cache: Cache): Promise<void> {
  try {
    const keys = await cache.keys();
    if (keys.length > MAX_CACHE_ENTRIES) {
      // Evict 10% of oldest entries
      const toEvict = Math.floor(MAX_CACHE_ENTRIES * 0.1);
      const keysToDelete = keys.slice(0, toEvict);
      await Promise.all(keysToDelete.map(key => cache.delete(key)));
    }
  } catch {
    // Ignore eviction errors
  }
}

/**
 * Check if a cached response is still valid (not expired).
 */
function isResponseValid(response: Response): boolean {
  const cachedAt = response.headers.get('X-PMTiles-Cached-At');
  if (!cachedAt) return true; // No timestamp = assume valid

  const cachedTime = parseInt(cachedAt, 10);
  if (isNaN(cachedTime)) return true;

  return Date.now() - cachedTime < CACHE_VALIDITY_MS;
}

/**
 * Cached fetch for PMTiles range requests.
 * Returns cached response if available and valid, otherwise fetches and caches.
 */
async function cachedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!originalFetch) {
    throw new Error('PMTiles caching not installed - originalFetch is null');
  }

  const request = new Request(input, init);
  const url = request.url;

  // Only intercept PMTiles requests
  if (!url.includes('.pmtiles')) {
    return originalFetch(request);
  }

  const rangeHeader = request.headers.get('Range');
  if (!rangeHeader) {
    // Non-range request (e.g., header fetch): fix Content-Length if missing
    return fixContentLength(await originalFetch(request));
  }

  requestCount++;

  // If Cache API is not available, still fix Content-Length but don't cache
  if (typeof caches === 'undefined') {
    return fetchAndFixContentLength(request);
  }

  const cacheKey = generateCacheKey(url, rangeHeader);
  const cacheRequest = new Request(cacheKey);

  try {
    const cache = await caches.open(CACHE_NAME);

    // Try to serve from cache
    const cachedResponse = await cache.match(cacheRequest);
    if (cachedResponse && isResponseValid(cachedResponse)) {
      // Return cached response (clone it since responses can only be read once)
      cacheHits++;
      return cachedResponse.clone();
    }

    // Fetch from network with retry logic
    cacheMisses++;
    let networkResponse: Response | null = null;
    let lastError: Error | null = null;
    const maxRetries = 3;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        networkResponse = await originalFetch(request.clone());
        // Check for successful response (206 for range, 200 for full)
        if (networkResponse.status === 206 || networkResponse.status === 200) {
          break;
        }
        // Server error: retry
        if (networkResponse.status >= 500) {
          console.warn(`[PMTiles] Server error ${networkResponse.status}, retry ${attempt + 1}/${maxRetries}`);
          await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 500)); // Exponential backoff
          continue;
        }
        // Other errors (4xx): don't retry
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        // Don't retry intentionally aborted requests (e.g., PMTiles cancels
        // in-flight fetches when the user pans/zooms and the tile is no longer needed)
        if (request.signal?.aborted) {
          throw lastError;
        }
        console.warn(`[PMTiles] Fetch failed, retry ${attempt + 1}/${maxRetries}:`, errorLine(lastError));
        if (attempt < maxRetries - 1) {
          await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 500));
        }
      }
    }

    if (!networkResponse) {
      throw lastError || new Error('Failed to fetch PMTiles data after retries');
    }

    // Cache successful range responses (206 Partial Content) Also fix
    // Content-Length for the returned response: the original header may be
    // missing or reflect compressed size (Cloudflare can strip/modify it)
    if (networkResponse.status === 206) {
      const body = await networkResponse.arrayBuffer();
      const bodySize = body.byteLength;

      // Response headers with correct Content-Length
      const headers = new Headers(networkResponse.headers);
      headers.set('Content-Length', bodySize.toString());

      // Cache copy with metadata
      const cacheHeaders = new Headers(headers);
      cacheHeaders.set('X-PMTiles-Cached-At', Date.now().toString());
      cacheHeaders.set('X-PMTiles-Cache', 'MISS');

      const cachedResponse = new Response(body.slice(0), {
        status: networkResponse.status,
        statusText: networkResponse.statusText,
        headers: cacheHeaders,
      });

      // Store in cache (not awaited, so the response isn't held up)
      cache.put(cacheRequest, cachedResponse).then(() => evictIfNeeded(cache)).catch(() => {});

      // Return response with correct Content-Length to PMTiles library
      return new Response(body, {
        status: networkResponse.status,
        statusText: networkResponse.statusText,
        headers,
      });
    }

    // Handle 200 response to a range request (server ignored Range header).
    // This happens intermittently with Cloudflare when the edge hasn't cached
    // the file yet. Do not download the full body: a planet PMTiles file is
    // 131GB, which would crash the browser. Abort and throw so the PMTiles
    // library retries.
    if (networkResponse.status === 200 && rangeHeader) {
      const contentLength = parseInt(networkResponse.headers.get('Content-Length') || '0');
      const rangeMatch = rangeHeader.match(/bytes=(\d+)-(\d+)/);
      const requestedBytes = rangeMatch ? parseInt(rangeMatch[2]) - parseInt(rangeMatch[1]) + 1 : 0;

      // If server returned way more data than requested, abort (don't download)
      if (contentLength > requestedBytes * 10 || contentLength > 10_000_000) {
        console.warn(`[PMTiles] Server returned full file (${contentLength} bytes) for a range request, aborting`);
        // Don't read the body, just abort to avoid downloading GBs
        networkResponse.body?.cancel();
        throw new Error('Server returned full file instead of range — will retry');
      }

      // Small 200 response (likely correct data, just wrong status): safe to read and slice
      const body = await networkResponse.arrayBuffer();
      if (rangeMatch) {
        const start = parseInt(rangeMatch[1]);
        const end = parseInt(rangeMatch[2]);
        const sliced = body.slice(start, Math.min(end + 1, body.byteLength));
        const headers = new Headers(networkResponse.headers);
        headers.set('Content-Length', sliced.byteLength.toString());
        headers.set('Content-Range', `bytes ${start}-${start + sliced.byteLength - 1}/${body.byteLength}`);
        return new Response(sliced, { status: 206, statusText: 'Partial Content', headers });
      }
      return fixContentLength(new Response(body, {
        status: 200,
        statusText: networkResponse.statusText,
        headers: networkResponse.headers,
      }));
    }

    return networkResponse;
  } catch (error) {
    // If cache fails, fall back to fetch with Content-Length fix
    return fetchAndFixContentLength(request);
  }
}

/**
 * Fetch a PMTiles request and ensure the response has a correct Content-Length header.
 * Used as fallback when Cache API is unavailable or cache operations fail.
 */
async function fetchAndFixContentLength(request: Request): Promise<Response> {
  const maxRetries = 3;
  let lastError: Error | null = null;
  const rangeHeader = request.headers.get('Range');

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await originalFetch!(request.clone());
      if (response.status === 206) {
        return fixContentLength(response);
      }
      if (response.status === 200) {
        if (rangeHeader) {
          // Check if server returned the full file instead of the range
          const contentLength = parseInt(response.headers.get('Content-Length') || '0');
          const rangeMatch = rangeHeader.match(/bytes=(\d+)-(\d+)/);
          const requestedBytes = rangeMatch ? parseInt(rangeMatch[2]) - parseInt(rangeMatch[1]) + 1 : 0;

          if (contentLength > requestedBytes * 10 || contentLength > 10_000_000) {
            // Full file: don't download. Abort and retry.
            response.body?.cancel();
            throw new Error('Server returned full file instead of range — will retry');
          }

          // Small 200: safe to read and slice
          const body = await response.arrayBuffer();
          if (rangeMatch) {
            const start = parseInt(rangeMatch[1]);
            const end = parseInt(rangeMatch[2]);
            const sliced = body.slice(start, Math.min(end + 1, body.byteLength));
            const headers = new Headers(response.headers);
            headers.set('Content-Length', sliced.byteLength.toString());
            headers.set('Content-Range', `bytes ${start}-${start + sliced.byteLength - 1}/${body.byteLength}`);
            return new Response(sliced, { status: 206, statusText: 'Partial Content', headers });
          }
        }
        return fixContentLength(response);
      }
      if (response.status >= 500 && attempt < maxRetries - 1) {
        await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 500));
        continue;
      }
      return response;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (request.signal?.aborted) throw lastError;
      if (attempt < maxRetries - 1) {
        await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 500));
      }
    }
  }
  throw lastError || new Error('Failed to fetch PMTiles data after retries');
}

/**
 * Ensure a response has a correct Content-Length header.
 * Cloudflare/CDNs may strip or modify Content-Length on range responses.
 */
async function fixContentLength(response: Response): Promise<Response> {
  if (response.status !== 206 && response.status !== 200) return response;

  const contentLength = response.headers.get('Content-Length');
  const body = await response.arrayBuffer();

  // If Content-Length is missing or doesn't match actual body size, fix it
  if (!contentLength || parseInt(contentLength) !== body.byteLength) {
    const headers = new Headers(response.headers);
    headers.set('Content-Length', body.byteLength.toString());
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Content-Length is correct, return reconstructed response (original body was consumed)
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Install the PMTiles caching fetch interceptor.
 * Call this once at app startup, before the map is created.
 * This replaces the global fetch with a version that caches PMTiles range requests.
 */
export function installPMTilesCaching(): void {
  if (installed) return;

  // Capture the original fetch before replacing it
  originalFetch = globalThis.fetch;

  // Replace global fetch with caching version
  // Even without Cache API, this ensures Content-Length headers are fixed
  globalThis.fetch = cachedFetch as typeof fetch;
  installed = true;

  if (typeof caches === 'undefined') {
    console.warn('[PMTiles] Cache API not available, Content-Length fix still active');
  } else {
    console.log('[PMTiles] Range request caching installed (intercepting fetch)');
  }
}

/**
 * Check if PMTiles caching is installed and working.
 */
export function isPMTilesCachingInstalled(): boolean {
  return installed && originalFetch !== null;
}

/**
 * Clear the PMTiles cache.
 */
export async function clearPMTilesCache(): Promise<void> {
  try {
    await caches.delete(CACHE_NAME);
  } catch {
    // Ignore errors
  }
}

/**
 * Get cache statistics.
 */
export async function getPMTilesCacheStats(): Promise<{
  installed: boolean;
  entryCount: number;
  requests: number;
  hits: number;
  misses: number;
  hitRate: number;
  hitRatePercent: string;
}> {
  try {
    const cache = await caches.open(CACHE_NAME);
    const keys = await cache.keys();
    const total = cacheHits + cacheMisses;
    const hitRate = total > 0 ? cacheHits / total : 0;
    return {
      installed,
      entryCount: keys.length,
      requests: requestCount,
      hits: cacheHits,
      misses: cacheMisses,
      hitRate,
      hitRatePercent: `${(hitRate * 100).toFixed(1)}%`,
    };
  } catch {
    return {
      installed,
      entryCount: 0,
      requests: requestCount,
      hits: cacheHits,
      misses: cacheMisses,
      hitRate: 0,
      hitRatePercent: '0.0%',
    };
  }
}

/**
 * Log cache statistics to console.
 */
export async function logPMTilesCacheStats(): Promise<void> {
  const stats = await getPMTilesCacheStats();
  console.log('[PMTiles Cache Stats]', stats);
}

// Expose stats to window for debugging in browser console
if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).pmtilesCacheStats = getPMTilesCacheStats;
  (window as unknown as Record<string, unknown>).pmtilesCacheLog = logPMTilesCacheStats;
}
