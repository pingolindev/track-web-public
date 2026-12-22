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
import { REPORT_CATEGORIES, SUPPORT_LINE_CATEGORIES, MAX_DETAILS, MAX_COPY_TEXT, MAX_IMAGE, reportRequest, hasCopy, placeCopyText, COPY_LABEL_KEY } from './reports';
import { noteTrackAnswer, trackSuspended, clearTrackSuspension } from './trackSuspension';
import en from './i18n/locales/en.json';
import { readCode } from './readCode.fixture';

const member = { kind: 'member' as const, circleId: 'c', reportedUserId: 'them', subjectId: 'ignored', copyText: 'Sam' };

describe('reports', () => {
  it('sends only what each kind takes', () => {
    expect(reportRequest(member, 'bullying', '', true)).toEqual({
      kind: 'member',
      circle_id: 'c',
      reported_user_id: 'them',
      category: 'bullying',
      include_content: true,
      content_text: 'Sam',
    });
    // An invitation's circle and sender are the server's to find.
    expect(reportRequest({ kind: 'invitation', circleId: 'c', reportedUserId: 'x', subjectId: 'inv' }, 'stranger', '', true)).toEqual({
      kind: 'invitation',
      subject_id: 'inv',
      category: 'stranger',
      include_content: false,
    });
    // A place's maker too.
    expect(reportRequest({ kind: 'place', circleId: 'c', reportedUserId: 'x', subjectId: 'p' }, 'other', '', false).reported_user_id).toBeUndefined();
    // A circle's name: the circle and a copy of the name, never a person or a subject.
    expect(reportRequest({ kind: 'circle', circleId: 'c', reportedUserId: 'x', subjectId: 's', copyText: 'Rude' }, 'hate', '', true)).toEqual({
      kind: 'circle',
      circle_id: 'c',
      category: 'hate',
      include_content: true,
      content_text: 'Rude',
    });
    // And a destination's: its circle, the destination, and a copy of its name.
    expect(reportRequest({ kind: 'destination', circleId: 'c', reportedUserId: 'x', subjectId: 'd', copyText: 'Gym' }, 'threat', '', true)).toEqual({
      kind: 'destination',
      circle_id: 'c',
      subject_id: 'd',
      category: 'threat',
      include_content: true,
      content_text: 'Gym',
    });
    expect(reportRequest({ kind: 'check_in', circleId: 'c', reportedUserId: 'a', subjectId: 'k' }, 'threat', '', false)).toMatchObject({
      reported_user_id: 'a',
      subject_id: 'k',
    });
  });

  it('sends a copy only while the switch is on, within the sizes', () => {
    const off = reportRequest(member, 'hate', '   ', false);
    expect(off.include_content).toBe(false);
    expect(off.content_text).toBeUndefined();
    expect(off.details).toBeUndefined();
    const long = reportRequest({ ...member, copyText: 'x'.repeat(3000) }, 'hate', 'y'.repeat(1500), true);
    expect(long.details).toHaveLength(MAX_DETAILS);
    expect(long.content_text).toHaveLength(MAX_COPY_TEXT);
    expect(hasCopy({ ...member, copyText: '  ' })).toBe(false);
    const photo = { kind: 'avatar' as const, circleId: 'c', reportedUserId: 'them', subjectId: 'a', copyImageBase64: '/9j/AA==' };
    expect(reportRequest(photo, 'sexual', '', true).content_image).toBe('/9j/AA==');
    expect(reportRequest({ ...photo, copyImageBase64: 'A'.repeat(Math.ceil(MAX_IMAGE / 3) * 4 + 4) }, 'sexual', '', true).content_image).toBeUndefined();
    expect(reportRequest({ ...member, copyImageBase64: '/9j/AA==' }, 'sexual', '', true).content_image).toBeUndefined();
  });

  it('shows the support line for bullying, self-harm and eating disorders, to everyone', () => {
    expect([...SUPPORT_LINE_CATEGORIES].sort()).toEqual(['bullying', 'eating_disorder', 'self_harm']);
    expect(REPORT_CATEGORIES).toEqual(['bullying', 'threat', 'sexual', 'hate', 'self_harm', 'eating_disorder', 'stranger', 'other']);
    for (const c of REPORT_CATEGORIES) expect((en.reports as Record<string, string>)[`category_${c}`]).toBeTruthy();
  });

  it('says what the procedure promises: the UK line as before (now with links), the reference and the time to decide', () => {
    expect(en.reports.helpline_gb).toBe('Talk to someone you trust. In the UK, call {name} free on {call} or visit {site}.');
    expect(en.reports.sent).toBe('Sent. Your reference is {reference}. We aim to decide within 5 working days.');
  });
});

