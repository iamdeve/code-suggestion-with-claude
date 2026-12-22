'use strict';
// Finds names the lines around the cursor do not show: the rest of the file and the project files it imports.
// Reads only code files inside the open folder, and returns only names and signatures.
const fs = require('fs');
const path = require('path');
const { isSupported, isPython, mask, scan, render } = require('./outline');

const MAX_CHARS = 5000;
const MAX_IMPORTED_CHARS = 3000;
const MAX_IMPORT_LINES_CHARS = 1000;
const MAX_FILES = 8;
const MAX_FILE_BYTES = 300 * 1024;
const MAX_MS = 300;
const JS_EXT = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const PY_EXT = ['.py', '.pyi'];
const SKIP_DIRS = new Set(['node_modules', 'site-packages', 'venv', '__pycache__']);

const isInside = (root, file) => {
  const rel = path.relative(root, file);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
};

// Finds and reads files for one request. Every path is checked after links are followed.
function makeReader(root, openText) {
  const realRoot = fs.promises.realpath(root);
  const cache = new Map();
  const texts = new Map();
  const look = async (file, extensions) => {
    try {
      const real = await fs.promises.realpath(file);
      const base = await realRoot;
      if (!isInside(base, real) || !extensions.includes(path.extname(real))) return null;
      const parts = path.relative(base, real).split(path.sep);
      if (parts.some((p) => SKIP_DIRS.has(p) || p.startsWith('.'))) return null;
      const stat = await fs.promises.stat(real);
      return stat.isFile() && stat.size <= MAX_FILE_BYTES ? { file, real } : null;
    } catch (_) {
      return null; // missing or unreadable: the request goes without it
    }
  };
  const load = async ({ file, real }) => {
    try {
      const unsaved = openText && (openText(file) ?? openText(real));
      return { file, text: unsaved ?? (await fs.promises.readFile(real, 'utf8')) };
    } catch (_) {
      return null;
    }
  };
  const find = (file, extensions) => {
    if (!cache.has(file)) cache.set(file, look(file, extensions));
    return cache.get(file);
  };
  // The first MAX_FILES files asked for are read, the rest is null.
  const read = (found) => {
    if (!texts.has(found.real)) {
      if (texts.size >= MAX_FILES) return null;
      texts.set(found.real, load(found));
    }
    return texts.get(found.real);
  };
  const readConfig = async (file) => {
    const found = await find(file, ['.json']);
    return found && load(found);
  };
  return { find, read, readConfig };
}

async function firstOf(find, files, extensions) {
  for (const f of files) {
    const found = await find(f, extensions);
    if (found) return found;
  }
  return null;
}

function dirsUp(from, root) {
  const dirs = [];
  for (let d = from; d === root || isInside(root, d); d = path.dirname(d)) dirs.push(d);
  return dirs;
}

// ---------- shortcut paths (tsconfig.json, jsconfig.json) ----------

function parseConfig(text) {
  try {
    return JSON.parse(mask(text, 'javascript').noComments.replace(/^\uFEFF/, '').replace(/,(\s*[}\]])/g, '$1'));
  } catch (_) {
    return null;
  }
}

async function readShortcuts(readConfig, file) {
  let next = file;
  for (let i = 0; i < 3 && next; i++) {
    const found = await readConfig(next);
    const config = found && parseConfig(found.text);
    if (!config) return null;
    const { paths, baseUrl } = config.compilerOptions || {};
    const base = path.resolve(path.dirname(next), typeof baseUrl === 'string' ? baseUrl : '.');
    if ((paths && typeof paths === 'object') || typeof baseUrl === 'string') {
      return { paths: Object.entries(paths || {}), base, hasBaseUrl: typeof baseUrl === 'string' };
    }
    const parent = typeof config.extends === 'string' && config.extends.startsWith('.') ? config.extends : '';
    next = parent && path.resolve(path.dirname(next), parent.endsWith('.json') ? parent : `${parent}.json`);
  }
  return null;
}

async function findShortcuts(readConfig, dir, root) {
  for (const d of dirsUp(dir, root)) {
    for (const name of ['tsconfig.json', 'jsconfig.json', 'tsconfig.app.json']) {
      const found = await readShortcuts(readConfig, path.join(d, name));
      if (found) return found;
    }
  }
  return null;
}

function applyShortcuts(spec, shortcuts) {
  if (!shortcuts) return [];
  const out = [];
  for (const [pattern, targets] of shortcuts.paths) {
    const [head, tail] = pattern.split('*');
    const isMatch = tail === undefined ? spec === pattern : spec.length >= head.length + tail.length && spec.startsWith(head) && spec.endsWith(tail);
    if (!isMatch || !Array.isArray(targets)) continue;
    const middle = tail === undefined ? '' : spec.slice(head.length, spec.length - tail.length);
    for (const t of targets) out.push(path.resolve(shortcuts.base, String(t).replace('*', () => middle)));
  }
  if (shortcuts.hasBaseUrl) out.push(path.resolve(shortcuts.base, spec));
  return out;
}

