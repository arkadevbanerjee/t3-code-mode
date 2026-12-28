# Code Mode for any agent that speaks MCP

The Claude plugin in this repository runs scripts on Claude's own tool calls, so it works only in Claude Code. This server is for
other agents. It offers one tool, `run`: the agent writes a JavaScript script, and the steps of the script are calls to your **other MCP
servers**, such as your issue tracker or your database.

It pays off when a job needs many MCP calls: following a list page by page, looking up many items, or filtering large answers.

## Do you need it?

| Agent | Use |
|---|---|
| Claude Code in T3 Code | The [plugin](../README.md), which covers every Claude tool |
| Codex, OpenCode 2 | Probably nothing. They already run scripts. The server works there too, but we saw no speed gain |
| Antigravity | This server. Tested from its command line: 3.5 times faster on a list of 20 pages |
| Kiro, GitHub Copilot, Cursor and others | This server should work, since it is plain MCP, but nobody has tested it there yet. [Tell us](https://github.com/arkadevbanerjee/t3-code-mode/issues) |

## Set it up

It needs Node 25 or newer and has nothing to install. Clone this repository and write a config file with the servers that scripts may use:

```json
{
  "mcpServers": {
    "tracker": { "command": "npx", "args": ["-y", "your-tracker-mcp"], "env": { "TRACKER_TOKEN": "${TRACKER_TOKEN}" } },
    "docs": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }, "allow": ["add_comment"] }
  }
}
```

`${NAME}` is filled in from the environment, so keep keys out of the file. Then add this server to your agent:

```json
{
  "mcpServers": {
    "code-mode": { "command": "node", "args": ["/full/path/t3-code-mode/mcp/server.mjs", "/full/path/config.json"] }
  }
}
```

- **T3 Code:** add it in **Settings → Tools**. T3 Code hands it to
  [most of its agents](https://github.com/pingdotgg/t3code/blob/main/docs/user/tools.md), but not yet to Muse Code and Pi. New chats have it.
- **Antigravity on its own:** put it in `.agents/mcp_config.json` in your project.
- **Any other agent:** wherever it lists MCP servers.

Take the servers in the config out of the agent's own list. Otherwise it sees each tool twice and may go on calling them one by one.

## What scripts may do

An MCP server cannot see your agent's rules or ask for your approval. **Your agent asks at most once, for `run`, and not for each call
inside the script.** So the limits are here:

- Scripts can call only tools that their server marks as read-only (`readOnlyHint`). That mark is the word of the server, so list only
  servers you trust.
- To let scripts use another tool, name it in that server's `allow`. Scripts can then call it without asking you.
- There is no shell and there are no files. The agent uses its own tools for those.
- Scripts run in a separate Node process with no network, files, other processes or environment variables. This server makes the calls.

## Limits

- It cannot sign in with OAuth. Use a server that takes a key, or keep that server in the agent's own list.
- The chat shows a script as one step. Only the Claude plugin shows a row for each call.
- A script stops after 1,000 calls or 10 minutes, and one call after 2 minutes. One script runs at a time.

Tests: `node --test mcp/` from the top folder. Benchmark: [bench](../bench/README.md).
