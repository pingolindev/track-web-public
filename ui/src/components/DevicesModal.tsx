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
 * DevicesModal: view and manage signed-in devices.
 *
 * Sources rows from /api/v1/auth/sessions (auth-api), not the legacy
 * track-side /api/v1/devices: the canonical record for a device is its
 * auth session, which holds its trust lifecycle, its label, its
 * revocation and its push token. The account site's Security page and
 * iOS's DeviceManagementView show the same rows.
 */

import { createUniqueId, Component, createEffect, createSignal, Show, For } from 'solid-js';
import { useT } from '../lib/i18n';
import { formatBucketDay } from '../lib/bucketDay';
import { apiGet, apiPatch, apiDelete, isApiSuccess, formatApiError } from '../lib/apiClient';
import { getSafeAuthUiUrl } from '../stores/config';
import Dialog from './Dialog';

interface DevicesModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface SessionInfo {
  id: string;
  device_name: string | null;
  ip_address: string | null;
  last_used_at: string;
  created_at: string;
  is_current: boolean;
}

interface SessionsListResponse {
  sessions: SessionInfo[];
  total: number;
  limit: number;
  offset: number;
}

/** A location-sharing device from track-api /api/v1/tracking-devices.
 *  session_id links it back to the owning auth session. */
interface TrackingDevice {
  id: string;
  session_id: string | null;
  platform: string;
  push_type: string;
  last_seen_day_bucket: number | null;
  created_day_bucket: number;
  is_current: boolean;
}

