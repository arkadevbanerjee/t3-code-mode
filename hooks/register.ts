import type { EngineInterface, ProcessChildren, Register } from 'claude-code'

// Claude Code gives its own Code Mode only to terminal and SDK sessions; a T3 Code session is refused
// (anthropics/claude-code#109679). This adds the same way of working as an ordinary plugin tool.
const TOOL = 'mcp__t3-code-mode__run'
const SCRIPT_LIMIT_MS = 600_000
const SEND_CHARS = 500_000
const OUTPUT_READ_BYTES = 4_194_304
const OUTPUT_MAX_BYTES = 67_108_864

const DESCRIPTION = `Runs a JavaScript script whose steps are your own tool calls. Prefer it to direct Bash, Read, Edit, Grep and Glob calls whenever a step needs two or more calls, or when output should be filtered before you read it. Each reply that calls tools re-reads the whole conversation, while calls inside a script are nearly free. So gather everything the next decision could need in one script, run independent calls together, act on the results in the same script, and return only what you need to read.

Speed: a script is only as fast as its slowest chain of awaits. Never await inside a loop over independent items: write await Promise.all(items.map(async item => ...)). Search for many names with one command (rg -n -e name1 -e name2 dir) and sort the lines out in JavaScript, not with one search per name. Pass folders and globs to a command, not thousands of file names.

The last expression is the result, plus anything passed to log(). Return an object to label several outputs: promises in it are awaited. Each part is cut at 30,000 characters. Top-level await works, and variables stay for the next script, so keep big outputs in variables. There is no import, require or process.

$\`cmd\` runs a shell command. \${value} is quoted for you, so never put quotes around it; an array becomes one argument per item; \${{raw: s}} is not quoted. Chain .about('what it does, in 5 to 10 plain words') on every command: the person watching sees that line for the step, and the bare command without it. Also .text() .lines() .json() .nothrow() .cwd(dir) .env({}) .timeout(ms), or use $(string, ms). Awaited alone it gives {stdout, exitCode, running}. A non-zero exit throws unless .nothrow(), which adds a note to the result when a command broke; grep or diff exiting 1 does not. A command past its time limit goes on in the background: .nothrow().text() then gives the output so far, marked. stderr is merged into stdout.
file(path): .text() .json() .lines() .exists() .slice(fromLine, count)
edit(path, old, new, {all, soft}) or edit(path, [[old, new], ...]): exact text, checked before anything is written
write(path, content) replaces a whole file
tools.NAME(input) calls any other tool, MCP tools included, e.g. await tools.mcp__server__name({...}); it throws on failure. searchTools('words') finds names; load a schema with ToolSearch.
preview(value, n), sleep(ms), log(...)

Example:
const files = await $\`rg -l "retryPolicy" src\`.about('Find files that use the retry policy').lines()
const target = files.find(f => f.endsWith('policy.ts'))
await edit(target, 'maxAttempts: 3', 'maxAttempts: 5')
;({ files, test: $\`npm test -- retryPolicy\`.about('Run the retry policy tests').nothrow().text() })

Await every call: one still running when the script ends is dropped. A script stops after 10 minutes. Call tools directly, not from a script, for: images and PDFs (Read), background commands and long waits, subagents, and questions to the user. When a skill must load first, send the Skill call and the first script in the same reply.`

// Without this Claude keeps to Bash one-liners, since the ordinary tools stay visible beside the script tool.
const PROMPT = `# Code Mode
This session works in Code Mode. ${TOOL} is your default tool for finding, reading, running and editing: write a script with it instead of calling Bash, Read, Edit, Write, Grep or Glob, or a chain of shell commands. This holds over any other advice on which tool to prefer. Do as much of the job as you can in each script: gather, filter, act and check, with independent steps in Promise.all.
Call a tool directly only for one lone step, for what its description says a script cannot do (images and PDFs, background commands and long waits, subagents, questions to the user), or when a script reports that the runner stopped twice in a row.`

