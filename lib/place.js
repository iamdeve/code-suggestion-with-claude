'use strict';
// Makes a raw answer fit the cursor: indentation, new lines, and text that is already in the file.
// Pure logic, no VS Code dependency.

const SLASH_COMMENTS = new Set(
  ('javascript javascriptreact typescript typescriptreact java c cpp csharp go rust swift kotlin dart php scala less scss ' +
    'objective-c objective-cpp groovy jsonc vue svelte solidity zig proto3').split(' ')
);
const HASH_COMMENTS = new Set(
  ('python ruby shellscript yaml perl r dockerfile makefile toml properties elixir powershell coffeescript julia graphql ' +
    'terraform php').split(' ')
);
const DASH_COMMENTS = new Set(['sql', 'lua', 'haskell']);
const PROSE =
  /^(sure|based on|looking at|here(['’]s| is| are)|the (cursor|code|user|completion)|i(['’]ll| will| need| can| think)|since|to complete|note)\b(?!\s*[=.(])/i;

const splitLines = (s) => String(s || '').split(/\r?\n/);
const isBlank = (s) => s.trim() === '';

// ---- cursor situation ----

// Where a trailing comment starts, or -1.
function commentStart(line, languageId) {
  const code = stripStrings(line);
  const at = (re) => {
    const m = code.match(re);
    return m ? m.index + m[1].length : -1;
  };
  const block = at(/()\/\*[^]*\*\/\s*$/);
  if (block >= 0) return block;
  if (/-->\s*$/.test(code)) return Math.max(0, code.indexOf('<!--'));
  if (/\*\/\s*$/.test(code)) return 0; // last line of a longer comment
  let found = -1;
  if (SLASH_COMMENTS.has(languageId)) found = at(/(^|\s)\/\//);
  if (found < 0 && HASH_COMMENTS.has(languageId)) found = at(/(^|\s)#/);
  if (found < 0 && DASH_COMMENTS.has(languageId)) found = at(/(^|\s)--/);
  return found;
}

const endsWithComment = (line, languageId) => commentStart(line, languageId) >= 0;

function withoutComment(line, languageId) {
  const at = commentStart(line, languageId);
  return at < 0 ? line : line.slice(0, at);
}

function opensBlock(line, languageId) {
  const t = withoutComment(line, languageId).trim();
  if (languageId === 'python') {
    return /^(async|def|class|if|elif|else|for|while|try|except|finally|with|match|case)\b.*:$/.test(t);
  }
  return t.endsWith('{');
}

/**
 * Where the cursor is:
 * 'blank'   an empty line: whole statements go here
 * 'newline' the end of a comment or of a line that opens a block: code belongs on the next line
 * 'inline'  inside a line: only the missing part goes here
 */
function cursorSpot(prefix, suffix, languageId) {
  const before = splitLines(prefix).pop();
  const after = splitLines(suffix)[0];
  let kind = 'inline';
  if (isBlank(before) && isBlank(after)) kind = 'blank';
  else if (isBlank(after) && (endsWithComment(before, languageId) || opensBlock(before, languageId))) kind = 'newline';
  return { kind, before, after };
}

// ---- brackets ----

// Blanks out string contents (same length), so brackets and comment marks inside strings are not counted.
function stripStrings(text) {
  return String(text).replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, (m) => m[0] + m.slice(1, -1).replace(/[^\n]/g, ' ') + m[0]);
}

function brackets(text) {
  let open = 0;
  let unmatched = 0;
  for (const ch of stripStrings(text)) {
    if ('([{'.includes(ch)) open++;
    else if (')]}'.includes(ch)) {
      if (open) open--;
      else unmatched++;
    }
  }
  return { open, unmatched };
}

// How many brackets and quotes are left without a partner.
function unbalanced(text) {
  const { open, unmatched } = brackets(text);
  const quotes = stripStrings(text)
    .replace(/"\s*"|'\s*'|`\s*`/g, '')
    .replace(/(\w)'(?=\w)/g, '$1') // an apostrophe, as in "don't"
    .match(/["'`]/g);
  return open + unmatched + (quotes ? quotes.length : 0);
}

const count = (text, re) => (text.match(re) || []).length;
const closesExtraTag = (text) => count(text, /<\/[\w.:-]*>/g) > count(text, /<[A-Za-z][^<>]*>/g) - count(text, /<[A-Za-z][^<>]*\/>/g);
const closesExtraAngle = (text) => count(text, /[^\s=-]>/g) + (text[0] === '>' ? 1 : 0) > count(text, /<(?=[\w/[{(])/g);

// ---- repeated text ----

// Numbers, true, null and units are often repeated on purpose: `rgba(0, 0, 0)`.
const hasName = (part) =>
  (part.match(/(?:^|[^\w$#])[A-Za-z_$][\w$]*/g) || []).some((w) => !/^\W?(true|false|null|undefined|None|True|False|nil)$/.test(w));

// The end of `before` that `text` starts with, when it is a real repeat and not a coincidence.
function repeatedStart(before, text, after) {
  for (let k = Math.min(before.length, text.length); k > 0; k--) {
    const part = text.slice(0, k);
    if (!before.endsWith(part)) continue;
    const prev = before[before.length - k - 1] || '';
    if (/^[\w$]/.test(part) && /[\w$#]/.test(prev)) continue;
    const quote = /^("{3}|'{3}|["'`])$/.test(part) && after.startsWith(part);
    const mark = /^(\.|\.\.\.|=>|#|@|<)$/.test(part);
    if (hasName(part) || isBlank(part) || /^[^\w"'`]+\s$/.test(part) || quote || mark) return k;
  }
  return 0;
}

// Versions of `text` with its end dropped, where the rest of the cursor line already has that end. Longest first.
function withoutRepeatedEnd(text, after) {
  const rest = after.trimEnd();
  const full = text.trimEnd();
  const out = [];
  for (let k = Math.min(rest.length, full.length); k > 0; k--) {
    const part = rest.slice(0, k);
    if (isBlank(part) || !full.endsWith(part)) continue;
    const kept = full.slice(0, -k);
    if (/^\w/.test(part) && /\w$/.test(kept)) continue;
    if (/\w$/.test(part) && /^\w/.test(rest.slice(k))) continue;
    if (part.startsWith('</') && !closesExtraTag(full)) continue;
    if (part.startsWith('>') && !closesExtraAngle(full)) continue;
    out.push({ text: kept, weak: /\w/.test(part) && !hasName(part) });
  }
  return out;
}

// `setA] = useState(0);` typed inside `[a, |]`: stop at the bracket that is already there.
function upToExtraCloser(text, after) {
  const code = stripStrings(text);
  const closer = after.trimStart()[0];
  let open = 0;
  for (let i = 0; i < code.length; i++) {
    if ('([{'.includes(code[i])) open++;
    else if (')]}'.includes(code[i]) && --open < 0) return code[i] === closer ? text.slice(0, i) : null;
  }
  return null;
}

// Tries the answer as it is and without the parts the line already has, and keeps the version that leaves
// the line balanced. When several do, the one without the repeat wins.
function fitLine(text, before, after) {
  const k = repeatedStart(before, text, after);
  const typed = before.trim();
  const wholeLine = k > 0 && text.slice(0, k).trim() === typed && /\S\s+\S/.test(typed);
  const starts = [];
  if (k) starts.push({ text: text.slice(k), rank: 0 });
  if (!wholeLine) starts.push({ text, rank: 2 });
  let best = null;
  const offer = (candidate, rank) => {
    const left = unbalanced(before + candidate + after);
    if (!best || left < best.left || (left === best.left && rank < best.rank)) best = { text: candidate, left, rank };
  };
  for (const s of starts) {
    if (!isBlank(after)) {
      for (const e of withoutRepeatedEnd(s.text, after)) offer(e.text, s.rank + (e.weak ? 5 : 0));
      const short = upToExtraCloser(s.text, after);
      if (short !== null) offer(short, s.rank + 6);
    }
    offer(s.text, s.rank + 1);
  }
  return best;
}

const nextCodeLines = (suffix) => splitLines(suffix).slice(1).filter((l) => !isBlank(l));

// Closing brackets at the end that the lines below the cursor already have.
function dropRepeatedClosers(lines, suffix) {
  const next = nextCodeLines(suffix);
  for (let k = Math.min(next.length, lines.length); k > 0; k--) {
    const tail = lines.slice(-k);
    if (!tail.every((l, i) => /^[)\]}]+[;,]?$/.test(l.trim()) && l.trim() === next[i].trim())) continue;
    if (brackets(lines.join('\n')).unmatched >= brackets(tail.join('\n')).unmatched) return lines.slice(0, -k);
  }
  return lines;
}

// Whole lines at the end that already follow the cursor, at the same indentation.
function dropRepeatedLines(lines, suffix) {
  const next = nextCodeLines(suffix).map((l) => l.trimEnd());
  const open = brackets(lines.join('\n')).open;
  for (let k = Math.min(next.length, lines.length); k > 0; k--) {
    if (!lines.slice(-k).every((l, i) => l.trimEnd() === next[i])) continue;
    if (closesExtraTag(lines.slice(-k).join('\n')) && !closesExtraTag(lines.join('\n'))) continue;
    if (brackets(lines.slice(0, -k).join('\n')).open <= open) return lines.slice(0, -k);
  }
  return lines;
}

// ---- indentation ----

function width(line, tabSize) {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += tabSize - (n % tabSize);
    else break;
  }
  return n;
}

function indentText(n, { tabSize, insertSpaces }) {
  if (insertSpaces) return ' '.repeat(n);
  return '\t'.repeat(Math.floor(n / tabSize)) + ' '.repeat(n % tabSize);
}

const shift = (line, by, opt) =>
  isBlank(line) ? '' : indentText(Math.max(0, width(line, opt.tabSize) + by), opt) + line.trimStart();

// The first line often lost its indentation while the others kept theirs. Tells whether the others are already
// where they belong in the file (true) or start from column 0 and have to move along (false).
function restIsPlaced(lines, target, opt) {
  const rest = lines.slice(1).filter((l) => !isBlank(l));
  if (!rest.length) return true;
  const next = width(rest[0], opt.tabSize);
  const code = withoutComment(lines[0], opt.languageId).trim();
  const second = rest[0].trim();
  const goesOn =
    /([([{:]|=>)$/.test(code) ||
    brackets(code).open > 0 ||
    (/^- /.test(code) && !/^- /.test(second)) || // the rest of a list item, not the next item
    (!/[;}]$/.test(code) && /^(\.|\?|:|[+*/|&=])(?![/*])/.test(second)); // a chained line, not a comment
  if (goesOn) {
    if (next <= target) return false;
    const least = Math.min(...rest.map((l) => width(l, opt.tabSize)));
    return least >= target || opt.languageId === 'python' || brackets(lines.join('\n')).unmatched > 0;
  }
  // A line that leaves the block, such as `else:` or `}`, sits left of the cursor on purpose.
  return next >= target || /^([)\]}]|@|(else|elif|except|finally|case|end|def|class|async def)\b)/.test(rest[0].trim());
}

function indentTo(lines, target, opt) {
  const first = width(lines[0], opt.tabSize);
  const by = first > 0 ? target - first : restIsPlaced(lines, target, opt) ? 0 : target;
  return lines.map((l, i) => (i === 0 ? indentText(target, opt) + l.trimStart() : shift(l, by, opt)));
}

// ---- raw answer ----

function extractCode(raw, languageId) {
  let text = String(raw || '').replace(/\r\n/g, '\n');
  const start = text.lastIndexOf('<completion>');
  const tagged = start >= 0;
  if (tagged) {
    text = text.slice(start + '<completion>'.length).replace(/<\/completion>[\s\S]*$/, '');
    // Tags on their own lines: those two line breaks belong to the tags, not to the code.
    const inner = text.match(/^[ \t]*\n([\s\S]*)\n[ \t]*$/);
    if (inner) text = inner[1];
  }
  const whole = text.trim().match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
  if (whole) return whole[1];
  if (tagged || !PROSE.test(text.trim()) || ['markdown', 'plaintext'].includes(languageId)) return text;
  // An explanation instead of code: keep only the code that follows it, if any.
  const inner = text.match(/```[^\n]*\n([\s\S]*?)\n?```/);
  if (inner) return inner[1];
  const gap = text.trim().indexOf('\n\n');
  return gap < 0 ? '' : text.trim().slice(gap + 2);
}

const dropBlankEdges = (text) => text.replace(/^(?:[ \t]*\n)+/, '').trimEnd();

/** The text to insert at the cursor, or '' when nothing useful is left. */
function placeSuggestion(raw, { prefix, suffix = '', languageId = '', maxLines, tabSize = 2, insertSpaces = true }) {
  const opt = { tabSize, insertSpaces, languageId };
  const { kind, before, after } = cursorSpot(prefix, suffix, languageId);
  const text = extractCode(raw, languageId);
  if (isBlank(text)) return '';
  const lineIndent = width(before, tabSize);
  const finish = (lines) => dropRepeatedLines(lines, suffix).slice(0, maxLines);
  // Whole lines, with the first one at column `target` (null: leave the answer's own indentation).
  const block = (body, target) => {
    let lines = dropBlankEdges(body).split('\n');
    if (!isBlank(before) && lines[0].trim() === before.trim()) lines = dropBlankEdges(lines.slice(1).join('\n')).split('\n');
    lines = dropRepeatedClosers(lines, suffix);
    if (isBlank(lines.join(''))) return '';
    return finish(target === null ? lines : indentTo(lines, target, opt)).join('\n').trimEnd();
  };

  if (kind === 'blank') {
    if (lineIndent) return block(text, lineIndent).trimStart();
    // Column 0 says nothing about the level, unless the line above opens a block and the answer has no indent.
    const above = splitLines(prefix).filter((l) => !isBlank(l)).pop() || '';
    const inside = opensBlock(above, languageId) && width(dropBlankEdges(text), tabSize) === 0;
    return block(text, inside ? width(above, tabSize) + tabSize : null);
  }

  if (kind === 'newline') {
    const typed = before.trim();
    const answer = text.trimStart();
    const opens = opensBlock(before, languageId);
    const target = opens ? lineIndent + tabSize : lineIndent;
    if (endsWithComment(before, languageId) && answer.startsWith(typed)) {
      // The answer finishes the comment first: that part stays on the comment's line.
      const [head, ...rest] = answer.slice(typed.length).split('\n');
      const below = rest.length ? block(rest.join('\n'), target) : '';
      const ending = isBlank(head) ? '' : (before.endsWith(' ') ? head.trimStart() : head).trimEnd();
      return ending + (below && `\n${below}`);
    }
    const body = block(opens && answer.startsWith(typed) ? answer.slice(typed.length) : text, target);
    return body && `\n${body}`;
  }

  // Between `{` and `}`, or an opening and a closing tag: a longer body gets its own lines.
  const open = before.trimEnd();
  const pair = (/(^|[^=$])\{$/.test(open) && /^\s*\}/.test(after)) || (/<[A-Za-z][^<>]*>$/.test(open) && /^\s*<\//.test(after));
  if (pair && (text.trim().includes('\n') || /^(\s*\n|\t| {2})/.test(text))) {
    const body = block(fitLine(text.trimEnd(), before, after).text, lineIndent + tabSize);
    return body && `\n${body}\n${indentText(lineIndent, opt)}`;
  }

  const atEnd = isBlank(after);
  let fit = fitLine(atEnd || /^\s/.test(after) ? text.trimEnd() : text.replace(/\s*\n\s*$/, ''), before, after);
  if (!atEnd && fit.text.includes('\n') && fit.left > unbalanced(before + after)) {
    // The answer ran on into code that is already there: its first line may still be right.
    fit = fitLine(text.trim().split('\n')[0], before, after);
    if (fit.left > unbalanced(before + after)) return '';
  }
  let lines = fit.text.split('\n');
  if (lines.length > 1) {
    if (atEnd) lines = dropRepeatedClosers(lines, suffix);
    const placed = indentTo([before.trimStart() + lines[0], ...lines.slice(1)], lineIndent, opt);
    lines = [lines[0], ...placed.slice(1)];
    if (atEnd) lines = finish(lines);
    else if (lines.length > maxLines) return ''; // half of it would break the code after the cursor
  }
  const out = lines.join('\n');
  if (isBlank(out)) return '';
  return atEnd ? out.trimEnd() : out;
}

module.exports = { cursorSpot, placeSuggestion };
