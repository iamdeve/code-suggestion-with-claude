'use strict';
// Lists the names in a file: functions, classes, types and variables with their signatures, and its imports.
// A text scan, not a parser: unusual code may be missed. The values of variables and defaults are never returned.

const JS = new Set(['javascript', 'javascriptreact', 'typescript', 'typescriptreact']);
const MAX_ITEM = 500;
const MAX_LINE = 5000;
const OPEN = { '(': ')', '[': ']', '{': '}' };

const isPython = (languageId) => languageId === 'python';
const isSupported = (languageId) => JS.has(languageId) || isPython(languageId);

// ---------- comments and strings ----------

function endOfQuoted(text, i) {
  const q = text[i];
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\') j += text[j + 1] === '\r' && text[j + 2] === '\n' ? 2 : 1;
    else if (text[j] === q) return j + 1;
    else if (text[j] === '\n') return -1;
  }
  return -1;
}

function endOfTemplate(text, start) {
  // One entry per open template; the number is the brace depth inside its ${ }, or -1 while in its text.
  const stack = [-1];
  for (let j = start + 1; j < text.length; j++) {
    const ch = text[j];
    const top = stack.length - 1;
    if (ch === '\\') j++;
    else if (stack[top] === -1) {
      if (ch === '`') {
        stack.pop();
        if (!stack.length) return j + 1;
      } else if (ch === '$' && text[j + 1] === '{') {
        stack[top] = 0;
        j++;
      }
    } else if (ch === '`') stack.push(-1);
    else if (ch === '"' || ch === "'") {
      const end = endOfQuoted(text, j);
      if (end > 0) j = end - 1;
    } else if (ch === '{') stack[top]++;
    else if (ch === '}') stack[top] = stack[top] === 0 ? -1 : stack[top] - 1;
  }
  return -1;
}

function endOfRegex(text, i) {
  let inClass = false;
  for (let j = i + 1; j < text.length && text[j] !== '\n'; j++) {
    if (text[j] === '\\') j++;
    else if (text[j] === '[') inClass = true;
    else if (text[j] === ']') inClass = false;
    else if (text[j] === '/' && !inClass) return j + 1;
  }
  return -1;
}

// Same length as the text, so positions match. `code`: comments and string contents are spaces.
// `noComments`: only the comments are.
// After the quote of an unfinished string the rest of the line is spaces in both, except its brackets
// and a comma or semicolon at its end.
function mask(text, languageId) {
  const python = isPython(languageId);
  const code = [];
  const noComments = [];
  const multiline = []; // strings that hold a line end: { start, end }
  const blank = (s) => s.replace(/[^\r\n]/g, ' ');
  let i = 0;
  let last = ''; // last character that is not a space, to tell a regex from a division
  let word = '';
  let unfinishedEnd = 0; // end of the line that holds an unfinished string
  const comment = (end) => {
    const s = blank(text.slice(i, end));
    code.push(s);
    noComments.push(s);
    i = end;
  };
  const string = (end, q) => {
    const isHidden = i < unfinishedEnd;
    if (text.slice(i, end).includes('\n')) multiline.push({ start: i, end });
    code.push(isHidden ? blank(text.slice(i, end)) : q + blank(text.slice(i + q.length, end - q.length)) + q);
    noComments.push(isHidden ? blank(text.slice(i, end)) : text.slice(i, end));
    i = end;
    last = '"';
    word = '';
  };
  const lineEnd = () => {
    const end = text.indexOf('\n', i);
    return end < 0 ? text.length : end;
  };
  while (i < text.length) {
    const ch = text[i];
    if (python) {
      if (ch === '#') {
        comment(lineEnd());
        continue;
      }
      const triple = text.slice(i, i + 3);
      if (triple === '"""' || triple === "'''") {
        let end = text.indexOf(triple, i + 3);
        while (end > 0 && text[end - 1] === '\\') end = text.indexOf(triple, end + 1);
        if (end < 0) comment(text.length);
        else string(end + 3, triple);
        continue;
      }
    } else if (ch === '/') {
      if (text[i + 1] === '/') {
        comment(lineEnd());
        continue;
      }
      if (text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        comment(end < 0 ? text.length : end + 2);
        continue;
      }
      if (!last || '(,=:[!&|?{;+-*%~^'.includes(last) || /^(return|typeof|case|in|of|=>)$/.test(word)) {
        const end = endOfRegex(text, i);
        if (end > 0) {
          string(end, '/');
          continue;
        }
      }
    } else if (ch === '`') {
      const end = endOfTemplate(text, i);
      if (end > 0) string(end, '`');
      else comment(text.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = endOfQuoted(text, i);
      // "'x, b: 'y": the second quote opens a string, so the first one was never closed.
      const isFString = python && /f/i.test(text[i - 1] || '');
      if (end > 0 && (isFString || !/^(?!(?:in|of|instanceof|as|from|if|else|for|and|or|is|not)\b)[\w$]/.test(text.slice(end, end + 12)))) {
        string(end, ch);
        continue;
      }
      unfinishedEnd = lineEnd();
    }
    const isKept = /[()[\]{}\s]/.test(ch) || (/[,;]/.test(ch) && !text.slice(i + 1, unfinishedEnd).trim());
    const shown = i < unfinishedEnd && !isKept ? ' ' : ch;
    code.push(shown);
    noComments.push(shown);
    if (/\S/.test(ch)) {
      word = /[\w$]/.test(ch) ? (/\s/.test(text[i - 1] || ' ') ? ch : word + ch) : ch === '>' && last === '=' ? '=>' : '';
      last = ch;
    }
    i++;
  }
  return { code: code.join(''), noComments: noComments.join(''), multiline };
}

// ---------- small readers over the masked code ----------

function skipSpace(code, i) {
  while (i < code.length && /\s/.test(code[i])) i++;
  return i;
}

// The two characters before i, spaces skipped.
function lastCode(code, start, i) {
  while (i > start && /\s/.test(code[i - 1])) i--;
  return code.slice(Math.max(start, i - 2), i);
}

// For every opening bracket the position of its closing one, 0 when it has none.
function pairBrackets(code) {
  const closes = new Int32Array(code.length);
  let open = [];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (OPEN[ch]) open.push(i);
    else if ((ch === ')' || ch === ']' || ch === '}') && open.length) {
      if (OPEN[code[open[open.length - 1]]] === ch) closes[open.pop()] = i;
      else open = []; // the wrong bracket: everything still open is unfinished
    }
  }
  return closes;
}

