# Benchmark

Two jobs, five runs on each side, Claude Sonnet 5.6 in T3 Code on Linux, 28 December 2026. Both sides of a pair ran at the same time
on the same machine. Each cell is the middle run, then the lowest and highest. Every run is in [results.json](results.json).

## Follow 20 linked pages

600 made-up orders on 20 pages. Each page names the next one, as an API list does with its cursor. Both sides may use only the
`Read` tool, one page per call. `Read` stands in for tools that a shell cannot call, such as MCP tools. If a shell command could
do the job, the gap would be much smaller, as the second job shows.

| | With the plugin | Without |
|---|---|---|
| Time, seconds | 9.9 (9.3 to 10.2) | 43.9 (38.9 to 51.3) |
| Trips to the model | 3 (3 to 3) | 21 (21 to 21) |
| Input tokens, thousands | 95 (95 to 95) | 875 (875 to 892) |
| of these, not from cache | 14 (14 to 14) | 34 (34 to 36) |
| Output tokens | 786 (683 to 839) | 4833 (4426 to 5578) |
| Right answers | 40 of 40 | 40 of 40 |

## Find 12 functions

For 12 functions in the [T3 Code repository](https://github.com/pingdotgg/t3code) at `5930241266cb`: the defining file, the first
parameter, how many files mention it, and what it returns. Any search tool is allowed.

| | With the plugin | Without |
|---|---|---|
| Time, seconds | 91.9 (83.6 to 135.1) | 109.8 (56.5 to 136.1) |
| Trips to the model | 3 (3 to 4) | 4 (3 to 4) |
| Input tokens, thousands | 121 (110 to 174) | 142 (104 to 143) |
| of these, not from cache | 31 (22 to 40) | 22 (21 to 40) |
| Output tokens | 1967 (1900 to 2132) | 2193 (1991 to 2344) |
| Right answers | 179 of 180 | 180 of 180 |

This is close to a tie. Claude can put the whole search into one shell command without the plugin. The machine was also busy with
other work, so search times moved a lot. "What it returns" was not scored.

## Other agents, with the MCP server

The same 20 pages, now behind a real MCP server ([orders-mcp.mjs](orders-mcp.mjs)) with one tool that returns a page. Five runs on each side
on a Mac, 28 December 2026. Every run is in [agents-results.json](agents-results.json).

| Antigravity 1.6.3, Gemini 4 Hydrogen (medium) | With the server | Without |
|---|---|---|
| Time, seconds | 33.6 (30.1 to 34.6) | 116.9 (106.8 to 133.9) |
| Input tokens, thousands | 131 (111 to 132) | 674 (637 to 687) |
| Output tokens | 1715 (1418 to 2337) | 14323 (12366 to 17028) |
| Right answers | 5 of 5 | 5 of 5 |

"With" is the current version, run after the others. An earlier version, run in turns with "without", took 34.7 seconds. In one run
without the server, Antigravity first tried a workflow script of its own, which could not call the MCP tool.

| Codex 0.179.0, GPT-6 Luna (medium) | With the server (earlier version) | Without |
|---|---|---|
| Time, seconds | 13.8 (12.7 to 14.2) | 16.1 (10.9 to 26.8) |
| Input tokens, thousands | 89 (62 to 91) | 97 (46 to 241) |
| Right answers | 5 of 5 | 2 of 5 |

Codex already runs scripts by itself. Its two right runs without the server were faster and used about half the tokens. In the three wrong
ones it stopped before the last page. Five runs are too few to say that the server makes Codex more accurate.

OpenCode has scripts of its own too. One run in T3 Code, with the server added as in Settings → Tools, gave the right answer.

To repeat it, make the pages as shown below, then list either `orders-mcp.mjs` (its argument is the pages folder) or
[the server](../mcp/README.md) in the agent.

```
An MCP server here gives a long list of orders, one page per call, through a tool named list_orders. It is either offered to you directly or callable from scripts through a tool named run. Each page gives the cursor of the next one in "next"; the last one has null.
Go through all pages and report, over the orders with status "failed": how many there are, the sum of their amount, and how many there are per city.
Do not read any files and do not run shell commands.
Answer with one JSON object only: {"failed":0,"amount":0,"Agra":0,"Bhopal":0,"Kanpur":0,"Meerut":0,"Rohtak":0,"Sagar":0}
```

## What went wrong first

Two earlier tries on the second job used Haiku 5.5 and are not in the tables. In one, the script waited for each search in turn and
took 228 seconds against 47. In the other, it read tens of thousands of files one by one, so I stopped it. After that I changed the
tool's description to steer towards parallel steps, and a script now stops at 1,000 calls.

## Repeat it

```
node make-pages.mjs pages pages-key.json
git clone https://github.com/pingdotgg/t3code && git -C t3code checkout 5930241266cb
```

Start a new T3 Code chat for each run with one of the prompts below. Give each its own `TAG` and use full folder paths. Then:

```
node score.mjs ~/.claude/projects/<project> pages-key.json <tag> <tag>
node score.mjs ~/.claude/projects/<project> functions-key.json <tag> <tag>
```

Pages prompt. `ARM` is "Do it from scripts with mcp__t3-code-mode__run, where the call is tools.Read({file_path})." or
"Call Read directly. Do not use mcp__t3-code-mode__run."

```
Speed test TAG. Read-only.
The folder PAGES_FOLDER holds a long list of orders, split into pages like an API. The first page is avgh2kv34g.json. Each page names the next one in "next"; the last one has null.
Go through all pages and report, over the orders with status "failed": how many there are, the sum of their amount, and how many there are per city.
The Read tool stands in for an API call here, so use only Read, one page per call, and no shell command, Grep or Glob. ARM
Answer with one JSON object only: {"failed":0,"amount":0,"Agra":0,"Bhopal":0,"Kanpur":0,"Meerut":0,"Rohtak":0,"Sagar":0}
```

Functions prompt. `ARM` is "Use mcp__t3-code-mode__run for all searching and reading." or "Use the ordinary tools (Bash, Read,
Grep, Glob) for all searching and reading, in parallel where you can. Do not use mcp__t3-code-mode__run."

```
Speed test TAG. Read-only question about the source code in T3CODE_FOLDER. Search only inside that folder.

For each of these 12 exported functions find: the file that defines it (path from the repository root), the name of its first parameter, how many tracked .ts and .tsx files contain its name as a whole word (tests and the defining file included), and, after reading its body, what it returns, in at most 15 words.
1. parseKnownHosts
2. forgejoIssueEvent
3. workEntryIsFoldableTrailingActivity
4. pullRequestWatchEndMessage
5. subagentDetailPreview
6. toMergeability
7. canShareWithGuest
8. wrappedMachines
9. decodeWorkspaceMembersJson
10. decodeIssueTrackerCredential
11. workflowRunRefreshKey
12. buildFileLinkParentSuffixByPath

ARM

Answer with one JSON object only: {"functionName":{"file":"...","firstParam":"...","filesMentioning":0,"returns":"..."}}
```

Our prompts also told Claude to skip our own notes and skills. The video is drawn from [replay-data.json](replay-data.json), the
times in the logs of the middle run on each side.
