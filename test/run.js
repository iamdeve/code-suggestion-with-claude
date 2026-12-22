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
const { scan, render } = require('../lib/outline');
const { collectNames } = require('../lib/context');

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
  fs.appendFileSync(${JSON.stringify(path.join(tmp, 'calls.log'))}, JSON.stringify({ args, input, env: { key: process.env.ANTHROPIC_API_KEY || null } }) + '\\n');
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

// ---- names from outside the lines shown ----
const outline = (text, lang = 'typescript') => scan(text, lang).items.filter((i) => !i.block).map((i) => render(i));

test('outline: JavaScript and TypeScript signatures', () => {
  assert.deepStrictEqual(outline('export async function load(id, { limit = 10, all } = {}) {\n  const inner = 1;\n}\n'), ['async function load(id, { limit = …, all } = …)']);
  assert.deepStrictEqual(outline('export const pay = async (a: number, b?: string): Promise<void> => {};\n'), ['const pay = async (a: number, b?: string): Promise<void> => …']);
  assert.deepStrictEqual(outline('const [open, setOpen] = useState(false);\nlet total: number = 4;\n'), ['const [open, setOpen]', 'let total: number']);
  assert.deepStrictEqual(outline("type Status = 'draft' | 'sent';\ntype Id =\n  | string\n  | number;\nconst after = 1;\n"), ["type Status = 'draft' | 'sent'", 'type Id = | string | number', 'const after']);
  assert.deepStrictEqual(outline('export interface A {\n  id: string // the id\n  tags: string[]\n}\n'), ['interface A { id: string; tags: string[] }']);
  assert.deepStrictEqual(outline("export enum Level { Low = 'l', High = 'h' }\n"), ['enum Level { Low, High }']);
  assert.deepStrictEqual(outline('const api = {\n  get(id) { return id; },\n  list: async (page) => [],\n  size: 3,\n};\n'), ['const api = { get(id), async list(page), size }']);
  assert.deepStrictEqual(outline('for (const x of y) {}\nif (a) { const hidden = 1; }\n'), []);
});

test('outline: classes', () => {
  assert.deepStrictEqual(
    outline('@Injectable()\nexport class Cart<T> extends Base {\n  private items: T[] = [];\n  static of(a) { return a; }\n  constructor(private db: Db) { super(); this.size = 0; }\n  get total(): number { return 1; }\n  add = (x: T) => { this.items.push(x); };\n}\n'),
    ['class Cart<T> extends Base { items: T[]; static of(a); total: number; add(x: T); size }']
  );
});

test('outline: text that looks like code is ignored', () => {
  assert.deepStrictEqual(outline("// function a() {}\n/* class B { */\nconst s = 'function c() {';\nconst t = `${x ? `}` : '{'} class D {`;\nconst r = /[/{'\"]/g;\nfunction real() {}\n"), ['const s', 'const t', 'const r', 'function real()']);
  assert.deepStrictEqual(outline("const V = () => <p>Don't stop</p>;\nfunction next(a) {}\n", 'javascriptreact'), ['const V = () => …', 'function next(a)']);
});

test('outline: Python', () => {
  assert.deepStrictEqual(
    outline('LIMIT = 5\n\n\n@dataclass\nclass Order(Base):\n    \"\"\"class Fake:\"\"\"\n    ref: str\n    paid: bool = False\n\n    def __init__(self, db, x=1):\n        self.db = db\n\n    async def one(self, ref: str = "a") -> Order | None:\n        local = 1\n\n\ndef tax(\n    amount,\n    region="uk",\n):\n    return 1\n', 'python'),
    ['LIMIT', 'class Order(db, x = …) { ref: str; paid: bool; db; async def one(self, ref: str = …) -> Order | None }', 'def tax(amount, region = …)']
  );
  assert.deepStrictEqual(outline('x = foo(\n\ndef after(a):\n    pass\n', 'python'), ['x', 'def after(a)']);
});

