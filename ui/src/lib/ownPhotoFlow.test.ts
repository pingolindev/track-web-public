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
import { readFileSync } from 'fs';
import { join } from 'path';
import { OWN_PHOTO_TEXT_KEY, createOwnPhotoFlow } from './ownPhotoFlow';
import { PhotoError, type DecodedPhoto, type PhotoTools } from './avatarPhoto';
import { MAX_FILE_BYTES } from './avatarPhoto';

/**
 * Choosing, cropping, saving and removing the account's photo, without the
 * markup: what is up when, what is said when something doesn't work, and that
 * nothing decoded stays open.
 */

interface FakePhoto extends DecodedPhoto { closed: boolean }
const JPEG = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])]);
const SAVED = new Uint8Array([
  0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 2, 0, 2, 0, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9,
]);
const RECT = { x: 1, y: 2, side: 100 };

function mount(over: { save?: () => Promise<boolean>; remove?: () => Promise<boolean>; tools?: Partial<PhotoTools<FakePhoto>> } = {}) {
  const photos: FakePhoto[] = [];
  const tools: PhotoTools<FakePhoto> = {
    measure: async () => ({ width: 400, height: 300 }),
    decode: async () => {
      const p: FakePhoto = { width: 400, height: 300, closed: false, close: () => { p.closed = true; } };
      photos.push(p);
      return p;
    },
    jpeg: async () => SAVED,
    ...over.tools,
  };
  const save = vi.fn(over.save ?? (async () => true));
  const remove = vi.fn(over.remove ?? (async () => true));
  return { flow: createOwnPhotoFlow({ tools, save: save as (jpeg: Uint8Array) => Promise<boolean>, remove }), save, remove, photos };
}

describe('choosing a photo', () => {
  it('a photo opens the crop screen', async () => {
    const { flow, photos } = mount();
    const choosing = flow.choose(JPEG);
    expect(flow.opening()).toBe(true);
    await choosing;
    expect(flow.opening()).toBe(false);
    expect(flow.photo()).toBe(photos[0]);
    expect(flow.problem()).toBeNull();
  });

  it('no file (the picker was cancelled): nothing', async () => {
    const { flow } = mount();
    await flow.choose(undefined);
    await flow.choose(null);
    expect([flow.photo(), flow.problem(), flow.opening()]).toEqual([null, null, false]);
  });

  it('one that can\'t be used, or is too large, is said, until the next try', async () => {
    const { flow } = mount();
    await flow.choose(new Blob(['<svg/>']));
    expect([flow.problem(), flow.photo()]).toEqual(['unusable', null]);
    await flow.choose({ size: MAX_FILE_BYTES + 1 } as Blob);
    expect(flow.problem()).toBe('too-large');
    await flow.choose(JPEG);
    expect(flow.problem()).toBeNull();
    expect(flow.photo()).not.toBeNull();
  });

  it('a second choice while one is opening, or on the crop screen, changes nothing', async () => {
    const { flow, photos } = mount();
    await Promise.all([flow.choose(JPEG), flow.choose(JPEG)]);
    await flow.choose(JPEG);
    expect(photos).toHaveLength(1);
  });

  it('opened after the page has gone: closed at once', async () => {
    const { flow, photos } = mount();
    const choosing = flow.choose(JPEG);
    flow.dispose();
    await choosing;
    expect(photos[0].closed).toBe(true);
    expect(flow.photo()).toBeNull();
  });
});

describe('the crop screen', () => {
  it('Save cuts the square out and saves it; the screen closes, and so does the photo', async () => {
    const jpeg = vi.fn(async () => SAVED);
    const { flow, save, photos } = mount({ tools: { jpeg } });
    await flow.choose(JPEG);
    const saving = flow.save(RECT);
    expect(flow.saving()).toBe(true);
    await saving;
    expect(jpeg).toHaveBeenCalledWith(photos[0], RECT, 512, 0.85);
    expect(save).toHaveBeenCalledWith(SAVED);
    expect([flow.saving(), flow.photo(), flow.problem()]).toEqual([false, null, null]);
    expect(photos[0].closed).toBe(true);
  });

  it('not saved: said on the screen, which stays, with the photo, for another Save', async () => {
    let answer = false;
    const { flow, save, photos } = mount({ save: async () => answer });
    await flow.choose(JPEG);
    await flow.save(RECT);
    expect([flow.problem(), flow.photo()]).toEqual(['not-saved', photos[0]]);
    expect(photos[0].closed).toBe(false);
    answer = true;
    await flow.save(RECT);
    expect(save).toHaveBeenCalledTimes(2);
    expect([flow.problem(), flow.photo()]).toEqual([null, null]);
  });

  it('a save that throws is one that wasn\'t', async () => {
    const { flow } = mount({ save: async () => { throw new Error('boom'); } });
    await flow.choose(JPEG);
    await flow.save(RECT);
    expect(flow.problem()).toBe('not-saved');
  });

  it('a photo that can\'t be encoded small enough can\'t be used: nothing is sent', async () => {
    const { flow, save } = mount({ tools: { jpeg: async () => new Uint8Array(200_000) } });
    await flow.choose(JPEG);
    await flow.save(RECT);
    expect(flow.problem()).toBe('unusable');
    expect(save).not.toHaveBeenCalled();
  });

  it('one save at a time, and no leaving in the middle of it', async () => {
    let done!: (ok: boolean) => void;
    const { flow, save } = mount({ save: () => new Promise((r) => { done = r; }) });
    await flow.choose(JPEG);
    const saving = flow.save(RECT);
    await new Promise((r) => setTimeout(r, 0));
    await flow.save(RECT);
    flow.cancel();
    expect(flow.photo()).not.toBeNull();
    done(true);
    await saving;
    expect(save).toHaveBeenCalledTimes(1);
    expect(flow.photo()).toBeNull();
  });

  it('Cancel closes it, with the photo and what was said', async () => {
    const { flow, photos } = mount({ save: async () => false });
    await flow.choose(JPEG);
    await flow.save(RECT);
    flow.cancel();
    expect([flow.photo(), flow.problem()]).toEqual([null, null]);
    expect(photos[0].closed).toBe(true);
  });

  it('with no photo up, Save does nothing', async () => {
    const { flow, save } = mount();
    await flow.save(RECT);
    expect(save).not.toHaveBeenCalled();
  });
});

