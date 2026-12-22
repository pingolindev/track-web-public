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
 * The crop screen: the chosen photo under a square frame, moved by dragging
 * and zoomed by pinching, the wheel or the slider; the arrow keys and + and -
 * do the same. What the frame shows is what is saved (lib/avatarCrop).
 */

import { Component, Show, createEffect, createSignal, createUniqueId } from 'solid-js';
import { useT } from '../lib/i18n';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  cropRect,
  keyCrop,
  moveCrop,
  pinchCrop,
  startCrop,
  wheelZoom,
  zoomCrop,
  type CropRect,
  type FramePoint,
} from '../lib/avatarCrop';
import Dialog from './Dialog';

/** A finger moves the photo and two zoom it; a mouse has a wheel instead. */
const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/** The frame is drawn this many pixels wide: twice its widest on screen. */
const DRAWN = 560;

interface AvatarCropModalProps {
  /** The chosen photo, decoded and upright (lib/avatarPhoto). */
  photo: ImageBitmap;
  saving: boolean;
  /** Why it wasn't saved, in the reader's language; null when nothing went wrong. */
  error: string | null;
  onSave: (rect: CropRect) => void;
  onCancel: () => void;
}

const AvatarCropModal: Component<AvatarCropModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const hintId = createUniqueId();
  const keysId = createUniqueId();
  let frame!: HTMLDivElement;
  let canvas!: HTMLCanvasElement;

  const size = { width: props.photo.width, height: props.photo.height };
  const [crop, setCrop] = createSignal(startCrop(size));

  createEffect(() => {
    const rect = cropRect(size, crop());
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // As it is saved: a transparent picture lands on white.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, DRAWN, DRAWN);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(props.photo, rect.x, rect.y, rect.side, rect.side, 0, 0, DRAWN, DRAWN);
  });

  /** The fingers (or the mouse button) down on the frame, and where. */
  const down = new Map<number, FramePoint>();
  const frameSide = () => frame.getBoundingClientRect().width;
  const inFrame = (e: MouseEvent): FramePoint => {
    const box = frame.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };

  const onPointerDown = (e: PointerEvent) => {
    if (props.saving || down.size >= 2 || (e.pointerType === 'mouse' && e.button !== 0)) return;
    frame.setPointerCapture(e.pointerId);
    down.set(e.pointerId, inFrame(e));
  };
  const onPointerMove = (e: PointerEvent) => {
    const from = down.get(e.pointerId);
    if (!from || props.saving) return;
    const to = inFrame(e);
    const side = frameSide();
    const other = Array.from(down).find(([id]) => id !== e.pointerId)?.[1];
    setCrop((now) => (other ? pinchCrop(size, now, [from, other], [to, other], side) : moveCrop(size, now, to.x - from.x, to.y - from.y, side)));
    down.set(e.pointerId, to);
  };
  const onPointerEnd = (e: PointerEvent) => {
    down.delete(e.pointerId);
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    if (props.saving) return;
    setCrop((now) => zoomCrop(size, now, wheelZoom(now.zoom, e), frameSide(), inFrame(e)));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (props.saving || e.ctrlKey || e.metaKey || e.altKey) return;
    const next = keyCrop(size, crop(), e.key);
    if (!next) return;
    // The arrows would scroll the dialog too.
    e.preventDefault();
    setCrop(next);
  };

  const cancel = () => {
    if (!props.saving) props.onCancel();
  };
  // A drag that ends outside the frame is no click on the backdrop.
  let overlayMouseDown = false;
  const onOverlayMouseDown = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    overlayMouseDown = e.target === e.currentTarget;
  };
  const onOverlayClick = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    if (overlayMouseDown && e.target === e.currentTarget) cancel();
    overlayMouseDown = false;
  };

  return (
    <div class="modal-overlay" onMouseDown={onOverlayMouseDown} onClick={onOverlayClick}>
      <Dialog class="modal avatar-crop-modal" labelledBy={titleId} onEscape={cancel} aria-busy={props.saving}>
        <h3 id={titleId}>{t('photo.cropTitle')}</h3>
        <p class="avatar-crop-hint" id={hintId}>{t(touch ? 'photo.cropHint' : 'photo.cropHintMouse')}</p>
        <p class="visually-hidden" id={keysId}>{t('photo.cropKeys')}</p>
        {/* An application: a screen reader hands it the arrow keys. */}
        <div
          ref={frame}
          class="avatar-crop-frame"
          role="application"
          tabIndex={0}
          data-autofocus
          aria-label={t('photo.title')}
          aria-describedby={`${hintId} ${keysId}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onWheel={onWheel}
          onKeyDown={onKeyDown}
        >
          <canvas ref={canvas} class="avatar-crop-canvas" width={DRAWN} height={DRAWN} aria-hidden="true" />
        </div>
        <label class="avatar-crop-zoom">
          <span>{t('photo.zoom')}</span>
          <input
            type="range"
            min={MIN_ZOOM}
            max={MAX_ZOOM}
            step="0.01"
            value={crop().zoom}
            aria-valuetext={`${Math.round(crop().zoom * 100)}%`}
            disabled={props.saving}
            onInput={(e) => {
              const zoom = Number(e.currentTarget.value);
              setCrop((now) => zoomCrop(size, now, zoom, frameSide()));
            }}
          />
        </label>
        <Show when={props.error}>
          <div class="photo-error" role="alert">{props.error}</div>
        </Show>
        <div class="modal-actions">
          <button type="button" class="btn secondary" disabled={props.saving} onClick={cancel}>
            {t('common.cancel')}
          </button>
          <button type="button" class="btn primary" disabled={props.saving} onClick={() => props.onSave(cropRect(size, crop()))}>
            {props.saving ? t('common.saving') : t('common.save')}
          </button>
        </div>
      </Dialog>
    </div>
  );
};

export default AvatarCropModal;
