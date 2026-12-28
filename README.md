# t3-code-mode

Code Mode for T3 Code. Claude Code gives its own Code Mode only to terminal and SDK sessions and refuses T3 Code
([anthropics/claude-code#109679](https://github.com/anthropics/claude-code/issues/109679)). This plugin adds one tool, `run`: Claude writes a JavaScript script, and each step of
the script is one of Claude's own tool calls. The idea comes from
[this T3 Code discussion](https://github.com/pingdotgg/t3code/discussions/36284).

## Install

Needs macOS or Linux, Node 25 or newer, Perl, and Claude Code at `~/.local/bin/claude`. If your usual `node` is older, put a
newer one on PATH as `t3-code-mode-node`. With neither, the tool is not added.

```
claude plugin install t3-code-mode --marketplace arkadevbanerjee/t3-code-mode
```

New T3 Code chats then have the tool. To see each step of a script as its own row, also clone this repository and set
T3 Code's Claude `binaryPath` to the full path of `bin/claude` in the clone.

## How it works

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
- Works in the main conversation and in helper agents. Each has its own runner, so its own variables, and a helper's rows
  show under its Agent call.
- To turn it off, uninstall the plugin and take `binaryPath` out of T3 Code's settings.
- For work on the plugin itself, name the clone in `CLAUDE_CODE_PLUGIN_DIRS` instead of installing it.

`runner/acorn.mjs` is acorn 8.15.0 (MIT, see acorn.LICENSE).

After a Claude Code or Node update: `claude plugin test <this folder>`, then ask a new T3 chat to run
`await $\`date\`.text()` as a script and look for the `date` row.
