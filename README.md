# Claude Suggest (on demand)

Inline code suggestions in VS Code through your local Claude Code CLI and your Claude subscription.
No API key. Nothing is sent to Claude until you ask for a suggestion.

## Setup

1. Install the CLI: `npm install -g @anthropic-ai/claude-code`
2. Run `claude` once in a terminal and sign in with your Claude subscription.
3. Install this extension: Extensions panel → `...` menu → **Install from VSIX...** → pick `claude-suggest-0.2.0.vsix`.

## Use

Put the cursor where you want code, then do any one of these:

- Press **Option+\\** on macOS, **Alt+\\** (or Ctrl+Alt+Space) on Windows and Linux
- Click the **sparkle button** at the top right of the editor
- Click the **lightbulb** on the line and choose **✨ Claude: suggest code here** (or press `Ctrl+.`)
- Right-click → **Claude Suggest: Suggest Code Here**
- Click **Claude: …** in the status bar (bottom right) → **Suggest code here**

The suggestion appears as grey ghost text. **Tab** accepts it, **Esc** dismisses it.
While a request is running, click the status bar item to cancel it.

If the lightbulb does not show on empty lines, set `editor.lightbulb.enabled` to `on` in VS Code settings.

## Model

Click **Claude: …** in the status bar and pick one; the current model is ticked. Or change `claudeSuggest.model`.

| Model | Use it for |
|---|---|
| Haiku (default) | Lines, small functions, boilerplate. Fastest and cheapest. |
| Sonnet | Trickier logic, when Haiku's answer is weak. |
| Opus | Rarely worth the cost for suggestions. |

## Usage tracking

- Hover the status bar item for today's count and estimated cost.
- Status bar item → **Show usage** for totals by day and by model, with accepted vs shown.
- Set `claudeSuggest.monthlyLimitUsd` to get a warning at 80% and a stop-and-ask at 100%.

The figures cover only this extension. Cost is the CLI's estimate at API prices, not a bill.
Your real balance is on your Claude account's usage page.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `claudeSuggest.model` | `haiku` | Model for suggestions |
| `claudeSuggest.customModel` | empty | Full model name that overrides the above |
| `claudeSuggest.effort` | `low` | Reasoning effort passed to the CLI |
| `claudeSuggest.linesBefore` | 60 | Lines above the cursor sent as context |
| `claudeSuggest.linesAfter` | 20 | Lines below the cursor sent as context |
| `claudeSuggest.widerContext` | true | Also send names from the rest of the file and from imported project files, see below |
| `claudeSuggest.maxSuggestionLines` | 15 | Longest suggestion kept |
| `claudeSuggest.showLightbulb` | true | Show the lightbulb action |
| `claudeSuggest.monthlyLimitUsd` | 0 | Monthly limit on estimated cost, 0 = off |
| `claudeSuggest.cliPath` | `claude` | Path to the CLI if VS Code cannot find it |
| `claudeSuggest.timeoutSeconds` | 45 | Give up after this long |
| `claudeSuggest.subscriptionOnly` | true | Hide API key variables from the CLI so only the subscription login is used |

## What is sent

Only when you ask for a suggestion:

- The file name, its language, and the lines around the cursor (`linesBefore`, `linesAfter`), exactly as written.
- With `claudeSuggest.widerContext` on, in JavaScript, TypeScript and Python: import lines, names and signatures from the
  rest of the file, and the names it imports from project files (at most 8 files, 5,000 characters in all).
  Type definitions are sent with their fields. Values of variables and defaults are left out as far as possible: the
  names are found by a text scan, so unfinished or unusual code can occasionally let a value through. Turn the setting
  off if that matters for your project.

Imported files are read only inside the open folder, and never from `node_modules`, hidden files or folders such as `.env`,
or files that are not code. Import shortcuts such as `@/lib/x` are read from `tsconfig.json` or `jsconfig.json`.
The Output panel shows how many names were added, not the names.

## Personal Claude settings

Suggestion requests do not load your own Claude settings, `CLAUDE.md`, hooks or plugins. That keeps them small and fast.
Values set only in `~/.claude/settings.json`, such as a proxy, therefore do not apply to suggestions.

## Tests

- `npm test`: no network, uses a fake CLI.
- `npm run test:live [haiku|sonnet|opus]`: real requests at typical cursor positions, uses your subscription.
- `npm run test:live-context [haiku|sonnet|opus] [runs]`: real requests where the right name is outside the lines around the cursor.

## Troubleshooting

- **"Claude Code CLI not found"**: run `where claude` (Windows) or `which claude` (macOS/Linux) and put that path in `claudeSuggest.cliPath`.
- **"Not signed in"**: run `claude` in a terminal and sign in.
- **Details of the last request**: View → Output → choose **Claude Suggest**.
