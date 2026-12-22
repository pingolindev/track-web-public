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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolve } from 'path';
import { readCode } from '../lib/readCode.fixture';

/**
 * Where the app calls the picture store. Source-reading, like
 * refreshWiring.test.ts: these calls sit in flows that need a server, and what
 * regresses is one of them going missing (a circle whose key moved on then
 * stays without the picture). The sign-out's are run.
 */

const SRC = resolve(__dirname, '..');
const read = (file: string) => readCode(resolve(SRC, file));
const app = read('App.tsx');
const page = read('pages/MapView.tsx');
const auth = read('stores/auth.ts');
const flat = (s: string) => s.replace(/\s+/g, ' ');
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return text.slice(start, end + to.length);
};

describe('the picture store wired into the app', () => {
  it('App gives it the account and its circles, and tells it when keys arrive', () => {
    expect(flat(app)).toContain('configureAvatars({ currentUserId: () => authStore.user()?.id, circles: () => circlesStore.circles(), });');
    expect(between(app, 'imported: (reports) => {', '\n  },')).toContain('avatarsStore.keysImported(reports.keys());');
  });

  it('the own picture is read once the personal key is in use', () => {
    expect(flat(page)).toContain('createEffect(() => { if (authStore.isAuthenticated() && hasSelfKey()) void avatarsStore.loadOwn(); });');
  });

  it('every refresh of the circle list checks the shares, with the list it just handed to the store: a create, a join, a rotation and a version that moved all end there', () => {
    const list = between(page, 'const fetchCircles = async () => {', "pendingChangesStore.kick('circles');");
    const replaced = list.indexOf('circlesStore.replaceCircles(mapped.map(');
    const checked = list.indexOf('void avatarsStore.ensureAvatarShares();');
    expect(replaced).toBeGreaterThan(-1);
    expect(checked).toBeGreaterThan(replaced);
    // The poll that sees a version move, or a circle open, reads the list.
    expect(between(page, 'const membershipTick = async () => {', 'membershipTickRunning = false;')).toContain('if (listChanged || opened || versionMoved || withheldMoved) {\n        await fetchCircles();');
    // So does an own rotation, and the create and accept dialogs.
    expect(between(page, 'const runRotationSweep = (mapped: Circle[]) => {', '\n  };')).toContain('void fetchCircles();');
    expect(between(page, '<CreateCircleModal', '/>')).toContain('fetchCircles();');
    expect(between(page, '<ReceivedInvitesModal', '/>')).toContain('return fetchCircles();');
  });

  it('a removal rotates the circle here without reading the list: the check follows it', () => {
    const removal = between(page, 'const result = await circlesStore.ejectAndRotate(circleId, userId);', 'return;');
    expect(removal).toContain('void avatarsStore.ensureAvatarShares();');
  });

  it('a roster\'s pictures are the confirmed members\' alone, and only of the circle still open', () => {
    const members = between(page, 'const fetchMembers = async (circleId: string) => {', 'locationsStore.notePositionsRead(circleId, false);');
    expect(members).toContain('avatar_id?: string | null; };');
    const late = members.indexOf('if (!sameId(circleId, selectedCircle())) return;');
    const noted = members.indexOf('notePictures(circleId, visibleItems, () => true);');
    expect(late).toBeGreaterThan(-1);
    expect(noted).toBeGreaterThan(late);
    expect(members).toContain('return id !== null && (!membership || membership.shown.has(id));');
    // The refresh that confirms nobody notes only who is listed already.
    const statuses = between(page, 'const refreshSharingStatuses = async (circleId: string) => {', '\n  };');
    expect(statuses).toContain('const listed = new Set(members().map((m) => m.id));\n    notePictures(circleId, rows, (id) => listed.has(id));');
    expect(statuses.indexOf('membersCircleId() !== circleId) return;')).toBeLessThan(statuses.indexOf('notePictures('));
    expect(between(page, 'const notePictures = (', '\n  };')).toContain('userId !== null && shows(userId) ? [{ userId, avatarId: row.avatar_id ?? null }] : []');
    expect(read('stores/circles.ts')).toContain('  avatar_id?: string | null;\n}');
  });

  it('the save and the removal go through the store', () => {
    expect(flat(page)).toContain('const ownPhoto = createOwnPhotoFlow({ tools: browserPhotoTools, save: (jpeg) => avatarsStore.setPicture(jpeg), remove: () => avatarsStore.removePicture(), }); onCleanup(() => ownPhoto.dispose());');
  });

  it('stores/auth drops every picture where it drops the tab\'s state, and the store imports neither the account nor the circles', () => {
    expect(between(auth, 'function forgetTabState(): void {', '\n}')).toContain('avatarsStore.reset();');
    expect(between(auth, 'clearLocalState: () => {', '\n  },')).toContain('avatarsStore.reset();');
    const store = read('stores/avatars.ts');
    expect(store).not.toMatch(/from '\.\/(auth|circles)'/);
  });
});

