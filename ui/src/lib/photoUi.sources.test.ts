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

import { describe, it, expect } from 'vitest';
import { join } from 'path';
import { readCode } from './readCode.fixture';

/**
 * The photo's screens: the settings row, the crop screen, the removal's
 * question, "Hide photo", and every place a person is drawn. They are Solid
 * with no DOM in these tests, so this pins what they are made of, as the other
 * *.sources tests here do; what they decide is in lib/ownPhotoFlow,
 * lib/avatarCrop and stores/avatars, tested there.
 */

const SRC = join(__dirname, '..');
const read = (rel: string) => readCode(join(SRC, rel));
const page = read('pages/MapView.tsx');
const crop = read('components/AvatarCropModal.tsx');
const setting = read('components/OwnPhotoSetting.tsx');
const details = read('components/MemberDetailModal.tsx');
const css = read('index.css');
const flat = (s: string) => s.replace(/\s+/g, ' ');
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return text.slice(start, end + to.length);
};
const rule = (selector: string) => between(css, `\n${selector} {`, '\n}');

describe('the settings row', () => {
  it('stands under the display name, and is off without the personal key', () => {
    const name = page.indexOf('id="display-name-label"');
    const photo = page.indexOf("<OwnPhotoSetting flow={ownPhoto} initials={getInitials(displayName() || t('circles.you'))} canChoose={hasSelfKey()} />");
    const theme = page.indexOf("<span class=\"settings-quick-label\">{t('settings.theme')}</span>");
    expect(name).toBeGreaterThan(-1);
    expect(photo).toBeGreaterThan(name);
    expect(theme).toBeGreaterThan(photo);
    expect(setting).toContain('disabled={props.flow.opening() || !props.canChoose}');
  });

  it('a named group: the picture (or initials), Choose photo, Remove photo only when there is one, and who sees it', () => {
    expect(setting).toContain('<div class="own-photo" role="group" aria-labelledby={labelId}>');
    expect(setting).toContain("<span class=\"settings-quick-label\" id={labelId}>{t('photo.title')}</span>");
    expect(setting).toContain('<Show when={avatarsStore.ownPictureUrl()} fallback={props.initials}>');
    const remove = between(setting, '<Show when={avatarsStore.hasOwnPicture()}>', '</Show>');
    expect(remove).toContain("{t('photo.remove')}");
    expect(remove).toContain('onClick={() => props.flow.askRemove()}');
    expect(setting).toContain("<p class=\"own-photo-hint\" id={hintId}>{t('photo.hint')}</p>");
    expect(setting).toContain('aria-describedby={hintId}');
  });

  it('the file input is hidden behind the button, filters by type, and takes the same file twice', () => {
    expect(setting).toContain('accept={PHOTO_ACCEPT}');
    expect(setting).toContain("style={{ display: 'none' }}");
    expect(setting).toContain('onClick={() => input?.click()}');
    const change = between(setting, 'onChange={(e) => {', '}}');
    expect(change.indexOf("e.currentTarget.value = '';")).toBeGreaterThan(change.indexOf('e.currentTarget.files?.[0]'));
    expect(change).toContain('void props.flow.choose(file);');
  });

  it('a problem is said in the row, read out at once, unless the crop screen says it', () => {
    expect(setting).toContain('const problem = () => (props.flow.photo() ? null : props.flow.problem());');
    expect(setting).toContain('role="alert"');
    expect(setting).toContain('t(OWN_PHOTO_TEXT_KEY[why()])');
  });

  it('when Remove photo goes with the photo, focus isn\'t lost with it', () => {
    expect(flat(setting)).toContain('if (before && !asking) queueMicrotask(() => { if (document.activeElement === document.body) choose?.focus(); });');
  });

  it('56 px, round, and both buttons 44 px high', () => {
    expect(rule('.own-photo-picture')).toMatch(/width: 56px;\s*height: 56px;\s*border-radius: 50%;/);
    expect(rule('.own-photo-picture img')).toContain('object-fit: cover;');
    expect(rule('.own-photo-btn')).toContain('min-height: 44px;');
    expect(setting.match(/class="btn btn-secondary own-photo-btn"/g)).toHaveLength(2);
  });
});

