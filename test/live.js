'use strict';
// Real requests at typical cursor positions (uses your subscription): node test/live.js [haiku|sonnet|opus]
// Fails when the file would be broken, or the text is not where it belongs.
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../lib/core');
const { runClaude } = require('../lib/cli');
const { placeSuggestion } = require('../lib/place');

const model = process.argv[2] || 'haiku';
const cases = [
  ['empty indented line', 'function average(nums) {\n  const total = nums.reduce((a, b) => a + b, 0);\n  |\n}\n', /0\);\n {2}\S[^]*\n}\n$/],
  ['inside call brackets', 'function add(a, b) {\n  return a + b;\n}\nconst x = 2, y = 3;\nconsole.log(add(|));\n', /log\(add\([\w., ]+\)\);\n$/],
  ['end of a comment', 'const users = [{ name: "A", age: 20 }];\n\n// return the names of users older than 18|\n\nmodule.exports = { users };\n', /than 18\n(const|let|function)/],
  ['after an open brace', 'function isEven(n) {|\n}\n', /\{\n {2}\S[^]*\n}\n$/],
  ['middle of a word', 'const userList = [1, 2];\nfor (const u of user|) {\n  console.log(u);\n}\n', /of userList\) \{\n/],
  ['nested empty line', 'class Cart {\n  constructor() {\n    this.items = [];\n  }\n\n  total() {\n    let sum = 0;\n    for (const item of this.items) {\n      |\n    }\n    return sum;\n  }\n}\n', /items\) \{\n {6}\S[^]*\n {4}}\n {4}return sum/],
];

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-suggest-live-'));
  const promptFile = path.join(tmp, 'system.txt');
  fs.writeFileSync(promptFile, core.SYSTEM_PROMPT);
  const env = Object.assign({}, process.env);
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE']) delete env[k];
  let failed = 0;
  await Promise.all(
    cases.map(async ([name, src, want]) => {
      const i = src.indexOf('|');
      const prefix = src.slice(0, i);
      const suffix = src.slice(i + 1);
      let note = '';
      let result = '';
      let raw = '';
      const start = Date.now();
      try {
        const out = await runClaude({
          cliPath: 'claude',
          args: core.buildArgs({ model, systemPromptFile: promptFile, effort: 'low' }),
          input: core.buildPrompt({ fileName: 'a.js', languageId: 'javascript', prefix, suffix, maxLines: 15 }),
          cwd: tmp,
          env,
          timeoutMs: 45000,
        });
        const parsed = core.parseCliOutput(out.stdout);
        if (!parsed || parsed.isError) throw new Error(out.stderr || (parsed && parsed.text) || `exit ${out.code}`);
        raw = parsed.text;
        note = `${Date.now() - start}ms, ${parsed.inputTokens} tokens in`;
        result = prefix + placeSuggestion(raw, { prefix, suffix, languageId: 'javascript', maxLines: 15, tabSize: 2 }) + suffix;
        new Function(result); // parses it, does not run it
        if (!want.test(result)) throw new Error('not where it belongs');
        console.log(`ok   ${name} (${note})`);
      } catch (e) {
        failed++;
        console.log(`FAIL ${name} (${note}): ${e.message}\n     raw: ${JSON.stringify(raw)}\n${result}`);
      }
    })
  );
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${model}: ${cases.length - failed}/${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
