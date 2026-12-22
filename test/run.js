'use strict';
// Tests the logic with plain Node: pure functions, the CLI runner against a fake CLI,
// and the full suggest flow against a mocked VS Code API.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const core = require('../lib/core');
const { runClaude, quoteForCmd } = require('../lib/cli');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-suggest-test-'));
let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---- fake CLI: echoes its args and stdin back inside a JSON result ----
const fake = path.join(tmp, 'fake-claude.js');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', d => input += d);
process.stdin.on('end', () => {
  fs = require('fs');
  fs.appendFileSync(${JSON.stringify(path.join(tmp, 'calls.log'))}, JSON.stringify({ args, env: { key: process.env.ANTHROPIC_API_KEY || null } }) + '\\n');
  const mode = process.env.FAKE_MODE || 'ok';
  if (mode === 'slow') return setTimeout(() => {}, 60000);
  if (mode === 'oldcli' && args.includes('--tools')) { console.error("error: unknown option '--tools'"); process.exit(1); }
  if (mode === 'autherr') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Authentication error · This may be a temporary network issue, please try again', total_cost_usd: 0, usage: {} })); process.exit(1); }
  const result = mode === 'fenced' ? '\`\`\`js\\nreturn a + b;\\n\`\`\`' : 'return a + b;';
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.0012, duration_ms: 900,
    usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 8 } }));
});
`
);
fs.chmodSync(fake, 0o755);
const calls = () =>
  fs.existsSync(path.join(tmp, 'calls.log'))
    ? fs.readFileSync(path.join(tmp, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];

// ---- pure logic ----
test('buildArgs: full and minimal', () => {
  const full = core.buildArgs({ model: 'haiku', systemPromptFile: '/p.txt', effort: 'low' });
  assert.deepStrictEqual(full.slice(0, 7), ['-p', '--output-format', 'json', '--model', 'haiku', '--system-prompt-file', '/p.txt']);
  assert.ok(full.includes('--tools') && full[full.indexOf('--tools') + 1] === '');
  assert.ok(full.includes('--effort'));
  assert.ok(!core.buildArgs({ model: 'haiku', systemPromptFile: '/p.txt', effort: 'default' }).includes('--effort'));
  assert.strictEqual(core.buildArgs({ model: 'x', systemPromptFile: '/p', minimal: true }).length, 7);
});

test('parseCliOutput: object, array, noise, garbage', () => {
  const obj = { type: 'result', subtype: 'success', is_error: false, result: 'x', total_cost_usd: 0.5, usage: { input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 3 } };
  const p = core.parseCliOutput(JSON.stringify(obj));
  assert.deepStrictEqual([p.text, p.costUsd, p.inputTokens, p.outputTokens, p.isError], ['x', 0.5, 3, 3, false]);
  assert.strictEqual(core.parseCliOutput(JSON.stringify([{ type: 'system' }, obj])).text, 'x');
  assert.strictEqual(core.parseCliOutput('warning: something\n' + JSON.stringify(obj)).text, 'x');
  assert.strictEqual(core.parseCliOutput('not json'), null);
  assert.strictEqual(core.parseCliOutput(''), null);
  assert.strictEqual(core.parseCliOutput(JSON.stringify({ type: 'result', subtype: 'error_max_turns' })).isError, true);
});

test('cleanSuggestion: fences, overlap, length, empty', () => {
  assert.strictEqual(core.cleanSuggestion('```js\nfoo();\n```', '', 15), 'foo();');
  assert.strictEqual(core.cleanSuggestion('  const x = 1;\n', 'a\n  const x', 15), ' = 1;');
  assert.strictEqual(core.cleanSuggestion('const total = a + b;', '  const total', 15), ' = a + b;');
  assert.strictEqual(core.cleanSuggestion('a\nb\nc\nd', '', 2), 'a\nb');
  assert.strictEqual(core.cleanSuggestion('  \n ', '', 15), '');
  assert.strictEqual(core.cleanSuggestion('\n  return 1;', 'function f() {', 15), '\n  return 1;');
});

test('usage store: add, totals, prune, money', () => {
  const s = { days: {} };
  core.addRequest(s, '2026-11-16', 'haiku', { inputTokens: 100, outputTokens: 10, costUsd: 0.001 });
  core.addRequest(s, '2026-11-16', 'sonnet', { inputTokens: 200, outputTokens: 20, costUsd: 0.01 });
  core.addRequest(s, '2026-11-02', 'haiku', { inputTokens: 50, outputTokens: 5, costUsd: 0.0005 });
  core.addRequest(s, '2026-07-01', 'haiku', { inputTokens: 1, outputTokens: 1, costUsd: 1 });
  core.addEvent(s, '2026-11-16', 'haiku', 'shown');
  core.addEvent(s, '2026-11-16', 'haiku', 'accepted');
  const day = core.totals(s, '2026-11-16');
  assert.strictEqual(day.all.requests, 2);
  assert.strictEqual(day.all.inputTokens, 300);
  assert.strictEqual(day.byModel.haiku.accepted, 1);
  const month = core.totals(s, '2026-11');
  assert.strictEqual(month.all.requests, 3);
  assert.ok(Math.abs(month.all.costUsd - 0.0115) < 1e-9);
  core.prune(s, 120, new Date(2026, 10, 16));
  assert.ok(!s.days['2026-07-01'] && s.days['2026-11-02']);
  assert.strictEqual(core.money(0.0012), '$0.0012');
  assert.strictEqual(core.money(1.5), '$1.50');
  assert.strictEqual(core.dayKey(new Date(2026, 0, 5)), '2026-01-05');
});

test('quoteForCmd', () => {
  assert.strictEqual(quoteForCmd('--model'), '--model');
  assert.strictEqual(quoteForCmd(''), '""');
  assert.strictEqual(quoteForCmd('C:\\Users\\A B\\p.txt'), '"C:\\Users\\A B\\p.txt"');
});

// ---- CLI runner ----
const baseRun = (extra) =>
  Object.assign({ cliPath: fake, args: ['-p'], input: 'hello', cwd: tmp, env: Object.assign({}, process.env, { FAKE_MODE: 'ok' }), timeoutMs: 5000 }, extra);

test('runClaude: success', async () => {
  const out = await runClaude(baseRun());
  assert.strictEqual(core.parseCliOutput(out.stdout).text, 'return a + b;');
});

test('runClaude: missing binary', async () => {
  await assert.rejects(runClaude(baseRun({ cliPath: path.join(tmp, 'nope') })), (e) => e.kind === 'not-found');
});

test('runClaude: timeout', async () => {
  const env = Object.assign({}, process.env, { FAKE_MODE: 'slow' });
  await assert.rejects(runClaude(baseRun({ env, timeoutMs: 300 })), (e) => e.kind === 'timeout');
});

test('runClaude: cancel', async () => {
  const env = Object.assign({}, process.env, { FAKE_MODE: 'slow' });
  let handle;
  const p = runClaude(baseRun({ env, onChild: (h) => (handle = h) }));
  setTimeout(() => handle.cancel(), 200);
  await assert.rejects(p, (e) => e.kind === 'cancelled');
});

// ---- full flow against a mocked VS Code API ----
function makeVscode(state) {
  class Position {
    constructor(line, character) { this.line = line; this.character = character; }
    isEqual(o) { return o.line === this.line && o.character === this.character; }
  }
  class Range {
    constructor(start, end) { this.start = start; this.end = end; }
    get isEmpty() { return this.start.line === this.end.line && this.start.character === this.end.character; }
  }
  class InlineCompletionItem { constructor(insertText, range) { this.insertText = insertText; this.range = range; } }
  class CodeAction { constructor(title, kind) { this.title = title; this.kind = kind; } }
  const commands = {};
  return {
    Position, Range, InlineCompletionItem, CodeAction,
    CodeActionKind: { QuickFix: 'quickfix' },
    StatusBarAlignment: { Right: 2 },
    ConfigurationTarget: { Global: 1 },
    ViewColumn: { Beside: -2 },
    workspace: {
      getConfiguration: (section) => ({
        get: (k) => (section === 'claudeSuggest' ? state.settings[k] : section === 'editor' ? state.editorSettings[k] : undefined),
        update: async (k, v) => { state.settings[k] = v; },
      }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    window: {
      get activeTextEditor() { return state.editor; },
      createOutputChannel: () => ({ appendLine: (l) => state.log.push(l), dispose() {} }),
      createStatusBarItem: () => (state.status = { show() {}, dispose() {} }),
      setStatusBarMessage: (m) => state.messages.push(m),
      showErrorMessage: async (m) => { state.errors.push(m); },
      showInformationMessage: async (m) => { state.messages.push(m); },
      showWarningMessage: async (m) => { state.warnings.push(m); return state.warningAnswer; },
      showQuickPick: async (items) => items.find((i) => i.value === state.pick || i.id === state.pick),
      createWebviewPanel: () => (state.panel = { webview: {} }),
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: (name, fn) => { commands[name] = fn; return { dispose() {} }; },
      executeCommand: async (name, ...a) => { state.executed.push(name); if (commands[name]) return commands[name](...a); },
      _all: commands,
    },
    languages: {
      registerInlineCompletionItemProvider: (_s, p) => { state.inline = p; return { dispose() {} }; },
      registerCodeActionsProvider: (_s, p) => { state.bulb = p; return { dispose() {} }; },
    },
  };
}

function makeDoc(vs, text, uri) {
  const lines = text.split('\n');
  const offset = (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  return {
    uri: { toString: () => uri },
    fileName: '/work/sum.js',
    languageId: 'javascript',
    lineCount: lines.length,
    lineAt: (n) => ({ range: new vs.Range(new vs.Position(n, 0), new vs.Position(n, lines[n].length)) }),
    getText: (r) => (r ? text.slice(offset(r.start), offset(r.end)) : text),
  };
}

async function withExtension(mode, fn, settings) {
  const state = {
    settings: Object.assign({ model: 'haiku', cliPath: fake, timeoutSeconds: 5, subscriptionOnly: true, effort: 'low' }, settings),
    editorSettings: {}, log: [], messages: [], errors: [], warnings: [], executed: [], global: {},
  };
  const vs = makeVscode(state);
  const origLoad = Module._load;
  Module._load = function (request, ...rest) { return request === 'vscode' ? vs : origLoad.call(this, request, ...rest); };
  delete require.cache[require.resolve('../extension.js')];
  const ext = require('../extension.js');
  process.env.FAKE_MODE = mode;
  process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
  const storage = fs.mkdtempSync(path.join(tmp, 'storage-'));
  ext.activate({
    subscriptions: [],
    globalStorageUri: { fsPath: storage },
    globalState: { get: (k) => state.global[k], update: async (k, v) => { state.global[k] = JSON.parse(JSON.stringify(v)); } },
  });
  const text = 'function sum(a, b) {\n  \n}\n';
  const doc = makeDoc(vs, text, 'file:///work/sum.js');
  state.editor = { document: doc, selection: { active: new vs.Position(1, 2) }, edit: async () => true };
  try {
    await fn({ state, vs, doc, run: (c, ...a) => vs.commands._all[c](...a) });
  } finally {
    Module._load = origLoad;
    delete process.env.FAKE_MODE;
    delete process.env.ANTHROPIC_API_KEY;
  }
}

const usage = (state) => state.global['claudeSuggest.usage.v1'];
const todays = (state) => core.totals(usage(state), core.dayKey(new Date())).all;

test('flow: nothing is sent until asked, then suggest → ghost text → accept', async () => {
  await withExtension('ok', async ({ state, vs, doc, run }) => {
    const before = calls().length;
    // Typing: VS Code asks the inline provider. It must not call the CLI.
    assert.deepStrictEqual(state.inline.provideInlineCompletionItems(doc, new vs.Position(1, 2)), []);
    assert.strictEqual(calls().length, before);
    // Lightbulb offers the action on the current line.
    const actions = state.bulb.provideCodeActions(doc, new vs.Range(new vs.Position(1, 2), new vs.Position(1, 2)));
    assert.strictEqual(actions[0].command.command, 'claudeSuggest.suggest');

    await run('claudeSuggest.suggest');
    const call = calls()[calls().length - 1];
    assert.strictEqual(calls().length, before + 1);
    assert.strictEqual(call.args[call.args.indexOf('--model') + 1], 'haiku');
    assert.strictEqual(call.env.key, null, 'API key must be hidden from the CLI');
    assert.ok(state.executed.includes('editor.action.inlineSuggest.trigger'));

    const items = state.inline.provideInlineCompletionItems(doc, new vs.Position(1, 2));
    assert.strictEqual(items[0].insertText, 'return a + b;');
    let t = todays(state);
    assert.deepStrictEqual([t.requests, t.inputTokens, t.outputTokens, t.shown, t.accepted], [1, 150, 8, 1, 0]);
    assert.ok(Math.abs(t.costUsd - 0.0012) < 1e-9);

    await run(items[0].command.command, ...items[0].command.arguments);
    t = todays(state);
    assert.strictEqual(t.accepted, 1);
    assert.deepStrictEqual(state.inline.provideInlineCompletionItems(doc, new vs.Position(1, 2)), []);

    // Same spot again: served from cache, no new CLI call.
    await run('claudeSuggest.suggest');
    assert.strictEqual(calls().length, before + 1);
    assert.strictEqual(todays(state).requests, 1);
    assert.ok(state.status.text.includes('Haiku'));
  });
});

test('flow: fenced answer is cleaned', async () => {
  await withExtension('fenced', async ({ state, vs, doc, run }) => {
    await run('claudeSuggest.suggest');
    assert.strictEqual(state.inline.provideInlineCompletionItems(doc, new vs.Position(1, 2))[0].insertText, 'return a + b;');
  });
});

test('flow: older CLI rejecting a flag falls back to minimal args', async () => {
  await withExtension('oldcli', async ({ state, vs, doc, run }) => {
    await run('claudeSuggest.suggest');
    assert.strictEqual(state.errors.length, 0);
    assert.ok(!calls()[calls().length - 1].args.includes('--tools'));
    assert.strictEqual(state.inline.provideInlineCompletionItems(doc, new vs.Position(1, 2)).length, 1);
  });
});

test('flow: not signed in gives a clear message', async () => {
  await withExtension('autherr', async ({ state, run }) => {
    await run('claudeSuggest.suggest');
    assert.ok(/not signed in/i.test(state.errors[0]), state.errors[0]);
    assert.strictEqual(usage(state), undefined, 'failed requests are not counted');
  });
});

test('flow: missing CLI gives install instructions', async () => {
  await withExtension('ok', async ({ state, run }) => {
    await run('claudeSuggest.suggest');
    assert.ok(/npm install -g @anthropic-ai\/claude-code/.test(state.errors[0]), state.errors[0]);
  }, { cliPath: path.join(tmp, 'missing-claude') });
});

test('flow: model switch and usage page', async () => {
  await withExtension('ok', async ({ state, run }) => {
    state.pick = 'sonnet';
    await run('claudeSuggest.selectModel');
    assert.strictEqual(state.settings.model, 'sonnet');
    await run('claudeSuggest.suggest');
    const call = calls()[calls().length - 1];
    assert.strictEqual(call.args[call.args.indexOf('--model') + 1], 'sonnet');
    await run('claudeSuggest.showUsage');
    assert.ok(state.panel.webview.html.includes('Sonnet') && state.panel.webview.html.includes('$0.0012'));
  });
});

test('flow: monthly limit stops and asks', async () => {
  await withExtension('ok', async ({ state, run }) => {
    state.global['claudeSuggest.usage.v1'] = core.addRequest({ days: {} }, core.dayKey(new Date()), 'haiku', { costUsd: 5 });
    const n = calls().length;
    state.warningAnswer = undefined; // user closes the dialog
    await run('claudeSuggest.suggest');
    assert.strictEqual(calls().length, n, 'no CLI call when the limit dialog is dismissed');
    assert.ok(/limit/.test(state.warnings[0]));
    state.warningAnswer = 'Suggest anyway';
    await run('claudeSuggest.suggest');
    assert.strictEqual(calls().length, n + 1);
  }, { monthlyLimitUsd: 1 });
});

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log(`ok   ${name}`);
    } catch (e) {
      console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`);
    }
  }
  console.log(`\n${passed}/${tests.length} passed`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(passed === tests.length ? 0 : 1);
})();