describe('the crop screen', () => {
  it('a dialog named by its title, up while there is a photo, another photo starting over', () => {
    expect(crop).toContain('<Dialog class="modal avatar-crop-modal" labelledBy={titleId} onEscape={cancel} aria-busy={props.saving}>');
    expect(crop).toContain("<h3 id={titleId}>{t('photo.cropTitle')}</h3>");
    const shown = between(page, '<Show when={ownPhoto.photo()} keyed>', '</Show>');
    expect(shown).toContain('onSave={(rect) => void ownPhoto.save(rect)}');
    expect(shown).toContain('onCancel={() => ownPhoto.cancel()}');
    expect(shown).toContain('saving={ownPhoto.saving()}');
  });

  it('what the frame shows is what is saved: the same rectangle, of the same crop', () => {
    expect(crop).toContain('const rect = cropRect(size, crop());');
    expect(crop).toContain('ctx.drawImage(props.photo, rect.x, rect.y, rect.side, rect.side, 0, 0, DRAWN, DRAWN);');
    expect(crop).toContain('onClick={() => props.onSave(cropRect(size, crop()))}');
    // On white, as the JPEG is.
    expect(crop).toMatch(/ctx\.fillStyle = '#ffffff';\s*ctx\.fillRect\(0, 0, DRAWN, DRAWN\);/);
  });

  it('drag, pinch with two, wheel, slider and keys', () => {
    expect(crop).toContain('frame.setPointerCapture(e.pointerId);');
    expect(crop).toContain('if (props.saving || down.size >= 2 ||');
    expect(flat(crop)).toContain('setCrop((now) => (other ? pinchCrop(size, now, [from, other], [to, other], side) : moveCrop(size, now, to.x - from.x, to.y - from.y, side)));');
    for (const end of ['onPointerUp={onPointerEnd}', 'onPointerCancel={onPointerEnd}']) expect(crop).toContain(end);
    expect(between(crop, 'const onWheel = (e: WheelEvent) => {', '\n  };')).toContain('e.preventDefault();');
    expect(flat(crop)).toContain('type="range" min={MIN_ZOOM} max={MAX_ZOOM} step="0.01"');
    const keys = between(crop, 'const onKeyDown = (e: KeyboardEvent) => {', '\n  };');
    expect(keys).toContain('const next = keyCrop(size, crop(), e.key);');
    // Tab and Escape stay the dialog's; a browser shortcut stays the browser's.
    expect(keys.indexOf('if (!next) return;')).toBeLessThan(keys.indexOf('e.preventDefault();'));
    expect(keys).toContain('e.ctrlKey || e.metaKey || e.altKey');
    // A touch there is the picture's, not a scroll of the page.
    expect(rule('.avatar-crop-frame')).toContain('touch-action: none;');
  });

  it('the frame takes focus first, is named, and says how it is moved without a pointer', () => {
    const frame = between(crop, 'ref={frame}', 'onPointerDown');
    for (const attr of ['role="application"', 'tabIndex={0}', 'data-autofocus', "aria-label={t('photo.title')}", 'aria-describedby={`${hintId} ${keysId}`}']) expect(frame, attr).toContain(attr);
    expect(crop).toContain("<p class=\"visually-hidden\" id={keysId}>{t('photo.cropKeys')}</p>");
    expect(crop).toContain("id={hintId}>{t(touch ? 'photo.cropHint' : 'photo.cropHintMouse')}</p>");
    expect(crop).toContain("matchMedia('(pointer: coarse)').matches");
    expect(crop).toContain('aria-hidden="true" />');
    expect(rule('.avatar-crop-frame:focus-visible')).toContain('outline: 3px solid var(--accent-color);');
    expect(crop).toContain('aria-valuetext={`${Math.round(crop().zoom * 100)}%`}');
    expect(flat(between(crop, '<label class="avatar-crop-zoom">', '</label>'))).toContain("<span>{t('photo.zoom')}</span> <input");
    expect(rule('.avatar-crop-zoom input')).toContain('height: 44px;');
  });

  it('a drag that ends on the backdrop closes nothing; while it saves nothing does', () => {
    expect(crop).toContain('const cancel = () => {\n    if (!props.saving) props.onCancel();\n  };');
    expect(crop).toContain('if (overlayMouseDown && e.target === e.currentTarget) cancel();');
    const actions = crop.slice(crop.indexOf('<div class="modal-actions">'));
    expect(actions.match(/disabled=\{props\.saving\}/g)).toHaveLength(2);
    expect(actions).toContain("{props.saving ? t('common.saving') : t('common.save')}");
  });

  it('what went wrong is said on it', () => {
    expect(between(crop, '<Show when={props.error}>', '</Show>')).toContain('role="alert"');
    expect(page).toContain('error={ownPhoto.problem() ? t(OWN_PHOTO_TEXT_KEY[ownPhoto.problem()!]) : null}');
  });
});

