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

// West of UTC, where midnight UTC is still the evening before: set here,
// whatever the machine's own zone, before any date is made, and put back after
// this file.
const savedTZ = process.env.TZ;
process.env.TZ = 'America/Los_Angeles';

import { describe, it, expect, afterAll } from 'vitest';
import { join } from 'path';
import { bucketDayOver, formatBucketDay } from './bucketDay';
import { readCode } from './readCode.fixture';

afterAll(() => {
  if (savedTZ === undefined) delete process.env.TZ;
  else process.env.TZ = savedTZ;
});

/**
 * An invitation that expires on Oct 21 at 22:04Z must not say "Expires Oct
 * 20" in California. The lists carry the day only, as a day bucket, and the
 * circles store makes it midnight UTC.
 */

// As stores/circles.ts makes them: `new Date(bucket * 86400 * 1000)`.
const day = (bucket: number) => new Date(bucket * 86400 * 1000);
const OCT_14_2026 = 20740;
const OCT_21_2026 = 20747;
const flat = (s: string) => s.replace(/\s+/g, ' ');

describe("a day bucket shows as its own day, whatever the viewer's zone", () => {
  it('this file really runs west of UTC: local time puts that midnight on the day before', () => {
    expect(day(OCT_21_2026).toISOString()).toBe('2026-10-21T00:00:00.000Z');
    expect(day(OCT_21_2026).getDate()).toBe(20);
    expect(day(OCT_21_2026).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })).toBe('Oct 20, 2026');
  });

  it('the invitation that expires on Oct 21 says Oct 21, and one sent on Oct 14 says Oct 14', () => {
    expect(formatBucketDay(day(OCT_21_2026))).toMatch(/\b21\b/);
    expect(formatBucketDay(day(OCT_21_2026))).not.toMatch(/\b20\b/);
    expect(formatBucketDay(day(OCT_21_2026))).toMatch(/2026/);
    expect(formatBucketDay(day(OCT_14_2026))).toMatch(/\b14\b/);
    expect(formatBucketDay(day(OCT_14_2026))).not.toMatch(/\b13\b/);
  });

  it('a day only, never a time: exactly the UTC date, in the viewer\'s language', () => {
    const dateOnly = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
    expect(formatBucketDay(day(OCT_21_2026))).toBe(dateOnly.format(day(OCT_21_2026)));
    expect(formatBucketDay(day(OCT_14_2026))).toBe(dateOnly.format(day(OCT_14_2026)));
  });

  it('both invitation lists show their days through it', () => {
    const received = flat(readCode(join(__dirname, '..', 'components', 'ReceivedInvitesModal.tsx')));
    const sent = flat(readCode(join(__dirname, '..', 'components', 'CircleInvitesModal.tsx')));
    for (const page of [received, sent]) {
      expect(page).toMatch(/import \{ (?:bucketDayOver, )?formatBucketDay \} from '\.\.\/lib\/bucketDay';/);
      expect(page).toContain('const formatDate = (date: Date) => formatBucketDay(date);');
      expect(page).not.toContain('toLocaleDateString(');
    }
    expect(received).toContain("{t('circleInvites.expiresOn', { date: formatDate(invite.expiresAt) })}");
    expect(sent).toContain("{t('circleInvites.createdOn', { date: formatDate(invite.createdAt) })}");
    expect(sent).toContain(": t('circleInvites.expiresOn', { date: formatDate(invite.expiresAt) })}");
  });

  it("so does a device's last day in Devices (\"Last seen on …\")", () => {
    const devices = flat(readCode(join(__dirname, '..', 'components', 'DevicesModal.tsx')));
    expect(devices).toContain("import { formatBucketDay } from '../lib/bucketDay';");
    expect(devices).toContain('const dateStr = formatBucketDay(new Date(bucket * 86_400_000));');
    expect(devices).not.toContain('new Date(bucket * 86_400_000).toLocaleDateString(');
  });
});

describe('an expiry known only by its day has passed once that whole UTC day is over', () => {
  const expires = day(OCT_21_2026); // the list's Oct 21: midnight UTC
  const at = (iso: string) => new Date(iso);

  it('still pending all through its UTC day, though in California it is already the evening of Oct 20 at its start', () => {
    expect(bucketDayOver(expires, at('2026-10-21T00:00:00.000Z'))).toBe(false);
    // One ms after its midnight: comparing with `new Date() > expiresAt` would already say
    // "Expired" here.
    expect(bucketDayOver(expires, at('2026-10-21T00:00:00.001Z'))).toBe(false);
    expect(bucketDayOver(expires, at('2026-10-21T22:04:24.000Z'))).toBe(false);
    // The last ms of Oct 21 UTC, 16:59:59.999 in California: a local-day rule would be wrong here.
    expect(bucketDayOver(expires, at('2026-10-21T23:59:59.999Z'))).toBe(false);
  });

  it('expired from the first ms of the next UTC day', () => {
    expect(bucketDayOver(expires, at('2026-10-22T00:00:00.000Z'))).toBe(true);
    expect(bucketDayOver(expires, at('2026-10-22T07:00:00.000Z'))).toBe(true);
    expect(bucketDayOver(expires, at('2026-11-01T12:00:00.000Z'))).toBe(true);
  });

  it('Manage Invites asks it for "Expired"', () => {
    const sent = flat(readCode(join(__dirname, '..', 'components', 'CircleInvitesModal.tsx')));
    expect(sent).toContain('const isExpired = (expiresAt: Date) => bucketDayOver(expiresAt);');
    expect(sent).not.toContain('new Date() > expiresAt');
  });
});
