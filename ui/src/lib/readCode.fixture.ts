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

import { readFileSync } from 'node:fs';
import ts from 'typescript';

/** Where a literal starts and ends, and whether it is the text between JSX tags. */
type Literal = [start: number, end: number, isText: boolean];

/** The parts of a script a `//` or a comment's opening can stand in without starting a comment, in order. */
function literals(file: string, text: string): Literal[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const ranges: Literal[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isLiteralExpression(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      ranges.push([ts.isJsxText(node) ? node.pos : node.getStart(source), node.end, ts.isJsxText(node)]);
    } else {
      ts.forEachChild(node, visit);
    }
  };
  visit(source);
  return ranges;
}

/** `text` with its comments and blank lines taken out; a JSX comment goes with its braces. */
export function withoutComments(file: string, text: string): string {
  const skip: Literal[] = file.endsWith('.css') ? [] : literals(file, text);
  const comment = file.endsWith('.css') ? /\/\*[^]*?\*\//g : /\/\*[^]*?\*\/|\/\/.*/g;
  // A blank line inside a string is part of it: held apart while the blank lines around the code go.
  const kept = (from: number, to: number) => {
    let piece = '';
    for (const [start, end, isText] of skip) {
      if (end <= from || start >= to || isText) continue;
      piece += text.slice(from, start) + text.slice(start, end).replace(/\n/g, '\0');
      from = end;
    }
    return piece + text.slice(from, to);
  };
  let out = '';
  let at = 0;
  let next = 0;
  for (let m = comment.exec(text); m; m = comment.exec(text)) {
    while (next < skip.length && skip[next][1] <= m.index) next += 1;
    if (next < skip.length && skip[next][0] <= m.index) {
      comment.lastIndex = skip[next][1];
      continue;
    }
    let from = m.index;
    let to = comment.lastIndex;
    if (text[from - 1] === '{' && text[to] === '}' && file.endsWith('x')) {
      from -= 1;
      to += 1;
    }
    out += kept(at, from);
    at = to;
  }
  return (out + kept(at, text.length)).split('\n').map((line) => line.trimEnd()).filter(Boolean).join('\n').replace(/\0/g, '\n');
}

const read = new Map<string, string>();

/**
 * A source file as the tests that read the app's own code see it: without its comments and blank lines, so a test
 * holds what the code does and never what a comment says. Any other file comes back as it is.
 */
export function readCode(path: string | URL): string {
  const file = String(path);
  let code = read.get(file);
  if (code === undefined) {
    const text = readFileSync(path, 'utf8');
    code = /\.(tsx?|m?js|css)$/.test(file) ? withoutComments(file, text) : text;
    read.set(file, code);
  }
  return code;
}

/** Whether the code of the file matches `pattern`; a file whose whole text doesn't is not read further. */
export function codeMatches(path: string, pattern: RegExp): boolean {
  return pattern.test(readFileSync(path, 'utf8')) && pattern.test(readCode(path));
}
