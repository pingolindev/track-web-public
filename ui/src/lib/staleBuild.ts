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
 * A tab opened before a deploy that then needs a piece of the app it hasn't
 * loaded yet. Each build names its chunks by hash, and a deploy serves only the
 * new ones, so the old tab's request for its own chunk is a 404. Vite then
 * fires `vite:preloadError`. Uncaught, a failed import (the bell's lazily
 * loaded preferences dialog, say) would leave the bell, Alert Rules and Invite
 * dead until a reload.
 *
 * A reload fixes it, so the page does it itself, once. A second failure soon
 * after means the reload did not help: the error then goes on, and the page
 * doesn't loop. Without sessionStorage it doesn't reload at all.
 */

/** Long enough to cover the reload and the click that failed again; short enough that the next deploy recovers too. */
export const STALE_RELOAD_GAP_MS = 5 * 60_000;
export const STALE_RELOAD_KEY = 'pingolin.staleBuildReloadAt';

export interface StaleBuildDeps {
  addEventListener(type: 'vite:preloadError', listener: (event: Event) => void): void;
  reload(): void;
  now(): number;
  /** Per tab (sessionStorage): another tab's reload says nothing about this one. */
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
}

/** Reload once on a chunk this build can no longer fetch; true when it reloads. */
export function recoverFromStaleBuild(event: Event, deps: Omit<StaleBuildDeps, 'addEventListener'>): boolean {
  // Without a place to note the reload, a page that failed again after it could
  // not tell, and would reload forever: then the error goes on.
  if (!deps.storage) return false;
  const now = deps.now();
  try {
    const last = Number(deps.storage.getItem(STALE_RELOAD_KEY) ?? 0) || 0;
    if (last && now - last >= 0 && now - last < STALE_RELOAD_GAP_MS) return false;
    deps.storage.setItem(STALE_RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  // The reload replaces the page; the failed import's error must not surface first.
  event.preventDefault();
  deps.reload();
  return true;
}

export function installStaleBuildRecovery(deps: StaleBuildDeps): void {
  deps.addEventListener('vite:preloadError', (event) => {
    recoverFromStaleBuild(event, deps);
  });
}

export function browserStaleBuildDeps(): StaleBuildDeps {
  let storage: StaleBuildDeps['storage'] = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  return {
    addEventListener: (type, listener) => window.addEventListener(type, listener),
    reload: () => window.location.reload(),
    now: () => Date.now(),
    storage,
  };
}

/**
 * The page's own entry script as this build named it: index.html's one module
 * script, `/assets/index-<hash>.js` once built (it imports main-<hash>.js; a
 * build that changes any chunk renames it too). Null when it can't be told: a
 * dev server's page loads /src/index.tsx, and tests have no page.
 */
export function currentEntryScript(doc: Pick<Document, 'querySelector'> | null): string | null {
  const src = doc?.querySelector('script[type="module"][src*="/assets/"]')?.getAttribute('src') ?? null;
  return src ? new URL(src, 'https://x.invalid').pathname : null;
}

/** The entry script a page's HTML names, read as currentEntryScript reads its own. */
export function entryScriptIn(html: string): string | null {
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    if (!/\btype\s*=\s*["']?module\b/i.test(tag)) continue;
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
    if (src?.includes('/assets/')) return new URL(src, 'https://x.invalid').pathname;
  }
  return null;
}

/**
 * Whether the server now serves another build than this page's: its page
 * names an entry script other than ours. False when it can't be told (no
 * entry of ours, the page can't be fetched): only a deploy is a reason to
 * reload, never being offline, which a reload would turn into a browser error
 * page.
 */
export async function servesAnotherBuild(
  fetchPage: () => Promise<{ ok: boolean; text(): Promise<string> }>,
  mine: string | null,
): Promise<boolean> {
  if (!mine) return false;
  try {
    const res = await fetchPage();
    if (!res.ok) return false;
    const served = entryScriptIn(await res.text());
    return served !== null && served !== mine;
  } catch {
    return false;
  }
}

/**
 * The search worker's file failed to load: a tab left open across a deploy
 * asks for its own build's worker, which the deploy removed. If a deploy is
 * why, reload once, with the guard above (shared with the chunks, so the page
 * never loops). True when it reloads.
 */
export async function recoverFromStaleWorker(
  event: Event,
  deps: Omit<StaleBuildDeps, 'addEventListener'> & {
    fetchPage: () => Promise<{ ok: boolean; text(): Promise<string> }>;
    entry: string | null;
  },
): Promise<boolean> {
  if (!(await servesAnotherBuild(deps.fetchPage, deps.entry))) return false;
  return recoverFromStaleBuild(event, deps);
}
