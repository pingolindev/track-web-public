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
import { existsSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { isSosNotificationType } from './notificationTypes';
import { codeMatches, readCode } from './readCode.fixture';

/**
 * The web relays an SOS and never opens one.
 *
 * - An SOS row is styled as one. The server writes it as `sos_alert`;
 *   a component comparing against `sos` alone would style none.
 * - Nothing reads an SOS here. A page that wants to show
 *   one needs the phones' current, sticky and 24 h rules
 *   first.
 *
 * On the web a "needs attention" alert stays on screen until it is
 * acknowledged. It is read in one place, stores/needsAttention.ts, and only
 * through those rules (judgeAttention; stores/needsAttention.test.ts proves
 * them). Raising stays phone-only.
 */

const SRC = resolve(__dirname, '..');
const read = (file: string) => readCode(resolve(SRC, file));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(resolve(dir, e.name))
      : /\.(ts|tsx)$/.test(e.name) ? [resolve(dir, e.name)] : []);
}

describe('the web styles an SOS row as one', () => {
  it('sos and sos_alert are SOS; the follow-ups and the rest are not', () => {
    expect(isSosNotificationType('sos')).toBe(true);
    expect(isSosNotificationType('sos_alert')).toBe(true);
    for (const other of ['sos_acknowledged', 'sos_resolved', 'info', 'inactivity', '']) {
      expect(isSosNotificationType(other), other).toBe(false);
    }
  });

  it('the toast and the bell decide SOS styling only through isSosNotificationType', () => {
    for (const file of ['components/ToastContainer.tsx', 'components/NotificationCenter.tsx']) {
      const src = read(file);
      expect(src, file).toContain("import { isSosNotificationType } from '../lib/notificationTypes';");
      expect(src, file).not.toMatch(/===\s*'sos'/);
      expect(src, file).not.toMatch(/case\s+'sos'\s*:/);
    }
    expect(read('components/ToastContainer.tsx')).toContain("isSosNotificationType(toast.notification.notificationType) ? 'toast-sos' : ''");
    expect(read('components/NotificationCenter.tsx')).toContain("isSosNotificationType(notification.notificationType) ? 'sos' : ''");
  });
});

describe('the web reads an SOS in one place, by the rules, and raises none', () => {
  it('there is no other SOS store, and nothing imports one', () => {
    expect(existsSync(resolve(SRC, 'stores/sos.ts'))).toBe(false);
    const importers = sourceFiles(SRC).filter((f) =>
      codeMatches(f, /from\s+['"][./]*(stores\/)?sos['"]/));
    expect(importers).toEqual([]);
  });

  it('only stores/needsAttention.ts calls an SOS route: the list, one alert, and acknowledge', () => {
    // A string literal naming an SOS route (comments that mention one don't count).
    const route = /['"`]\/api\/v1\/sos[^'"`]*['"`]/;
    const callers = sourceFiles(SRC)
      .filter((f) => !/\.test\.tsx?$/.test(f) && codeMatches(f, route))
      .map((f) => f.slice(SRC.length + 1));
    expect(callers).toEqual(['stores/needsAttention.ts']);
    const routes = read('stores/needsAttention.ts').match(new RegExp(route.source, 'g'));
    expect(routes?.sort()).toEqual([
      "'/api/v1/sos/active'",
      '`/api/v1/sos/${id}/acknowledge`',
      '`/api/v1/sos/${key}`',
    ]);
  });
});