const DevicesModal: Component<DevicesModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  const [sessions, setSessions] = createSignal<SessionInfo[]>([]);
  const [isLoading, setIsLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [busyId, setBusyId] = createSignal<string | null>(null);
  /// Non-null when the server has recently served a request it could not verify,
  /// which means a sign-out may not be taking effect yet. See
  /// GET /api/v1/security/revocation-status.
  const [revocationUnenforced, setRevocationUnenforced] = createSignal(false);
  // session_id → last_seen_day_bucket from /tracking-devices. The server only
  // keeps location activity at day precision (E2EE privacy), so the row shows a
  // day-granularity "Active today/yesterday/…" instead of a misleading
  // hours-ago derived from the session's last-used (token refresh) time.
  const [bucketBySid, setBucketBySid] = createSignal<Record<string, number>>({});

  const lastSeenLabel = (session: SessionInfo): string => {
    const bucket = bucketBySid()[session.id];
    if (bucket == null) return formatRelative(session.last_used_at);
    const todayBucket = Math.floor(Date.now() / 86_400_000);
    const delta = todayBucket - bucket;
    if (delta <= 0) return t('devices.activeToday');
    if (delta === 1) return t('devices.activeYesterday');
    if (delta < 7) return t('devices.activeDaysAgo', { count: delta });
    // Its UTC day, never the evening before.
    const dateStr = formatBucketDay(new Date(bucket * 86_400_000));
    return t('devices.lastSeenOn', { date: dateStr });
  };

  const fetchDevices = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const sessionsResp = await apiGet<SessionsListResponse>('/api/v1/auth/sessions');
      if (!isApiSuccess(sessionsResp)) {
        setError(sessionsResp.error);
        return;
      }
      const allSessions = sessionsResp.data.sessions;

      // This view mirrors the track-android Devices screen: only sessions that
      // actually share location count as "devices" here. Full session/security
      // management (browsers, Note, dashboards) lives on the account page.
      // tracking-devices is best-effort: if it errors (older backend / network
      // blip) fall back to the unfiltered session list rather than blanking it.
      // The revocation warning is best-effort too and never fails the screen. An
      // older backend has no such route and simply reads as enforcing.
      try {
        const rev = await apiGet<{ enforcing: boolean }>('/api/v1/security/revocation-status');
        setRevocationUnenforced(isApiSuccess(rev) && rev.data.enforcing === false);
      } catch {
        setRevocationUnenforced(false);
      }

      let tracking: TrackingDevice[] | null = null;
      try {
        const devicesResp = await apiGet<TrackingDevice[]>('/api/v1/tracking-devices');
        if (isApiSuccess(devicesResp)) tracking = devicesResp.data;
      } catch {
        /* best-effort: leave tracking null → show unfiltered */
      }

      if (tracking === null) {
        setBucketBySid({});
        setSessions(allSessions);
      } else {
        const trackedSids = new Set(
          tracking.filter((d) => d.session_id).map((d) => d.session_id as string)
        );
        const buckets: Record<string, number> = {};
        for (const d of tracking) {
          if (d.session_id != null && d.last_seen_day_bucket != null) {
            buckets[d.session_id] = Math.max(buckets[d.session_id] ?? 0, d.last_seen_day_bucket);
          }
        }
        setBucketBySid(buckets);
        setSessions(allSessions.filter((s) => trackedSids.has(s.id)));
      }
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setIsLoading(false);
    }
  };

  createEffect(() => {
    if (props.isOpen) {
      void fetchDevices();
    }
  });

  const handleClose = () => {
    props.onClose();
  };

  /** DELETE /api/v1/auth/sessions/:id. Auth also publishes
   *  revoked_sid:{session_id} to Redis on success; push-server picks
   *  that up lazily and deactivates the device's push row. */
  const handleRevoke = async (session: SessionInfo) => {
    if (session.is_current) return; // safety: would log the user out of this very tab
    setBusyId(session.id);
    try {
      const response = await apiDelete<void>(`/api/v1/auth/sessions/${session.id}`);
      if (!isApiSuccess(response)) {
        setError(response.error);
        return;
      }
      setSessions((prev) => prev.filter((s) => s.id !== session.id));
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusyId(null);
    }
  };

  /** PATCH /api/v1/auth/sessions/:id with { device_name }. Empty / null
   *  clears the override; server falls back to the auto-detected
   *  User-Agent string. */
  const handleRename = async (session: SessionInfo) => {
    const current = session.device_name || '';
    const next = window.prompt(
      t('devices.renamePrompt'),
      current
    );
    if (next === null) return; // user cancelled
    const trimmed = next.trim();
    const body = trimmed === '' ? null : trimmed;
    setBusyId(session.id);
    try {
      const response = await apiPatch<void>(`/api/v1/auth/sessions/${session.id}`, { device_name: body });
      if (!isApiSuccess(response)) {
        setError(response.error);
        return;
      }
      setSessions((prev) =>
        prev.map((s) => (s.id === session.id ? { ...s, device_name: body } : s))
      );
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusyId(null);
    }
  };

  const formatRelative = (iso: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const diffMs = Date.now() - date.getTime();
    const diffMin = Math.floor(diffMs / 60_000);
    if (diffMin < 1) return t('time.justNow');
    if (diffMin < 60) return t('time.minutesAgo', { count: diffMin });
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return t('time.hoursAgo', { count: diffH });
    const diffD = Math.floor(diffH / 24);
    if (diffD < 30) return t('time.daysAgo', { count: diffD });
    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  };

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={handleClose}>
        <Dialog class="modal devices-modal" labelledBy={titleId} onEscape={handleClose}>
          <div class="modal-header">
            <h2 id={titleId}>{t('devices.title')}</h2>
            <button class="modal-close" onClick={handleClose} aria-label={t('common.close')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="modal-body">
            <Show when={error()}>
              <div class="error-message">{error()}</div>
            </Show>

            {/*
              A sign-out may not be taking effect. The check that asks
              whether a session has ended failed open within the last few
              minutes (deliberately, so an auth outage does not lock
              everyone out), so a device signed out just now may still be
              reading this circle. The signal is that we could not confirm
              recently, not that we cannot right now, and the copy must
              not claim more than that. Leaving the circle does not depend
              on any of this, so that is the action offered here.
            */}
            <Show when={revocationUnenforced()}>
              <div
                class="error-message"
                role="status"
                style="background: rgba(180,120,20,0.12); border-color: rgba(180,120,20,0.5); color: inherit; margin-bottom: 12px;"
              >
                {t('devices.revocationUnenforced')}
              </div>
            </Show>

            <div class="hint-text" style="margin-bottom: 12px; font-size: 13px;">
              {t('devices.sharingOnly')}{' '}
              <a
                href={`${getSafeAuthUiUrl()}/security`}
                target="_blank"
                rel="noopener noreferrer"
                style="color: var(--accent-color);"
              >
                {t('devices.manageSessions')}
              </a>
            </div>

            <Show
              when={!isLoading()}
              fallback={
                <div class="loading-state">
                  <span class="spinner" />
                  <span>{t('common.loading')}</span>
                </div>
              }
            >
              <Show
                when={sessions().length > 0}
                fallback={
                  <div class="empty-state">
                    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                      <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
                      <line x1="12" y1="18" x2="12.01" y2="18" />
                    </svg>
                    <p>{t('devices.noDevices')}</p>
                  </div>
                }
              >
                <div class="devices-list">
                  <For each={sessions()}>
                    {(session) => (
                      <div class="device-item">
                        <div class="device-info">
                          <div class="device-icon">
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--success-text)" stroke-width="2">
                              <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
                              <line x1="12" y1="18" x2="12.01" y2="18" />
                            </svg>
                          </div>
                          <div class="device-details">
                            <div class="device-name">
                              {session.device_name || t('devices.unknown')}
                              <Show when={session.is_current}>
                                <span style="margin-left: 8px; padding: 1px 6px; border-radius: 999px; background: rgba(34,197,94,0.15); color: #16a34a; font-size: 11px;">
                                  {t('common.current')}
                                </span>
                              </Show>
                            </div>
                            <div class="device-meta" style="font-size: 13px; margin-top: 2px; color: var(--text-secondary);">
                              {[
                                session.ip_address || '—',
                                lastSeenLabel(session),
                              ].join(' · ')}
                            </div>
                          </div>
                        </div>
                        <div style="display: flex; gap: 8px;">
                          <button
                            class="btn btn-secondary btn-sm"
                            disabled={busyId() === session.id}
                            onClick={() => handleRename(session)}
                          >
                            {t('devices.rename')}
                          </button>
                          <Show when={!session.is_current}>
                            <button
                              class="btn btn-danger btn-sm"
                              disabled={busyId() === session.id}
                              onClick={() => handleRevoke(session)}
                            >
                              {t('devices.signOut')}
                            </button>
                          </Show>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </div>

          <div class="modal-footer">
            <button class="btn btn-secondary" onClick={handleClose}>
              {t('common.close')}
            </button>
          </div>
        </Dialog>
      </div>
    </Show>
  );
};

export default DevicesModal;
