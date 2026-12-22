'use strict';
// Pure logic: no VS Code or process dependencies, so it can be tested with plain Node.

const SYSTEM_PROMPT = [
  'You are a code completion engine inside a code editor.',
  'The user message holds the code before the cursor and the code after the cursor.',
  'Reply with ONLY the code to insert at the cursor position.',
  'Rules:',
  '- No explanations, no comments about what you did, no markdown code fences.',
  '- Do not repeat code that is already before or after the cursor.',
  '- Continue exactly from the cursor: if the cursor is mid-line, finish that line first.',
  '- Match the existing language, indentation, naming and style.',
  '- Keep it short: complete the current statement, block or function, and stop.',
  '- Never use tools. Never ask questions.',
  '- If no completion makes sense, reply with an empty message.',
].join('\n');

function buildPrompt({ fileName, languageId, prefix, suffix, maxLines }) {
  return [
    `File: ${fileName}`,
    `Language: ${languageId}`,
    `Maximum length: ${maxLines} lines`,
    '',
    '<code_before_cursor>',
    prefix,
    '</code_before_cursor>',
    '<code_after_cursor>',
    suffix,
    '</code_after_cursor>',
    '',
    'Write the code that belongs at the cursor, between the two blocks.',
  ].join('\n');
}

function buildArgs({ model, systemPromptFile, effort, minimal }) {
  const args = ['-p', '--output-format', 'json', '--model', model, '--system-prompt-file', systemPromptFile];
  if (minimal) return args;
  // Extras that cut tokens and latency. If the installed CLI rejects one, the caller retries with minimal args.
  args.push('--tools', '', '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands');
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

function cleanSuggestion(raw, prefix, maxLines) {
  let text = String(raw || '').replace(/\r\n/g, '\n');
  // Strip a wrapping markdown fence if the model added one anyway.
  const fenced = text.trim().match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
  if (fenced) text = fenced[1];
  // If the model repeated the part of the line already typed, drop the overlap.
  const lastLine = String(prefix || '').split('\n').pop();
  if (lastLine.trim().length > 0) {
    if (text.startsWith(lastLine)) text = text.slice(lastLine.length);
    else if (text.startsWith(lastLine.trimStart()) && lastLine.trimStart().length > 2) {
      text = text.slice(lastLine.trimStart().length);
    }
  }
  text = text.replace(/\s+$/, '');
  const lines = text.split('\n');
  if (lines.length > maxLines) text = lines.slice(0, maxLines).join('\n').replace(/\s+$/, '');
  return text.trim().length === 0 ? '' : text;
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
  cleanSuggestion,
  emptyTotals,
  dayKey,
  addRequest,
  addEvent,
  totals,
  prune,
  money,
};
