'use strict';
// Pure logic: no VS Code or process dependencies, so it can be tested with plain Node.

const { cursorSpot } = require('./place');

const SYSTEM_PROMPT = [
  'You are a code completion engine inside a code editor.',
  'The user message holds the code before the cursor and the code after the cursor, and says where the cursor is.',
  'Reply with ONLY the code to insert at the cursor position, wrapped in <completion> and </completion>.',
  'Rules:',
  '- No explanations, no comments about what you did, no markdown code fences.',
  '- Do not repeat code that is already before or after the cursor, not even part of a word.',
  '- Match the existing language, indentation, naming and style.',
  '- Keep it short: complete the current statement, block or function, and stop.',
  '- Never use tools. Never ask questions.',
  '- If no completion makes sense, reply with <completion></completion>.',
].join('\n');

const EXISTING_NAMES_NOTE =
  'Already defined elsewhere in this project. Where one fits, use it exactly as written here instead of guessing a name. Do not define it again.';

function describeSpot({ kind, before, after }) {
  if (kind === 'blank') return 'The cursor is on an empty line. Write the statement or statements that belong there.';
  if (kind === 'newline') {
    return `The cursor is at the end of the finished line "${before.trim()}". Write the code for the lines below it, starting on a new line.`;
  }
  return (
    `The cursor is inside a line. Before it: "${before.trimStart()}". After it: "${after.trimEnd()}". ` +
    'Write only the missing part of this line. If a word is half typed, write only its remaining letters.'
  );
}

// `extra`: names from outside the lines shown, see lib/context.js.
function buildPrompt({ fileName, languageId, prefix, suffix, maxLines, extra }) {
  return [
    `File: ${fileName}`,
    `Language: ${languageId}`,
    `Maximum length: ${maxLines} lines`,
    '',
    ...(extra ? ['<existing_names>', EXISTING_NAMES_NOTE, extra, '</existing_names>', ''] : []),
    '<code_before_cursor>',
    prefix,
    '</code_before_cursor>',
    '<code_after_cursor>',
    suffix,
    '</code_after_cursor>',
    '',
    describeSpot(cursorSpot(prefix, suffix, languageId)),
  ].join('\n');
}

function buildArgs({ model, systemPromptFile, effort, minimal }) {
  const args = ['-p', '--output-format', 'json', '--model', model, '--system-prompt-file', systemPromptFile];
  if (minimal) return args;
  // Extras that cut tokens and latency. If the installed CLI rejects one, the caller retries with minimal args.
  args.push('--tools', '', '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands');
  // Without this the CLI adds the user's own CLAUDE.md, hooks and plugins to every request.
  args.push('--setting-sources', '');
  if (effort && effort !== 'default') args.push('--effort', effort);
  return args;
}

// The CLI prints one JSON object in json mode. Older or verbose modes print an array of messages.
function parseCliOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    const lines = text.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && !data; i--) {
      try {
        data = JSON.parse(lines[i]);
      } catch (_) {
        /* keep looking */
      }
    }
  }
  if (!data) return null;
  if (Array.isArray(data)) data = data.slice().reverse().find((m) => m && m.type === 'result') || null;
  if (!data || typeof data !== 'object') return null;
  const u = data.usage || {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    isError: Boolean(data.is_error) || (data.subtype && data.subtype !== 'success') || false,
    text: typeof data.result === 'string' ? data.result : '',
    costUsd: num(data.total_cost_usd),
    inputTokens: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens),
    outputTokens: num(u.output_tokens),
    durationMs: num(data.duration_ms),
  };
}

// ---- usage store: { days: { 'YYYY-MM-DD': { model: totals } } } ----

function emptyTotals() {
  return { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, shown: 0, accepted: 0 };
}

function dayKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function bucket(store, day, model) {
  if (!store.days) store.days = {};
  if (!store.days[day]) store.days[day] = {};
  if (!store.days[day][model]) store.days[day][model] = emptyTotals();
  return store.days[day][model];
}

function addRequest(store, day, model, r) {
  const b = bucket(store, day, model);
  b.requests += 1;
  b.inputTokens += r.inputTokens || 0;
  b.outputTokens += r.outputTokens || 0;
  b.costUsd += r.costUsd || 0;
  return store;
}

function addEvent(store, day, model, kind) {
  const b = bucket(store, day, model);
  if (kind === 'shown' || kind === 'accepted') b[kind] += 1;
  return store;
}

function sumInto(target, t) {
  for (const k of Object.keys(target)) target[k] += t[k] || 0;
  return target;
}

// Totals for every day whose key starts with the prefix ('YYYY-MM-DD' for a day, 'YYYY-MM' for a month).
function totals(store, prefix) {
  const all = emptyTotals();
  const byModel = {};
  for (const [day, models] of Object.entries((store && store.days) || {})) {
    if (!day.startsWith(prefix)) continue;
    for (const [model, t] of Object.entries(models)) {
      sumInto(all, t);
      if (!byModel[model]) byModel[model] = emptyTotals();
      sumInto(byModel[model], t);
    }
  }
  return { all, byModel };
}

function prune(store, keepDays, today) {
  const cutoff = new Date(today.getTime() - keepDays * 86400000);
  const min = dayKey(cutoff);
  for (const day of Object.keys((store && store.days) || {})) if (day < min) delete store.days[day];
  return store;
}

function money(n) {
  const v = Number(n) || 0;
  return v > 0 && v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`;
}

module.exports = {
  SYSTEM_PROMPT,
  buildPrompt,
  buildArgs,
  parseCliOutput,
  emptyTotals,
  dayKey,
  addRequest,
  addEvent,
  totals,
  prune,
  money,
};