test('outline: values never come out', () => {
  const js = "const KEY = 'SECRET1';\nexport const cfg = { key: 'SECRET2', n: 41414 };\nfunction f(a = 'SECRET3', { b = `SECRET4` } = { b: 'SECRET5' }) {}\nclass C { token = 'SECRET6'; pin: string = 'SECRET7'; m(x = 'SECRET8') { this.k = 'SECRET9'; } }\nenum E { A = 'SECRET10', B = 41414 }\nconst g = (z = 'SECRET11') => 41414; // SECRET12\nlet u = \"SECRET13\", v = 'SECRET14'\n";
  const py = "KEY = 'SECRET1'\nPIN: str = \"SECRET2\"\nclass C(Base, meta='SECRET3'):\n    token = '''SECRET4'''\n    def __init__(self, a='SECRET5'):\n        self.k = 'SECRET6'\ndef f(a: str = 'SECRET7', b=41414): # SECRET8\n    pass\n";
  for (const [text, lang] of [[js, 'typescript'], [js, 'javascript'], [py, 'python']]) {
    const out = outline(text, lang).join('\n');
    assert.ok(!/SECRET|41414/.test(out), out);
    assert.ok(/KEY/.test(out));
  }
  const all = (text, lang) => [...scan(text, lang).imports.map((i) => i.text), ...outline(text, lang)].join('\n');
  const cases = [
    ["const { key = 'SECRET', port = 41414 } = require('./config');", 'javascript', "const { key, port } = require('./config')"],
    ["const { a: b = pick(41414, SECRET), c = [1, 41414] } = await import('./config');", 'javascript', "const { a: b, c } = await import('./config')"],
    ['import os; PIN = [41414, SECRET]\nfrom a import b; PIN = 41414', 'python', 'import os\nfrom a import b'],
    ["type Status =\n\nconst KEY = 'SECRET';", 'typescript', 'type Status =\nconst KEY'],
    ["type Status =\nconst KEY = 'SECRET';", 'typescript', 'type Status =\nconst KEY'],
    ["type Status = 'a' |\nexport const KEY = 'SECRET';", 'typescript', "type Status = 'a' |\nconst KEY"],
    ["type Status =\nlogin('SECRET');", 'typescript', 'type Status ='],
    ["type Status =\nmodule.exports = { key: 'SECRET' };", 'typescript', 'type Status ='],
    ["let mode:\n\nlogin('SECRET');", 'typescript', 'let mode'],
    ["function f(a: Array<number>=[41414], b: Set<'x'>='SECRET') {}", 'typescript', "function f(a: Array<number> = …, b: Set<'x'> = …)"],
    ["function f(m = new Map<string, 'SECRET'>(), b = 2, c = 1 < 2, d) {}", 'typescript', 'function f(m = …, b = …, c = …, d)'],
    ["function f({ mode: m = 'SECRET', 'SECRET-key': k }: P, cb = (x, y) => 'SECRET') {}", 'typescript', 'function f({ mode: m = …, …: k }: P, cb = …)'],
    ["class A { list(@Query('SECRET', new Pipe(41414)) page: 'a' | 'b' = 'SECRET', @Body() b: B) {} }", 'typescript', "class A { list(@Query(…) page: 'a' | 'b' = …, @Body() b: B) }"],
    ["class A extends make('SECRET')<'a'> {}", 'typescript', "class A extends make(…)<'a'>"],
    ["class A {\n  a =\n    call(x ? y : 'SECRET');\n  b = c ?\n    call(x) : 'SECRET';\n  d = (x) =>\n    call(41414);\n  e = 1;\n}", 'typescript', 'class A { a; b; d(x); e }'],
    ["function f(a: Array<number = ['SECRET'], b> = 1) {}", 'typescript', 'function f(a: Array<number = …, b> = …)'],
    ["function f(): { login('SECRET'); }\n;[1].map(x)", 'typescript', 'function f()'],
    ["def f(a, key=lambda x, y: 'SECRET', z: str='SECRET'):\n    pass", 'python', 'def f(a, key = …, z: str = …)'],
    ["def f(q: Annotated[str, Query(default='SECRET')], n: Annotated[int, Field(41414)] = 41414) -> Annotated[int, Field('SECRET')]:\n    pass", 'python', 'def f(q: Annotated[str, Query(…)], n: Annotated[int, Field(…)] = …) -> Annotated[int, Field(…)]'],
    ["def f(a) -> dict: return {'SECRET':\n 41414}", 'python', 'def f(a) -> dict'],
    ["class A(make('SECRET'), key=41414):\n    n: Annotated[int, Field(default='SECRET')] = 41414", 'python', 'class A(make(…), key = …) { n: Annotated[int, Field(…)] }'],
    ["try: x()\nexcept: 'SECRET'", 'python', ''],
  ];
  for (const [text, lang, want] of cases) {
    assert.ok(!/SECRET|41414/.test(want));
    assert.strictEqual(all(text, lang), want);
  }
});

test('outline: a function body is never part of the return type', () => {
  const body = "{\n  const limit = 41414;\n  return call('SECRET', limit > 3);\n}";
  for (const type of ['Promise<User>', 'Map<string, User[]>', 'Array<Array<string>>', '{ ok: boolean }', '{ ok: boolean }[]', 'User | { id: string }', "'a' | 'b'", 'Promise<{ ok: boolean }>', '() => { ok: boolean }', '() => Promise<void>', 'x is User', '[A, B]']) {
    assert.deepStrictEqual(outline(`export async function load(id: string): ${type} ${body}\nfunction next(a) {}\n`), [`async function load(id: string): ${type}`, 'function next(a)']);
    assert.deepStrictEqual(outline(`class A {\n  list(): ${type} ${body}\n  after(b) {}\n}\n`), [`class A { list(): ${type}; after(b) }`]);
    assert.deepStrictEqual(outline(`const f = function (a): ${type} ${body};\n`), [`const f = (a): ${type} => …`]);
  }
  // No body: declarations and overloads.
  assert.deepStrictEqual(outline('declare function f(a): { ok: boolean };\nfunction g(): Promise<User>;\n'), ['function f(a): { ok: boolean }', 'function g(): Promise<User>']);
  // The return type is still being typed.
  for (const type of ['', ' Promise<', ' User |', ' () =>']) {
    for (const end of ['\n', ';\n']) {
      const out = outline(`function load(id):${type} ${body}${end}function next(a): Promise<void> {}\n`);
      assert.ok(!/SECRET|41414|limit/.test(out.join()), out.join('\n'));
      assert.strictEqual(out[out.length - 1], 'function next(a): Promise<void>');
    }
  }
});

