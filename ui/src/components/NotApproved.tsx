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
import SupportLine from './SupportLine';

/**
 * A rejected applicant (auth /me `registration_status: "rejected"`): the same
 * shape as the under-review screen in App.tsx, with no app behind it. Track
 * refuses their token anyway (its audience stays auth-only); this replaces the
 * shell that would otherwise fail on every call. There is no rejection e-mail,
 * so this is where they learn it. The server deletes the account 30 days after
 * the decision.
 *
 * "Contact support" (SupportLine) goes to the portal's public support page,
 * which needs no session. The address is put in as text, never through the
 * translation's replace.
 */
const NotApproved: Component = () => {
  const t = useT();
  const signedInAs = () => {
    const [before, ...after] = t('app.signedInAs').split('{email}');
    return <>{before}<strong>{authStore.user()?.email ?? ''}</strong>{after.join('')}</>;
  };
  return (
    <div style="min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center">
      <div style="max-width:420px">
        <svg aria-hidden="true" width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted,#9ca3af)" stroke-width="1.5" style="margin-bottom:12px">
          <circle cx="12" cy="12" r="10" />
          <line x1="8" y1="12" x2="16" y2="12" />
        </svg>
        <h1 style="font-size:22px;font-weight:700;color:var(--text-primary,#111827);margin:0">{t('app.notApprovedTitle')}</h1>
        <p style="margin-top:12px;color:var(--text-secondary,#6b7280);line-height:1.5">{t('app.notApprovedBody')}</p>
        <p style="margin-top:20px;font-size:14px;color:var(--text-secondary,#6b7280)">{signedInAs()}</p>
        <button
          type="button"
          onClick={() => authStore.logout()}
          style="margin-top:12px;padding:8px 20px;border:1px solid var(--border-color,#d1d5db);border-radius:8px;background:var(--bg-secondary,#ffffff);color:var(--text-primary,#111827);font-size:16px;cursor:pointer"
        >
          {t('auth.signOut')}
        </button>
        <SupportLine />
      </div>
    </div>
  );
};

export default NotApproved;
