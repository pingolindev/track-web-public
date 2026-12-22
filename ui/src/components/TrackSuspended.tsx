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

import { Component } from 'solid-js';
import { authStore } from '../stores/auth';
import { useT } from '../lib/i18n';
import { clearTrackSuspension } from '../lib/trackSuspension';

/**
 * In place of the app while Pingolin has suspended this account's Track access
 * after a report (lib/trackSuspension): what happened, where to appeal, and
 * Sign out. The address is put in as a link, never through the translation's
 * replace.
 */
const ABUSE = 'abuse@mail.pingolin.com';

const TrackSuspended: Component = () => {
  const t = useT();
  const body = () => {
    const [before, ...after] = t('suspended.body').split(ABUSE);
    return after.length === 0 ? before : <>{before}<a href={`mailto:${ABUSE}`}>{ABUSE}</a>{after.join(ABUSE)}</>;
  };
  return (
    <div style="min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center">
      <div style="max-width:420px">
        <h1 style="font-size:22px;font-weight:700;color:var(--text-primary,#111827);margin:0">{t('suspended.title')}</h1>
        <p style="margin-top:12px;color:var(--text-secondary,#6b7280);line-height:1.5">{body()}</p>
        <button
          type="button"
          onClick={() => {
            clearTrackSuspension();
            void authStore.logout();
          }}
          style="margin-top:20px;padding:8px 20px;border:1px solid var(--border-color,#d1d5db);border-radius:8px;background:var(--bg-secondary,#ffffff);color:var(--text-primary,#111827);font-size:16px;cursor:pointer"
        >
          {t('auth.signOut')}
        </button>
      </div>
    </div>
  );
};

export default TrackSuspended;