test('outline: import lines', () => {
  const lines = (text, lang = 'typescript') => scan(text, lang).imports.map((i) => i.text);
  for (const line of ["import A from 'a'", "import $ from 'jquery'", "import type { B } from './b'", "import type C from 'c'", "import D, { e as f, g } from 'd'", "import * as h from 'h'", "import I, * as j from 'i'", "import type from 't'", "const k = require('k')", "let { l, m: n } = await import('l')"]) {
    assert.deepStrictEqual(lines(`${line};\n`), [line]);
  }
  assert.deepStrictEqual(lines("import {\n  a, // SECRET\n  type B,\n} from\n  './x';"), ["import { a, B } from './x'"]);
  assert.deepStrictEqual(lines("import{a}from'x'\nimport b,{c}from'y'"), ["import { a } from 'x'", "import b, { c } from 'y'"]);
  const spec = scan("const { a = 'SECRET' } = require('./x');", 'javascript').imports[0].spec;
  assert.strictEqual(spec, './x');
  assert.deepStrictEqual(lines('import a.b as c, d\nfrom ..e import (\n    f as g,  # SECRET\n    h,\n)\nfrom i import *\n', 'python'), ['import a.b as c, d', 'import a.b as c, d', 'from ..e import f as g, h', 'from i import *']);
});

test('outline: unfinished code above a long comment is read in linear time', () => {
  const js = ['import us', 'import type us', 'import us,', 'import { a }', 'import * as us', 'import', 'export', 'export type', 'export { a }', 'export default us', 'module.exports =', 'const { a } =', 'const a = require(', 'const a = await', 'type us', 'type Us =', 'function', 'function us', 'class us', 'let us', 'let us:', 'exports.us', 'const f = async', 'class A { get', 'class A { a:', 'function f(a'];
  const py = ['import us', 'from us', 'from us import', 'from us import (', 'def us', 'class us', 'us', 'us:', 'def f(a) ->'];
  for (const [list, lang, comment] of [[js, 'typescript', `/* ${'x'.repeat(100000)} */ y`], [js, 'typescript', `\n/**\n${' * An ordinary line of text about the module.\n'.repeat(2000)} */\nz`], [py, 'python', `# ${'x'.repeat(100000)}\ny`], [py, 'python', `""" ${'x'.repeat(100000)} """ y`]]) {
    for (const start of list) {
      const from = Date.now();
      scan(`${start} ${comment}`, lang);
      assert.ok(Date.now() - from < 5000, `${start}: ${Date.now() - from} ms`);
    }
  }
});

test('outline: getters and properties are fields', () => {
  assert.deepStrictEqual(outline('class A {\n  set a(v: string) {}\n  get a(): string { return 1; }\n  static get b() { return 1; }\n  set c(v: number) {}\n  get(id) {}\n  set(id, v) {}\n}\n'), ['class A { a: string; static b; c: number; get(id); set(id, v) }']);
  assert.deepStrictEqual(
    outline('class A:\n    @property\n    def total(self) -> int:\n        return 1\n\n    @total.setter\n    def total(self, v):\n        pass\n\n    @functools.cached_property\n    def rows(self):\n        pass\n\n    @staticmethod\n    def make(x):\n        pass\n\n    def after(self):\n        pass\n', 'python'),
    ['class A { total: int; rows; def make(x); def after(self) }']
  );
});

test('outline: literal types keep their text', () => {
  assert.deepStrictEqual(outline("function setMode(mode: 'light' | 'dark' = 'SECRET', o: { a: 'x  )' }, on: (e: 'up') => void): 'ok' | '' {}\n"), ["function setMode(mode: 'light' | 'dark' = …, o: { a: 'x  )' }, on: (e: 'up') => void): 'ok' | ''"]);
  assert.deepStrictEqual(outline("class A {\n  s: 'on' | 'off' = 'SECRET';\n  mode:\n    | 'light'\n    | 'dark' = 'SECRET';\n  go(a?: 'x', ...b: 'y'[]): Pick<User, 'id'> {}\n}\n"), ["class A { s: 'on' | 'off'; mode: | 'light' | 'dark'; go(a?: 'x', ...b: 'y'[]): Pick<User, 'id'> }"]);
  assert.deepStrictEqual(outline("const m: Record<'a' | 'b', number> = { a: 41414 };\nconst f = (k: 'q'): 'r' => 'SECRET';\nlet h: { on(e: 'x'): void };\n"), ["const m: Record<'a' | 'b', number> = { a }", "const f = (k: 'q'): 'r' => …", "let h: { on(e: 'x'): void }"]);
  assert.deepStrictEqual(outline('def mode(m: Literal["r", "w"] = "SECRET", u: Optional["User"] = None) -> Literal["a"]:\n    pass\nclass A:\n    k: Literal["x", "y"] = "SECRET"\n    j: Literal[\n        "p",\n    ]\n', 'python'), ['def mode(m: Literal["r", "w"] = …, u: Optional["User"] = …) -> Literal["a"]', 'class A { k: Literal["x", "y"]; j: Literal["p"] }']);
});