describe('removing it', () => {
  it('a removal whose answer was lost closes its question once the photo is gone', () => {
    expect(page).toContain('if (ownPhoto.asking() && !ownPhoto.removing() && !avatarsStore.hasOwnPicture()) ownPhoto.keep();');
  });

  it('asks: what people will see instead, Cancel and Remove', () => {
    const ask = between(page, '<Show when={ownPhoto.asking()}>', '\n      </Show>');
    expect(ask).toContain("<h3 id=\"remove-photo-title\">{t('photo.removeTitle')}</h3>");
    expect(ask).toContain("<p>{t('photo.removeBody')}</p>");
    expect(ask.indexOf("{t('common.cancel')}")).toBeLessThan(ask.indexOf("{t('photo.removeConfirm')}"));
    expect(ask).toContain('<button class="btn danger" disabled={ownPhoto.removing()} onClick={() => void ownPhoto.remove()}>');
    expect(between(ask, '<Show when={ownPhoto.notRemoved()}>', '</Show>')).toContain("<div class=\"photo-error\" role=\"alert\">{t('photo.notRemoved')}</div>");
  });

  it('Escape with focus left outside either dialog closes that one first', () => {
    const list = between(page, 'const modalClosers: [() => boolean, (v: boolean) => void][] = [', '];');
    expect(flat(list)).toContain('[() => ownPhoto.photo() !== null, () => ownPhoto.cancel()], [ownPhoto.asking, () => ownPhoto.keep()], [showAlertEventsModal');
  });
});

describe('hiding a member\'s', () => {
  it('a switch in their details, never in your own, and no line under it (a security-code screen says one); it follows the store', () => {
    const hide = between(details, '<Show when={!sameId(props.userId, viewer())}>', '</Show>');
    expect(hide).toContain("<span>{t('photo.hide')}</span>");
    expect(hide).toContain('checked={avatarsStore.isHidden(props.userId)}');
    expect(hide).toContain('onChange={(e) => avatarsStore.setHidden(props.userId, e.currentTarget.checked)}');
    expect(hide).not.toContain('<p');
    expect(hide).not.toContain('hideHint');
    expect(rule('.member-hide-photo .toggle-row')).toContain('min-height: 44px;');
  });

  it('their picture (or initials) stands beside their name there', () => {
    expect(details).toContain('<MemberAvatar initials={props.initials} picture={avatarsStore.pictureUrlOf(props.userId)} live={props.live} />');
    const opened = between(page, '<MemberDetailModal', '/>');
    expect(opened).toContain('initials={memberInitials().get(m.id) ?? getInitials(m.name)}');
    expect(opened).toContain('live={isRecentlySeen(members().find((x) => x.id === m.id)?.locationTimestamp)}');
  });
});

