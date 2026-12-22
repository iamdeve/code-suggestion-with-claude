'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const core = require('./lib/core');
const { runClaude } = require('./lib/cli');
const { collectNames } = require('./lib/context');
const { placeSuggestion } = require('./lib/place');

const STORE_KEY = 'claudeSuggest.usage.v1';
const MODELS = [
  { value: 'haiku', label: 'Haiku', detail: 'Fastest and cheapest. Good for most suggestions.' },
  { value: 'sonnet', label: 'Sonnet', detail: 'Better on tricky logic. Uses more credit.' },
  { value: 'opus', label: 'Opus', detail: 'Most capable, most expensive.' },
];
const SHORTCUT = process.platform === 'darwin' ? 'Option+\\' : 'Alt+\\';

let ctx;
let statusItem;
let log;
let running = null; // { cancel }
let pending = null; // { id, uri, pos, text, model }
let nextId = 1;
let useMinimalArgs = false;
let warnedLimitMonth = '';
const cache = new Map(); // key -> { text, model }

// ---------- settings ----------

function cfg() {
  const c = vscode.workspace.getConfiguration('claudeSuggest');
  const custom = String(c.get('customModel') || '').trim();
  return {
    model: custom || c.get('model') || 'haiku',
    effort: c.get('effort') || 'low',
    linesBefore: c.get('linesBefore') || 60,
    linesAfter: c.get('linesAfter') ?? 20,
    maxLines: c.get('maxSuggestionLines') || 15,
    widerContext: c.get('widerContext') !== false,
    showLightbulb: c.get('showLightbulb') !== false,
    monthlyLimitUsd: Number(c.get('monthlyLimitUsd')) || 0,
    cliPath: String(c.get('cliPath') || 'claude').trim() || 'claude',
    timeoutMs: (Number(c.get('timeoutSeconds')) || 45) * 1000,
    subscriptionOnly: c.get('subscriptionOnly') !== false,
  };
}

function modelLabel(model) {
  const known = MODELS.find((m) => m.value === model);
  return known ? known.label : model;
}

// ---------- usage ----------

function loadStore() {
  return ctx.globalState.get(STORE_KEY) || { days: {} };
}

function saveStore(store) {
  core.prune(store, 120, new Date());
  return ctx.globalState.update(STORE_KEY, store);
}

function today() {
  return core.dayKey(new Date());
}

function refreshStatus() {
  if (!statusItem) return;
  if (running) {
    statusItem.text = '$(loading~spin) Claude…';
    statusItem.tooltip = 'Claude Suggest is working. Click to cancel.';
    statusItem.command = 'claudeSuggest.cancel';
    return;
  }
  const c = cfg();
  const t = core.totals(loadStore(), today()).all;
  statusItem.text = `$(sparkle) Claude: ${modelLabel(c.model)}`;
  statusItem.tooltip =
    `Claude Suggest · ${modelLabel(c.model)}\n` +
    `Today: ${t.requests} suggestion${t.requests === 1 ? '' : 's'} · ${core.money(t.costUsd)} est.\n` +
    `Click to change model · ${SHORTCUT} to suggest`;
  statusItem.command = 'claudeSuggest.menu';
}

// ---------- context ----------

function getContext(doc, pos, linesBefore, linesAfter) {
  const startLine = Math.max(0, pos.line - linesBefore);
  const endLine = Math.min(doc.lineCount - 1, pos.line + linesAfter);
  const prefix = doc.getText(new vscode.Range(new vscode.Position(startLine, 0), pos));
  const suffix = doc.getText(new vscode.Range(pos, doc.lineAt(endLine).range.end));
  return { prefix, suffix };
}