test('outline: defaults of type parameters stay whole', () => {
  assert.deepStrictEqual(outline("class A<T = any, K = 'a'> extends B<T> { x: T }\nlet f: <T = string>(a: T) => void;\n"), ["class A<T = any, K = 'a'> extends B<T> { x: T }", 'let f: <T = string>(a: T) => void']);
});

test('outline: B-17 a field value on the next line gives no members and no values', () => {
  assert.deepStrictEqual(outline("class A {\n  timeout =\n    41414;\n  logger =\n    LoggerFactory.create('x');\n  b = 1 +\n    41414;\n  c = a\n    ? call(1)\n    : other(2);\n  d: Map<string, number> =\n    new Map();\n  e = (x) =>\n    run(x);\n  re = /=/\n  items: Array<string>\n  last() {}\n}\n"), ['class A { timeout; logger; b; c; d: Map<string, number>; e(x); re; items: Array<string>; last() }']);
});

test('outline: B-18 a default is dropped whole', () => {
  assert.deepStrictEqual(outline('def f(a, key=lambda x, y: 41414, z=1, *, k=lambda *a, b=lambda c, d: 2: 3, last):\n    pass\n', 'python'), ['def f(a, key = …, z = …, *, k = …, last)']);
  assert.deepStrictEqual(outline('function f(m = new Map<string, number>(), a: Array<number>=[41414], b = x < 3, c = 1 << 2, d = [] as Pair<A, B>, e) {}\n'), ['function f(m = …, a: Array<number> = …, b = …, c = …, d = …, e)']);
});

test('outline: B-21 minified and badly unfinished files are read quickly', () => {
  const lines = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
  const slow = {
    'minified, wrapped': ['javascript', lines(75, () => 'function a(b,c){const d={e:1,f:function(g){return g}};return d}'.repeat(60))],
    enum: ['typescript', `enum E {\n${lines(14000, (i) => `  NAME_${i} = ${i},`)}\n}`],
    'unclosed classes': ['javascript', 'class A {\n'.repeat(30000)],
    'unclosed classes with methods': ['javascript', ('class A {\n' + 'x() {}\n'.repeat(120)).repeat(340)],
    'unclosed calls': ['javascript', 'function f(\n'.repeat(25000)],
    'unclosed Python defs': ['python', 'def f(\n'.repeat(40000)],
    'unclosed Python imports': ['python', 'from a import (\n'.repeat(19000)],
  };
  for (const [name, [lang, text]] of Object.entries(slow)) {
    const from = Date.now();
    scan(text, lang);
    assert.ok(Date.now() - from < 5000, `${name}: ${Date.now() - from} ms`);
  }
  // A minified file is skipped, an unfinished class ends at the next one.
  assert.deepStrictEqual(scan(`function a() {}\nconst b = [${'1,'.repeat(3000)}];\n`, 'javascript').items, []);
  assert.deepStrictEqual(outline('class A {\n  one() {}\nexport class B {\n  two() {}\n}\n').slice(0, 1), ['class A { one() }']);
});

test('outline: B-23 numbers in the heading of a class do not come out', () => {
  assert.deepStrictEqual(outline("class A extends make('x', 41414) { x = 1 }\n"), ['class A extends make(…) { x }']);
  assert.deepStrictEqual(outline('class A extends make({ pin: 41414 }) {}\nclass B extends lib[41414] {}\nclass C extends (x ? pick(41414) : D) {}\nclass E extends make(() => 41414) {}\nclass F extends make(true) {}\n').filter((t) => /41414|true/.test(t)), []);
  assert.deepStrictEqual(outline('class A extends make({ pin: 41414 }) { x = 1 }\nclass B extends React.Component<{ name: string }, State> {\n  go(x) {}\n}\n'), ['class A extends make(…) { x }', 'class B extends React.Component<{ name: string }, State> { go(x) }']);
  assert.deepStrictEqual(outline("class A<T> extends B<T[number]['id'], ['a', T]> {}\n"), ["class A<T> extends B<T[number]['id'], ['a', T]>"]);
  assert.deepStrictEqual(outline("class A extends Mix(Base, lib.Other) {}\nclass B extends make() {}\nclass C<F extends (a: 'x') => void> extends D<F, string[]> implements G {}\n"), ['class A extends Mix(Base, lib.Other)', 'class B extends make()', "class C<F extends (a: 'x') => void> extends D<F, string[]> implements G"]);
});