describe('where a picture may be', () => {
  const files = ['stores/avatars.ts', 'lib/pictureCache.ts', 'lib/avatarPhoto.ts', 'lib/avatarCrop.ts', 'lib/avatarShares.ts', 'lib/ownPhotoFlow.ts', 'lib/markerFace.ts', 'lib/jpeg.ts',
    'components/AvatarCropModal.tsx', 'components/OwnPhotoSetting.tsx', 'components/MemberAvatar.tsx'];
  const code = (file: string) => read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('in memory only: no storage, no IndexedDB, no Cache API, no service worker', () => {
    for (const file of files) expect(code(file), file).not.toMatch(/localStorage|sessionStorage|indexedDB|\bcaches\b|serviceWorker|openDB/);
    // Whom somebody hid is all that is kept, and no picture is in it.
    expect(code('lib/memberHiddenPhoto.ts')).not.toMatch(/blob:|createObjectURL|data:/);
  });

  it('nothing about a picture or its key is logged', () => {
    for (const file of files) {
      for (const line of code(file).split('\n').filter((l) => l.includes('console.'))) {
        expect(line, file).toMatch(/console\.warn\('\[avatars\] [^']*(\\'[^']*)*', e instanceof Error \? e\.name : 'error'\)/);
      }
    }
  });

  it('no picture is put into the page as markup', () => {
    for (const file of files) expect(code(file), file).not.toMatch(/innerHTML|insertAdjacentHTML|setHTML/);
  });
});

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
  };
}

describe('a sign-out or a session that ended', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
  });
  afterEach(() => vi.unstubAllGlobals());

  it('drops the pictures, and keeps who this account hid', async () => {
    const A = 'aaaaaaaa-1111-4222-8333-444444444444';
    const kept = JSON.stringify({ 'deadbeef-0000-4000-8000-000000000002': 1790000000 });
    localStorage.setItem(`pingolin.member_hidden_photo.${A}`, kept);
    const { avatarsStore } = await import('./avatars');
    const reset = vi.spyOn(avatarsStore, 'reset');
    const { authStore } = await import('./auth');
    authStore.clearLocalState();
    expect(reset).toHaveBeenCalled();
    authStore.clearDurableArtifacts();
    expect(localStorage.getItem(`pingolin.member_hidden_photo.${A}`)).toBe(kept);
    // A cold import of the whole auth store, as memberVerification.wiring.test.ts.
  }, 30_000);

  it('so does the end of a session in this tab, and another account signing in on it', async () => {
    vi.stubGlobal('window', { location: { href: 'https://track.pingolindev.com/', reload: () => {} } });
    const { avatarsStore } = await import('./avatars');
    const reset = vi.spyOn(avatarsStore, 'reset');
    const { authStore } = await import('./auth');
    authStore.reloadAsSignedInAccount();
    // Once with the tab's state, once with the account's.
    expect(reset.mock.calls.length).toBeGreaterThanOrEqual(2);
  }, 30_000);
});