// Names from the rest of the file and from the project files it imports. Never fails: '' when there is nothing.
async function getExtra(doc, pos, prefix, suffix) {
  try {
    const cursor = doc.getText(new vscode.Range(new vscode.Position(0, 0), pos)).length;
    const folder = doc.uri.scheme === 'file' && vscode.workspace.getWorkspaceFolder(doc.uri);
    const open = new Map(vscode.workspace.textDocuments.filter((d) => d.isDirty).map((d) => [d.uri.fsPath, d]));
    const found = await collectNames({
      text: doc.getText(),
      languageId: doc.languageId,
      start: cursor - prefix.length,
      cursor,
      end: cursor + suffix.length,
      file: doc.uri.fsPath,
      root: folder ? folder.uri.fsPath : '',
      openText: (file) => (open.has(file) ? open.get(file).getText() : undefined),
    });
    log.appendLine(`[context] ${found.names} names added, ${found.files} imported files, ${found.text.length} characters`);
    return found.text;
  } catch (e) {
    log.appendLine(`[context] skipped: ${e.message}`);
    return '';
  }
}

function childEnv(c) {
  const env = Object.assign({}, process.env);
  if (c.subscriptionOnly) {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
  }
  return env;
}

function runDir() {
  // An empty working folder, so the CLI does not load a project's CLAUDE.md into every request.
  const dir = path.join(ctx.globalStorageUri.fsPath, 'run');
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(ctx.globalStorageUri.fsPath, 'system-prompt.txt');
  fs.writeFileSync(promptFile, core.SYSTEM_PROMPT, 'utf8');
  return { dir, promptFile };
}

// ---------- CLI call ----------

async function callClaude(c, prompt) {
  const { dir, promptFile } = runDir();
  const attempt = (minimal) =>
    runClaude({
      cliPath: c.cliPath,
      args: core.buildArgs({ model: c.model, systemPromptFile: promptFile, effort: c.effort, minimal }),
      input: prompt,
      cwd: dir,
      env: childEnv(c),
      timeoutMs: c.timeoutMs,
      onChild: (h) => (running = h),
    });

  let out = await attempt(useMinimalArgs);
  let parsed = core.parseCliOutput(out.stdout);
  if (!parsed && !useMinimalArgs && out.code !== 0) {
    // Most likely an older CLI that does not know one of the optional flags. Retry once with the basics.
    log.appendLine(`[retry] first attempt failed (exit ${out.code}): ${out.stderr.trim().slice(0, 500)}`);
    useMinimalArgs = true;
    out = await attempt(true);
    parsed = core.parseCliOutput(out.stdout);
  }
  if (!parsed) {
    const e = new Error((out.stderr || out.stdout || `exit code ${out.code}`).trim().slice(0, 600));
    e.kind = 'cli';
    throw e;
  }
  return parsed;
}

function explainError(e, c) {
  const msg = `${e.message || ''} ${e.stderr || ''}`;
  if (e.kind === 'not-found') {
    return (
      `Claude Code CLI not found ("${c.cliPath}"). Install it with "npm install -g @anthropic-ai/claude-code", ` +
      'or set the full path in the claudeSuggest.cliPath setting.'
    );
  }
  if (e.kind === 'timeout') return `No answer within ${Math.round(c.timeoutMs / 1000)}s. Try again, or raise claudeSuggest.timeoutSeconds.`;
  if (/log ?in|authenticat|invalid api key|oauth|unauthorized|401/i.test(msg)) {
    return 'Claude Code is not signed in. Open a terminal, run "claude", sign in with your Claude subscription, then try again.';
  }
  if (/limit|credit|quota|429/i.test(msg)) return `Claude reported a usage limit: ${String(e.message).slice(0, 300)}`;
  return `Claude Suggest failed: ${String(e.message).slice(0, 300)}`;
}

// ---------- suggest ----------

async function limitAllowsRequest(c) {
  if (!c.monthlyLimitUsd) return true;
  const month = today().slice(0, 7);
  const spent = core.totals(loadStore(), month).all.costUsd;
  if (spent >= c.monthlyLimitUsd) {
    const pick = await vscode.window.showWarningMessage(
      `Claude Suggest has used about ${core.money(spent)} this month, at or over your limit of ${core.money(c.monthlyLimitUsd)}.`,
      { modal: true },
      'Suggest anyway'
    );
    return pick === 'Suggest anyway';
  }
  if (spent >= c.monthlyLimitUsd * 0.8 && warnedLimitMonth !== month) {
    warnedLimitMonth = month;
    vscode.window.showInformationMessage(
      `Claude Suggest: about ${core.money(spent)} of your ${core.money(c.monthlyLimitUsd)} monthly limit used.`
    );
  }
  return true;
}

