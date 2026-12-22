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
const { cursorSpot, placeSuggestion } = require('../lib/place');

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
  assert.strictEqual(full[full.indexOf('--setting-sources') + 1], '', 'personal settings must not be loaded');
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

// `|` marks the cursor. Returns the whole file after accepting the suggestion.
function place(src, raw, extra) {
  const i = src.indexOf('|');
  const prefix = src.slice(0, i);
  const suffix = src.slice(i + 1);
  const text = placeSuggestion(raw, Object.assign({ prefix, suffix, languageId: 'javascript', maxLines: 15, tabSize: 2 }, extra));
  return prefix + text + suffix;
}
const same = (src, raw, expected, extra) => assert.strictEqual(place(src, raw, extra), expected, `${JSON.stringify(src)} + ${JSON.stringify(raw)} → ${JSON.stringify(place(src, raw, extra))}`);

test('cursorSpot: blank, newline, inline', () => {
  const kind = (before, after, lang) => cursorSpot(before, after, lang || 'javascript').kind;
  assert.strictEqual(kind('a\n  ', '\n}'), 'blank');
  assert.strictEqual(kind('// add two numbers', '\n'), 'newline');
  assert.strictEqual(kind('foo(); // note', '\n'), 'newline');
  assert.strictEqual(kind('const url = "https://x.y', '\n'), 'inline');
  assert.strictEqual(kind('const url = "a // b"', '\n'), 'inline');
  assert.strictEqual(kind('def f(x):', '\n', 'python'), 'newline');
  assert.strictEqual(kind('# add', '\n', 'python'), 'newline');
  assert.strictEqual(kind('function f() {', '\n}'), 'newline');
  assert.strictEqual(kind('foo(', ')'), 'inline');
});

test('place: fences, explanations, length, empty', () => {
  same('|', '```js\nfoo();\n```', 'foo();');
  same('|', '<completion>foo();</completion>', 'foo();');
  same('|', 'Sure.\n<completion>\nfoo();\n</completion>', 'foo();');
  same('|', '<completion></completion>', '');
  same('for (const u of user|) {', 'Based on the code, `user` should become `userList`.\n\nuserList', 'for (const u of userList) {');
  same('|', 'Based on the code, nothing fits here.', '');
  same('|', 'a\nb\nc\nd', 'a\nb', { maxLines: 2 });
  same('|', '  \n ', '');
});

test('place: indentation on an empty line', () => {
  const src = 'function f() {\n  |\n}\n';
  const want = 'function f() {\n  const a = 1;\n  return a;\n}\n';
  same(src, '  const a = 1;\n  return a;', want);
  same(src, 'const a = 1;\n  return a;', want);
  same(src, 'const a = 1;\nreturn a;', want);
  same(src, 'const a = 1;\n  return a;\n}', want);
  const loop = 'function f() {\n  if (x) {\n    y();\n  }\n}\n';
  same(src, 'if (x) {\n  y();\n}', loop);
  same(src, 'if (x) {\n    y();\n  }', loop);
  same(src, '  if (x) {\n    y();\n  }', loop);
  same('function f() {\n|\n}\n', '  const a = 1;\n  return a;', want);
  same('function f() {\n|\n}\n', 'const a = 1;\n  return a;', want);
  same('def f():\n    |\n', 'if x:\n    y()', 'def f():\n    if x:\n        y()\n', { languageId: 'python', tabSize: 4 });
  same('def f():\n    |\n', 'if x:\n        y()', 'def f():\n    if x:\n        y()\n', { languageId: 'python', tabSize: 4 });
  same('|', 'def f():\n    pass', 'def f():\n    pass', { languageId: 'python', tabSize: 4 });
  same('f() {\n\t|\n}', 'if (x) {\n  y();\n}', 'f() {\n\tif (x) {\n\t\ty();\n\t}\n}', { insertSpaces: false });
});

test('place: new line after a comment or an opened block', () => {
  same('// say hi|\n', 'hi();', '// say hi\nhi();\n');
  same('  // say hi|\n', '// say hi\nhi();', '  // say hi\n  hi();\n');
  same('function f() {|\n}\n', 'return 1;', 'function f() {\n  return 1;\n}\n');
  same('function f() {|\n}\n', '  return 1;\n}', 'function f() {\n  return 1;\n}\n');
  same('function f() {|\n}\n', 'function f() {\n  return 1;\n}', 'function f() {\n  return 1;\n}\n');
  same('function f() {|}\n', '\n  const a = 1;\n  return a;\n', 'function f() {\n  const a = 1;\n  return a;\n}\n');
  same('def f():|\n', 'return 1', 'def f():\n    return 1\n', { languageId: 'python', tabSize: 4 });
  same('// say hi|\r\n', 'hi();', '// say hi\nhi();\r\n');
});