type Row = { name: string; input: Record<string, unknown> }
type Call = { id: number; call: number; op: 'shell' | 'tool' | 'list' | 'read' | 'exists' | 'prime'; args: Record<string, any> }
type Done = { result?: string; error?: string; logs: string; count: number }
type Child = Awaited<ReturnType<ProcessChildren['open']>>['token']

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

// One conversation: the main one, or a helper agent's. Each has its own runner, so its own variables.
type Loop = { agentId?: string; parentId?: string; child?: Child; buffered: string; lastId: number; queue: Promise<unknown> }
const loops = new Map<string | undefined, Loop>()
// The Agent call each helper agent was started by: T3 Code files a helper's rows under it.
const parents = new Map<string, string>()

// Made as the conversation's own call, so it meets the same rules, hooks, approval dialog and tool list.
// `$.tool.call` skips deny rules and asks nobody, so never use it here.
async function guarded($: EngineInterface, { agentId }: Loop, tool: string, input: Record<string, unknown>) {
  if (tool === TOOL) throw new Error('A script cannot start another script.')
  const ran = await $.agent.call({ tool, input, ...(agentId === undefined ? {} : { agentId }) })
  if (ran.deny !== undefined) throw new Error(`${tool} refused: ${ran.deny}`)
  return ran
}

async function savedOutput($: EngineInterface, path: string) {
  const { size } = await $.fs.stat(path)
  let binary = ''
  for (let offset = 0; offset < Math.min(size, OUTPUT_MAX_BYTES); offset += OUTPUT_READ_BYTES) {
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length: OUTPUT_READ_BYTES })
    binary += atob(base64)
  }
  return new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)))
}

async function shell($: EngineInterface, loop: Loop, { command, cwd, env, timeout, about }: Record<string, any>, description: string) {
  const exports = Object.entries(env ?? {}).map(([k, v]) => {
    if (!/^[A-Za-z_]\w*$/.test(k)) throw new Error(`Not a variable name: ${k}`)
    return `export ${k}=${quote(String(v))}; `
  })
  const isWrapped = cwd !== undefined || exports.length > 0
  if (isWrapped) {
    // The rules match command text, so the bare command is judged too.
    const { decision, reason } = await $.tool.check({ tool: 'Bash', input: { command } })
    if (decision === 'deny') throw new Error(`Bash refused: ${reason ?? decision}`)
  }
  const full = isWrapped ? `(${cwd === undefined ? '' : `cd ${quote(String(cwd))} && `}${exports.join('')}${command}\n)` : command
  const ran = await guarded($, loop, 'Bash', { command: full, description: about ?? description, ...(timeout ? { timeout } : {}) })
  if (ran.isError) {
    const text = ran.text ?? String(ran.result ?? '')
    const exit = /^(?:Error: )?Exit code (\d+)\n?/.exec(text)
    return exit
      ? { stdout: text.slice(exit[0].length), exitCode: Number(exit[1]) }
      : { stdout: '', exitCode: null, error: text }
  }
  const r = ran.result as Record<string, any>
  if (r.backgroundTaskId) {
    return { stdout: r.stdout ?? '', exitCode: null, running: { taskId: r.backgroundTaskId, outputPath: r.backgroundOutputPath } }
  }
  const stdout = r.persistedOutputPath ? await savedOutput($, r.persistedOutputPath) : (r.stdout ?? '')
  const note = r.returnCodeInterpretation
  return { stdout, stderr: r.stderr ?? '', exitCode: note ? 1 : 0, ...(note ? { note } : {}) }
}

// Runs as a shell command, since the Read tool cuts long files, so the Read rules are checked here first.
async function read($: EngineInterface, loop: Loop, path: string, description: string) {
  const { decision, reason } = await $.tool.check({ tool: 'Read', input: { file_path: path } })
  if (decision === 'deny') throw new Error(`Read refused: ${reason ?? decision}`)
  // The shell tool trims blank edges, so a mark on each side keeps the file's own.
  const ran: Record<string, any> = await shell($, loop, { command: `printf x && cat -- ${quote(path)} && printf x` }, description)
  if (ran.error || ran.running || ran.exitCode !== 0) throw new Error(ran.error ?? (ran.running ? `Reading ${path} took too long.` : `Command failed with exit code ${ran.exitCode}\n${ran.stdout}`))
  return ran.stdout.slice(1, -1) as string
}