// `refocus`: the request came from a button or menu, which took the focus from the editor.
async function suggest(refocus) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  if (running) {
    vscode.window.setStatusBarMessage('Claude Suggest is already working…', 2000);
    return;
  }
  const c = cfg();
  const doc = editor.document;
  const pos = editor.selection.active;
  const { prefix, suffix } = getContext(doc, pos, c.linesBefore, c.linesAfter);
  let extra = '';
  if (c.widerContext) {
    let cancelled = false;
    running = { cancel: () => (cancelled = true) };
    refreshStatus();
    extra = await getExtra(doc, pos, prefix, suffix);
    running = null;
    refreshStatus();
    if (cancelled) {
      vscode.window.setStatusBarMessage('Claude Suggest: cancelled', 2000);
      return;
    }
  }
  const key = crypto.createHash('sha1').update(`${c.model}\0${doc.uri.toString()}\0${prefix}\0${suffix}\0${extra}`).digest('hex');

  const cached = cache.get(key);
  if (cached) return present(editor, doc, pos, cached.text, cached.model, refocus);

  if (!(await limitAllowsRequest(c))) return;

  running = { cancel: () => {} };
  refreshStatus();
  let parsed;
  try {
    const prompt = core.buildPrompt({
      fileName: path.basename(doc.fileName),
      languageId: doc.languageId,
      prefix,
      suffix,
      maxLines: c.maxLines,
      extra,
    });
    parsed = await callClaude(c, prompt);
  } catch (e) {
    running = null;
    refreshStatus();
    if (e.kind === 'cancelled') {
      vscode.window.setStatusBarMessage('Claude Suggest: cancelled', 2000);
      return;
    }
    log.appendLine(`[error] ${e.kind || ''} ${e.message} ${e.stderr || ''}`);
    vscode.window.showErrorMessage(explainError(e, c));
    return;
  }
  running = null;

  // Record usage whether or not the answer turns out to be usable: the tokens were spent.
  if (!parsed.isError || parsed.costUsd > 0 || parsed.inputTokens > 0) {
    await saveStore(core.addRequest(loadStore(), today(), c.model, parsed));
  }
  refreshStatus();
  log.appendLine(
    `[ok] ${c.model} in=${parsed.inputTokens} out=${parsed.outputTokens} cost=${core.money(parsed.costUsd)} ${parsed.durationMs}ms`
  );

  if (parsed.isError) {
    const e = new Error(parsed.text || 'The CLI reported an error.');
    vscode.window.showErrorMessage(explainError(e, c));
    return;
  }
  const text = placeSuggestion(parsed.text, {
    prefix,
    suffix,
    languageId: doc.languageId,
    maxLines: c.maxLines,
    tabSize: Number(editor.options.tabSize) || 4,
    insertSpaces: editor.options.insertSpaces !== false,
  });
  if (!text) {
    vscode.window.setStatusBarMessage('Claude Suggest: no suggestion for this spot', 3000);
    return;
  }
  cache.set(key, { text, model: c.model });
  if (cache.size > 50) cache.delete(cache.keys().next().value);
  return present(editor, doc, pos, text, c.model, refocus);
}

async function present(editor, doc, pos, text, model, refocus) {
  const active = vscode.window.activeTextEditor;
  if (!active || active.document.uri.toString() !== doc.uri.toString() || !active.selection.active.isEqual(pos)) {
    vscode.window.setStatusBarMessage('Claude Suggest: cursor moved, suggestion dropped. Trigger again to reuse it.', 4000);
    return;
  }
  const id = nextId++;
  pending = { id, uri: doc.uri.toString(), pos, text, model };
  await saveStore(core.addEvent(loadStore(), today(), model, 'shown'));

  const inlineOn = vscode.workspace.getConfiguration('editor', doc.uri).get('inlineSuggest.enabled') !== false;
  if (inlineOn) {
    // Ghost text only shows in a focused editor. Never steal the focus after a keyboard request.
    if (refocus) await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
    await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
    return;
  }
  // Ghost text is switched off in this editor: offer a plain insert.
  const preview = text.split('\n')[0].slice(0, 80);
  const pick = await vscode.window.showInformationMessage(`Claude suggests: ${preview}${text.includes('\n') ? ' …' : ''}`, 'Insert');
  if (pick === 'Insert' && pending && pending.id === id) {
    await active.edit((b) => b.insert(pos, text));
    await accepted(id);
  }
}

