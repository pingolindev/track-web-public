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
import { getSafeAuthUiUrl } from '../stores/config';
import { useT } from '../lib/i18n';
import { splitLinkMarkup } from '../lib/placeSharedLine';

/**
 * "Need help? Contact support" on the screens an account the server hasn't
 * approved sees instead of the app: under review, and not approved (the portal's
 * under-review screen has the same line). The link is the portal's public
 * support page, which needs no session.
 */
const SupportLine: Component = () => {
  const t = useT();
  const sentence = () => t('app.needHelp');
  return (
    <p style="margin-top:24px;font-size:14px;color:var(--text-secondary,#6b7280)">
      {(() => {
        const parts = splitLinkMarkup(sentence());
        if (!parts) return sentence();
        return (
          <>
            {parts.before}
            <a href={`${getSafeAuthUiUrl()}/public-support`} target="_blank" rel="noopener noreferrer">{parts.link}</a>
            {parts.after}
          </>
        );
      })()}
    </p>
  );
};

export default SupportLine;