async function answer($: EngineInterface, loop: Loop, { op, args }: Call, description: string, onRecord?: (record: unknown) => void) {
  if (op === 'shell') return shell($, loop, args, description)
  if (op === 'read') return read($, loop, String(args.path), description)
  if (op === 'exists') return (await shell($, loop, { command: `test -e ${quote(String(args.path))}` }, description)).exitCode === 0
  if (op === 'prime') {
    // Claude Code edits only a file it has read. The script gets nothing back from this.
    await guarded($, loop, 'Read', { file_path: String(args.path), limit: 1 })
    return null
  }
  if (op === 'list') {
    return (await $.tool.list()).filter(t => t.name !== TOOL).map(t => ({ name: t.name, description: t.description.slice(0, 600) }))
  }
  const ran = await guarded($, loop, args.name, args.input)
  if (ran.isError) throw new Error(ran.text ?? `${args.name} failed`)
  // The change itself, which T3 Code shows as a diff.
  if (['Edit', 'Write'].includes(args.name) && JSON.stringify(ran.result).length <= RECORD_CHARS) onRecord?.(ran.result)
  const text = ran.text ?? JSON.stringify(ran.result)
  if (!args.name.startsWith('mcp__')) return text
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const ROW_CHARS = 12_000
const RECORD_CHARS = 200_000
const ROWS_PER_SCRIPT = 200
const FEED_WAIT_MS = 2000
let feed: Promise<Child | undefined> | undefined
let feeding: Promise<unknown> = Promise.resolve()

// bin/claude puts these lines into Claude's output stream. T3 Code draws them as it draws Claude's own calls.
// Watching must never stop the work, so a failure here is dropped.
function feedLine($: EngineInterface, { agentId, parentId }: Loop, line: Record<string, unknown>) {
  feeding = feeding.then(async () => {
    feed ??= $.env.get('T3_CODE_MODE_ROWS').then(async path =>
      path ? (await $.process.open({ argv: ['/bin/sh', '-c', 'exec cat > "$1"', 'sh', path] })).token : undefined)
    const token = await feed
    if (token === undefined) return
    const text = JSON.stringify({ ...line, parent_tool_use_id: parentId ?? null, ...(agentId === undefined ? {} : { agent_id: agentId }), session_id: await $.session.id() }) + '\n'
    for (let i = 0; i < text.length; i += SEND_CHARS) await $.process.send({ token, text: text.slice(i, i + SEND_CHARS) })
  }).catch(() => {})
  return feeding
}

// A helper agent's calls reach T3 Code as whole messages, the main conversation's as stream events.
const openRow = ($: EngineInterface, loop: Loop, id: string, index: number, { name, input }: Row) =>
  feedLine($, loop, loop.agentId === undefined
    ? { type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input } } }
    : { type: 'assistant', message: { id: `msg_${id}`, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })

// No uuid: T3 Code would take it for a place in the conversation to resume from.
const closeRow = ($: EngineInterface, loop: Loop, id: string, text: string, isError: boolean, record?: unknown) =>
  feedLine($, loop, {
    type: 'user',
    ...(record === undefined ? {} : { tool_use_result: record }),
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: text.length > ROW_CHARS ? `${text.slice(0, ROW_CHARS / 2)}\n... [${text.length - ROW_CHARS} characters not shown] ...\n${text.slice(-ROW_CHARS / 2)}` : text, is_error: isError }],
    },
  })

const rowText = (op: Call['op'], value: any) =>
  op === 'shell'
    ? { text: [value.error, value.exitCode ? `Exit code ${value.exitCode}` : '', value.stdout, value.stderr].filter(Boolean).join('\n'), isError: Boolean(value.error || (value.exitCode && !value.note)) }
    : { text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) ?? '', isError: false }