test('place: text that is already there is not repeated', () => {
  same('of user|) {', 'userList', 'of userList) {');
  same('log(add(|));', 'add(2, 3)', 'log(add(2, 3));');
  same('log(add(|));', '2, 3));', 'log(add(2, 3));');
  same('log(|);', 'foo(a)', 'log(foo(a));');
  same('add(|)', 'add(1, 2), 3', 'add(add(1, 2), 3)');
  same('  const total|\n', 'const total = a + b;', '  const total = a + b;\n');
  same('const x = |', '= 5;', 'const x = 5;');
  same("say('|');", "'hello'", "say('hello');");
  same('const data|', 'a + b', 'const dataa + b'); // no word boundary: not a repeat
  same('f(|a, b)', 'data, ', 'f(data, a, b)');
  same('{\n  |\n  return s;\n}', 's += 1;\n  return s;', '{\n  s += 1;\n  return s;\n}');
  same('if (a) {\n  |\n}', 'if (b) {\n  c();\n}', 'if (a) {\n  if (b) {\n    c();\n  }\n}');
});

test('place: correct answers stay whole', () => {
  const ts = { languageId: 'typescript' };
  const html = { languageId: 'html' };
  same('  useEffect(|, []);', '() => {\n    load();\n  }', '  useEffect(() => {\n    load();\n  }, []);');
  same('setTimeout(|, 1000);', '() => {\n  go();\n}', 'setTimeout(() => {\n  go();\n}, 1000);');
  same('<ul>|</ul>', '\n  <li>One</li>\n  <li>Two</li>\n', '<ul>\n  <li>One</li>\n  <li>Two</li>\n</ul>', html);
  same('ctx.clearRect(0, |);', '0, canvas.width, canvas.height', 'ctx.clearRect(0, 0, canvas.width, canvas.height);');
  same('rgba(0, |)', '0, 0, 0.5', 'rgba(0, 0, 0, 0.5)', { languageId: 'css' });
  same('box-shadow: 0 |;', '0 10px #000', 'box-shadow: 0 0 10px #000;', { languageId: 'css' });
  same('[0, |]', '0, 0', '[0, 0, 0]');
  same('f(true, |)', 'true, false', 'f(true, true, false)');
  same('"127.0.|"', '0.1', '"127.0.0.1"');
  same('color: #f|;', 'ff', 'color: #fff;', { languageId: 'css' });
  same('const a: Array<|> = [];', 'Map<string, number>', 'const a: Array<Map<string, number>> = [];', ts);
  same('f(): Promise<|> {', 'Array<User>', 'f(): Promise<Array<User>> {', ts);
  same('f(): Promise<|> {', 'User> {', 'f(): Promise<User> {', ts);
  same('<div className="a">|</div>', '<div className="b">x</div>', '<div className="a"><div className="b">x</div></div>');
  same('<div>\n|\n</div>', '<div class="x">\n  a\n</div>', '<div>\n<div class="x">\n  a\n</div>\n</div>', html);
  same('log("Hi |");', '" + name + "', 'log("Hi " + name + "");');
  same('const u = |fetchUser(id);', 'await ', 'const u = await fetchUser(id);');
  same('return |foo();', 'await foo();', 'return await foo();');
  same('|', 'since = now() - 5', 'since = now() - 5');
});

test('place: tags on their own lines', () => {
  const tagged = (t) => `<completion>\n${t}\n</completion>`;
  same('return |', tagged('a + b;'), 'return a + b;');
  same('f(|a)', tagged('b, '), 'f(b, a)');
  same('add(|)', tagged('2, 3'), 'add(2, 3)');
  same('function f() {|}', tagged('  return 1;'), 'function f() {\n  return 1;\n}');
});

test('place: repeats without an auto-closed bracket, and repeated punctuation', () => {
  same('const x = foo(a, |', 'const x = foo(a, b);', 'const x = foo(a, b);');
  same('  if (|', 'if (x > 1) {\n    y();\n  }', '  if (x > 1) {\n    y();\n  }');
  same('const x = add(|', 'add(1, 2);', 'const x = add(1, 2);');
  same('const [a, |]', 'const [a, setA] = useState(0);', 'const [a, setA]');
  same('users.|', '.filter(Boolean);', 'users.filter(Boolean);');
  same('f(...|)', '...args', 'f(...args)');
  same('color: #|;', '#fff', 'color: #fff;', { languageId: 'css' });
  same('return <|', '<Button />', 'return <Button />');
  same('a.map((x) =>|', '=> x * 2);', 'a.map((x) => x * 2);');
  same('"""|"""', '"""Return x."""', '"""Return x."""', { languageId: 'python' });
  same('  let s = 0;\n  |\n  return s;\n}', 's += 1;\n  return s;\n}', '  let s = 0;\n  s += 1;\n  return s;\n}');
});

