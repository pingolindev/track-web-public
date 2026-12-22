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

import { describe, it, expect, vi } from 'vitest';
import { join } from 'path';
import {
  currentEntryScript,
  entryScriptIn,
  installStaleBuildRecovery,
  recoverFromStaleBuild,
  recoverFromStaleWorker,
  servesAnotherBuild,
  STALE_RELOAD_GAP_MS,
  STALE_RELOAD_KEY,
  type StaleBuildDeps,
} from './staleBuild';
import { readCode } from './readCode.fixture';

/**
 * A tab loaded before a deploy that opens the bell asks for a lazily loaded
 * chunk that is now a 404. Without the reload, the bell, Alert Rules and Invite
 * would no longer open.
 */

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => (m.has(k) ? m.get(k)! : null), setItem: (k: string, v: string) => { m.set(k, v); }, m };
};
const preloadError = () => new Event('vite:preloadError', { cancelable: true });

describe('a chunk the deploy took away', () => {
  it('reloads the tab once, itself, with the failed import\'s error held back', () => {
    const storage = memory();
    const reload = vi.fn();
    const e = preloadError();
    expect(recoverFromStaleBuild(e, { reload, now: () => 1_000_000, storage })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    expect(storage.m.get(STALE_RELOAD_KEY)).toBe('1000000');
  });

  it('fails again soon after: no second reload (no loop), and the error goes on', () => {
    const storage = memory();
    const reload = vi.fn();
    recoverFromStaleBuild(preloadError(), { reload, now: () => 1_000_000, storage });
    const again = preloadError();
    expect(recoverFromStaleBuild(again, { reload, now: () => 1_000_000 + STALE_RELOAD_GAP_MS - 1, storage })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(again.defaultPrevented).toBe(false);
  });

  it('a later deploy recovers too, once the gap has passed (and a clock set back counts as a first failure)', () => {
    const storage = memory();
    const reload = vi.fn();
    recoverFromStaleBuild(preloadError(), { reload, now: () => 1_000_000, storage });
    expect(recoverFromStaleBuild(preloadError(), { reload, now: () => 1_000_000 + STALE_RELOAD_GAP_MS, storage })).toBe(true);
    expect(recoverFromStaleBuild(preloadError(), { reload, now: () => 10, storage })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(3);
  });

  it('with no sessionStorage, or one that throws, it never reloads: it could not tell a loop', () => {
    const reload = vi.fn();
    const e = preloadError();
    expect(recoverFromStaleBuild(e, { reload, now: () => 1, storage: null })).toBe(false);
    const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(recoverFromStaleBuild(preloadError(), { reload, now: () => 1, storage: throwing })).toBe(false);
    const readOnly = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
    expect(recoverFromStaleBuild(preloadError(), { reload, now: () => 1, storage: readOnly })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  it('listens for Vite\'s own event', () => {
    const listeners: Array<[string, (e: Event) => void]> = [];
    const deps: StaleBuildDeps = {
      addEventListener: (type, l) => { listeners.push([type, l]); },
      reload: vi.fn(),
      now: () => 5,
      storage: memory(),
    };
    installStaleBuildRecovery(deps);
    expect(listeners.map(([t]) => t)).toEqual(['vite:preloadError']);
    listeners[0][1](preloadError());
    expect(deps.reload).toHaveBeenCalledTimes(1);
  });

  it('the app installs it, the bell\'s dialog is in the app\'s bundle, and the /forget-account entry still imports nothing', () => {
    const main = readCode(join(__dirname, '..', 'main.tsx'));
    expect(main).toContain("import { browserStaleBuildDeps, currentEntryScript, installStaleBuildRecovery, recoverFromStaleWorker } from './lib/staleBuild';");
    // A line of its own, not inside a comment.
    expect(main).toMatch(/^installStaleBuildRecovery\(browserStaleBuildDeps\(\)\);$/m);
    const bell = readCode(join(__dirname, '..', 'components', 'NotificationCenter.tsx'));
    expect(bell).toContain("import NotificationPreferencesModal from './NotificationPreferencesModal';");
    expect(bell).not.toMatch(/lazy\(\s*\(\)\s*=>\s*import\(/);
    const entry = readCode(join(__dirname, '..', 'index.tsx'));
    expect(entry.match(/^import /gm)).toBeNull();
  });
});

/**
 * The place search's worker file is per build too: a tab left open across a
 * deploy can't load it, and would search for ever. The page reloads once,
 * under the same guard, but only when a deploy is why: the server's page names
 * another entry script. Offline, a reload would only put the browser's own
 * error page in the app's place.
 */
describe('the search worker\'s file the deploy took away', () => {
  const page = (html: string, ok = true) => async () => ({ ok, text: async () => html });
  // As the site serves it: index.html loads one module script, index-<hash>.js, which imports
  // main-<hash>.js. main-*.js is never named in the page: reading for it would find nothing.
  const MINE = '/assets/index-DBX8EEs7.js';
  const SERVED = (name: string) =>
    `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><script type="module" crossorigin src="/assets/${name}"></script>` +
    '<link rel="stylesheet" crossorigin href="/assets/index-C1x2.css"></head><body><div id="root"></div></body></html>';

  it('the page knows its own entry script: its module script under /assets/, however the build names it', () => {
    const doc = { querySelector: (sel: string) => (sel === 'script[type="module"][src*="/assets/"]' ? { getAttribute: () => MINE } : null) };
    expect(currentEntryScript(doc as unknown as Document)).toBe(MINE);
    // An absolute src reads the same.
    const abs = { querySelector: () => ({ getAttribute: () => 'https://track.example/assets/index-DBX8EEs7.js' }) };
    expect(currentEntryScript(abs as unknown as Document)).toBe(MINE);
    expect(currentEntryScript({ querySelector: () => null } as unknown as Document)).toBeNull();
    expect(currentEntryScript(null)).toBeNull();
  });

  it('the served page\'s entry is read the same way, wherever the attributes sit; a dev server\'s page has none', () => {
    expect(entryScriptIn(SERVED('index-DBX8EEs7.js'))).toBe(MINE);
    expect(entryScriptIn('<script src="/assets/legacy-1.js"></script><script crossorigin src="https://track.example/assets/index-2.js" type="module"></script>'))
      .toBe('/assets/index-2.js');
    expect(entryScriptIn('<script type="module" src="/@vite/client"></script><script type="module" src="/src/index.tsx"></script>')).toBeNull();
  });

  it('index.html loads exactly one module script: the entry the build renames', () => {
    const html = readCode(join(__dirname, '..', '..', 'index.html'));
    expect(html.match(/<script\b[^>]*\btype="module"[^>]*>/g)).toEqual(['<script type="module" src="/src/index.tsx">']);
  });

  it('another build served: yes; ours, an error answer, a failed fetch or no entry of ours: no', async () => {
    expect(await servesAnotherBuild(page(SERVED('index-NEWHASH1.js')), MINE)).toBe(true);
    expect(await servesAnotherBuild(page(SERVED('index-DBX8EEs7.js')), MINE)).toBe(false);
    expect(await servesAnotherBuild(page(SERVED('index-NEWHASH1.js'), false), MINE)).toBe(false);
    expect(await servesAnotherBuild(async () => { throw new TypeError('Failed to fetch'); }, MINE)).toBe(false);
    expect(await servesAnotherBuild(page('<html>no entry</html>'), MINE)).toBe(false);
    expect(await servesAnotherBuild(page(SERVED('index-NEWHASH1.js')), null)).toBe(false);
  });

  it('reloads once when a deploy is why, under the same guard as the chunks; never when it isn\'t', async () => {
    const storage = memory();
    const reload = vi.fn();
    const deps = (html: string) => ({ reload, now: () => 1_000_000, storage, fetchPage: page(html), entry: MINE });
    const workerError = () => new Event('error', { cancelable: true });
    expect(await recoverFromStaleWorker(workerError(), deps(SERVED('index-DBX8EEs7.js')))).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(await recoverFromStaleWorker(workerError(), deps(SERVED('index-NEWHASH1.js')))).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    // Still failing after the reload: no loop. A chunk's failure shares the guard.
    expect(await recoverFromStaleWorker(workerError(), deps(SERVED('index-NEWHASH2.js')))).toBe(false);
    expect(recoverFromStaleBuild(preloadError(), { reload, now: () => 1_000_001, storage })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('the app wires it at startup: the page itself, no cache, its own entry', () => {
    const main = readCode(join(__dirname, '..', 'main.tsx'));
    expect(main).toContain('configureWorkerLoadFailure((event) => {\n  void recoverFromStaleWorker(event, {\n    ...browserStaleBuildDeps(),');
    expect(main).toContain("fetchPage: () => fetch('/', { cache: 'no-store', credentials: 'same-origin' }),");
    expect(main).toContain('entry: currentEntryScript(document),');
  });
});
