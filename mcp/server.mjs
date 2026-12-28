#!/usr/bin/env node
// Code Mode for any agent that speaks MCP: one tool, run, whose scripts call the tools of other MCP servers.
// node server.mjs <config.json>, on Node 25 or newer. See README.md here for the config.
//
// An MCP server cannot use the agent's own tools, rules or approval prompts. So this one offers no shell and no
// files, and by itself calls only tools that their server marks as read-only. Any other must be named in "allow".
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const PROTOCOL = '2025-06-18'
const VERSION = '0.4.0'
const SCRIPT_LIMIT_MS = 600_000
const CALL_LIMIT_MS = 120_000
const CONNECT_LIMIT_MS = 20_000
const NAMES_SHOWN = 60
const RUNNER = join(dirname(realpathSync(fileURLToPath(import.meta.url))), '..', 'runner')

const fail = text => { console.error(`t3-code-mode: ${text}`); process.exit(1) }

// Node blocks a script's network only from version 25 on.
if (parseInt(process.versions.node) < 25) fail(`needs Node 25 or newer, this is ${process.version}`)
if (!process.argv[2]) fail('give the path of a config file')

let config
try {
  config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
} catch (error) {
  fail(`cannot use the config file: ${error.message}`)
}

const fill = text => String(text).replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? fail(`the config needs the variable ${name}, which is not set`))
const fillAll = values => Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => [key, fill(value)]))

function within(promise, ms, what) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} seconds`)), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

const unwrap = ({ result, error }) => {
  if (error) throw new Error(error.message ?? JSON.stringify(error))
  return result
}

// ---- The servers a script may call ----

function stdioLink({ command, args = [], env, cwd }) {
  const child = spawn(command, args.map(fill), { env: { ...process.env, ...fillAll(env) }, cwd, stdio: ['pipe', 'pipe', 'ignore'] })
  const waiting = new Map()
  let lastId = 0
  let ended
  const end = why => {
    ended ??= new Error(why)
    for (const { reject } of waiting.values()) reject(ended)
    waiting.clear()
  }
  child.on('error', error => end(error.message))
  child.on('exit', () => end('the server stopped'))
  child.stdin.on('error', () => {})
  const post = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  createInterface({ input: child.stdout }).on('line', line => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.method) {
      if (message.id !== undefined) post(message.method === 'ping' ? { id: message.id, result: {} } : { id: message.id, error: { code: -32601, message: 'Not supported' } })
      return
    }
    waiting.get(message.id)?.resolve(message)
    waiting.delete(message.id)
  })
  return {
    request: async (method, params) => {
      if (ended) throw ended
      const id = ++lastId
      try {
        return unwrap(await within(new Promise((resolve, reject) => {
          waiting.set(id, { resolve, reject })
          post({ id, method, params })
        }), CALL_LIMIT_MS, method))
      } finally {
        waiting.delete(id)
      }
    },
    notify: async method => void post({ method }),
    close: () => child.kill(),
  }
}

function httpLink({ url, headers }) {
  const target = fill(url)
  const own = fillAll(headers)
  let lastId = 0
  let session
  const post = message => fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL, ...(session ? { 'mcp-session-id': session } : {}), ...own },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    signal: AbortSignal.timeout(CALL_LIMIT_MS),
  })
  return {
    request: async (method, params) => {
      const id = ++lastId
      const response = await post({ id, method, params })
      if (!response.ok) throw new Error(`${method} failed with HTTP ${response.status}`)
      session = response.headers.get('mcp-session-id') ?? session
      if (!response.headers.get('content-type')?.includes('text/event-stream')) return unwrap(await response.json())
      let buffered = ''
      for await (const piece of response.body.pipeThrough(new TextDecoderStream())) {
        buffered += piece
        const events = buffered.split(/\r?\n\r?\n/)
        buffered = events.pop()
        for (const event of events) {
          const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n')
          if (!data.trim()) continue
          const message = JSON.parse(data)
          if (message.id === id && !message.method) return unwrap(message)
        }
      }
      throw new Error(`${method} ended without an answer`)
    },
    notify: async method => void (await (await post({ method })).body?.cancel()),
    close: () => {},
  }
}

const tools = new Map()
const troubles = []
const links = []

async function connect(name, entry) {
  const link = entry.url ? httpLink(entry) : stdioLink(entry)
  links.push(link)
  await link.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 't3-code-mode', version: VERSION } })
  await link.notify('notifications/initialized')
  let cursor
  do {
    const page = await link.request('tools/list', cursor ? { cursor } : {})
    for (const tool of page.tools) {
      const isAllowed = tool.annotations?.readOnlyHint === true || entry.allow?.includes(tool.name)
      tools.set(`mcp__${name}__${tool.name}`, { link, tool, isAllowed })
    }
    cursor = page.nextCursor
  } while (cursor)
}

const servers = Object.entries(config.mcpServers ?? {})
if (servers.length === 0) fail('the config names no servers under "mcpServers"')
const ready = Promise.all(servers.map(([name, entry]) =>
  within(connect(name, entry), CONNECT_LIMIT_MS, 'connecting').catch(error => troubles.push(`${name}: ${error.message}`))))

async function callTool(name, input) {
  // Agents often leave out the server's part of the name; that is fine while only one tool can be meant.
  const sameName = tools.has(name) ? [] : [...tools.values()].filter(({ tool }) => tool.name === name)
  const found = tools.get(name) ?? (sameName.length === 1 ? sameName[0] : undefined)
  if (!found) throw new Error(`There is no tool ${name}. Find names with searchTools('words').`)
  if (!found.isAllowed) throw new Error(`${name} is not marked read-only, so scripts may not call it. The user can add "${found.tool.name}" to this server's "allow" list in the config.`)
  const { content = [], structuredContent, isError } = await found.link.request('tools/call', { name: found.tool.name, arguments: input })
  const text = content.map(part => part.text ?? `[${part.type}]`).join('\n')
  if (isError) throw new Error(text || `${name} failed`)
  if (structuredContent !== undefined) return structuredContent
  try { return JSON.parse(text) } catch { return text }
}