test('place: indentation of continued and dedented lines', () => {
  const py = { languageId: 'python', tabSize: 4 };
  const yaml = { languageId: 'yaml' };
  const keep = (text, extra) => same('|', text, text, extra);
  keep('total = compute(a,\n                b)', py);
  keep('def f(a,\n      b):\n    pass', py);
  keep('const x = users\n  .filter(a);');
  same('steps:\n|', '- name: x\n  run: y', 'steps:\n- name: x\n  run: y', yaml);
  same('steps:\n  |', '- name: x\n    run: y', 'steps:\n  - name: x\n    run: y', yaml);
  same('steps:\n  |', '- name: x\n  run: y', 'steps:\n  - name: x\n    run: y', yaml);
  same('def f():\n    |', 'if x:  # why\n        y()', 'def f():\n    if x:  # why\n        y()', py);
  same('if a:\n    |', 'return 1\nelse:\n    return 2', 'if a:\n    return 1\nelse:\n    return 2', py);
  same('def f():\n    |', 'x = 1\nif x:\n    y()', 'def f():\n    x = 1\n    if x:\n        y()', py);
  const cls = 'class A:\n    def a(self):\n        ';
  same(`${cls}|`, 'return self.x\n\n    def b(self):\n        return 1', `${cls}return self.x\n\n    def b(self):\n        return 1`, py);
  same('  |', 'return users\n    .filter(a)\n    .map(b);', '  return users\n    .filter(a)\n    .map(b);');
  same('  |', 'return users\n  .filter(a);', '  return users\n    .filter(a);');
  same('function f() {\n  |', 'return 1;\n}', 'function f() {\n  return 1;\n}');
  same('    if x:  # why|', 'return 1', '    if x:  # why\n        return 1', py);
  same('function f() { // adds|\n}', 'return 1;', 'function f() { // adds\n  return 1;\n}');
});

test('place: later lines that are already at the right level stay there', () => {
  const at = (before, raw, after, extra) => same(`${before}|${after}`, raw, before + raw + after, extra);
  at('function f() {\n  ', 'const a = 1;\n  // then\n  return a;', '\n}');
  at('function f() {\n  ', 'const a = 1;\n  /* then */\n  return a;', '\n}');
  at('steps:\n  ', '- run: a\n  - run: b', '\n', { languageId: 'yaml' });
  at('- a\n  ', '- b\n  - c', '\n', { languageId: 'markdown' });
  at('.a {\n  ', 'color: red;\n  &:hover {\n    color: blue;\n  }', '\n}', { languageId: 'scss' });
  at('.a {\n  ', 'color: red;\n  .b {\n    color: blue;\n  }', '\n}', { languageId: 'scss' });
  at('void f() {\n    ', 'int a = 1;\n    *p = a;', '\n}', { languageId: 'c', tabSize: 4 });
  at('func f() {\n\t', 'a := 1\n\t// then\n\treturn a', '\n}', { languageId: 'go', tabSize: 4, insertSpaces: false });
});

test('place: an answer that finishes the comment', () => {
  same('#|', '# total\nt = 1', '# total\nt = 1', { languageId: 'python', tabSize: 4 });
  same('// sum|', '// sum of a and b\nconst s = a + b;', '// sum of a and b\nconst s = a + b;');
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
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    ViewColumn: { Beside: -2 },
    QuickPickItemKind: { Separator: -1 },
    workspace: {
      getConfiguration: (section) => ({
        get: (k) => (section === 'claudeSuggest' ? state.settings[k] : section === 'editor' ? state.editorSettings[k] : undefined),
        inspect: (k) => ({ workspaceValue: state.workspaceSettings[k] }),
        update: async (k, v, target) => { state.settings[k] = v; state.updates.push([k, v, target]); },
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
      showQuickPick: async (items) => (state.items = items).find((i) => i.value === state.pick || i.id === state.pick),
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
    editorSettings: {}, workspaceSettings: {}, updates: [], log: [], messages: [], errors: [], warnings: [], executed: [], global: {},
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
  state.editor = { document: doc, selection: { active: new vs.Position(1, 2) }, edit: async () => true, options: { tabSize: 2, insertSpaces: true } };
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
    assert.ok(!state.executed.includes('workbench.action.focusActiveEditorGroup'), 'the keyboard never moves the focus');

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

test('flow: status bar opens the model list, current one ticked', async () => {
  await withExtension('ok', async ({ state, run }) => {
    assert.ok(state.status.text.includes('Claude: Haiku'));
    state.pick = 'opus';
    await run(state.status.command);
    assert.ok(state.items.find((i) => i.value === 'haiku').label.includes('$(check)'));
    assert.ok(!state.items.find((i) => i.value === 'opus').label.includes('$(check)'));
    assert.deepStrictEqual(state.updates, [['customModel', '', 1], ['model', 'opus', 1]]);
    assert.ok(state.status.text.includes('Claude: Opus'));
    // A project's own model setting is the one that gets changed.
    state.workspaceSettings.model = 'opus';
    state.pick = 'haiku';
    await run('claudeSuggest.selectModel');
    assert.deepStrictEqual(state.updates[3], ['model', 'haiku', 2]);
    // A custom model shows as the current one, and picking it again changes nothing.
    state.settings.customModel = 'claude-x';
    state.pick = 'claude-x';
    await run('claudeSuggest.menu');
    assert.ok(state.items.find((i) => i.value === 'claude-x').label.includes('$(check)'));
    assert.strictEqual(state.updates.length, 4);
    // From the menu the editor gets the focus back.
    state.pick = 'suggest';
    await run('claudeSuggest.menu');
    assert.ok(state.executed.includes('workbench.action.focusActiveEditorGroup'));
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