test('outline: B-23 the rest of a line with an unfinished string is not read', () => {
  const cases = [
    ["const o = { a: 'x, SECRET, b: 1 };\nconst after = 1;\n", ['const o = { a }', 'const after']],
    ["const o = {\n  a: 'x, SECRET, b: 41414,\n  c(d) {},\n};\nconst after = 1;\n", ['const o = { a, c(d) }', 'const after']],
    ["const o = { a: 'x, b: 'y, SECRET' };\nconst after = 1;\n", ['const o = { a }', 'const after']],
    ["function f(a = 'it, SECRET, b) {}\nfunction next(c) {}\n", ['function f(a = …)', 'function next(c)']],
    ["type T = 'x; const KEY = 41414\nconst after = 1;\n", ['type T =', 'const after']],
    ["const o = { a: 'x \\\r\n SECRET, b', c: 1 };\nconst after = 1;\n", ['const o = { a, c }', 'const after']],
    // The brackets, comments and templates of that line still count, so the code below is read as before.
    ["const V = () => {\n  return <p>Don't {t('SECRET')}</p>; // :)\n};\nfunction next(a) {}\n", ['const V = () => …', 'function next(a)']],
    ["const V = () => {\n  return <p>Don't {`a\n const SECRET = '`}</p>;\n};\nfunction next(a) {}\n", ['const V = () => …', 'function next(a)']],
  ];
  for (const [text, want] of cases) assert.deepStrictEqual(outline(text, 'javascriptreact'), want);
  assert.deepStrictEqual(outline('function f(a){return"b"in a}function g(c){}\n', 'javascript'), ['function f(a)', 'function g(c)']);
  assert.deepStrictEqual(outline("def f(a='x, SECRET, b=1):\n    pass\ndef g(a='x, b='y, SECRET'):\n    pass\ndef h(a=f\"{d[\"k\"]}\", b=1):\n    pass\n", 'python'), ['def f(a = …)', 'def g(a = …)', 'def h(a = …, b = …)']);
});

test('outline: B-26 numbers in the heading of a Python class do not come out', () => {
  assert.deepStrictEqual(outline("class A(make('x', 41414), Mix(Base2), Generic[T], n=41414):\n    pass\nclass B(make(-1.5e3, True), lib.v2.Base):\n    pass\n", 'python'), ['class A(make(…, …), Mix(Base2), Generic[T], n = …)', 'class B(make(-…, …), lib.v2.Base)']);
});

