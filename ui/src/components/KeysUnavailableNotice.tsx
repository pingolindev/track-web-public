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

import { Component, Show } from 'solid-js';
import { authStore } from '../stores/auth';
import { useT } from '../lib/i18n';

/**
 * Shown when the E2EE key handoff has definitively failed for this tab.
 *
 * Without it the app would carry on with every circle name rendering as
 * "Circle" and places and members undecryptable, and nothing on screen would
 * connect that to a key handoff that failed one page load earlier.
 *
 * Persistent rather than a toast: the condition persists until the user visits
 * the portal, so the notice does too.
 *
 * The action matters more than the text. Unlocking happens on the account
 * origin: a hidden cross-origin iframe can never have user activation, so the
 * assertion cannot run here. So the only thing this can usefully do is send
 * the user somewhere a click counts.
 */
const KeysUnavailableNotice: Component = () => {
  const t = useT();

  const unlockHref = () => {
    const base = authStore.authUiUrl();
    return `${base}/login?redirect=${encodeURIComponent(window.location.href)}`;
  };

  return (
    <Show when={authStore.keysUnavailable()}>
      <div class="keys-unavailable-notice" role="status">
        <div class="keys-unavailable-text">
          <strong>{t('e2ee.unavailableTitle')}</strong>
          <span>{t('e2ee.unavailableBody')}</span>
        </div>
        <div class="keys-unavailable-actions">
          <a class="keys-unavailable-unlock" href={unlockHref()}>
            {t('e2ee.unavailableAction')}
          </a>
          <button
            type="button"
            class="keys-unavailable-dismiss"
            onClick={() => authStore.dismissKeysUnavailable()}
            aria-label={t('common.close')}
          >
            ×
          </button>
        </div>
      </div>
    </Show>
  );
};

export default KeysUnavailableNotice;
