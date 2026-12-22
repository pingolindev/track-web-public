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
 * Track settings, under the display name: this account's photo (or initials),
 * a button to choose one and one to remove it. The crop screen and the
 * confirmation are MapView's, beside its other dialogs.
 */

import { Component, Show, createEffect, createUniqueId, on } from 'solid-js';
import { useT } from '../lib/i18n';
import { PHOTO_ACCEPT } from '../lib/avatarPhoto';
import { OWN_PHOTO_TEXT_KEY, type OwnPhotoFlow } from '../lib/ownPhotoFlow';
import { avatarsStore } from '../stores/avatars';

interface OwnPhotoSettingProps {
  flow: OwnPhotoFlow;
  initials: string;
  /** Whether a photo could be saved from this tab. */
  canChoose: boolean;
}

const OwnPhotoSetting: Component<OwnPhotoSettingProps> = (props) => {
  const t = useT();
  const labelId = createUniqueId();
  const hintId = createUniqueId();
  let input: HTMLInputElement | undefined;
  let choose: HTMLButtonElement | undefined;

  // "Remove photo" goes with the photo, and the focus its dialog would give
  // back with it: to the button beside it.
  createEffect(on(() => props.flow.asking(), (asking, before) => {
    if (before && !asking) queueMicrotask(() => { if (document.activeElement === document.body) choose?.focus(); });
  }));

  /** The problem to say here: one the crop screen is up for is said there. */
  const problem = () => (props.flow.photo() ? null : props.flow.problem());

  return (
    <div class="own-photo" role="group" aria-labelledby={labelId}>
      <div class="own-photo-picture" aria-hidden="true">
        <Show when={avatarsStore.ownPictureUrl()} fallback={props.initials}>
          {(src) => <img src={src()} alt="" />}
        </Show>
      </div>
      <div class="own-photo-body">
        <span class="settings-quick-label" id={labelId}>{t('photo.title')}</span>
        <div class="own-photo-actions">
          <button
            ref={choose}
            type="button"
            class="btn btn-secondary own-photo-btn"
            aria-describedby={hintId}
            disabled={props.flow.opening() || !props.canChoose}
            onClick={() => input?.click()}
          >
            {t('photo.choose')}
          </button>
          <Show when={avatarsStore.hasOwnPicture()}>
            <button type="button" class="btn btn-secondary own-photo-btn" onClick={() => props.flow.askRemove()}>
              {t('photo.remove')}
            </button>
          </Show>
        </div>
        <p class="own-photo-hint" id={hintId}>{t('photo.hint')}</p>
        <Show when={problem()}>
          {(why) => <div class="photo-error" role="alert" data-testid="photo-problem">{t(OWN_PHOTO_TEXT_KEY[why()])}</div>}
        </Show>
        <input
          ref={input}
          type="file"
          accept={PHOTO_ACCEPT}
          style={{ display: 'none' }}
          data-testid="photo-input"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            // The same file can be chosen again.
            e.currentTarget.value = '';
            void props.flow.choose(file);
          }}
        />
      </div>
    </div>
  );
};

export default OwnPhotoSetting;
