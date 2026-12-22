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
 * What the live functions share when the runner calls them: how a refused
 * request ends for it, by the server's code, never its text.
 */

import { isTransientFailure, type ApiError } from '../apiClient';
import type { LiveResult } from './model';

/**
 * A refused request: no answer, a timeout, a 5xx or a 429 waits and tries
 * again (it may have reached the server). A 403 or 404 at send is the server's
 * word alone, not "gone" or "no longer allowed": it couldn't run, and the next
 * re-check decides from fresh, whole lists. Anything else is permanent,
 * carrying its code and status for the kind's line.
 */
export function refusal(res: ApiError): LiveResult {
  if (isTransientFailure(res)) return { status: 'transient', sent: true };
  if (res.status === 403 || res.status === 404) return { status: 'couldNotRun', httpStatus: res.status };
  return { status: 'permanent', code: res.errorCode, httpStatus: res.status, quota: res.quota };
}