// ---------- from an import to a file ----------

function jsCandidates(base) {
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const list = JS_EXT.includes(ext) ? [base] : [];
  // TypeScript projects write './x.js' for the file x.ts.
  if (/^\.[mc]?jsx?$/.test(ext)) list.push(stem + ext.replace('js', 'ts'), `${stem}.tsx`);
  return [...list, ...JS_EXT.map((e) => base + e), ...JS_EXT.map((e) => path.join(base, `index${e}`))];
}

function pyBases(spec, dir, root) {
  const [, dots, rest] = /^(\.*)(.*)$/.exec(spec);
  const parts = rest.split('.').filter(Boolean);
  if (dots) return [path.join(dir, ...Array(dots.length - 1).fill('..'), ...parts)];
  return [...dirsUp(dir, root), path.join(root, 'src')].map((d) => path.join(d, ...parts));
}

const pyCandidates = (bases) => bases.flatMap((b) => [`${b}.py`, `${b}.pyi`, path.join(b, '__init__.py')]);

function makeResolver({ find, readConfig, root, languageId }) {
  const shortcuts = new Map();
  return async (spec, dir) => {
    if (isPython(languageId)) return firstOf(find, pyCandidates(pyBases(spec, dir, root)), PY_EXT);
    let bases = [path.resolve(dir, spec)];
    if (!spec.startsWith('.')) {
      if (!shortcuts.has(dir)) shortcuts.set(dir, findShortcuts(readConfig, dir, root));
      bases = applyShortcuts(spec, await shortcuts.get(dir));
    }
    return firstOf(find, bases.flatMap(jsCandidates), JS_EXT);
  };
}

// ---------- names in an imported file ----------

const publicMembers = (item) => item.members && item.members.filter((m) => !m.isPrivate);
const label = (item, as) => render(item, publicMembers(item)) + (as && item.name && as !== item.name ? ` (imported as ${as})` : '');

function topLevel(scanned, name) {
  return scanned.items.filter((i) => !i.block && (i.name === name || (i.names || []).includes(name))).slice(0, 3);
}

function findName(scanned, name) {
  if (name === 'default') {
    const item = scanned.items.find((i) => !i.block && i.isDefault);
    if (item) return [item];
  }
  const local = scanned.exports && scanned.exports.local.get(name);
  const items = topLevel(scanned, local || name);
  if (items.length) return items;
  const entry = scanned.exports && (scanned.exports.entries || []).find((e) => e.name === name);
  return entry ? [{ name, text: entry.text }] : [];
}

function allNames(scanned) {
  const top = scanned.items.filter((i) => !i.block && !i.name.startsWith('_'));
  if (scanned.exports && scanned.exports.entries) return scanned.exports.entries.flatMap((e) => findName(scanned, e.name));
  const exported = new Set(scanned.exports ? scanned.exports.local.values() : []);
  const visible = top.filter((i) => i.isExported || exported.has(i.name));
  return (visible.length ? visible : top).slice(0, 40);
}

// The name may only be passed on by this file (index.ts, __init__.py): look one file further.
async function findPassedOn(ctx, found, scanned, name) {
  const from = scanned.exports ? scanned.exports.from : scanned.imports;
  const dir = path.dirname(found.file);
  const named = from.map((f) => [f, f.names.find((n) => n.as === name)]).find(([, n]) => n);
  const tries = named ? [[named[0].spec, named[1].name]] : from.filter((f) => f.all === true).slice(0, 8).map((f) => [f.spec, name]);
  for (const [spec, wanted] of tries) {
    const at = await ctx.resolve(spec, dir);
    const next = at && (await ctx.read(at));
    const items = next ? findName(scan(next.text, ctx.languageId), wanted) : [];
    if (items.length) return items;
  }
  return [];
}

async function namesFrom(ctx, imported) {
  const { found, imp, dir } = imported;
  const lines = [];
  const scanned = found ? scan(found.text, ctx.languageId) : { items: [], imports: [], exports: null };
  for (const { name, as } of imp.names) {
    if (name === '*') {
      lines.push(...allNames(scanned).map((i) => label(i)));
      continue;
    }
    let items = findName(scanned, name);
    if (!items.length && found) items = await findPassedOn(ctx, found, scanned, name);
    if (!items.length && isPython(ctx.languageId)) {
      // "from app import repo" can mean the file app/repo.py.
      const at = await ctx.resolve(imp.spec.endsWith('.') ? imp.spec + name : `${imp.spec}.${name}`, dir);
      const module = at && (await ctx.read(at));
      if (module) lines.push(...allNames(scan(module.text, ctx.languageId)).map((i) => `${as}: ${label(i)}`));
      continue;
    }
    lines.push(...items.map((i) => label(i, as)));
  }
  if (imp.def || imp.whole) {
    const as = imp.def || imp.whole;
    let items = findName(scanned, 'default');
    if (!items.length && imp.def && found) items = await findPassedOn(ctx, found, scanned, 'default');
    if (items.length) lines.push(...items.map((i) => label(i, as)));
    else if (imp.whole || (scanned.exports && scanned.exports.entries)) lines.push(...allNames(scanned).map((i) => `${as}: ${label(i)}`));
  }
  if (typeof imp.all === 'string') lines.push(...allNames(scanned).map((i) => `${imp.all}: ${label(i)}`));
  return [...new Set(lines)];
}

