'use strict';
// Real requests where the right name is outside the lines around the cursor (uses your subscription):
// node test/live-context.js [haiku|sonnet|opus] [runs per case]
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../lib/core');
const { runClaude } = require('../lib/cli');
const { placeSuggestion } = require('../lib/place');
const { collectNames } = require('../lib/context');

const model = process.argv[2] || 'haiku';
const runs = Number(process.argv[3]) || 3;
const LINES_BEFORE = 60;
const LINES_AFTER = 20;

// Unrelated code that pushes the top of the file out of the window.
const filler = Array.from({ length: 24 }, (_, i) => `function step${i}(n) {\n  return n + ${i};\n}\n`).join('\n');
const pyFiller = Array.from({ length: 24 }, (_, i) => `def step_${i}(n):\n    return n + ${i}\n\n`).join('\n');

// name, language, files ('|' is the cursor, in the first file), what the finished line must hold
const cases = [
  [
    'function far up the file', 'javascript',
    { 'src/team.js': `async function loadRosterFor(teamId) {\n  return db.members.find({ teamId, active: true });\n}\n\n${filler}\nasync function dashboard(teamId) {\n  // the active members of this team\n  const members = await |\n  return { members };\n}\n` },
    /await loadRosterFor\(teamId\)/,
  ],
  [
    'half-typed name far up the file', 'javascript',
    { 'src/dunning.js': `const overdueLedgerRows = loadRows();\n\n${filler}\nfunction remindAll() {\n  for (const row of overdue|) {\n    send(row);\n  }\n}\n` },
    /of overdueLedgerRows\) \{/,
  ],
  [
    'method of the same class far up', 'javascript',
    { 'src/cart.js': `class Cart {\n  sumInCents(currency) {\n    return this.items.reduce((n, i) => n + i.cents, 0);\n  }\n\n${filler.replace(/^function /gm, '  ').replace(/^ {2}return/gm, '    return').replace(/^}/gm, '  }')}\n  receipt(currency) {\n    // the total of the cart\n    const total = this.|\n    return format(total);\n  }\n}\n` },
    /this\.sumInCents\(currency\)/,
  ],
  [
    'arguments of an imported function', 'javascript',
    {
      'src/orders.js': "const { createInvoice } = require('./billing');\n\nfunction bill(order) {\n  return createInvoice(|);\n}\n",
      'src/billing.js': 'function createInvoice({ customerRef, amountCents, dueOn }) {\n  return api.post({ customerRef, amountCents, dueOn });\n}\n\nmodule.exports = { createInvoice };\n',
    },
    /customerRef[^]*amountCents/,
  ],
  [
    'fields of an imported type', 'typescript',
    {
      'src/ui/label.ts': "import type { Shipment } from '../types';\n\n// carrier and tracking code, separated by a space\nexport function label(s: Shipment): string {\n  return |\n}\n",
      'src/types.ts': 'export interface Shipment {\n  id: string;\n  haulierName: string;\n  waybillNo: string;\n}\n',
    },
    /haulierName[^]*waybillNo/,
  ],
  [
    'import through a shortcut path', 'typescript',
    {
      'src/app/page.ts': "import * as dates from '@/lib/dates';\n\nexport function dueText(due: Date): string {\n  // short label for the due date\n  return dates.|\n}\n",
      'src/lib/dates.ts': "export function toBriefLabel(d: Date): string {\n  return d.toISOString().slice(0, 10);\n}\n",
      'tsconfig.json': '{\n  // shortcuts\n  "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"], } }\n}\n',
    },
    /dates\.toBriefLabel\(due\)/,
  ],
  [
    'method of an imported Python class', 'python',
    {
      'app/service.py': 'from .repo import OrderRepo\n\n\ndef get_order(repo: OrderRepo, reference: str):\n    # look the order up by its reference\n    return repo.|\n',
      'app/repo.py': 'class OrderRepo:\n    def __init__(self, db):\n        self.db = db\n\n    def one_by_ref(self, reference: str):\n        return self.db.get(reference)\n',
    },
    /repo\.one_by_ref\(reference\)/,
  ],
  [
    'Python function far up the file', 'python',
    { 'app/tax.py': `def levy_for(amount, region):\n    return amount * RATES[region]\n\n\n${pyFiller}\ndef total(amount, region):\n    # add the tax\n    return amount + |\n` },
    /amount \+ levy_for\(amount, region\)/,
  ],
];

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-suggest-live-'));
  const promptFile = path.join(tmp, 'system.txt');
  fs.writeFileSync(promptFile, core.SYSTEM_PROMPT);
  const env = Object.assign({}, process.env);
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE']) delete env[k];

  let good = 0;
  const times = [];
  const tokens = [];
  let cost = 0;
  for (const [i, [name, languageId, files, want]] of cases.entries()) {
    const root = path.join(tmp, `case${i}`);
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text.replace('|', ''));
    }
    const main = Object.keys(files)[0];
    const [before, after] = files[main].split('|');
    const prefix = before.split('\n').slice(-LINES_BEFORE - 1).join('\n');
    const suffix = after.split('\n').slice(0, LINES_AFTER + 1).join('\n');
    const extra = process.env.NO_EXTRA
      ? ''
      : (await collectNames({
          text: before + after,
          languageId,
          start: before.length - prefix.length,
          cursor: before.length,
          end: before.length + suffix.length,
          file: path.join(root, main),
          root,
        })).text;
    if (process.env.SHOW) console.log(`--- ${name}\n${extra}\n`);
    if (process.env.SHOW === 'only') continue;
    const results = await Promise.all(
      Array.from({ length: runs }, async () => {
        const start = Date.now();
        const out = await runClaude({
          cliPath: 'claude',
          args: core.buildArgs({ model, systemPromptFile: promptFile, effort: 'low' }),
          input: core.buildPrompt({ fileName: path.basename(main), languageId, prefix, suffix, maxLines: 15, extra }),
          cwd: tmp,
          env,
          timeoutMs: 45000,
        });
        times.push(Date.now() - start);
        const parsed = core.parseCliOutput(out.stdout);
        if (!parsed || parsed.isError) return `error: ${out.stderr || (parsed && parsed.text) || out.code}`;
        tokens.push(parsed.inputTokens);
        cost += parsed.costUsd;
        const text = placeSuggestion(parsed.text, { prefix, suffix, languageId, maxLines: 15, tabSize: languageId === 'python' ? 4 : 2 });
        const line = prefix.split('\n').pop() + text + suffix.split('\n')[0];
        return want.test(line) ? true : line.trim();
      })
    );
    const ok = results.filter((r) => r === true).length;
    good += ok;
    console.log(`${ok}/${runs}  ${name}`);
    for (const r of new Set(results.filter((r) => r !== true))) console.log(`       got: ${r.replace(/\n/g, '\n            ')}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  const mid = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
  console.log(`\n${model}: ${good}/${cases.length * runs} right, median ${mid(times)}ms, median ${mid(tokens)} tokens in, ${core.money(cost)} est.`);
  process.exit(good === cases.length * runs ? 0 : 1);
})();
