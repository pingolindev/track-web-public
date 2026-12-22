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
 * What the page shows once its session has ended while it was open, or the
 * account was erased in another tab (lib/sessionEnd). It replaces the
 * whole app: the circle, its members and places are no longer on screen,
 * and the polls that would only get 401s stop. "Sign in" goes to the
 * portal and back to this page.
 */
import { Component, onMount } from 'solid-js';
import { useT } from '../lib/i18n';
import { authStore } from '../stores/auth';
import { notificationsStore } from '../stores/notifications';
import { locationsStore } from '../stores/locations';

const SessionEndedNotice: Component = () => {
  const t = useT();
  const erased = () => authStore.sessionEnd() === 'erased';
  onMount(() => {
    notificationsStore.destroy();
    locationsStore.stopPolling();
  });
  return (
    <div class="loading-wrapper session-ended" role="alert" data-testid="session-ended">
      <h1 class="session-ended-title">{t(erased() ? 'session.erasedTitle' : 'session.endedTitle')}</h1>
      <p class="session-ended-body">{t(erased() ? 'session.erasedBody' : 'session.endedBody')}</p>
      <button class="btn primary" onClick={() => authStore.redirectToLogin()}>
        {t('auth.signIn')}
      </button>
    </div>
  );
};

export default SessionEndedNotice;
