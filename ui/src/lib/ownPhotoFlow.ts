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
 * Choosing, cropping, saving and removing this account's photo: what the
 * settings row, the crop screen and the confirmation show and do, without
 * their markup. A photo that can't be used is said in the row; one that wasn't
 * saved, on the crop screen, which stays up so Save can be pressed again.
 */

import { createSignal } from 'solid-js';
import { PhotoError, cutPicture, openPhoto, type DecodedPhoto, type PhotoProblem, type PhotoTools } from './avatarPhoto';
import type { CropRect } from './avatarCrop';

export type OwnPhotoProblem = PhotoProblem | 'not-saved';

/** What each problem says (en.json). */
export const OWN_PHOTO_TEXT_KEY: Record<OwnPhotoProblem, string> = {
  'too-large': 'photo.tooLarge',
  unusable: 'photo.unusable',
  'not-saved': 'photo.notSaved',
};

export interface OwnPhotoDeps<P extends DecodedPhoto> {
  tools: PhotoTools<P>;
  /** False: not saved. */
  save: (jpeg: Uint8Array) => Promise<boolean>;
  /** False: not removed. */
  remove: () => Promise<boolean>;
}

export function createOwnPhotoFlow<P extends DecodedPhoto>(deps: OwnPhotoDeps<P>) {
  const [opening, setOpening] = createSignal(false);
  // The photo on the crop screen, which is up while there is one.
  const [photo, setPhoto] = createSignal<P | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [problem, setProblem] = createSignal<OwnPhotoProblem | null>(null);
  const [asking, setAsking] = createSignal(false);
  const [removing, setRemoving] = createSignal(false);
  const [notRemoved, setNotRemoved] = createSignal(false);
  let gone = false;

  const closePhoto = (): void => {
    photo()?.close();
    setPhoto(() => null);
  };

  return {
    opening,
    photo,
    saving,
    /** Why the last photo wasn't taken or saved, until the next try. */
    problem,
    /** "Remove photo?" is up. */
    asking,
    removing,
    notRemoved,

    /** A file was chosen: the crop screen, or why not. */
    choose: async (file: Blob | null | undefined): Promise<void> => {
      if (!file || opening() || photo()) return;
      setProblem(null);
      setOpening(true);
      try {
        const opened = await openPhoto(file, deps.tools);
        if (gone) opened.close();
        else setPhoto(() => opened);
      } catch (e) {
        setProblem(e instanceof PhotoError ? e.problem : 'unusable');
      } finally {
        setOpening(false);
      }
    },

    /** Save the square cut out of the photo on the crop screen. */
    save: async (rect: CropRect): Promise<void> => {
      const chosen = photo();
      if (!chosen || saving()) return;
      setProblem(null);
      setSaving(true);
      try {
        const jpeg = await cutPicture(chosen, rect, deps.tools);
        if (await deps.save(jpeg)) closePhoto();
        else setProblem('not-saved');
      } catch (e) {
        setProblem(e instanceof PhotoError ? e.problem : 'not-saved');
      } finally {
        setSaving(false);
      }
    },

    /** Leave the crop screen; not while it is saving. */
    cancel: (): void => {
      if (saving()) return;
      closePhoto();
      setProblem(null);
    },

    askRemove: (): void => {
      setProblem(null);
      setNotRemoved(false);
      setAsking(true);
    },

    keep: (): void => {
      if (!removing()) setAsking(false);
    },

    remove: async (): Promise<void> => {
      if (removing()) return;
      setNotRemoved(false);
      setRemoving(true);
      try {
        if (await deps.remove()) setAsking(false);
        else setNotRemoved(true);
      } catch {
        setNotRemoved(true);
      } finally {
        setRemoving(false);
      }
    },

    /** The page is going: nothing decoded stays. */
    dispose: (): void => {
      gone = true;
      closePhoto();
    },
  };
}

export type OwnPhotoFlow<P extends DecodedPhoto = ImageBitmap> = ReturnType<typeof createOwnPhotoFlow<P>>;
