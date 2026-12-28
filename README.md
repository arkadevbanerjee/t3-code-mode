# t3-code-mode

Code Mode for T3 Code: the agent writes one script instead of making many tool calls one by one. There are two ways in:

| Your agent | What to use | Scripts can call |
|---|---|---|
| Claude Code | The plugin, on this page | Every tool Claude has, under your own rules |
| Antigravity, and other agents that take MCP servers | [The MCP server](mcp/README.md) | Your MCP servers, read-only tools by default |
| Codex, OpenCode 2 | Probably neither: they already run scripts | |

On a list of 20 pages, Claude was 4.4 times faster with the plugin, and Antigravity 3.5 times faster with the MCP server. Kiro, Copilot and
Cursor are not tested yet, so [reports are welcome](https://github.com/arkadevbanerjee/t3-code-mode/issues).

## The Claude plugin

Claude Code gives its own Code Mode only to terminal and SDK sessions and refuses T3 Code
([anthropics/claude-code#109679](https://github.com/anthropics/claude-code/issues/109679)). This plugin adds one tool, `run`: Claude writes a JavaScript script, and each step of
the script is one of Claude's own tool calls. The idea comes from
[this T3 Code discussion](https://github.com/pingdotgg/t3code/discussions/36284).

![Side by side replay at real speed: the plugin finishes in 9.9 seconds, one call at a time takes 43.9 seconds](media/replay.gif)

This is a replay of real run logs at real speed ([video](media/replay.mp4)). When each step depends on the one before it, the
script does **21 tool calls in 3 trips to the model instead of 21 trips**. That was 4.4 times faster with 9 times fewer input tokens,
and every answer was right on both sides.

## Is it always this fast?

No. It depends on the job:

| Job | Time | Input tokens |
|---|---|---|
| Follow 20 linked pages with a tool, no shell | 4.4 times faster | 9.2 times fewer |
| Find 12 functions in 33,389 files | 16% faster, but the runs overlap | 15% fewer, but the runs overlap |
| Edit many files (older version of the plugin) | 37% slower | 10% more |

![Bar chart of both new jobs, with and without the plugin](media/results.svg)

Middle of 5 runs on each side. The first two jobs used Claude Sonnet 5.6; the third is from
[an earlier test](https://github.com/pingdotgg/t3code/discussions/36284#discussioncomment-20801488), where tokens were counted for the
whole job. The prompts, every run, and the scorer are in [bench](bench/README.md), so you can repeat the first two.

**Good for:** paging through lists, chains of MCP calls, many small lookups, large output that needs filtering.
**Not worth it for:** one command, a search that one shell line can do, bulk edits.

## What a script looks like

Follow a list to its end. Only the total goes back to Claude:

```js
let cursor, open = 0
do {
  const page = await tools.mcp__tracker__list_issues({ cursor })
  open += page.issues.filter((issue) => issue.state === 'open').length
  cursor = page.nextCursor
} while (cursor)
open
```

Run independent steps together:

```js
const [status, tests, pkg] = await Promise.all([
  $`git status --short`.about('Show changed files').lines(),
  $`npm test`.about('Run the tests').nothrow().text(),
  file('package.json').json(),
])
;({ changed: status.length, version: pkg.version, tests: tests.slice(-500) })
```

Find, change and check in one go:

```js
const files = await $`rg -l oldName src`.about('Find files that use the old name').lines()
for (const path of files) await edit(path, 'oldName', 'newName', { all: true })
await $`npx tsc --noEmit`.about('Check the types').nothrow().text()
```

(`mcp__tracker__list_issues` is a made-up tool; use the ones you have.)

## Install the Claude plugin

Needs macOS or Linux, Node 25 or newer, Perl, and Claude Code at `~/.local/bin/claude`. If your usual `node` is older, put a
newer one on PATH as `t3-code-mode-node`. With neither, the tool is not added.

```
claude plugin install t3-code-mode --marketplace arkadevbanerjee/t3-code-mode
```

New T3 Code chats then have the tool. To see each step of a script as its own row, also clone this repository and set
T3 Code's Claude `binaryPath` to the full path of `bin/claude` in the clone.

## How the Claude plugin works

```mermaid
flowchart LR
  C[Claude] -- one script --> R[Runner<br/>no files, no network]
  R -- each step --> G[Your rules, hooks<br/>and approvals]
  G --> T[Real tool]
  T -- result --> R
  R -- only the final answer --> C
```

- Adds the tool only when the session was started by
  T3 Code and Claude Code offers no `REPL` tool of its own.
- Adds a short system prompt section that makes scripts the default way of working.
- Every call goes through `$.agent.call` in `guarded()`, so it meets the rules, hooks, approval dialog and tool list of the
  conversation that made it. `$.tool.call` skips deny rules, so never use it.
- `runner/sandbox.mjs` runs the scripts in `node --permission` with an empty environment, started by its real path because
  Node's read limit refuses links: no files outside its own folder, no processes, no network. Node blocks the network only
  from version 25 on, so an older one is never used.
- `node:vm` keeps a script's variables, and is not a security boundary: a script can reach the runner's own process. So
  `register.ts` trusts nothing the runner says about a call. It makes each row from the call it really runs, and checks
  `file()` reads, which run as `cat`, against your `Read` deny rules first.
- Every step of a script shows in the chat as its own live row, like a call Claude makes directly. T3 Code draws only what
  Claude's output stream announces, and script steps are not announced, so `bin/claude` (T3 Code's `binaryPath` for
  Claude) runs Claude with `bin/rows.pl` on its output, and `register.ts` sends each step's start and end there. Without
  `bin/claude` scripts still run, but show as one closed row. The first 200 steps of a script get a row.
- A row reads as plain words when it has some: the script's row takes the script's `description` (`rows.pl` puts it where
  T3 Code would show "Run"), and a command's row takes what the script gave in `.about('...')`, else the command.
- Changing `binaryPath` in `~/.t3/userdata/settings.json` ends every live Claude chat process, so do it when none runs.
- A script stops after 1,000 calls or 10 minutes. When a command in it fails quietly behind `.nothrow()`, the result says so.
- Works in the main conversation and in helper agents. Each has its own runner, so its own variables, and a helper's rows
  show under its Agent call.
- To turn it off, uninstall the plugin and take `binaryPath` out of T3 Code's settings.
- For work on the plugin itself, name the clone in `CLAUDE_CODE_PLUGIN_DIRS` instead of installing it.

## Help make it better

Issues and pull requests are welcome, most of all security findings and benchmark runs on your own work, including ones where the
plugin loses. Thanks to [@TinBane](https://github.com/TinBane), whose review found that scripts could reach the network on older Node
versions and that `Read` rules did not cover `file()`.

`runner/acorn.mjs` is acorn 8.15.0 (MIT, see acorn.LICENSE).

After a Claude Code or Node update: `claude plugin test <this folder>`, then ask a new T3 chat to run
``await $`date`.text()`` as a script and look for the `date` row.