// Position of the bracket that closes the one at i, or -1.
const closeOf = (src, i) => src.closes[i] || -1;

function skipGenerics(code, i) {
  if (code[i] !== '<') return i;
  const stack = [];
  for (let j = i; j < code.length && j < i + 500; j++) {
    const ch = code[j];
    const top = stack[stack.length - 1];
    if (ch === '<') stack.push('>');
    else if (OPEN[ch]) stack.push(OPEN[ch]);
    else if (ch === '>') {
      if (code[j - 1] === '=' || top !== '>') continue;
      stack.pop();
      if (!stack.length) return j + 1;
    } else if (/[)\]}]/.test(ch) ? stack.pop() !== ch : ch === ';' && top === '>') return i;
  }
  return i;
}

// Whether other code starts at i, so that an unfinished type above it has ended.
function startsStatement(code, i) {
  const statement =
    /@|(?:const|var|function|class|enum|export|return|throw|if|for|while|do|switch|try|delete)\b|(?:let|interface|type|namespace|declare|async|await|import)\s+[\w$*{['"`]|abstract\s+class\b|(?!(?:import|new|typeof)\b)[\w$.]+\s*(?:\(|=(?!>))/y;
  statement.lastIndex = i;
  return statement.test(code);
}

// Whether a type cannot go on from `from` to `to`, the next text after it.
function isCutOff(code, from, to) {
  const gap = code.slice(from, to);
  return gap.includes('\n') && (/\n\r?\n/.test(gap) || startsStatement(code, to));
}

function tidy(s) {
  const strings = [];
  const one = s
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, (q) => (strings.push(q), '\0'))
    .replace(/\s+/g, ' ')
    .replace(/([([]) /g, '$1')
    .replace(/,? ([)\]])/g, '$1')
    .trim()
    .replace(/,$/, '')
    .replace(/\0/g, () => strings.shift());
  return one.length > MAX_ITEM ? one.slice(0, MAX_ITEM) + '…' : one;
}

// The string at i of the masked code, '' when there is none.
function stringAt(code, i) {
  if (!/['"`]/.test(code[i])) return '';
  const string = /("""|'''|["'`])\s*\1/y;
  string.lastIndex = i;
  const m = string.exec(code);
  return m ? m[0] : '';
}

// End of the default value that starts at i: the comma after it, or the end of the list.
function skipDefault(src, i, end, languageId) {
  const { code } = src;
  const python = isPython(languageId);
  let lambdas = 0;
  while (i < end) {
    const ch = code[i];
    if (/[)\]}]/.test(ch) || (ch === ',' && !lambdas)) return i;
    if (python && ch === 'l' && /^lambda\b/.test(code.slice(i, i + 7)) && !/\w/.test(code[i - 1])) lambdas++;
    else if (ch === ':' && lambdas) lambdas--;
    let next = i + 1;
    if (OPEN[ch]) next = closeOf(src, i) + 1 || end;
    // "Map<a, b>" but not "a < b" or "1 << 2".
    else if (!python && ch === '<' && code[i - 1] !== '<' && code[i + 1] !== '<' && (/[\w$]/.test(code[i - 1]) || /[^\s=]/.test(code[i + 1]))) next = Math.max(next, skipGenerics(code, i));
    i = next;
  }
  return end;
}

// What a class extends, between start and end. Brackets that hold more than names become "…": "make('x', 1)" -> "make(…)".
function headingText(src, start, end) {
  const { code } = src;
  const names = /^(?:\s*(?!(?:true|false|null|undefined)\b)[A-Za-z_$][\w$.]*\s*(?:,|$))*$/;
  let out = '';
  let from = start;
  for (let i = start; i < end; i++) {
    if (code[i] !== '(' && code[i] !== '[') continue;
    const close = closeOf(src, i);
    if (close < 0 || close >= end) return `${out}${typeText(src, from, i)}${code[i]}…`;
    const isType = code.startsWith('=>', skipSpace(code, close + 1));
    const inside = code.slice(i + 1, close);
    // "T['id']" is a key of a type.
    const isPlain = code[i] === '[' ? !/(?:^|[^\w$])\d/.test(inside) : names.test(inside);
    if (!isType && !isPlain) {
      out += `${typeText(src, from, i)}${code[i]}…${code[close]}`;
      from = close + 1;
    }
    i = close;
  }
  return out + typeText(src, from, end);
}

// The type between start and end with its literal texts. Default values and the arguments of calls are left out.
function typeText(src, start, end, languageId) {
  const { code, noComments } = src;
  let out = '';
  let typeParamsEnd = start; // "=" up to here is the default of a type parameter, which is a type
  for (let i = start; i < end; ) {
    const ch = code[i];
    if (ch === '<' && i >= typeParamsEnd) {
      const close = skipGenerics(code, i);
      if (i === start || code[close] === '(') typeParamsEnd = close;
    }
    const string = stringAt(code, i);
    if (string) {
      out += string[0] === '`' && /[\w$]/.test(code[i - 1]) ? '…' : noComments.slice(i, i + string.length);
      i += string.length;
      continue;
    }
    if (ch === '=' && code[i + 1] !== '>' && i >= typeParamsEnd) {
      out = `${out.trimEnd()} = …`;
      i = skipDefault(src, i + 1, end, languageId);
      continue;
    }
    const called = ch === '(' && /([\w$]+)\s*$/.exec(code.slice(Math.max(start, i - 40), i));
    if (called && !/^(?:extends|is|keyof|readonly|import)$/.test(called[1])) {
      const close = closeOf(src, i);
      if (close < 0 || close >= end) return `${out}(…`;
      const isEmpty = skipSpace(code, i + 1) === close;
      out += `(${isEmpty ? '' : isPython(languageId) ? '…' : readParams(src, i + 1, close, languageId)})`;
      i = close + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// The parameters between start and end: "a: 'x' = 'y', { c = 1 }" -> "a: 'x' = …, { c = … }".
// Strings that are not part of a type become "…".
function readParams(src, start, end, languageId, hasTypes = true) {
  const { code } = src;
  let out = '';
  let param = '';
  let depth = 0;
  for (let i = start; i < end; ) {
    const ch = code[i];
    const string = stringAt(code, i);
    if (string) {
      param += '…';
      i += string.length;
    } else if (ch === '=' && code[i + 1] !== '>') {
      param = `${param.trimEnd()} = …`;
      i = skipDefault(src, i + 1, end, languageId);
    } else if (ch === ',' && !depth) {
      out += `${param},`;
      param = '';
      i++;
    } else if (ch === '@' && !depth) {
      const decorator = /@[\w$.]+/y;
      decorator.lastIndex = i;
      const m = decorator.exec(code);
      const at = i + (m ? m[0].length : 1);
      const close = code[at] === '(' ? closeOf(src, at) : -1;
      out += param + code.slice(i, at) + (close < 0 ? '' : skipSpace(code, at + 1) === close ? '()' : '(…)');
      param = '';
      i = close < 0 ? at : close + 1;
    } else if (ch === ':' && !depth && hasTypes && /^(?:(?:public|private|protected|readonly|override)\s+)*(?:\.\.\.|\*{0,2})[\w$]+\s*\??$|[}\]]\s*\??$/.test(param.trim())) {
      let to = i + 1;
      while (to < end && !(code[to] === ',' || (code[to] === '=' && code[to + 1] !== '>'))) {
        to = OPEN[code[to]] ? closeOf(src, to) + 1 || end : Math.max(to + 1, skipGenerics(code, to));
      }
      to = Math.min(to, end);
      param += `:${typeText(src, i + 1, to, languageId)}`;
      i = to;
    } else {
      if (OPEN[ch]) depth++;
      else if (/[)\]}]/.test(ch)) depth--;
      param += ch;
      i++;
    }
  }
  return out + param;
}

const STATEMENTS = /=(?!>)|\b(?:return|const|let|var|throw)\s+[\w$('"`[{]/;

// Whether the braces at i, where a return type may stand, are the function's body.
function isBody(src, i) {
  const { code } = src;
  const close = closeOf(src, i);
  if (close < 0 || STATEMENTS.test(code.slice(i, close))) return true;
  const next = skipSpace(code, close + 1);
  return !(/[[;,)]/.test(code[close + 1] || '') || /[{|&>]/.test(code[next] || '') || code.startsWith('=>', next));
}

// Reads a TypeScript type at i. Stops where the type ends.
function readType(src, i, { stopAtArrow, isReturn } = {}) {
  const { code } = src;
  const start = skipSpace(code, i);
  if (isCutOff(code, i, start)) return { text: '', end: i };
  let j = start;
  while (j < code.length && j < start + 2000) {
    const ch = code[j];
    if (ch === '{' && j > start && !/(?:[|&:<,(]|=>)\s*$/.test(code.slice(Math.max(start, j - 20), j))) break;
    if (ch === '{' && isReturn && isBody(src, j)) break;
    if (OPEN[ch]) {
      const end = closeOf(src, j);
      if (end < 0) break;
      j = end + 1;
    } else if (ch === '<') {
      const end = skipGenerics(code, j);
      j = end > j && !(isReturn && STATEMENTS.test(code.slice(j, end))) ? end : j + 1;
    } else if (ch === '=' && code[j + 1] === '>') {
      if (stopAtArrow) break;
      j += 2;
    } else if (ch === '\n') {
      // A union may go on: "| 'a'" on the next line.
      const next = skipSpace(code, j);
      const goesOn = /(?:[|&]|=>)\s*$/.test(code.slice(Math.max(start, j - 40), j)) || (/[|&]/.test(code[next] || '') && code[next + 1] !== code[next]);
      if (!goesOn || isCutOff(code, j, next)) break;
      j = next;
    } else if (/[;,=)\]}]/.test(ch)) break;
    else j++;
  }
  const text = tidy(typeText(src, start, j));
  return { text: text && `: ${text}`, end: j };
}

// "(a, b): T" for the parameters that open at i, or null.
function readSignature(src, i, isArrow) {
  const { code } = src;
  let j = skipSpace(code, skipGenerics(code, i));
  if (code[j] !== '(') return null;
  const close = closeOf(src, j);
  if (close < 0) return null;
  let sig = `(${tidy(readParams(src, j + 1, close))})`;
  let end = close + 1;
  j = skipSpace(code, end);
  if (code[j] === ':') {
    const type = readType(src, j + 1, { stopAtArrow: isArrow, isReturn: !isArrow });
    sig += type.text;
    end = type.end;
  }
  return { sig, end };
}

// The signature when the value at i is a function, or null.
function readFunctionValue(src, i) {
  const { code } = src;
  let j = skipSpace(code, i);
  const head = /(?:async\b\s*)?(?:function\b\s*\*?\s*[\w$]*)?/y;
  head.lastIndex = j;
  const [start] = head.exec(code);
  const isFunction = /function/.test(start);
  const isAsync = /^async/.test(start);
  j = skipSpace(code, head.lastIndex);
  const single = /([\w$]+)\s*=>/y;
  single.lastIndex = j;
  const m = !isFunction && single.exec(code);
  if (m) return { sig: `(${m[1]})`, isAsync };
  const s = readSignature(src, j, !isFunction);
  if (!s) return null;
  return isFunction || code.startsWith('=>', skipSpace(code, s.end)) ? { sig: s.sig, isAsync } : null;
}

function endOfStatement(src, i, end, stop) {
  const { code } = src;
  while (i < end) {
    if (stop.test(code[i])) return i;
    const close = OPEN[code[i]] ? closeOf(src, i) : -1;
    i = close > 0 ? close + 1 : i + 1;
  }
  return end;
}

// Names of an object's entries, with parameters for functions.
function readObject(src, open) {
  const { code } = src;
  const close = closeOf(src, open);
  if (close < 0) return [];
  const entries = [];
  const entry = /(async\s+)?\*?\s*([\w$]+)\s*(?=[(:,}])/y;
  for (let i = open + 1; i < close; i = endOfStatement(src, i, close, /,/) + 1) {
    entry.lastIndex = skipSpace(code, i);
    const m = entry.exec(code);
    if (!m) continue;
    const at = entry.lastIndex;
    const method = code[at] === '(' ? readSignature(src, at) : null;
    const fn = method ? { sig: method.sig, isAsync: m[1] } : code[at] === ':' ? readFunctionValue(src, at + 1) : null;
    const local = code[at] === ':' ? /^\s*([\w$]+)\s*$/.exec(code.slice(at + 1, endOfStatement(src, at + 1, close, /,/))) : null;
    const text = fn ? `${fn.isAsync ? 'async ' : ''}${m[2]}${fn.sig}` : m[2];
    entries.push({ name: m[2], text, local: local && /^[A-Za-z_$]/.test(local[1]) ? local[1] : m[2] });
  }
  return entries;
}

function readMembers(src, start, end) {
  const { code } = src;
  const members = [];
  const accessors = new Map();
  const member =
    /((?:(?:public|private|protected|static|readonly|abstract|override|async|declare|accessor|get|set)\s+(?=[\w$#*]))*)(\*?)\s*(#?[\w$]+)[?!]?\s*/y;
  let i = start;
  while (i < end) {
    i = skipSpace(code, i);
    if (i >= end) break;
    // The line above is not finished: this is still its value, not a member.
    if (/[=+\-*%&|^?:,.]$|=>$/.test(lastCode(code, start, i))) {
      i = endOfStatement(src, i, end, /[;\n]/) + 1;
      continue;
    }
    const decorator = /@[\w$.]+\s*/y;
    decorator.lastIndex = i;
    if (decorator.test(code)) {
      i = decorator.lastIndex;
      if (code[i] === '(') i = Math.max(i, closeOf(src, i)) + 1;
      continue;
    }
    member.lastIndex = i;
    const m = member.exec(code);
    if (!m) {
      i = endOfStatement(src, i, end, /[;\n]/) + 1;
      continue;
    }
    const at = member.lastIndex;
    const isStatic = /\bstatic\b/.test(m[1]);
    const add = (rest, isAsync) => {
      const prefix = (isStatic ? 'static ' : '') + (isAsync ? `async ${m[2]}` : '');
      members.push({ name: m[3], start: i, text: prefix + m[3] + rest, isPrivate: m[3][0] === '#' || /\bprivate\b/.test(m[1]) });
    };
    const method = code[at] === '(' || code[at] === '<' ? readSignature(src, at) : null;
    if (method) {
      const accessor = /\b[gs]et\b/.exec(m[1]);
      if (accessor) {
        // Used like a field. The getter's type wins over the setter's.
        const id = `${isStatic} ${m[3]}`;
        const isGetter = accessor[0] === 'get';
        if (isGetter && accessors.has(id)) members.splice(members.indexOf(accessors.get(id)), 1);
        if (isGetter || !accessors.has(id)) {
          add(isGetter ? method.sig.replace(/^\(\)/, '') : (/^\([^:]*(: .*)\)$/.exec(method.sig) || ['', ''])[1]);
          accessors.set(id, members[members.length - 1]);
        }
      } else if (m[3] !== 'constructor') add(method.sig, /\basync\b/.test(m[1]));
      const body = skipSpace(code, method.end);
      if (code[body] === '{') {
        const close = closeOf(src, body);
        i = close < 0 ? end : close + 1;
        continue;
      }
      i = method.end;
    } else {
      const type = code[at] === ':' ? readType(src, at + 1) : null;
      const eq = type ? type.end : at;
      const fn = code[eq] === '=' ? readFunctionValue(src, eq + 1) : null;
      add(fn ? fn.sig : type ? type.text : '', fn && fn.isAsync);
      if (type) i = eq;
    }
    i = endOfStatement(src, i, end, /[;\n]/) + 1;
  }
  return members;
}

function addAssigned(code, start, end, pattern, members) {
  const known = new Set(members.map((m) => m.name));
  for (const m of code.slice(start, end).matchAll(pattern)) {
    if (known.has(m[1])) continue;
    known.add(m[1]);
    members.push({ name: m[1], start: start + m.index, text: m[1], isPrivate: m[1].startsWith('__') });
  }
}

// ---------- JavaScript and TypeScript ----------

function typeBody(noComments, start, end) {
  const lines = noComments.slice(start, end).split('\n').map((l) => l.trim()).filter(Boolean);
  const joined = lines
    .map((l, i) => (i === lines.length - 1 || /[;,{(|&=<?:]$/.test(l) || /^[}|&)?:>]/.test(lines[i + 1]) ? l : `${l};`))
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/;$/, '');
  return joined.length > MAX_ITEM ? joined.slice(0, MAX_ITEM) + '…' : joined;
}

function endOfAlias(src, i) {
  const { code } = src;
  let j = i;
  while (j < code.length) {
    if (code[j] === ';' || (code[j] === '=' && code[j + 1] !== '>')) return j;
    if (code[j] === '\n') {
      const next = skipSpace(code, j);
      const isOpen = /[|&=?:]\s*$/.test(code.slice(Math.max(i - 1, j - 40), j)) && !isCutOff(code, j, next);
      if (!isOpen && !/[|&?:]/.test(code[next] || '')) return j;
      j = next;
      continue;
    }
    const close = OPEN[code[j]] ? closeOf(src, j) : -1;
    j = close > 0 ? close + 1 : Math.max(j + 1, skipGenerics(code, j));
  }
  return j;
}

// Whether the heading of a class goes on at `to`, the first text after the line end at `from`.
function headingGoesOn(code, from, to) {
  if (/^(?:[{,<.]|(?:extends|implements)\b)/.test(code.slice(to, to + 12))) return true;
  if (!/(?:\b(?:extends|implements)|,)\s*$/.test(code.slice(Math.max(0, from - 40), from))) return false;
  const call = /(?!(?:if|for|while|switch|return|throw|await|delete)\b)[\w$.]+\s*\(/y;
  call.lastIndex = to;
  return call.test(code) || !isCutOff(code, from, to);
}

// The "{" of the class body, after a heading that may hold brackets of its own, or -1.
function classBody(src, i) {
  const { code } = src;
  for (let steps = 0; steps < 300 && i < code.length; steps++) {
    if (code[i] === '{') return i;
    if (/[;})\]]/.test(code[i])) return -1;
    if (code[i] === '\n') {
      const next = skipSpace(code, i);
      if (!headingGoesOn(code, i, next)) return -1;
      i = next;
      continue;
    }
    i = OPEN[code[i]] ? closeOf(src, i) + 1 || i + 1 : Math.max(i + 1, skipGenerics(code, i));
  }
  return -1;
}

// Where a class without its closing bracket is taken to end.
function nextClass(code, i) {
  const next = /\bclass\s+[\w$]/g;
  next.lastIndex = i;
  const m = next.exec(code);
  return m ? code.lastIndexOf('\n', m.index) + 1 || m.index : code.length;
}

function readJsDeclaration(src, word, at) {
  const { code, noComments } = src;
  const after = at + word.length;
  const before = code.slice(Math.max(0, at - 200), at).split('\n').pop();
  if (/[.\w$]$/.test(before)) return null;
  const item = { start: at, isExported: /\bexport\s/.test(before), isDefault: /\bdefault\s/.test(before) };
  const name = (pattern) => {
    pattern.lastIndex = after;
    const m = pattern.exec(code);
    return m && { m, end: pattern.lastIndex };
  };

  if (word === 'function') {
    const n = name(/\s*(?:\*\s*)?([\w$]+)\s*/y);
    const s = n && readSignature(src, n.end);
    if (!s) return null;
    return Object.assign(item, { name: n.m[1], text: `${/\basync\s+$/.test(before) ? 'async ' : ''}function ${n.m[1]}${s.sig}` });
  }
  if (word === 'class') {
    const n = name(/\s+([\w$]+)/y);
    const open = n ? classBody(src, n.end) : -1;
    if (open < 0) return null;
    const close = closeOf(src, open);
    const end = close < 0 ? nextClass(code, open + 1) : close;
    const heading = headingText(src, n.end, open);
    const members = readMembers(src, open + 1, end);
    addAssigned(code, open + 1, end, /\bthis\.([\w$]+)\s*=(?![=>])/g, members);
    return Object.assign(item, { name: n.m[1], text: tidy(`class ${n.m[1]}${heading}`), members });
  }
  if (word === 'interface') {
    const n = name(/\s+([\w$]+)[^{};]{0,300}\{/y);
    const close = n ? closeOf(src, n.end - 1) : -1;
    return close < 0 ? null : Object.assign(item, { name: n.m[1], text: typeBody(noComments, at, close + 1) });
  }
  if (word === 'type') {
    const n = /^\s*(export\s+)?(declare\s+)?$/.test(before) && name(/\s+([\w$]+)\s*(?:<[^=;]{0,300}>\s*)?=/y);
    return n ? Object.assign(item, { name: n.m[1], text: typeBody(noComments, at, endOfAlias(src, n.end)) }) : null;
  }
  if (word === 'enum') {
    const n = name(/\s+([\w$]+)\s*(?=\{)/y);
    const close = n ? closeOf(src, n.end) : -1;
    if (close < 0) return null;
    const members = readParams(src, n.end + 1, close, '', false).replace(/ = …/g, '');
    return Object.assign(item, { name: n.m[1], text: `enum ${n.m[1]} { ${tidy(members)} }` });
  }

  // const, let, var
  if (/\(\s*$/.test(before)) return null; // the variable of a for loop
  const n = name(/\s+([\w$]+|(?=[{[]))\s*!?\s*/y);
  if (!n || n.m[1] === 'enum') return null;
  if (!n.m[1]) {
    const close = closeOf(src, n.end);
    if (close < 0) return null;
    const names = tidy(readParams(src, n.end, close + 1));
    if (/^\s*=\s*(await\s+import|require)\b/.test(code.slice(close + 1, close + 40))) return null; // listed as an import
    return Object.assign(item, { name: '', names: names.match(/[\w$]+/g) || [], text: `${word} ${names}` });
  }
  let end = n.end;
  let text = `${word} ${n.m[1]}`;
  if (code[end] === ':') {
    const type = readType(src, end + 1);
    text += type.text;
    end = type.end;
  }
  if (code[end] === '=') {
    const value = skipSpace(code, end + 1);
    if (/^require\s*\(/.test(code.slice(value, value + 12))) return null;
    const fn = readFunctionValue(src, value);
    if (fn) text += ` = ${fn.isAsync ? 'async ' : ''}${fn.sig} => …`;
    else if (code[value] === '{') {
      const entries = readObject(src, value);
      if (entries.length) text += ` = { ${tidy(entries.map((e) => e.text).join(', '))} }`;
    }
  }
  return Object.assign(item, { name: n.m[1], text });
}

function jsItems(src) {
  const { code } = src;
  const items = [];
  const blocks = [];
  const token = /[{}]|\b(?:function|class|interface|type|enum|const|let|var)\b/g;
  for (let m = token.exec(code); m; m = token.exec(code)) {
    if (m[0] === '{') blocks.push({ start: m.index, end: Infinity });
    else if (m[0] === '}') {
      const block = blocks.pop();
      if (block) block.end = m.index;
    } else {
      const item = readJsDeclaration(src, m[0], m.index);
      if (item) items.push(Object.assign(item, { block: blocks[blocks.length - 1] || null }));
    }
  }
  for (const m of code.matchAll(/^[ \t]*(?:module\.)?exports\.([\w$]+)\s*=(?!=)/gm)) {
    const fn = readFunctionValue(src, m.index + m[0].length);
    if (fn) items.push({ name: m[1], start: m.index, text: `${fn.isAsync ? 'async ' : ''}function ${m[1]}${fn.sig}`, isExported: true, block: null });
  }
  return items;
}

// "{ a, b as c, type d }" or "{ a, b: c }" -> [{ name, as }]
function readNames(list) {
  return list
    .replace(/[{}()]/g, '')
    .split(',')
    .map((part) => /^\s*(?:type\s+)?([\w$*]+)\s*(?:(?:\bas\b|:)\s*([\w$]+))?/.exec(part))
    .filter(Boolean)
    .map((m) => ({ name: m[1], as: m[2] || m[1] }));
}

// [{ name, as }] -> "a, b as c"
const writeNames = (names, as) => names.map((n) => (n.as === n.name ? n.name : n.name + as + n.as)).join(', ');

// The lines are written from the names and the path, so nothing else of the source can come along.
// In the patterns no two optional spaces touch, so that long comments, which are spaces here, are passed only once.
function jsImports(src) {
  const { code, noComments } = src;
  const found = [];
  const add = (m, q, parts, line) => {
    const close = m[0].lastIndexOf(q);
    const spec = noComments.slice(m.index + m[0].lastIndexOf(q, close - 1) + 1, m.index + close);
    const text = line(`'${spec}'`).slice(0, 300);
    found.push(Object.assign({ spec, start: m.index, end: m.index + m[0].length, names: [], text }, parts));
  };
  for (const m of code.matchAll(/\bimport\b\s*(type\s+(?!from\b|,))?(?:([\w$]+)(?![\w$])\s*(?:,\s*)?)?(?:(\{[^{}]*\})\s*|\*\s*as\s+([\w$]+)\s*)?from\s*(['"]) *\5/g)) {
    const names = m[3] ? readNames(m[3]) : [];
    const what = [m[2], m[3] && `{ ${writeNames(names, ' as ')} }`, m[4] && `* as ${m[4]}`].filter(Boolean).join(', ');
    add(m, m[5], { def: m[2], names, all: m[4] }, (path) => `import ${m[1] ? 'type ' : ''}${what} from ${path}`);
  }
  for (const m of code.matchAll(/\b(const|let|var)\s+(?:([\w$]+)|(\{[^{}]*\}))\s*=\s*(await\s+import|require)\s*\(\s*(['"]) *\5\s*\)(?:\s*\.\s*([\w$]+))?/g)) {
    const open = m.index + m[0].indexOf('{');
    const names = m[3] ? readNames(readParams(src, open, open + m[3].length)) : [];
    const member = m[6];
    const next = code[skipSpace(code, m.index + m[0].length)];
    const isOther = /[.([]/.test(next || ''); // made from the file: its names say nothing about the result
    let parts = { whole: m[2], names };
    if (isOther || (member && !m[2])) parts = {};
    else if (member) parts = { names: [{ name: member, as: m[2] }] };
    const rest = (member ? `.${member}` : '') + (isOther ? (next === '(' ? '(…)' : '…') : '');
    const call = m[4] === 'require' ? 'require' : 'await import';
    add(m, m[5], parts, (path) => `${m[1]} ${m[2] || `{ ${writeNames(names, ': ')} }`} = ${call}(${path})${rest}`);
  }
  return found.sort((a, b) => a.start - b.start);
}

function jsExports(src) {
  const { code, noComments } = src;
  const result = { local: new Map(), from: [], entries: null };
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?(\{[^{}]*\}|\*)\s*(?:from\s*((['"]) *\3))?/g)) {
    const names = m[1] === '*' ? [] : readNames(m[1]);
    if (m[2]) {
      const at = m.index + m[0].length - m[2].length;
      result.from.push({ spec: noComments.slice(at + 1, at + m[2].length - 1), all: m[1] === '*', names });
    } else for (const n of names) result.local.set(n.as, n.name);
  }
  const def = /\bexport\s+default\s+([\w$]+)\s*(?:;|\n|$)/.exec(code) || /\bmodule\.exports\s*=\s*(?:new\s+)?([\w$]+)\s*(?:;|\n|$)/.exec(code);
  if (def) result.local.set('default', def[1]);
  const object = /\b(?:module\.exports\s*=|export\s+default)\s*(?=\{)/.exec(code);
  if (object) {
    result.entries = readObject(src, object.index + object[0].length);
    for (const e of result.entries) if (!result.local.has(e.name)) result.local.set(e.name, e.local);
  }
  return result;
}

// ---------- Python ----------

function pyItems(src) {
  const { code, multiline } = src;
  const items = [];
  let string = 0; // index of the first string in `multiline` that ends after this line's start
  const stack = []; // open def / class blocks
  let depth = 0;
  let at = 0;
  let decorators = ''; // of the def that follows
  for (const line of code.split('\n')) {
    const start = at;
    at += line.length + 1;
    const m = /^([ \t]*)\S/.exec(line);
    if (!m || line.trim() === '\r') continue;
    // An unfinished bracket above must not hide the rest of the file.
    if (/^\s*(?:async\s+def|def|class|import|from|@)\b/.test(line)) depth = 0;
    while (string < multiline.length && multiline[string].end <= start) string++;
    const isInString = string < multiline.length && multiline[string].start < start;
    const isStart = depth === 0 && !isInString;
    for (const ch of line) {
      if (OPEN[ch]) depth++;
      else if (/[)\]}]/.test(ch)) depth = Math.max(0, depth - 1);
    }
    if (!isStart) continue;
    const indent = m[1].replace(/\t/g, '        ').length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop().end = start;
    const parent = stack[stack.length - 1] || null;
    const pos = start + m[1].length;

    if (code[pos] === '@') {
      if (/^@(?:\w+\.)*\w*property\b/.test(code.slice(pos, at))) decorators += 'property ';
      if (/^@\w+\.(?:setter|deleter)\b/.test(code.slice(pos, at))) decorators += 'setter ';
      continue;
    }
    const above = decorators;
    decorators = '';
    const decl = /^(async\s+)?(def|class)\s+(\w+)\s*/.exec(line.slice(m[1].length));
    if (decl) {
      const block = { start: pos, end: Infinity, indent, item: null };
      const open = pos + decl[0].length;
      const close = code[open] === '(' ? closeOf(src, open) : -1;
      let params = close > 0 ? `(${tidy(readParams(src, open + 1, close, 'python', decl[2] === 'def'))})` : '';
      // What a class is made from: "make('x', 1)" -> "make(…, …)".
      if (decl[2] === 'class') params = params.replace(/(?<![\w.])(?:\.?\d[\w.]*|(?:True|False|None)\b)/g, '…');
      const arrow = close > 0 ? skipSpace(code, close + 1) : -1;
      let returns = '';
      if (code.startsWith('->', arrow)) {
        const end = endOfStatement(src, arrow + 2, code.length, /[:\n]/);
        if (code[end] === ':') returns = tidy(typeText(src, arrow + 2, end, 'python'));
      }
      const item = {
        name: decl[3],
        start: pos,
        text: `${decl[1] ? 'async ' : ''}${decl[2]} ${decl[3]}${params}${returns && ` -> ${returns}`}`,
        block: parent,
      };
      if (decl[2] === 'class') item.members = [];
      block.item = item;
      stack.push(block);
      if (!(parent && parent.item.members)) items.push(item);
      else if (above.includes('setter')) continue;
      else if (!/^__/.test(item.name)) {
        const text = above ? item.name + (returns && `: ${returns}`) : item.text;
        parent.item.members.push({ name: item.name, start: pos, text, isPrivate: item.name.startsWith('_') });
      } else if (item.name === '__init__') parent.item.text = `class ${parent.item.name}${params.replace(/^\(self(?:, )?/, '(')}`;
      continue;
    }
    const self = stack.length > 1 && stack[stack.length - 2].item.members ? stack[stack.length - 2].item : null;
    const field = /^self\.(\w+)\s*(?::[^=\n]+)?=(?!=)/.exec(line.slice(m[1].length));
    if (field && self && !self.members.some((x) => x.name === field[1])) {
      self.members.push({ name: field[1], start: pos, text: field[1], isPrivate: field[1].startsWith('_') });
    }
    const assign = /^(\w+(?:\s*,\s*\w+)*)\s*(?::(?!=)|=(?!=))/.exec(line.slice(m[1].length));
    if (!assign || /^(?:else|try|except|finally|return|yield|pass|lambda)$/.test(assign[1])) continue;
    let text = assign[1];
    if (/:$/.test(assign[0])) {
      const from = pos + assign[0].length;
      const type = tidy(typeText(src, from, endOfStatement(src, from, code.length, /[=;\n]/), 'python'));
      if (!type) continue;
      text += `: ${type}`;
    }
    const item = { name: assign[1], names: assign[1].split(/\s*,\s*/), start: pos, text, block: parent };
    if (parent && parent.item.members) parent.item.members.push(Object.assign(item, { isPrivate: assign[1].startsWith('_') }));
    else items.push(item);
  }
  return items;
}

function pyImports({ code }) {
  const found = [];
  const add = (m, text, parts) => found.push(Object.assign({ start: m.index, end: m.index + m[0].length, text: text.trim().slice(0, 300) }, parts));
  for (const m of code.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]+(\([^()]*\)|[^\n(;]*)/gm)) {
    const names = readNames(m[2]);
    add(m, `from ${m[1]} import ${writeNames(names, ' as ')}`, { spec: m[1], names });
  }
  for (const m of code.matchAll(/^[ \t]*import[ \t]+([^\n;]+)/gm)) {
    const modules = m[1].split(',').map((part) => /^\s*([\w.]+)(?:\s+as\s+(\w+))?/.exec(part)).filter(Boolean).map((p) => ({ name: p[1], as: p[2] || p[1] }));
    for (const p of modules) add(m, `import ${writeNames(modules, ' as ')}`, { spec: p.name, names: [], all: p.as });
  }
  return found.sort((a, b) => a.start - b.start);
}

// ---------- both ----------

// Minified or generated: nothing useful to read.
function hasLongLine(text) {
  for (let i = 0; i < text.length; ) {
    const end = text.indexOf('\n', i);
    if ((end < 0 ? text.length : end) - i > MAX_LINE) return true;
    if (end < 0) return false;
    i = end + 1;
  }
  return false;
}

function scan(text, languageId) {
  if (hasLongLine(text)) return { items: [], imports: [], exports: null };
  const masked = mask(text, languageId);
  masked.closes = pairBrackets(masked.code);
  if (isPython(languageId)) return { items: pyItems(masked), imports: pyImports(masked), exports: null };
  return { items: jsItems(masked), imports: jsImports(masked), exports: jsExports(masked) };
}

function render(item, members) {
  if (!item.members) return item.text;
  const list = members || item.members;
  const seen = new Set();
  const names = list.map((m) => m.text).filter((t) => !seen.has(t) && seen.add(t));
  if (!names.length) return item.text;
  let body = '';
  let left = names.length;
  for (const n of names) {
    if (body.length + n.length > 1200) break;
    body += `${body ? '; ' : ''}${n}`;
    left--;
  }
  return `${item.text} { ${body}${left ? '; …' : ''} }`;
}

module.exports = { isSupported, isPython, mask, scan, render };