// Made here from the call itself: what the runner says about a call is not trusted. The helpers' own bookkeeping gets none.
function rowOf({ op, args }: Call): Row | null {
  if (op === 'list' || op === 'exists' || op === 'prime') return null
  if (op === 'read') return { name: 'Read', input: { file_path: args.path } }
  if (op === 'shell') return { name: 'Bash', input: { command: args.command, ...(args.about ? { description: args.about } : {}) } }
  return { name: args.name, input: args.input }
}

// An open chat keeps these hooks while the runner on disk may change, so a call can arrive in a shape unknown here.
// T3 Code fails the whole turn on a row with no name, so a call is checked before anything is shown or run.
function isKnown({ op, args }: Call) {
  if (op === 'list') return true
  if (typeof args !== 'object' || args === null) return false
  if (op === 'shell') return typeof args.command === 'string'
  if (op === 'read' || op === 'exists' || op === 'prime') return typeof args.path === 'string'
  return op === 'tool' && typeof args.name === 'string' && args.name !== '' && typeof args.input === 'object' && args.input !== null
}

async function answerWithRow($: EngineInterface, loop: Loop, message: Call, nth: number, description: string, toolUseId: string) {
  const { op } = message
  if (!isKnown(message)) throw new Error(`This is not a call Code Mode knows (${String(op)}). If it was updated while this chat was open, call the tools directly here.`)
  const row = rowOf(message)
  if (row === null || nth > ROWS_PER_SCRIPT || (loop.agentId !== undefined && loop.parentId === undefined)) return answer($, loop, message, description)
  const id = `${toolUseId}_${nth}`
  // High numbers, since Claude's own reply may still be counting its blocks from zero.
  void openRow($, loop, id, 10_000 + nth, row)
  try {
    let record: unknown
    const value = await answer($, loop, message, description, r => { record = r })
    const { text, isError } = rowText(op, value)
    void closeRow($, loop, id, text, isError, record)
    return value
  } catch (error) {
    void closeRow($, loop, id, String((error as Error)?.message ?? error), true)
    throw error
  }
}

// `node --permission` is what holds a script in, and it blocks the network only from Node 25 on. An older Node is never used.
const FIND_NODE = 'for n in node t3-code-mode-node; do v=$("$n" -p "parseInt(process.versions.node)" 2>/dev/null) && [ "$v" -ge 25 ] && break; n=; done; [ -n "$n" ] || { echo "Code Mode needs Node 25 or newer, as node or t3-code-mode-node on PATH." >&2; exit 1; }; '
// Node's read limit refuses a path that goes through a link, so the real folder is found first.
const LAUNCH = FIND_NODE + 'd=$(cd "$1" && pwd -P) && exec /usr/bin/env -i PATH="$2" "$n" --permission "--allow-fs-read=$d/*" "$d/sandbox.mjs"'

async function start($: EngineInterface, loop: Loop): Promise<Child> {
  const { token } = await $.process.open({
    argv: ['/bin/sh', '-c', LAUNCH, 'sh', `${$.plugin.root}/runner`, (await $.env.get('PATH')) ?? ''],
  })
  loop.buffered = ''
  loop.child = token
  return token
}

