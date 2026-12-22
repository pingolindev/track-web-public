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

import { Component, onCleanup, onMount, Show } from 'solid-js';
import { authStore } from '../stores/auth';
import { useT } from '../lib/i18n';
import { parentAboutUrl } from '../lib/registrationGate';
import SupportLine from './SupportLine';

/** How often the screen looks at /auth/me again while it shows, as the phones' does. */
export const LOOK_EVERY_MS = 60_000;

/**
 * A child's account no parent has approved yet (auth /me `minor`), in place
 * of the app, as the under-review and not-approved screens are. Asking a
 * parent and typing their code happen on the account page (the account site),
 * which this links; this page has no route to those calls and shares no
 * location anyway. It looks again every minute and opens the app once a
 * parent has approved.
 */
const AwaitingParent: Component = () => {
  const t = useT();
  const signedInAs = () => {
    const [before, ...after] = t('app.signedInAs').split('{email}');
    return <>{before}<strong>{authStore.user()?.email ?? ''}</strong>{after.join('')}</>;
  };
  const accountPage = () => authStore.authUiUrl();
  const about = () => parentAboutUrl(authStore.authUiUrl(), authStore.user()?.minor?.age_group);
  onMount(() => {
    const timer = setInterval(async () => {
      if ((await authStore.recheckMinor()) && authStore.registrationGate() === null) {
        // Approved: the app starts as on any load, its stores never started behind this screen.
        window.location.reload();
      }
    }, LOOK_EVERY_MS);
    onCleanup(() => clearInterval(timer));
  });
  const link = 'display:inline-block;margin-top:12px;color:var(--accent-color,#6d4aff);font-weight:600;text-decoration:none';
  return (
    <div style="min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center">
      <div style="max-width:420px">
        <h1 style="font-size:22px;font-weight:700;color:var(--text-primary,#111827);margin:0">{t('app.parentNeededTitle')}</h1>
        <p style="margin-top:12px;color:var(--text-secondary,#6b7280);line-height:1.5">{t('app.parentNeededBody')}</p>
        <p style="margin-top:20px;font-size:14px;color:var(--text-secondary,#6b7280)">{signedInAs()}</p>
        <a href={accountPage()} target="_blank" rel="noopener noreferrer" style={link}>{t('app.parentOpenAccount')}</a>
        <Show when={about()}>
          {(url) => (
            <div>
              <a href={url()} target="_blank" rel="noopener noreferrer" style={link}>{t('app.parentWhatHappens')}</a>
            </div>
          )}
        </Show>
        <div>
          <button
            type="button"
            onClick={() => authStore.logout()}
            style="margin-top:20px;padding:8px 20px;border:1px solid var(--border-color,#d1d5db);border-radius:8px;background:var(--bg-secondary,#ffffff);color:var(--text-primary,#111827);font-size:16px;cursor:pointer"
          >
            {t('auth.signOut')}
          </button>
        </div>
        <SupportLine />
      </div>
    </div>
  );
};

export default AwaitingParent;
