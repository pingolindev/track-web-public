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
 * The app itself: loaded by index.tsx for every path but `/forget-account`.
 */
import { render } from 'solid-js/web';
import { Route, Router } from '@solidjs/router';
import App from './App';
import MapView from './pages/MapView';
import { I18nProvider } from './lib/i18n';
// Self-host IBM Plex (via @fontsource) so the browser never reaches out
// to fonts.googleapis.com: the app is end-to-end encrypted and
// shouldn't leak a request-per-visit to Google. Latin-only subsets to
// keep the bundle footprint tight; the default `NNN.css` import pulls
// in every language subset (Cyrillic, Greek, Vietnamese, etc.) and
// balloons the asset count.
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-sans/latin-700.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import './index.css';
import { installAccountBinding } from './lib/accountBinding';
import { onPaymentRequired, onRefreshRefused } from './lib/apiClient';
import { premiumRechecker } from './lib/premiumRecheck';
import { browserStaleBuildDeps, currentEntryScript, installStaleBuildRecovery, recoverFromStaleWorker } from './lib/staleBuild';
import { configureWorkerLoadFailure } from './lib/geocoding/service';
import { authStore } from './stores/auth';
import { preferencesStore } from './stores/preferences';

// Before anything signs in: every request of this page to its own API names
// the account the page holds, and a refusal for another account wipes this tab
// and loads it again as whoever is signed in.
installAccountBinding({
  origin: window.location.origin,
  onChange: () => authStore.reloadAsSignedInAccount(),
  // The language the page shows, named on its account's calls (Pingolin-Language).
  language: () => preferencesStore.locale(),
});

// A refused refresh: is the session gone? If /auth/me says so, it ends here
// (lib/sessionEnd). And this account signed out, or was erased, in another
// Track tab of this browser: it ends here too, at once.
onRefreshRefused(() => void authStore.confirmSessionGone());
authStore.listenForSessionEnds();

// The plan is read again when the tab comes back into view and after a plan
// limit (lib/premiumRecheck): an upgrade made in the portal shows here
// without a reload.
const premium = premiumRechecker(() => {
  if (authStore.isAuthenticated()) void authStore.refreshPremiumStatus();
});
onPaymentRequired(() => premium.onLimit());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') premium.onVisible();
});
window.addEventListener('focus', () => premium.onVisible());

// A tab kept open across a deploy asks for chunks the server no longer has:
// it reloads once, itself, instead of leaving dead dialogs. Here, not in
// index.tsx, whose /forget-account route loads nothing else.
installStaleBuildRecovery(browserStaleBuildDeps());
// The place search's worker file can be gone the same way: when a deploy is
// why, the page reloads once, under the same guard; otherwise the search
// says it isn't available, never "Searching…" for ever.
configureWorkerLoadFailure((event) => {
  void recoverFromStaleWorker(event, {
    ...browserStaleBuildDeps(),
    fetchPage: () => fetch('/', { cache: 'no-store', credentials: 'same-origin' }),
    entry: currentEntryScript(document),
  });
});

const root = document.getElementById('root');

if (root) {
  render(
    () => (
      <I18nProvider>
        <Router root={App}>
          <Route path="/*" component={MapView} />
        </Router>
      </I18nProvider>
    ),
    root
  );
}