describe('where a person is drawn, their picture is', () => {
  it('the member rows, the dialog\'s rows, the transfer list, the account row, "You"', () => {
    expect(page).toContain('picture={avatarsStore.pictureUrlOf(member.id)}\n                        live={isLocationLive(member.locationTimestamp)}');
    expect(page).toContain('picture: avatarsStore.pictureUrlOf(m.id),');
    expect(read('components/PrivacySettingsModal.tsx')).toContain('<MemberAvatar initials={getInitials(member.name)} picture={member.picture ?? null} live={member.isLive} />');
    expect(flat(read('components/TransferOwnershipModal.tsx'))).toContain('<Show when={avatarsStore.pictureUrlOf(member.id)} fallback={member.name.charAt(0).toUpperCase()}>');
    const account = between(page, '<div class="user-avatar">', '</div>');
    expect(flat(account)).toContain("<Show when={avatarsStore.ownPictureUrl()} fallback={user ? getInitials(user.email) : 'U'}>");
    const you = between(page, '<Show when={selfReading()}>', '<div class="member-info">');
    expect(flat(you)).toContain('<MemberAvatar initials="" picture={picture()} live={!shown().stale && isLocationLive(shown().reading.timestamp)} />');
  });

  it('both map markers, over the icon and the colour chosen for your own', () => {
    expect(page).toContain('const picture = avatarsStore.pictureUrlOf(member.id);');
    expect(flat(page)).toContain("const color = isCurrentUser && markerColor() && locationIsLive && !picture ? markerColor()! : defaultColor;");
    expect(page).toContain('const ownPicture = avatarsStore.ownPictureUrl();');
    expect(page).toContain("const defaultPersonalColor = isLive ? (ownPicture ? '#6d4aff' : '#10b981') : '#6b7280';");
    expect(page).toContain('const personalColor = markerColor() && isLive && !ownPicture ? markerColor()! : defaultPersonalColor;');
    // Without one, the icon and the colour are what they were.
    expect(page).toContain("const personalIcon = markerIcon() && markerIcon() !== 'initials' ? markerIcon()! : t('circles.you');");
  });

  it('the marker\'s update knows the picture and its gray, beside what it knew', () => {
    expect(page).toContain('interface MarkerVisuals extends MarkerFace {');
    const apply = between(page, 'function applyMarkerVisuals(', '\n}');
    expect(apply).toContain('updateMarkerFace(el, applied, next);');
    for (const field of ['color', 'fontSize', 'ping']) expect(apply).toContain(`applied.${field} !== next.${field}`);
    expect(flat(between(page, 'const personalVisuals: MarkerVisuals = {', '};'))).toContain('content: personalIcon, picture: ownPicture, gray: !isLive,');
    expect(flat(between(page, 'desiredMembers.set(member.id, {', 'ping: showingLive'))).toContain('content, picture, gray: !locationIsLive,');
  });

  it('a picture never hides live or not: the fill stays as its ring, and not live is gray (saturation 0, 60%)', () => {
    const avatar = read('components/MemberAvatar.tsx');
    expect(avatar).toContain("background: props.live ? '#6d4aff' : '#6e6e6e'");
    expect(avatar).toContain("classList={{ 'not-live': props.live === false }}");
    const ring = rule('.avatar-picture');
    expect(ring).toContain('width: calc(100% - 4px);');
    expect(ring).toContain('border-radius: 50%;');
    expect(ring).toContain('object-fit: cover;');
    const gray = rule('.avatar-picture.not-live');
    expect(gray).toContain('filter: grayscale(1);');
    expect(gray).toContain('opacity: 0.6;');
    expect(rule('.map-marker .avatar-picture')).toMatch(/width: calc\(100% - 6px\);\s*height: calc\(100% - 6px\);\s*pointer-events: none;/);
  });

  it('every one of them is decorative: the name stands beside it, or the marker\'s label names it', () => {
    for (const file of ['components/MemberAvatar.tsx', 'components/OwnPhotoSetting.tsx', 'components/TransferOwnershipModal.tsx', 'pages/MapView.tsx']) {
      for (const img of read(file).match(/<img [^>]*>/g) ?? []) expect(img, file).toContain('alt=""');
    }
  });
});