async function accepted(id) {
  if (!pending || pending.id !== id) return;
  const model = pending.model;
  pending = null;
  await saveStore(core.addEvent(loadStore(), today(), model, 'accepted'));
  refreshStatus();
}

const inlineProvider = {
  // Called by VS Code on typing and on our explicit trigger. It never calls Claude:
  // it only hands back a suggestion that was already requested.
  provideInlineCompletionItems(doc, position) {
    if (!pending || doc.uri.toString() !== pending.uri) return [];
    if (position.line !== pending.pos.line || position.character < pending.pos.character) {
      pending = null;
      return [];
    }
    const typed = doc.getText(new vscode.Range(pending.pos, position));
    if (!pending.text.startsWith(typed)) {
      pending = null;
      return [];
    }
    const item = new vscode.InlineCompletionItem(pending.text, new vscode.Range(pending.pos, position));
    item.command = { command: 'claudeSuggest._accepted', title: 'Accepted', arguments: [pending.id] };
    return [item];
  },
};

const lightbulbProvider = {
  provideCodeActions(doc, range) {
    if (!cfg().showLightbulb || running) return [];
    if (range && !range.isEmpty) return [];
    const action = new vscode.CodeAction('✨ Claude: suggest code here', vscode.CodeActionKind.QuickFix);
    action.command = { command: 'claudeSuggest.suggest', title: 'Claude: suggest code here' };
    return [action];
  },
};

// ---------- model picker, menu, usage view ----------

function modelItems(current) {
  const items = MODELS.map((m) => ({
    label: `${m.value === current ? '$(check)' : '$(blank)'} ${m.label}`,
    detail: m.detail,
    value: m.value,
  }));
  if (!MODELS.some((m) => m.value === current)) {
    items.unshift({ label: `$(check) ${current}`, detail: 'Set in claudeSuggest.customModel', value: current });
  }
  return items;
}

async function setModel(value) {
  if (value === cfg().model) return;
  const c = vscode.workspace.getConfiguration('claudeSuggest');
  // A project can have its own value, which wins over the user setting: change the one in effect.
  const update = (key, v) => {
    const own = (c.inspect(key) || {}).workspaceValue !== undefined;
    return c.update(key, v, own ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
  };
  await update('customModel', '');
  await update('model', value);
  refreshStatus();
}

async function selectModel() {
  const current = cfg().model;
  const pick = await vscode.window.showQuickPick(modelItems(current), {
    placeHolder: `Model for suggestions (now: ${modelLabel(current)})`,
  });
  if (pick) await setModel(pick.value);
}

async function menu() {
  const c = cfg();
  const section = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });
  const pick = await vscode.window.showQuickPick(
    [
      section('Model'),
      ...modelItems(c.model),
      section('More'),
      { label: '$(sparkle) Suggest code here', id: 'suggest', description: SHORTCUT },
      { label: '$(graph) Show usage', id: 'usage' },
      { label: `$(lightbulb) ${c.showLightbulb ? 'Hide' : 'Show'} lightbulb`, id: 'bulb' },
      { label: '$(gear) Settings', id: 'settings' },
    ],
    { placeHolder: `Claude Suggest (model now: ${modelLabel(c.model)})` }
  );
  if (!pick) return;
  if (pick.value) return setModel(pick.value);
  if (pick.id === 'suggest') return suggest(true);
  if (pick.id === 'usage') return showUsage();
  if (pick.id === 'bulb') {
    return vscode.workspace
      .getConfiguration('claudeSuggest')
      .update('showLightbulb', !c.showLightbulb, vscode.ConfigurationTarget.Global);
  }
  if (pick.id === 'settings') return vscode.commands.executeCommand('workbench.action.openSettings', 'claudeSuggest');
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function row(label, t) {
  const rate = t.shown ? `${Math.round((t.accepted / t.shown) * 100)}%` : '–';
  return (
    `<tr><td>${esc(label)}</td><td>${t.requests}</td><td>${t.inputTokens.toLocaleString()}</td>` +
    `<td>${t.outputTokens.toLocaleString()}</td><td>${esc(core.money(t.costUsd))}</td>` +
    `<td>${t.accepted} / ${t.shown} (${rate})</td></tr>`
  );
}