test('outline: B-27 an unfinished class heading ends before the next statement', () => {
  const config = "const config = { apiKey: 'SECRET', port: 41414 };\n";
  for (const heading of ['class A extends B\n\n', 'class A extends B\n', 'class A\n', 'class A extends\n', 'class A extends B<\n', 'class A implements C,\n', 'class A extends\n\n']) {
    assert.deepStrictEqual(outline(`export ${heading}${config}`), ['const config = { apiKey, port }'], heading);
  }
  assert.deepStrictEqual(outline("class A extends B\nuser['x'] = { key: 'SECRET' };\n"), []);
  const whole = ['class A extends Mix(B) implements C, D { go() }'];
  assert.deepStrictEqual(outline('class A\n  extends\n    Mix(B)\n  // note\n  implements\n    C,\n    D\n{\n  go() {}\n}\n'), whole);
  assert.deepStrictEqual(outline('class A extends Mix(\n  B\n) implements C\n  , D {\n  go() {}\n}\n'), ['class A extends Mix(B) implements C , D { go() }']);
  const from = Date.now();
  scan('class A extends B<\n'.repeat(15000), 'typescript');
  assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms`);
});

test('outline: B-29 a Python string that ends at the start of a line does not end the class', () => {
  const text = 'class Repo:\n    QUERY = """\nselect (\n"""\n    BOTH = join("""\na\n""", """\nb\n""")\n\n    def find(self, id):\n        """\ndef fake(x):\n"""\n        return id\n\n    def save(self, row=\'a\\\nb\'):\n        pass\n\ndef other(): pass\n';
  for (const t of [text, text.replace(/\n/g, '\r\n')]) assert.deepStrictEqual(outline(t, 'python'), ['class Repo { QUERY; BOTH; def find(self, id); def save(self, row = …) }', 'def other()']);
});

test('outline: async is kept', () => {
  assert.deepStrictEqual(outline('const load = async (id) => {};\nconst one = async id => id;\nconst two = async function (a) {};\nconst no = (a) => a;\n', 'javascript'), ['const load = async (id) => …', 'const one = async (id) => …', 'const two = async (a) => …', 'const no = (a) => …']);
  assert.deepStrictEqual(outline('class A {\n  async pay(id) {}\n  static async of(a) {}\n  send = async (x) => {};\n  async *rows() {}\n  async(x) {}\n}\n', 'javascript'), ['class A { async pay(id); static async of(a); async send(x); async *rows(); async(x) }']);
  assert.deepStrictEqual(outline('exports.send = async (to) => {};\nexports.stop = (now) => {};\n', 'javascript'), ['async function send(to)', 'function stop(now)']);
});

function project(files) {
  const root = fs.mkdtempSync(path.join(tmp, 'project-'));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  return root;
}
// The whole text counts as shown, so only imported names come back.
async function imported(files, main, options) {
  const root = project(files);
  const text = files[main];
  const languageId = main.endsWith('.py') ? 'python' : 'typescript';
  const r = await collectNames(Object.assign({ text, languageId, start: 0, cursor: text.length, end: text.length, file: path.join(root, main), root, maxMs: 5000 }, options && options(root)));
  return r.text;
}

test('context: names above and below the lines shown, and inside the function around the cursor', async () => {
  const pad = '  work();\n'.repeat(50);
  const text = `import { x } from 'pkg';\nfunction first() { const no = 1; }\nfunction around(a) {\n  const early = 1;\n${pad}  \n${pad}}\nfunction last() {}\n`;
  const cursor = text.indexOf('  \n') + 2;
  const r = await collectNames({ text, languageId: 'javascript', start: cursor - 100, cursor, end: cursor + 100 });
  assert.strictEqual(r.text, "In this file, outside the lines shown:\nimport { x } from 'pkg'\nfunction first()\nfunction around(a)\nconst early\nfunction last()");
  assert.strictEqual((await collectNames({ text, languageId: 'javascript', start: 0, cursor, end: text.length })).text, '');
  assert.strictEqual((await collectNames({ text, languageId: 'ruby', start: cursor, cursor, end: cursor })).text, '');
});

test('context: size limit keeps the nearest names', async () => {
  const text = Array.from({ length: 2000 }, (_, i) => `function name${i}(a) {}\n`).join('');
  const r = await collectNames({ text, languageId: 'javascript', start: text.length, cursor: text.length, end: text.length });
  assert.ok(r.text.length <= 5000 && r.text.length > 4000, String(r.text.length));
  assert.ok(r.text.includes('name1999(') && !r.text.includes('name0('));
});

test('context: kinds of imports', async () => {
  const lib = 'export function one(a) {}\nexport function two(b) {}\nfunction own() {}\nexport default class Main { go(x) {} private no() {} }\n';
  const only = async (line, extra) => (await imported(Object.assign({ 'a.ts': line, 'lib.ts': lib }, extra), 'a.ts')).split('\n').slice(1).join('\n');
  assert.strictEqual(await only("import { one } from './lib';"), 'function one(a)');
  assert.strictEqual(await only("import { one as uno } from './lib.js';"), 'function one(a) (imported as uno)');
  assert.strictEqual(await only("import M, {\n  two,\n} from './lib';"), 'function two(b)\nclass Main { go(x) } (imported as M)');
  assert.strictEqual(await only("import * as l from './lib';"), 'l: function one(a)\nl: function two(b)\nl: class Main { go(x) }');
  assert.strictEqual(await only("const { one: uno } = require('./lib');"), 'function one(a) (imported as uno)');
  assert.strictEqual(await only("import { one } from './dir';", { 'dir/index.ts': "export * from '../lib';" }), 'function one(a)');
  assert.strictEqual(await only("import { uno } from './dir';", { 'dir/index.ts': "export { one as uno } from '../lib';" }), 'function one(a) (imported as uno)');
  assert.strictEqual(await only("const s = require('./svc');", { 'svc.js': 'function send(to) {}\nmodule.exports = { send, stop(now) {} };' }), 's: function send(to)\ns: stop(now)');
  assert.strictEqual(await only("const s = require('./svc');", { 'svc.js': 'exports.send = async (to) => {};' }), 's: async function send(to)');
  assert.strictEqual(await only("import { gone } from './lib';\nimport x from 'react';\nimport './side.css';"), '');
});

test('context: shortcut paths', async () => {
  const files = { 'src/app/a.ts': "import { one } from '@/lib/x';", 'src/lib/x.ts': 'export const one = (a) => a;' };
  const want = "From '@/lib/x':\nconst one = (a) => …";
  assert.strictEqual(await imported({ ...files, 'tsconfig.json': '{ /* c */ "compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, }' }, 'src/app/a.ts'), want);
  assert.strictEqual(await imported({ ...files, 'jsconfig.json': '{ "extends": "./base" }', 'base.json': '{ "compilerOptions": { "baseUrl": "src", "paths": { "@/*": ["*"] } } }' }, 'src/app/a.ts'), want);
  assert.strictEqual(await imported({ ...files, 'tsconfig.json': '{ broken' }, 'src/app/a.ts'), '');
});

test('context: Python imports', async () => {
  const files = { 'app/repo.py': 'class Repo:\n    def one(self, ref):\n        pass\n    def _no(self):\n        pass\n', 'app/__init__.py': 'from .repo import Repo\n' };
  const only = async (line) => (await imported({ ...files, 'app/api/a.py': line }, 'app/api/a.py')).split('\n').slice(1).join('\n');
  const repo = 'class Repo { def one(self, ref) }';
  assert.strictEqual(await only('from ..repo import Repo\n'), repo);
  assert.strictEqual(await only('from app.repo import (\n    Repo as R,\n)\n'), `${repo} (imported as R)`);
  assert.strictEqual(await only('from app import Repo\n'), repo);
  assert.strictEqual(await only('from app import repo\n'), `repo: ${repo}`);
  assert.strictEqual(await only('import app.repo as r\n'), `r: ${repo}`);
  assert.strictEqual(await only('import os\nfrom typing import Any\n'), '');
});

test('context: never reads outside the open folder, packages, hidden or non-code files', async () => {
  const outside = project({ 'lib.ts': 'export function leak(a) {}' });
  const leak = 'export function leak(a) {}';
  const main = [
    `import { leak } from '${outside}/lib';`,
    `import { leak as b } from '../${path.basename(outside)}/lib';`,
    "import { leak as c } from './node_modules/p/lib';",
    "import { leak as d } from './.env';",
    "import { leak as e } from './.hidden/lib';",
    "import { leak as f } from './key.pem';",
    "import { leak as g } from './link';",
  ].join('\n');
  const root = project({ 'a.ts': main, 'node_modules/p/lib.ts': leak, '.env': leak, '.env.ts': leak, '.hidden/lib.ts': leak, 'key.pem': leak });
  fs.symlinkSync(path.join(outside, 'lib.ts'), path.join(root, 'link.ts'));
  const r = await collectNames({ text: main, languageId: 'typescript', start: 0, cursor: 0, end: main.length, file: path.join(root, 'a.ts'), root, maxMs: 5000 });
  assert.strictEqual(r.text, '');
});

test('context: B-19 at most 8 project files are read', async () => {
  const count = async (files, main) => {
    const read = new Set();
    const { readFile } = fs.promises;
    fs.promises.readFile = (f, ...rest) => (/\.(?:ts|py)$/.test(f) && read.add(f), readFile(f, ...rest));
    try {
      return [await imported(files, main), read.size];
    } finally {
      fs.promises.readFile = readFile;
    }
  };
  const many = (n, make) => Object.fromEntries(Array.from({ length: n }, (_, i) => make(i)));
  const nums = Array.from({ length: 30 }, (_, i) => i);
  const [py, pyRead] = await count({ 'a.py': `from app.routes import ${nums.map((i) => `mod_${i}`).join(', ')}\n`, 'app/routes/__init__.py': '', ...many(30, (i) => [`app/routes/mod_${i}.py`, `def go${i}(a):\n    pass\n`]) }, 'a.py');
  assert.ok(pyRead <= 8 && py.includes('mod_0: def go0(a)'), `${pyRead} ${py}`);
  // Names passed on by index files count too, tsconfig.json does not; the names used in the text go first.
  const main = `${nums.map((i) => `import { n${i} } from '@/m${i}';`).join('\n')}\nn29();\n`;
  const [ts, tsRead] = await count({ 'a.ts': main, 'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }', ...many(30, (i) => [`m${i}.ts`, `export function n${i}(a) {}`]) }, 'a.ts');
  assert.ok(tsRead === 8 && ts.includes('function n29(a)') && ts.includes('function n6(a)'), `${tsRead} ${ts}`);
  const [passed, passedRead] = await count({ 'a.ts': "import { x } from './index';", 'index.ts': nums.map((i) => `export * from './p${i}';`).join('\n'), ...many(30, (i) => [`p${i}.ts`, i === 5 ? 'export const x = (a) => a;' : '']) }, 'a.ts');
  assert.ok(passedRead <= 8 && passed.includes('const x = (a) => …'), `${passedRead} ${passed}`);
});

test('context: B-20 the text never passes 5,000 characters, and lines stay whole', async () => {
  const long = 'x'.repeat(110);
  const nums = Array.from({ length: 60 }, (_, i) => i);
  for (const ext of ['py', 'ts']) {
    const main = nums.map((i) => (ext === 'py' ? `from ${long}${long}_${i} import n${i}` : `import { n${i} } from './${long}${long}_${i}';`)).join('\n');
    const own = nums.map((i) => (ext === 'py' ? `def own_${long}_${i}(a):\n    pass` : `function own_${long}_${i}(a) {}`)).join('\n');
    const files = Object.fromEntries(nums.map((i) => [`${long}${long}_${i}.${ext}`, nums.map((k) => (ext === 'py' ? `def n${i}(${long}${k}):\n    pass` : `export function n${i}(${long}${k}) {}`)).join('\n')]));
    const text = `${main}\n${own}\n`;
    const out = await imported({ [`a.${ext}`]: text, ...files }, `a.${ext}`, () => ({ start: text.length, cursor: text.length, end: text.length }));
    assert.ok(out.length <= 5000 && out.length > 4000, String(out.length));
    for (const line of out.split('\n')) assert.ok(/^(?:From '.*':|In this file, .*:|.*\)|import .*'|from .* n\d+)$/.test(line), line);
    assert.ok(!/:\n(?:From|In this)/.test(out) && !out.endsWith(':'), 'no header without names');
  }
});

test('context: B-22 one member of a required file', async () => {
  const svc = { 'svc.js': 'exports.send = async (to) => {};\nexports.stop = (now) => {};\n', 'all.js': 'function send(to) {}\nfunction stop(now) {}\nmodule.exports = { send, stop };\n' };
  const only = async (line) => (await imported(Object.assign({ 'a.ts': line }, svc), 'a.ts')).split('\n').slice(1).join('\n');
  assert.strictEqual(await only("const send = require('./svc').send;"), 'async function send(to)');
  assert.strictEqual(await only("const post = require('./all').send;"), 'function send(to) (imported as post)');
  for (const line of ["const x = require('./svc').gone;", "const x = require('./svc').send(1);", "const x = require('./svc')(41414);", "const x = require('./svc').a.send;", "const { to } = require('./svc').send;"]) assert.strictEqual(await only(line), '');
  const text = (line) => scan(line, 'javascript').imports[0].text;
  assert.strictEqual(text("const a = require('./svc').send;"), "const a = require('./svc').send");
  assert.strictEqual(text("const a = require('./svc').make('SECRET');"), "const a = require('./svc').make(…)");
});

test('context: unsaved text of an imported file wins, a slow disk is not waited for', async () => {
  const files = { 'a.ts': "import { one } from './lib';", 'lib.ts': 'export function one(old) {}' };
  assert.strictEqual(await imported(files, 'a.ts', () => ({ openText: (f) => (f.endsWith('lib.ts') ? 'export function one(fresh) {}' : undefined) })), "From './lib':\nfunction one(fresh)");
  const stat = fs.promises.stat;
  fs.promises.stat = () => new Promise(() => {});
  try {
    assert.strictEqual(await imported(files, 'a.ts', () => ({ maxMs: 20 })), '');
  } finally {
    fs.promises.stat = stat;
  }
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
      getWorkspaceFolder: () => (state.folder ? { uri: { fsPath: state.folder } } : undefined),
      textDocuments: state.openDocs,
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
    editorSettings: {}, workspaceSettings: {}, updates: [], log: [], messages: [], errors: [], warnings: [], executed: [], global: {}, openDocs: [],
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

test('flow: names from imported files are sent, can be switched off, and are part of the cache', async () => {
  const text = "const { rate } = require('./rates');\nfunction sum(a, b) {\n  \n}\n";
  const root = project({ 'sum.js': text, 'rates.js': "function rate(region, year = 'SECRET') {}\nmodule.exports = { rate };\n" });
  for (const widerContext of [undefined, false]) {
    await withExtension('ok', async ({ state, vs, run }) => {
      const doc = makeDoc(vs, text, `file://${root}/sum.js`);
      doc.uri.scheme = 'file';
      doc.uri.fsPath = path.join(root, 'sum.js');
      state.folder = root;
      state.editor.document = doc;
      state.editor.selection.active = new vs.Position(2, 2);
      const before = calls().length;
      await run('claudeSuggest.suggest');
      const sent = calls()[calls().length - 1].input;
      assert.strictEqual(sent.includes('function rate(region, year = …)'), widerContext !== false, sent);
      assert.ok(!sent.includes('SECRET') && !state.log.join().includes('rate('));
      if (widerContext === false) {
        const lines = text.split('\n');
        const prefix = lines.slice(0, 2).join('\n') + '\n  ';
        assert.strictEqual(sent, core.buildPrompt({ fileName: 'sum.js', languageId: 'javascript', prefix, suffix: '\n}\n', maxLines: 15 }));
        return;
      }
      await run('claudeSuggest.suggest');
      assert.strictEqual(calls().length, before + 1, 'same names: served from the cache');
      const file = path.join(root, 'rates.js');
      state.openDocs.push({ isDirty: true, uri: { fsPath: file }, getText: () => 'function rate(changed) {}\nmodule.exports = { rate };\n' });
      await run('claudeSuggest.suggest');
      assert.strictEqual(calls().length, before + 2, 'the imported file changed: asked again');
      assert.ok(calls()[calls().length - 1].input.includes('function rate(changed)'));
    }, { widerContext });
  }
});

test('flow: cancel while names are being read', async () => {
  await withExtension('ok', async ({ state, run }) => {
    const before = calls().length;
    const p = run('claudeSuggest.suggest');
    run('claudeSuggest.cancel');
    await p;
    assert.strictEqual(calls().length, before);
    assert.ok(state.messages.some((m) => /cancelled/.test(m)));
    assert.ok(!/working/.test(state.status.tooltip));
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
