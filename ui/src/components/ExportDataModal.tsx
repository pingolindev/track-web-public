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
 * Export Data Modal Component
 *
 * Allows users to export their data in compliance with GDPR Article 20
 * (Right to Data Portability). The file is decrypted in this browser and
 * written as readable JSON, unless the user seals it with a passphrase
 * (lib/backupContainer). The dialog says so in the words iOS uses.
 */

import { createUniqueId, Component, createSignal, Show, For } from 'solid-js';
import { useT } from '../lib/i18n';
import { apiGet, isApiSuccess } from '../lib/apiClient';
import { buildWantedSections, fetchAllExportPages, MAX_EXPORT_PAGES } from '../lib/exportPaging';
import { readTrackExport, restoreTrackPlaces, restoreTrackSettings, type TrackRestoreSummary } from '../lib/restoreExport';
import { sealBackup, openBackup, isEncryptedContainer } from '../lib/backupContainer';
import { decryptExportData } from '../lib/exportDecrypt';
import { authStore } from '../stores/auth';
import Dialog from './Dialog';
import { InfoPopover } from './InfoPopover';

interface ExportDataModalProps {
  onClose: () => void;
}

interface ExportOptions {
  includeDevices: boolean;
  includeCircles: boolean;
  includePlaces: boolean;
  includeCheckIns: boolean;
  includeLocations: boolean;
  dateRangeDays: number;
}

