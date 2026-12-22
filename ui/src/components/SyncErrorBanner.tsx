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
 * SyncErrorBanner: "Sync error. Please sign in again."
 *
 * Shown while a record this browser keeps for the account can't be read, or
 * holds a circle's entry that doesn't read in full: the refresh record state
 * or the trust records (lib/storeHealth). Nothing is written over such a
 * record, nothing that depends on it signs or delivers, and only the person
 * can have it replaced: the one button signs out, and the first sign-in after
 * it replaces what still doesn't read: the whole text, or only the entries.
 * The phones show the same line. There is no dismiss, since nothing changes
 * until that sign-in. The same line, and the same step, when this account's
 * signing key changed on another device and this page can't open the new one
 * without the password (lib/storeHealth `noteSignInNeeded`).
 */

import { Component, Show } from 'solid-js';
import { syncErrorShown } from '../lib/storeHealth';
import { authStore } from '../stores/auth';
import { useT } from '../lib/i18n';

const SyncErrorBanner: Component = () => {
  const t = useT();
  return (
    <Show when={syncErrorShown()}>
      <div class="history-expiry-banner sync-error-banner" role="alert" data-testid="sync-error-banner">
        <div class="history-expiry-content">
          <span class="history-expiry-text">{t('sync.error')}</span>
        </div>
        <div class="history-expiry-actions">
          <button type="button" class="history-expiry-btn history-expiry-upgrade" onClick={() => void authStore.logout()}>
            {t('auth.signOut')}
          </button>
        </div>
      </div>
    </Show>
  );
};

export default SyncErrorBanner;