// ---- The script runner. Nothing it says is trusted: every call is checked here. ----

let runner
let lastRun = 0

function startRunner() {
  const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${RUNNER}/*`, join(RUNNER, 'sandbox.mjs')], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
  const mine = { child, onMessage: () => {}, onEnd: () => {} }
  const end = () => {
    if (runner === mine) runner = undefined
    mine.onEnd()
  }
  child.on('error', end)
  child.on('exit', end)
  child.stdin.on('error', () => {})
  createInterface({ input: child.stdout }).on('line', line => {
    try { mine.onMessage(JSON.parse(line)) } catch { child.kill() }
  })
  return mine
}

async function answer({ op, args }) {
  if (op === 'list') {
    return [...tools].filter(([, { isAllowed }]) => isAllowed).map(([name, { tool }]) => ({
      name,
      description: `${(tool.description ?? '').slice(0, 600)}\nInput: ${JSON.stringify(tool.inputSchema).slice(0, 2000)}`,
    }))
  }
  if (op === 'tool' && typeof args?.name === 'string') return callTool(args.name, args.input ?? {})
  throw new Error('This Code Mode has no shell and no files. Use your own tools for those, outside the script.')
}

function runScript(code, signal) {
  const isNew = runner === undefined
  const mine = (runner ??= startRunner())
  const id = ++lastRun
  const post = message => mine.child.stdin.write(JSON.stringify(message) + '\n')
  return new Promise(resolve => {
    let why = 'The script runner stopped.'
    const stop = reason => { why = reason; mine.child.kill('SIGKILL') }
    const onAbort = () => stop('The script was stopped.')
    const timer = setTimeout(() => stop('The script was stopped after 10 minutes.'), SCRIPT_LIMIT_MS)
    const finish = done => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(done)
    }
    signal.addEventListener('abort', onAbort)
    mine.onEnd = () => finish({ error: `${why} Calls that already finished stand. Variables are gone.`, logs: '', count: 0 })
    mine.onMessage = message => {
      if (message.id !== id) return
      if (message.done) {
        if (isNew && id > 1) message.done.logs = `(new script runner: variables from earlier scripts are gone)\n${message.done.logs}`
        return finish(message.done)
      }
      answer(message).then(
        value => post({ reply: message.call, value: value ?? null }),
        error => post({ reply: message.call, error: String(error?.message ?? error) }),
      )
    }
    if (signal.aborted) return onAbort()
    post({ run: { id, code, cwd: '/', home: '/' } })
  })
}

// ---- The MCP server the agent sees ----

function description() {
  const names = [...tools].filter(([, { isAllowed }]) => isAllowed).map(([name]) => name)
  const more = names.length > NAMES_SHOWN ? `\n... and ${names.length - NAMES_SHOWN} more: use searchTools.` : ''
  return `Runs a JavaScript script that calls MCP tools. Use it instead of calling such tools one by one whenever a job needs two or more calls: paging through a list, looking up many items, or filtering a large answer. The calls inside a script cost no extra turns, and only what the script returns comes back to you.

tools.NAME(input) calls a tool and gives its answer, already parsed when it is JSON; it throws on failure. await searchTools('words') finds tools with their input schema. Run independent calls together: await Promise.all(items.map(item => tools.NAME({...}))). In a loop, await only when a step needs the one before it.
The last expression, or what the script returns, is the result, plus anything passed to log(). Each part is cut at 30,000 characters. Top-level await works, and variables stay for the next script. preview(value, n) shortens a value. There is no shell, file, network, import or require.

Example, a list to its end:
let cursor, open = 0
do {
  const page = await tools.mcp__tracker__list_issues({ cursor })
  open += page.issues.filter(issue => issue.state === 'open').length
  cursor = page.nextCursor
} while (cursor)
open

A script stops after 1,000 calls or 10 minutes.

Tools: ${names.join(', ') || 'none'}${more}${troubles.length ? `\nNot reachable: ${troubles.join('; ')}` : ''}`
}

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const running = new Map()
let queue = Promise.resolve()

async function handle({ id, method, params = {} }) {
  if (method === 'initialize') {
    return { protocolVersion: params.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 't3-code-mode', version: VERSION } }
  }
  if (method === 'ping') return {}
  if (method === 'tools/list') {
    await ready
    return {
      tools: [{
        name: 'run',
        title: 'Code',
        description: description(),
        inputSchema: {
          type: 'object',
          properties: {
            code: { type: 'string', description: 'JavaScript to run. Top-level await works.' },
            description: { type: 'string', description: 'What the script does, in 5 to 10 plain words.' },
          },
          required: ['code'],
        },
      }],
    }
  }
  if (method === 'tools/call') {
    if (params.name !== 'run' || typeof params.arguments?.code !== 'string') throw new Error('The only tool is run, and it needs "code".')
    await ready
    const control = new AbortController()
    running.set(id, control)
    const progressToken = params._meta?.progressToken
    let ticks = 0
    const beat = progressToken === undefined ? undefined : setInterval(() => send({ method: 'notifications/progress', params: { progressToken, progress: ++ticks } }), 10_000)
    // One script at a time, since they share their variables.
    const turn = queue.then(() => runScript(params.arguments.code, control.signal))
    queue = turn
    try {
      const done = await turn
      const text = [done.logs, done.error === undefined ? done.result : `<error>${done.error}</error>`, `(${done.count} calls in this script)`].filter(Boolean).join('\n')
      return { content: [{ type: 'text', text }], isError: done.error !== undefined }
    } finally {
      clearInterval(beat)
      running.delete(id)
    }
  }
  throw Object.assign(new Error(`Unknown method ${method}`), { code: -32601 })
}

createInterface({ input: process.stdin }).on('line', line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === 'notifications/cancelled') return running.get(message.params?.requestId)?.abort()
  if (message.id === undefined || !message.method) return
  handle(message).then(
    result => send({ id: message.id, result }),
    error => send({ id: message.id, error: { code: error.code ?? -32000, message: error.message } }),
  )
}).on('close', () => {
  runner?.child.kill()
  for (const link of links) link.close()
  process.exit(0)
})