describe('removing', () => {
  it('asks first; Cancel removes nothing', () => {
    const { flow, remove } = mount();
    flow.askRemove();
    expect(flow.asking()).toBe(true);
    flow.keep();
    expect(flow.asking()).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it('Remove removes it and closes', async () => {
    const { flow, remove } = mount();
    flow.askRemove();
    await flow.remove();
    expect(remove).toHaveBeenCalledTimes(1);
    expect([flow.asking(), flow.notRemoved()]).toEqual([false, false]);
  });

  it('not removed: said, and it stays up; asked anew, it starts clean', async () => {
    let answer = false;
    const { flow } = mount({ remove: async () => { if (!answer) throw new Error('boom'); return true; } });
    flow.askRemove();
    await flow.remove();
    expect([flow.asking(), flow.notRemoved()]).toEqual([true, true]);
    flow.keep();
    flow.askRemove();
    expect(flow.notRemoved()).toBe(false);
    answer = true;
    await flow.remove();
    expect(flow.asking()).toBe(false);
  });

  it('one at a time, and no leaving in the middle of it', async () => {
    let done!: (ok: boolean) => void;
    const { flow, remove } = mount({ remove: () => new Promise((r) => { done = r; }) });
    flow.askRemove();
    const removing = flow.remove();
    await flow.remove();
    flow.keep();
    expect([flow.asking(), flow.removing()]).toEqual([true, true]);
    done(true);
    await removing;
    expect(remove).toHaveBeenCalledTimes(1);
    expect([flow.asking(), flow.removing()]).toEqual([false, false]);
  });
});

describe('the words', () => {
  const locale = (l: string) => JSON.parse(readFileSync(join(__dirname, 'i18n', 'locales', `${l}.json`), 'utf8'));

  it('each problem has its line, in every language', () => {
    const en = locale('en').photo;
    expect(en.unusable).toBe("This photo can't be used.");
    expect(en.tooLarge).toBe('Choose a photo under 50 MB.');
    expect(en.notSaved).toBe("The photo couldn't be saved.");
    expect(en.notRemoved).toBe("The photo couldn't be removed.");
    // An error is one sentence, in every language.
    for (const l of ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
      for (const key of ['unusable', 'tooLarge', 'notSaved', 'notRemoved']) {
        expect(locale(l).photo[key].match(/[.。!?！？]/g) ?? [], `${l} ${key}`).toHaveLength(1);
      }
    }
    for (const l of ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
      for (const key of Object.values(OWN_PHOTO_TEXT_KEY)) {
        const line = locale(l).photo[key.replace('photo.', '')];
        expect(line, `${l} ${key}`).toBeTruthy();
        if (l !== 'en') expect(line, `${l} ${key}`).not.toBe(en[key.replace('photo.', '')]);
      }
      expect(locale(l).photo.tooLarge, l).toContain('50');
    }
    expect(MAX_FILE_BYTES).toBe(50 * 1024 * 1024);
  });

  it('the rest of the English', () => {
    expect(locale('en').photo).toEqual({
      title: 'Photo',
      choose: 'Choose photo',
      remove: 'Remove photo',
      hint: 'People in your circles see it.',
      removeTitle: 'Remove photo?',
      removeBody: 'People will see your initials.',
      removeConfirm: 'Remove',
      cropTitle: 'Crop photo',
      cropHint: 'Drag to move it. Pinch to zoom.',
      cropHintMouse: 'Drag to move it. Scroll to zoom.',
      cropKeys: 'Use the arrow keys to move it, and plus or minus to zoom.',
      zoom: 'Zoom',
      unusable: "This photo can't be used.",
      tooLarge: 'Choose a photo under 50 MB.',
      notSaved: "The photo couldn't be saved.",
      notRemoved: "The photo couldn't be removed.",
      hide: 'Hide photo',
    });
  });

  it('none of it, in any language, talks about keys or encryption, or pauses on a dash', () => {
    const banned: Record<string, RegExp> = {
      en: /encrypt|\bkeys?\b(?! to move)|cipher|server/i, de: /verschlüssel|(?<!pfeil)schlüssel|\bserver\b/i, es: /cifra|\bclaves?\b|servidor/i,
      fr: /chiffr|\bclés?\b|serveur/i, pt: /criptograf|\bchaves?\b|servidor/i, ja: /暗号|鍵|サーバー/, ko: /암호화|열쇠|서버/, zh: /加密|密钥|服务器/,
    };
    for (const [l, word] of Object.entries(banned)) {
      for (const [key, line] of Object.entries(locale(l).photo as Record<string, string>)) {
        // "Use the arrow keys…" names the keyboard's.
        if (key !== 'cropKeys') expect(line, `${l} photo.${key}`).not.toMatch(word);
        expect(line, `${l} photo.${key}`).not.toMatch(/[—–→]| - /);
      }
    }
  });
});

it('a PhotoError says which problem it is', () => {
  expect(new PhotoError('too-large').problem).toBe('too-large');
});