function usageHtml() {
  const store = loadStore();
  const c = cfg();
  const day = today();
  const month = day.slice(0, 7);
  const head = '<tr><th></th><th>Requests</th><th>Tokens in</th><th>Tokens out</th><th>Est. cost</th><th>Accepted / shown</th></tr>';
  const m = core.totals(store, month);
  const d = core.totals(store, day);
  const modelRows = Object.keys(m.byModel).sort().map((k) => row(modelLabel(k), m.byModel[k])).join('');
  const dayRows = Object.keys(store.days || {})
    .sort()
    .reverse()
    .slice(0, 30)
    .map((k) => row(k, core.totals(store, k).all))
    .join('');
  const limit = c.monthlyLimitUsd
    ? `<p>Monthly limit: ${esc(core.money(m.all.costUsd))} of ${esc(core.money(c.monthlyLimitUsd))} used.</p>`
    : '<p>No monthly limit set (claudeSuggest.monthlyLimitUsd).</p>';
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:16px 24px;line-height:1.5}
h1{font-size:1.4em;margin:0 0 4px} h2{font-size:1.1em;margin:28px 0 8px}
table{border-collapse:collapse;width:100%;max-width:820px}
th,td{text-align:right;padding:6px 10px;border-bottom:1px solid var(--vscode-panel-border)}
th:first-child,td:first-child{text-align:left} th{font-weight:600;opacity:.8}
p{max-width:820px} .note{opacity:.75;font-size:.92em}
</style></head><body>
<h1>Claude Suggest usage</h1>
<p class="note">Counts only what this extension requested. Cost is the CLI's estimate at API prices, a guide to how fast your
subscription's programmatic credit is being used, not a bill. Your real balance is on your Claude account's usage page.</p>
${limit}
<h2>Today and this month</h2>
<table>${head}${row('Today', d.all)}${row(`This month (${month})`, m.all)}</table>
<h2>This month by model</h2>
<table>${head}${modelRows || '<tr><td colspan="6">No requests yet.</td></tr>'}</table>
<h2>Last 30 days with activity</h2>
<table>${head}${dayRows || '<tr><td colspan="6">No requests yet.</td></tr>'}</table>
</body></html>`;
}

function showUsage() {
  const panel = vscode.window.createWebviewPanel('claudeSuggestUsage', 'Claude Suggest usage', vscode.ViewColumn.Beside, {});
  panel.webview.html = usageHtml();
}

async function resetUsage() {
  const pick = await vscode.window.showWarningMessage('Delete all Claude Suggest usage data?', { modal: true }, 'Delete');
  if (pick !== 'Delete') return;
  await ctx.globalState.update(STORE_KEY, { days: {} });
  refreshStatus();
}

// ---------- lifecycle ----------

function activate(context) {
  ctx = context;
  log = vscode.window.createOutputChannel('Claude Suggest');
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.show();
  refreshStatus();

  const reg = (name, fn) => vscode.commands.registerCommand(name, fn);
  context.subscriptions.push(
    log,
    statusItem,
    reg('claudeSuggest.suggest', (uri) => suggest(uri !== undefined)), // VS Code passes the file only from buttons and menus
    reg('claudeSuggest.cancel', () => running && running.cancel()),
    reg('claudeSuggest.selectModel', selectModel),
    reg('claudeSuggest.showUsage', showUsage),
    reg('claudeSuggest.resetUsage', resetUsage),
    reg('claudeSuggest.menu', menu),
    reg('claudeSuggest._accepted', accepted),
    vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, inlineProvider),
    vscode.languages.registerCodeActionsProvider({ pattern: '**' }, lightbulbProvider, {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeSuggest')) {
        useMinimalArgs = false;
        cache.clear();
        refreshStatus();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      pending = null;
    })
  );
}

function deactivate() {
  if (running) running.cancel();
}

module.exports = { activate, deactivate };