describe('track suspension', () => {
  it('a 403 track_suspended from Track suspends, and Track answering again lifts it', () => {
    clearTrackSuspension();
    noteTrackAnswer('/api/v1/circles', 403, 'track_suspended');
    expect(trackSuspended()).toBe(true);
    // The two reads a suspended account still gets, and other hosts, say nothing.
    noteTrackAnswer('/api/v1/notifications?limit=20', 200, undefined);
    noteTrackAnswer('/api/v1/export', 200, undefined);
    noteTrackAnswer('https://api-auth.example/api/v1/auth/me', 200, undefined);
    expect(trackSuspended()).toBe(true);
    noteTrackAnswer('/api/v1/circles', 200, undefined);
    expect(trackSuspended()).toBe(false);
    noteTrackAnswer('/api/v1/circles', 403, 'parent_approval_needed');
    expect(trackSuspended()).toBe(false);
  });
});

describe('reporting a destination', () => {
  it('is offered on someone else\'s destination only, with the report window beside the list', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const modal = readCode(join(__dirname, '..', 'components', 'DestinationModal.tsx'));
    expect(modal).toMatch(/<Show when=\{!sameId\(dest\.userId, props\.currentUserId\)\}>\s*<button[\s\S]{0,200}setReporting\(\{ kind: 'destination', circleId: dest\.circleId, subjectId: dest\.id, copyText: dest\.name \}\)/);
    expect(modal).toContain('<ReportModal subject={subject()} onClose={() => setReporting(null)} />');
    expect(en.reports.copy_destination).toBe('Send a copy of this destination');
  });
});

describe('a place report\'s copy', () => {
  it('holds the name and the notes, the notes on their own line', () => {
    expect(placeCopyText('Gym', 'Back door code 1234')).toBe('Gym\nBack door code 1234');
    expect(placeCopyText('Gym', '  ')).toBe('Gym');
    expect(placeCopyText('Gym', null)).toBe('Gym');
    expect(placeCopyText(null, 'Only notes')).toBe('Only notes');
    expect(placeCopyText('  ', undefined)).toBe('');
    expect(en.reports.copy_place).toBe('Send a copy of this place');
  });

  it('is what the map sends for someone else\'s place', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const map = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
    expect(map).toContain("setReportSubject({ kind: 'place', circleId: place.wrapViaCircle, subjectId: place.id, copyText: placeCopyText(place.name, place.notes) });");
  });
});

describe('reporting a circle name', () => {
  it('is in the circle menu of a member who is not its owner, with a copy of the name when this page can read it', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
    expect(page).toMatch(/<Show when=\{!isOwnerOfSelectedCircle\(\) && !getSelectedCircleObj\(\)\?\.nameWithheld\}>\s*<button[\s\S]{0,300}setReportSubject\(\{\s*kind: 'circle',\s*circleId: selectedCircle\(\),\s*copyText: readableCircleName\(selectedCircle\(\)\) \?\? null,/);
    expect(en.reports.reportCircleName).toBe('Report circle name');
    expect(COPY_LABEL_KEY.circle).toBe('reports.copy_member');
  });
});