async function runScript($: EngineInterface, loop: Loop, code: string, description: string, toolUseId: string, signal: AbortSignal): Promise<Done> {
  const isNew = loop.child === undefined
  const token = loop.child ?? (await start($, loop))
  const id = ++loop.lastId
  let ended = ''
  let calls = 0
  let stderr = ''
  const stop = (why: string) => {
    ended ||= why
    if (loop.child === token) loop.child = undefined
    void $.process.close({ token }).catch(() => {})
  }
  const post = async (message: unknown) => {
    const line = JSON.stringify(message) + '\n'
    for (let i = 0; i < line.length; i += SEND_CHARS) await $.process.send({ token, text: line.slice(i, i + SEND_CHARS) })
  }
  // Long messages go in pieces, so one must be through before the next starts.
  let posting: Promise<unknown> = Promise.resolve()
  const enqueue = (message: unknown) => (posting = posting.then(() => post(message)).catch(() => {}))
  const onAbort = () => stop('The script was stopped.')
  signal.addEventListener('abort', onAbort)
  const timer = $.clock.after(SCRIPT_LIMIT_MS, () => stop('The script was stopped after 10 minutes.'))
  try {
    void enqueue({ run: { id, code, cwd: await $.session.cwd(), home: await $.env.get('HOME') } })
    for (;;) {
      const piece = await $.process.read({ token })
      if ('exit' in piece) throw new Error('The script runner stopped.')
      if (!('text' in piece)) continue
      if (piece.stream !== 'stdout') {
        stderr = (stderr + piece.text).slice(-1500)
        continue
      }
      loop.buffered += piece.text
      const lines = loop.buffered.split('\n')
      loop.buffered = lines.pop() ?? ''
      for (const line of lines) {
        const message = JSON.parse(line) as Call & { done?: Done }
        if (message.id !== id) continue
        if (message.done) {
          if (isNew && loop.lastId > 1) message.done.logs = `(new script runner: variables from earlier scripts are gone)\n${message.done.logs}`
          return message.done
        }
        void answerWithRow($, loop, message, ++calls, description, toolUseId).then(
          value => enqueue({ reply: message.call, value }),
          error => enqueue({ reply: message.call, error: String(error?.message ?? error) }),
        )
      }
    }
  } catch (error) {
    stop('The script runner stopped.')
    return { error: `${ended} ${ended ? '' : String(error)}Calls that already finished stand. Variables are gone.${stderr && `\n${stderr}`}`, logs: '', count: 0 }
  } finally {
    // T3 Code marks a row failed if the next reply starts before the row has ended.
    await Promise.race([feeding, new Promise<void>(resolve => void $.clock.after(FEED_WAIT_MS, resolve))])
    signal.removeEventListener('abort', onAbort)
    void Promise.resolve(timer).then(t => t.cancel()).catch(() => {})
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if ((await $.env.get('CLAUDE_CODE_ENTRYPOINT')) !== 't3-code') return started
    // Once Claude Code offers its own Code Mode here, this steps aside.
    if ((await $.tool.list()).some(t => t.name === 'REPL')) return started
    // No tool at all is better than one whose scripts could reach the network.
    if ((await $.process.run(['/bin/sh', '-c', FIND_NODE])).exitCode !== 0) return started
    await $.tool.register({
      name: 'run',
      title: 'Code',
      description: DESCRIPTION,
      isDeferred: false,
      runsCode: true,
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'JavaScript to run. Top-level await works.' },
          description: { type: 'string', description: 'What the script does, in 5 to 10 plain words.' },
        },
        required: ['code', 'description'],
      },
    })
    return started
  })

  // Only requests that offer the tool get the section, so other apps keep their prompt.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!e.tools.includes(TOOL)) return composed
    return { sections: [...composed.sections, { id: 't3-code-mode:use', text: PROMPT, scope: 'session' }] }
  })

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    if (spawned.agentId && e.tool_use_id) parents.set(spawned.agentId, e.tool_use_id)
    return spawned
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    const loop = e.agentId === undefined ? undefined : loops.get(e.agentId)
    if (loop) {
      loops.delete(e.agentId)
      if (loop.child !== undefined) await $.process.close({ token: loop.child }).catch(() => {})
    }
    return completed
  })

  on('tool.run', { tool: TOOL }, async ($, e, next) => {
    const { code, description, tool_use_id } = e as unknown as { code: string; description: string; tool_use_id: string }
    const loop = loops.get(e.agentId) ?? { agentId: e.agentId, parentId: e.agentId && parents.get(e.agentId), buffered: '', lastId: 0, queue: Promise.resolve() }
    loops.set(e.agentId, loop)
    const turn = loop.queue.then(() => runScript($, loop, code, description, tool_use_id, next.signal))
    loop.queue = turn.catch(() => {})
    const done = await turn
    const text = [done.logs, done.error === undefined ? done.result : `<error>${done.error}</error>`, `(${done.count} calls in this script)`]
      .filter(Boolean)
      .join('\n')
    return { result: text, content: [{ type: 'text', text }] }
  }).catch(($, e, next) => ({ deny: `The script tool failed: ${next.error?.message ?? 'unknown'}. Call the tools directly.` }))
}