// ---------- the whole request ----------

function fit(lines, max) {
  const out = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > max) continue;
    out.push(l);
    used += l.length + 1;
  }
  return out;
}

function namesInFile(scanned, { start, cursor, end }, max) {
  const isShown = (at) => at >= start && at < end;
  const visible = [];
  for (const item of scanned.items) {
    const around = item.block && item.block.start < cursor && item.block.end >= cursor;
    if (item.block && !around) continue;
    const members = item.members && item.members.filter((m) => !isShown(m.start));
    if (isShown(item.start) && !(members && members.length)) continue;
    const distance = item.start < start ? start - item.start : item.start - end;
    visible.push({ at: item.start, text: render(item, members), rank: around ? 0 : distance });
  }
  const imports = scanned.imports.filter((i) => !isShown(i.start)).map((i) => i.text);
  const importLines = fit([...new Set(imports)], Math.min(max, MAX_IMPORT_LINES_CHARS));
  // The nearest names stay when there is no room for all, then they go back in file order.
  visible.sort((a, b) => a.rank - b.rank);
  const kept = new Set(fit(visible.map((v) => v.text), max - importLines.join('\n').length - 1));
  const names = visible.filter((v) => kept.has(v.text)).sort((a, b) => a.at - b.at).map((v) => v.text);
  return [...importLines, ...new Set(names)];
}

async function readImported(ctx, scanned, shownText, dir, sections) {
  const isUsed = (imp) =>
    [imp.def, imp.whole, imp.all, ...imp.names.map((n) => n.as)].some((n) => n && shownText.split(n).length > 2);
  const isLocal = (imp) => imp.names.length || imp.def || imp.whole || imp.all;
  const imports = scanned.imports.filter(isLocal).slice(0, 60);
  const ordered = [...imports.filter(isUsed), ...imports.filter((i) => !isUsed(i))];
  const resolved = await Promise.all(ordered.map(async (imp) => ({ imp, found: await ctx.resolve(imp.spec, dir) })));
  const local = resolved.filter((r) => r.found || (isPython(ctx.languageId) && r.imp.names.length));
  await Promise.all(
    local.map(async (r, i) => {
      const found = r.found && (await ctx.read(r.found));
      if (r.found && !found) return;
      const lines = await namesFrom(ctx, { imp: r.imp, dir, found });
      if (lines.length) sections[i] = { spec: r.imp.spec, lines };
    })
  );
}

/**
 * Text to add to the request, '' when there is nothing to add.
 * `start`, `cursor`, `end`: offsets in `text` of the part that is already sent, and of the cursor.
 * `root`: the open folder; without it only the file itself is used. `openText(path)`: unsaved text of an open file.
 */
async function collectNames({ text, languageId, start, cursor, end, file, root, openText, maxMs = MAX_MS }) {
  const none = { text: '', names: 0, files: 0 };
  if (!isSupported(languageId) || text.length > MAX_FILE_BYTES) return none;
  const scanned = scan(text, languageId);

  const sections = [];
  if (root && file && isInside(root, file)) {
    const { find, read, readConfig } = makeReader(root, openText);
    const ctx = { languageId, read, resolve: makeResolver({ find, readConfig, root, languageId }) };
    let timer;
    const timeout = new Promise((resolve) => (timer = setTimeout(resolve, maxMs)));
    // Too slow: go on with what has been read so far.
    await Promise.race([readImported(ctx, scanned, text.slice(start, end), path.dirname(file), sections).catch(() => {}), timeout]);
    clearTimeout(timer);
  }

  let left = MAX_IMPORTED_CHARS;
  const parts = [];
  let names = 0;
  let files = 0;
  for (const s of sections.slice().filter(Boolean)) {
    const header = `From '${s.spec}':`;
    const lines = fit(s.lines, left - header.length - 1);
    if (!lines.length) continue;
    const part = [header, ...lines].join('\n');
    left -= part.length + 1;
    parts.push(part);
    names += lines.length;
    files++;
  }
  const header = 'In this file, outside the lines shown:';
  const own = namesInFile(scanned, { start, cursor, end }, MAX_CHARS - parts.join('\n').length - header.length - 2);
  if (own.length) parts.push([header, ...own].join('\n'));
  return { text: parts.join('\n'), names: names + own.length, files };
}

module.exports = { collectNames };
