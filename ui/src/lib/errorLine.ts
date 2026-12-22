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

/** The errors whose words are the app's, a library's or the network's. */
const OWN_WORDS = /^(?:Error|AbortError|TimeoutError|NetworkError|QuotaExceededError|InvalidStateError|NotAllowedError)$/;
/** A fetch that got no answer, as Chrome, Firefox and Safari word it. */
const NO_ANSWER = /^(?:Failed to fetch|NetworkError when attempting|Load failed)/;

/**
 * An error, as a console line may show it. The words of a SyntaxError or a TypeError can quote the value that failed,
 * and that value may be decrypted text: JSON.parse answers `Unexpected token 'M', "Meet at 5 …" is not valid JSON`.
 * So only its name is given, and the message where it can't come from the data.
 */
export function errorLine(e: unknown): string {
  if (!(e instanceof Error)) return typeof e;
  return OWN_WORDS.test(e.name) || (e instanceof TypeError && NO_ANSWER.test(e.message)) ? `${e.name}: ${e.message}` : e.name;
}
