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
| `claudeSuggest.maxSuggestionLines` | 15 | Longest suggestion kept |
| `claudeSuggest.showLightbulb` | true | Show the lightbulb action |
| `claudeSuggest.monthlyLimitUsd` | 0 | Monthly limit on estimated cost, 0 = off |
| `claudeSuggest.cliPath` | `claude` | Path to the CLI if VS Code cannot find it |
| `claudeSuggest.timeoutSeconds` | 45 | Give up after this long |
| `claudeSuggest.subscriptionOnly` | true | Hide API key variables from the CLI so only the subscription login is used |

## Personal Claude settings

Suggestion requests do not load your own Claude settings, `CLAUDE.md`, hooks or plugins. That keeps them small and fast.
Values set only in `~/.claude/settings.json`, such as a proxy, therefore do not apply to suggestions.

## Tests

- `npm test`: no network, uses a fake CLI.
- `npm run test:live [haiku|sonnet|opus]`: real requests at typical cursor positions, uses your subscription.

## Troubleshooting

- **"Claude Code CLI not found"**: run `where claude` (Windows) or `which claude` (macOS/Linux) and put that path in `claudeSuggest.cliPath`.
- **"Not signed in"**: run `claude` in a terminal and sign in.
- **Details of the last request**: View → Output → choose **Claude Suggest**.
