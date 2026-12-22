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
 * Create Circle Modal Component
 *
 * Modal for creating a new circle with an encrypted name.
 */

import { createUniqueId, Component, createSignal } from 'solid-js';
import { Show } from 'solid-js';
import { useT } from '../lib/i18n';
import { circlesStore } from '../stores/circles';
import LocationConsentModal from './LocationConsentModal';
import LimitPrompt from './LimitPrompt';
import Dialog from './Dialog';

interface CreateCircleModalProps {
  onClose: () => void;
  onSuccess?: (circleId: string) => void;
}

const CreateCircleModal: Component<CreateCircleModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  const [name, setName] = createSignal('');
  const [isCreating, setIsCreating] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  /** The circle about to be created, while its location notice is on screen. */
  const [askingFor, setAskingFor] = createSignal<string | null>(null);

  // Creating a circle is agreeing to share with it. The notice comes first;
  // only "Create and share my location" creates, and the grant travels with the
  // create. Anything else creates nothing and says nothing: the dialog is still
  // open with the name typed in.
  const handleCreate = () => {
    const circleName = name().trim();
    if (!circleName || isCreating()) return;
    setError(null);
    setAskingFor(circleName);
  };

  const onAnswer = async (agreed: boolean, noticeVersion: string | null) => {
    const circleName = askingFor();
    setAskingFor(null);
    if (!circleName || !agreed) return;
    setIsCreating(true);
    const result = await circlesStore.createCircle(circleName, noticeVersion ?? 'unknown');
    setIsCreating(false);
    if (result.success && result.circleId) {
      setName('');
      props.onSuccess?.(result.circleId);
      props.onClose();
    } else {
      setError(result.errorKey === 'needsUnlock' ? t('circles.createNeedsUnlock') : result.error || t('circles.createFailed'));
    }
  };

  const handleClose = () => {
    setError(null);
    setName('');
    props.onClose();
  };

  return (
    <>
    <div class="modal-overlay" onClick={handleClose}>
      <Dialog class="modal" labelledBy={titleId} onEscape={handleClose}>
        <h3 id={titleId}>{t('circles.createTitle')}</h3>
        <Show when={error()}>
          <Show when={circlesStore.limitError()} fallback={<p class="error-text">{error()}</p>}>
            {(li) => (
              <LimitPrompt errorCode={li().errorCode} quota={li().quota} error={li().error} />
            )}
          </Show>
        </Show>
        <div class="form-group">
          <label>{t('circles.circleName')}</label>
          <input
            type="text"
            value={name()}
            onInput={(e) => setName(e.currentTarget.value)}
            placeholder={t('circles.circleNamePlaceholder')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && name().trim()) {
                handleCreate();
              }
            }}
          />
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onClick={handleClose}>
            {t('circles.cancel')}
          </button>
          <button
            class="btn primary"
            onClick={handleCreate}
            disabled={isCreating() || !name().trim()}
          >
            {isCreating() ? t('circles.creating') : t('circles.create')}
          </button>
        </div>
      </Dialog>
    </div>

    {/* Rendered last so it stacks over the create dialog. */}
    <Show when={askingFor()} keyed>
      {(circleName) => (
        <LocationConsentModal purpose="create" circleName={circleName} onAnswer={onAnswer} />
      )}
    </Show>
    </>
  );
};

export default CreateCircleModal;