const ExportDataModal: Component<ExportDataModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  const [isExporting, setIsExporting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [success, setSuccess] = createSignal(false);
  // A full export is as many requests as it takes, so it can run for a
  // while on a big account. Show it moving rather than a frozen spinner.
  const [progress, setProgress] = createSignal<{ pages: number; records: number } | null>(null);
  const [isRestoring, setIsRestoring] = createSignal(false);
  // Sealing is opt-in: a blank passphrase keeps the readable file that makes
  // the export useful for portability.
  const [passphrase, setPassphrase] = createSignal('');
  const [restorePassphrase, setRestorePassphrase] = createSignal('');
  const [needsPassphrase, setNeedsPassphrase] = createSignal(false);
  let pendingFileText: string | null = null;
  const [restoreSummary, setRestoreSummary] = createSignal<TrackRestoreSummary | null>(null);
  let restoreInput: HTMLInputElement | undefined;

  const handleRestore = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // let the same file be chosen again after a failure
    if (!file) return;

    pendingFileText = await file.text();
    await runRestore();
  };

  /** Runs the restore over `pendingFileText`, prompting for a passphrase if the
   *  file turns out to be sealed. Separate so the passphrase prompt can call it
   *  again without re-picking the file. */
  const runRestore = async () => {
    if (pendingFileText === null) return;
    setIsRestoring(true);
    setError(null);
    setRestoreSummary(null);
    try {
      let text = pendingFileText;

      // Sealed and plain backups are both JSON from the same file dialog, so
      // branch on the content rather than on the name.
      let head: unknown = null;
      try { head = JSON.parse(text); } catch { /* readTrackExport reports it */ }
      if (isEncryptedContainer(head)) {
        const opened = await openBackup(head, restorePassphrase());
        if (!opened.ok) {
          setNeedsPassphrase(true);
          // Only an error once they have actually tried a passphrase; the first
          // prompt is not a failure.
          setError(restorePassphrase() ? opened.error : null);
          return;
        }
        setNeedsPassphrase(false);
        text = JSON.stringify(opened.payload);
      }

      const parsed = readTrackExport(text, t);
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      // Places first: an alert points at a place id, and because places restore
      // with their original ids that reference resolves, but only once the
      // place is actually back.
      const summary = await restoreTrackPlaces(parsed.file, t);
      setRestoreSummary(await restoreTrackSettings(parsed.file, summary, t));
      pendingFileText = null;
      setRestorePassphrase('');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('export.restoreFailed'));
    } finally {
      setIsRestoring(false);
    }
  };
  const [options, setOptions] = createSignal<ExportOptions>({
    includeDevices: true,
    includeCircles: true,
    includePlaces: true,
    includeCheckIns: true,
    includeLocations: true,
    dateRangeDays: 30,
  });

  const dateRangeOptions = [
    { value: 7, label: '7 days' },
    { value: 30, label: '30 days' },
    { value: 90, label: '90 days' },
    { value: 180, label: '6 months' },
    { value: 365, label: '1 year' },
  ];

  const handleExport = async () => {
    setIsExporting(true);
    setError(null);
    setSuccess(false);
    setProgress(null);

    try {
      const opts = options();
      const today = Math.floor(Date.now() / 86400000); // days since epoch
      const startBucket = today - opts.dateRangeDays;

      // Every section is paged until the server says it is done
      // (lib/exportPaging): a single request would silently truncate any
      // account over a cap.
      const { merged, metadata, pages, truncated, counts } = await fetchAllExportPages(
        async (params) => {
          const response = await apiGet<any>(`/api/v1/export?${params.toString()}`);
          if (!isApiSuccess(response)) {
            throw new Error(response.error || t('export.failed'));
          }
          return response.data;
        },
        {
          startDayBucket: startBucket,
          endDayBucket: today,
          // Built from the paging registry, never hand-listed here: a hand-kept
          // list could omit a section and the file would be stamped complete
          // anyway. See buildWantedSections.
          wanted: buildWantedSections({
            devices: opts.includeDevices,
            circles: opts.includeCircles,
            places: opts.includePlaces,
            check_ins: opts.includeCheckIns,
            locations: opts.includeLocations,
          }),
          onProgress: setProgress,
        },
      );

      // Hand the decrypter one whole export, not a page: circle keys are
      // imported from the circles section and every other section needs them.
      const decryptedData = decryptExportData(merged, authStore.user()?.id);

      // Say plainly whether this file is everything. The server reports
      // completeness per page; what matters in the file is whether the client
      // finished paging, which is what these fields record.
      decryptedData.export = {
        format_version: metadata?.format_version ?? 'unknown',
        product: 'pingolin-track',
        generated_at: new Date().toISOString(),
        pages_fetched: pages,
        is_complete: !truncated,
        sections: counts,
        ...(truncated
          ? { incomplete_reason: `stopped after ${MAX_EXPORT_PAGES} pages; the server still reported more data` }
          : {}),
      };

      // Seal it if the user gave a passphrase. Without one this stays the
      // readable portability export.
      const pass = passphrase();
      const fileBody = pass
        ? JSON.stringify(await sealBackup(decryptedData, pass, 'pingolin-track'), null, 2)
        : JSON.stringify(decryptedData, null, 2);

      const blob = new Blob([fileBody], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `track-export-${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      if (truncated) {
        setError(t('export.incomplete'));
      } else {
        setSuccess(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('export.failed'));
    } finally {
      setIsExporting(false);
      setProgress(null);
    }
  };

  return (
    <div class="modal-overlay" onClick={() => props.onClose()}>
      <Dialog class="modal export-modal" labelledBy={titleId} onEscape={() => props.onClose()}>
        <div class="modal-title-with-info">
          <h3 id={titleId}>{t('export.title')}</h3>
          <InfoPopover
            title={t('export.title')}
            text={t('export.description')}
            ariaLabel={t('common.aboutTopic', { topic: t('export.title') })}
          />
        </div>

        <Show when={error()}>
          <div class="error-message">{error()}</div>
        </Show>

        <Show when={success()}>
          <div class="success-message">{t('export.success')}</div>
        </Show>

        {/* Data selection */}
        <div class="export-section">
          <h4>{t('export.selectData')}</h4>

          <label class="toggle-row">
            <span>{t('export.devices')}</span>
            <input
              type="checkbox"
              checked={options().includeDevices}
              onChange={(e) =>
                setOptions((prev) => ({
                  ...prev,
                  includeDevices: e.currentTarget.checked,
                }))
              }
            />
          </label>

          <label class="toggle-row">
            <span>{t('export.circles')}</span>
            <input
              type="checkbox"
              checked={options().includeCircles}
              onChange={(e) =>
                setOptions((prev) => ({
                  ...prev,
                  includeCircles: e.currentTarget.checked,
                }))
              }
            />
          </label>

          <label class="toggle-row">
            <span>{t('export.places')}</span>
            <input
              type="checkbox"
              checked={options().includePlaces}
              onChange={(e) =>
                setOptions((prev) => ({
                  ...prev,
                  includePlaces: e.currentTarget.checked,
                }))
              }
            />
          </label>

          <label class="toggle-row">
            <span>{t('export.checkIns')}</span>
            <input
              type="checkbox"
              checked={options().includeCheckIns}
              onChange={(e) =>
                setOptions((prev) => ({
                  ...prev,
                  includeCheckIns: e.currentTarget.checked,
                }))
              }
            />
          </label>

          <label class="toggle-row">
            <span>{t('export.locations')}</span>
            <input
              type="checkbox"
              checked={options().includeLocations}
              onChange={(e) =>
                setOptions((prev) => ({
                  ...prev,
                  includeLocations: e.currentTarget.checked,
                }))
              }
            />
          </label>
        </div>

        {/* Date range */}
        <div class="export-section">
          <h4>{t('export.dateRange')}</h4>
          <div class="form-group">
            <select
              class="form-select"
              value={options().dateRangeDays}
              onChange={(e) =>
                setOptions((prev) => ({
                  ...prev,
                  dateRangeDays: parseInt(e.currentTarget.value),
                }))
              }
            >
              <For each={dateRangeOptions}>
                {(opt) => <option value={opt.value}>{opt.label}</option>}
              </For>
            </select>
          </div>
        </div>

        {/* Privacy note */}
        <div class="export-note">
          <p class="hint-text">{t('export.privacyNote')}</p>
          <label class="export-option">
            <span>{t('export.passphraseLabel')}</span>
            <input
              class="form-input"
              type="password"
              autocomplete="new-password"
              value={passphrase()}
              onInput={(e) => setPassphrase(e.currentTarget.value)}
              placeholder={t('export.passphrasePlaceholder')}
            />
          </label>
          <p class="hint-text">{t('export.passphraseHelp')}</p>
        </div>

        <Show when={progress()}>
          {(p) => (
            <p class="hint-text" aria-live="polite">
              {t('export.progress', { pages: p().pages, records: p().records })}
            </p>
          )}
        </Show>

        {/* Restore. Lives beside export because they are two halves of the same
            idea, and because a user looking for "how do I get this back" looks
            where they got it out. */}
        <div class="export-note">
          <div class="modal-title-with-info">
            <h4>{t('export.restoreTitle')}</h4>
            <InfoPopover
              title={t('export.restoreTitle')}
              text={t('export.restoreDescription')}
              ariaLabel={t('common.aboutTopic', { topic: t('export.restoreTitle') })}
            />
          </div>
          <button
            class="btn secondary"
            disabled={isRestoring()}
            onClick={() => restoreInput!.click()}
          >
            {isRestoring() ? t('export.restoring') : t('export.chooseFile')}
          </button>
          <Show when={needsPassphrase()}>
            <div>
              <label class="export-option">
                <span>{t('export.restorePassphraseLabel')}</span>
                <input
                  type="password"
                  autocomplete="off"
                  value={restorePassphrase()}
                  onInput={(e) => setRestorePassphrase(e.currentTarget.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void runRestore(); }}
                />
              </label>
              <button class="btn primary" disabled={isRestoring()} onClick={() => void runRestore()}>
                {t('export.unlockRestore')}
              </button>
            </div>
          </Show>
          <Show when={restoreSummary()}>
            {(s) => (
              <div aria-live="polite">
                <p class="hint-text">
                  {t('export.restoreResult', {
                    restored: s().placesRestored,
                    existing: s().placesAlreadyPresent,
                    alerts: s().alertsRestored + s().rulesRestored,
                    privacy: s().privacyRestored,
                    history: s().historyRestored,
                  })}
                </p>
                <ul class="hint-text">
                  <For each={s().notes}>{(n) => <li>{n}</li>}</For>
                </ul>
              </div>
            )}
          </Show>
        </div>

        <input
          ref={restoreInput}
          type="file"
          accept="application/json,.json"
          style={{ display: 'none' }}
          onChange={handleRestore}
        />

        {/* Modal actions */}
        <div class="modal-actions">
          <button class="btn secondary" onClick={() => props.onClose()}>
            {t('common.cancel')}
          </button>
          <button
            class="btn primary"
            onClick={handleExport}
            disabled={isExporting()}
          >
            {isExporting() ? t('export.exporting') : t('export.download')}
          </button>
        </div>
      </Dialog>
    </div>
  );
};

export default ExportDataModal;
