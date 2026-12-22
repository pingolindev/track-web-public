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
 * Reports (`POST /api/v1/reports`; UK Online Safety Act, a report tool beside
 * the content). What a report is about, as this browser shows it, and the
 * request for it: only what its kind takes, and a copy of what the page shows
 * only while "Send a copy" is on. Locations, names and pictures are end-to-end
 * encrypted, so that copy is the only one Pingolin can read.
 *
 * The same rule as track-android's ui/report/Reports.kt and iOS.
 */

export type ReportKind = 'member' | 'check_in' | 'place' | 'avatar' | 'invitation' | 'destination' | 'circle';

/** "What's wrong?", one of these, in this order. */
export const REPORT_CATEGORIES = [
  'bullying',
  'threat',
  'sexual',
  'hate',
  'self_harm',
  'eating_disorder',
  'stranger',
  'other',
] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

/**
 * The support line shows at once for these, to everyone: Pingolin can't tell
 * who is a child or in the UK (Ofcom's children's codes).
 */
export const SUPPORT_LINE_CATEGORIES: readonly ReportCategory[] = ['bullying', 'self_harm', 'eating_disorder'];

export const MAX_DETAILS = 1000;
export const MAX_COPY_TEXT = 2000;
export const MAX_IMAGE = 131072;

export interface ReportSubject {
  kind: ReportKind;
  /** The circle it was seen in. Not sent for an invitation: the server takes the invitation's. */
  circleId?: string | null;
  /**
   * Named for a member, a picture and a check-in. A place's and a destination's maker and an invitation's sender are
   * the server's to find.
   */
  reportedUserId?: string | null;
  /** The check-in, place, picture, invitation or destination. None for a member or a circle's name. */
  subjectId?: string | null;
  /** What the page shows of it, for "Send a copy". */
  copyText?: string | null;
  /** A profile picture as shown: its JPEG, base64. */
  copyImageBase64?: string | null;
}

export interface CreateReportRequest {
  kind: ReportKind;
  circle_id?: string;
  reported_user_id?: string;
  subject_id?: string;
  category: ReportCategory;
  details?: string;
  include_content: boolean;
  content_text?: string;
  content_image?: string;
}

export const hasCopy = (s: ReportSubject): boolean => !!s.copyText?.trim() || !!s.copyImageBase64;

/** The base64 of [MAX_IMAGE] bytes, the largest picture the server takes. */
const MAX_IMAGE_BASE64 = Math.ceil(MAX_IMAGE / 3) * 4;

export function reportRequest(
  subject: ReportSubject,
  category: ReportCategory,
  details: string,
  sendCopy: boolean,
): CreateReportRequest {
  const copy = sendCopy && hasCopy(subject);
  const req: CreateReportRequest = { kind: subject.kind, category, include_content: copy };
  if (subject.kind !== 'invitation' && subject.circleId) req.circle_id = subject.circleId;
  if ((subject.kind === 'member' || subject.kind === 'avatar' || subject.kind === 'check_in') && subject.reportedUserId) {
    req.reported_user_id = subject.reportedUserId;
  }
  // A circle's name is about the circle itself, and names nobody: any member may have sealed it last.
  if (subject.kind !== 'member' && subject.kind !== 'circle' && subject.subjectId) req.subject_id = subject.subjectId;
  const words = details.trim().slice(0, MAX_DETAILS);
  if (words) req.details = words;
  if (copy) {
    const text = subject.copyText?.trim().slice(0, MAX_COPY_TEXT);
    if (text) req.content_text = text;
    if (subject.kind === 'avatar' && subject.copyImageBase64 && subject.copyImageBase64.length <= MAX_IMAGE_BASE64) {
      req.content_image = subject.copyImageBase64;
    }
  }
  return req;
}

/**
 * What a copy of a place holds: its name, and its notes on the next line when it has any. Both are what other
 * members are shown, so both are what a report about the place is about.
 */
export function placeCopyText(name: string | null | undefined, notes: string | null | undefined): string {
  const named = (name ?? '').trim();
  const noted = (notes ?? '').trim();
  return noted ? (named ? `${named}\n${noted}` : noted) : named;
}

/** The i18n key of the switch's words for each kind. */
export const COPY_LABEL_KEY: Record<ReportKind, string> = {
  member: 'reports.copy_member',
  check_in: 'reports.copy_check_in',
  place: 'reports.copy_place',
  avatar: 'reports.copy_avatar',
  invitation: 'reports.copy_invitation',
  destination: 'reports.copy_destination',
  // "Send a copy of this name": a circle's name is a name too.
  circle: 'reports.copy_member',
};
