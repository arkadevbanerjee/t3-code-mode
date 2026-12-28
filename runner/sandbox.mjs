// Runs the model's scripts. Started by hooks/register.ts under `node --permission` (Node 25 or newer) with an
// empty environment: this process can read only its own folder, start nothing and reach no network. That is the
// boundary; `node:vm` is not one, and a script can get out of it into this process. So the hooks module trusts
// nothing from here: every effect is a request to it, which it checks against the session's rules and shows.
import vm from 'node:vm'
import path from 'node:path'
import { inspect } from 'node:util'
import { parse } from './acorn.mjs'

const PART_LIMIT = 30_000
const send = message => process.stdout.write(JSON.stringify(message) + '\n')

// Top-level names must outlive a script, so declarations become assignments to globals, and the
// last expression becomes the script's value.
export function compile(code) {
  const options = { ecmaVersion: 'latest', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true }
  const tokens = []
  let { body } = parse(code, { ...options, onToken: tokens })
  // `tools.mcp__my-server__x` reads as a subtraction, so a tool name with dashes becomes a quoted key.
  for (let i = tokens.length - 1; i > 1; i--) {
    if (tokens[i - 2].value !== 'tools' || tokens[i - 1].type.label !== '.' || !String(tokens[i].value).startsWith('mcp__')) continue
    const [name] = /^[\w-]+/.exec(code.slice(tokens[i].start))
    if (name.includes('-')) code = `${code.slice(0, tokens[i - 1].start)}[${JSON.stringify(name)}]${code.slice(tokens[i].start + name.length)}`
  }
  ;({ body } = parse(code, options))
  const text = node => code.slice(node.start, node.end)
  const hoisted = []
  const out = body.map((node, i) => {
    if (node.type === 'VariableDeclaration') {
      const sets = node.declarations.map(d => `${text(d.id)} = ${d.init ? text(d.init) : 'undefined'}`)
      return `;(${sets.join(', ')});`
    }
    if (node.type === 'FunctionDeclaration') hoisted.push(`globalThis.${node.id.name} = ${node.id.name};`)
    if (node.type === 'ClassDeclaration') return `;${node.id.name} = ${text(node)};`
    if (node.type === 'ExpressionStatement' && i === body.length - 1) return `;return (${text(node.expression)}\n);`
    return text(node)
  })
  return `(async () => {${hoisted.join('')}${out.join('\n')}\n})()`
}

const quote = s => `'${String(s).replaceAll("'", "'\\''")}'`
const word = v =>
  Array.isArray(v) ? v.map(word).join(' ') : v !== null && typeof v === 'object' && 'raw' in v ? String(v.raw) : quote(v)

export const cut = (s, max = PART_LIMIT) =>
  s.length <= max ? s : `${s.slice(0, max / 2)}\n... [${s.length - max} characters cut; the value is still in its variable] ...\n${s.slice(-max / 2)}`

const show = v => {
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v, null, 1) ?? String(v)
  } catch {
    return inspect(v, { depth: 4 })
  }
}

const isThenable = v => v !== null && typeof v === 'object' && typeof v.then === 'function'

async function format(value) {
  const v = await value
  if (v === undefined) return ''
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return cut(show(Array.isArray(v) ? await Promise.all(v) : v))
  }
  // One failed part must not cost the others.
  const parts = await Promise.all(
    Object.entries(v).map(async ([key, part]) => {
      try {
        return `${key}: ${cut(show(isThenable(part) ? await part : part))}`
      } catch (error) {
        return `${key}: <error>${cut(String(error?.message ?? error), 4000)}</error>`
      }
    }),
  )
  return parts.join('\n')
}

const CALLS_PER_SCRIPT = 1000
const waiting = new Map()
let calls = 0
let run

function ask(op, args) {
  const owner = run
  if (!owner) return Promise.reject(new Error('This script has ended, so it can make no more calls.'))
  if (owner.count >= CALLS_PER_SCRIPT) {
    // Ends the script itself, since a caught error would let a runaway loop go on.
    owner.stop(new Error(`Stopped after ${CALLS_PER_SCRIPT} calls. Do this with one command instead, such as rg -n -e name1 -e name2 dir, and sort the lines out here.`))
    return new Promise(() => {})
  }
  const call = ++calls
  owner.count++
  return new Promise((resolve, reject) => {
    waiting.set(call, { resolve, reject })
    send({ id: owner.id, call, op, args })
  })
}

const NOTES = 5
function note(text) {
  if (run && ++run.notes <= NOTES) run.logs.push(`[failed] ${text}`)
}

class ShellError extends Error {
  constructor(out) {
    super(`${out.error ?? `Command failed with exit code ${out.exitCode}`}${out.stdout ? `\n${cut(out.stdout, 4000)}` : ''}`)
    this.name = 'ShellError'
    Object.assign(this, out)
  }
}

class ShellOutput {
  constructor(out) {
    Object.assign(this, out)
  }
  // After `.nothrow()` a late command gives what it has so far, marked, so the script keeps its other results.
  text() {
    if (!this.running) return this.stdout
    const late = `Still running in the background; its output goes to ${this.running.outputPath}`
    if (!this.isSoft) throw new ShellError({ ...this, error: late })
    return `${this.stdout}\n[${late}]`
  }
  #whole() {
    return (this.running ? new ShellOutput({ ...this, isSoft: false }) : this).text()
  }
  lines() {
    return this.#whole().split('\n').filter(line => line !== '')
  }
  json() {
    return JSON.parse(this.#whole())
  }
}

// Lazy: the command starts when it is awaited, or once the current step ends, so the settings
// chained after it (`.cwd()`, `.timeout()`) are in place.
class Shell {
  #command
  #options = {}
  #isThrowing = true
  #started
  constructor(command, timeout) {
    this.#command = command
    if (timeout) this.#options.timeout = timeout
    queueMicrotask(() => this.#start().catch(() => {}))
  }
  #start() {
    this.#started ??= ask('shell', { command: this.#command, ...this.#options }).then(out => {
      if (this.#isThrowing && (out.error || (out.exitCode !== 0 && out.exitCode !== null && !out.note))) throw new ShellError(out)
      // An empty answer from a broken command looks like "nothing found", so the script's result says that it broke.
      if (!this.#isThrowing && (out.error || out.exitCode > 1)) note(`${this.#command.slice(0, 120)}: ${cut(String(out.error || `exit code ${out.exitCode}\n${out.stdout || out.stderr || ''}`).trim(), 300)}`)
      return new ShellOutput(this.#isThrowing || !out.running ? out : { ...out, isSoft: true })
    })
    return this.#started
  }
  about(text) { this.#options.about = String(text); return this }
  nothrow() { this.#isThrowing = false; return this }
  quiet() { return this }
  timeout(ms) { this.#options.timeout = ms; return this }
  cwd(dir) { this.#options.cwd = dir; return this }
  env(vars) { this.#options.env = vars; return this }
  then(ok, fail) { return this.#start().then(ok, fail) }
  catch(fail) { return this.#start().catch(fail) }
  finally(fn) { return this.#start().finally(fn) }
  text() { return this.then(out => out.text()) }
  lines() { return this.then(out => out.lines()) }
  json() { return this.then(out => out.json()) }
}

function $(strings, ...values) {
  if (typeof strings === 'string') return new Shell(strings, values[0])
  if (!Array.isArray(strings?.raw)) return new Shell(word(strings), values[0])
  const command = strings.raw.reduce(
    (all, s, i) => all + s.replace(/\\(`|\$\{)/g, '$1') + (i < values.length ? word(values[i]) : ''),
    '',
  )
  return new Shell(command)
}
$.escape = quote
$.ShellError = ShellError

const resolvePath = p => path.resolve(run?.cwd ?? '/', String(p).replace(/^~(?=\/|$)/, run?.home ?? '~'))
const tool = (name, input = {}) => ask('tool', { name, input })

const file = p => {
  const full = resolvePath(p)
  const text = () => ask('read', { path: full })
  return {
    name: full,
    text,
    json: async () => JSON.parse(await text()),
    lines: async () => (await text()).split('\n'),
    exists: () => ask('exists', { path: full }),
    slice: async (offset = 1, limit = 200) => (await text()).split('\n').slice(offset - 1, offset - 1 + limit).join('\n'),
  }
}

// Every anchor is checked against the file before the first write, so a wrong anchor changes nothing.
async function edit(p, old, next, options) {
  const isBatch = Array.isArray(old)
  const { all = false, soft = false } = (isBatch ? next : options) ?? {}
  const full = resolvePath(p)
  try {
    let text = await file(full).text()
    let replacements = 0
    const pairs = isBatch ? old : [[old, next]]
    for (const [from, to] of pairs) {
      const found = from === '' ? 0 : text.split(from).length - 1
      if (found === 0) throw new Error(`edit: text not found in ${full}: ${cut(from, 200)}`)
      if (found > 1 && !all) throw new Error(`edit: text found ${found} times in ${full}, pass {all: true} or more context: ${cut(from, 200)}`)
      text = text.split(from).join(to)
      replacements += found
    }
    await ask('prime', { path: full })
    for (const [from, to] of pairs) await tool('Edit', { file_path: full, old_string: from, new_string: to, replace_all: all })
    return { ok: true, replacements }
  } catch (error) {
    if (soft) return { ok: false, replacements: 0, error: error.message }
    throw error
  }
}

async function write(p, content) {
  const full = resolvePath(p)
  if (await file(full).exists()) await ask('prime', { path: full })
  await tool('Write', { file_path: full, content })
  return Buffer.byteLength(content)
}

const tools = new Proxy({}, {
  get: (_, name) => {
    if (typeof name !== 'string' || name === 'then') return undefined
    return name === 'list' ? () => ask('list', {}).then(all => all.map(t => t.name)) : input => tool(name, input)
  },
})

async function searchTools(query, max = 8) {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean)
  const score = t => words.filter(w => `${t.name} ${t.description}`.toLowerCase().includes(w)).length
  return (await ask('list', {}))
    .map(t => ({ name: t.name, about: t.description, score: score(t) }))
    .filter(t => t.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map(({ name, about }) => ({ name, about }))
}

const log = (...args) => { run?.logs.push(args.map(show).join(' ')) }
const timers = new Set()
const helpers = {
  $, file, edit, write, tools, searchTools, log,
  preview: (value, n = 200) => cut(show(value instanceof ShellOutput ? value.stdout : value), n),
  sleep: ms => new Promise(resolve => timers.add(setTimeout(resolve, ms))),
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.add(t); return t },
  clearTimeout: t => clearTimeout(t),
  console: { log, info: log, warn: log, error: log, debug: log },
  URL, URLSearchParams, TextEncoder, TextDecoder, structuredClone, atob, btoa,
}
const context = vm.createContext({})
context.self = context

async function evaluate({ id, code, cwd, home }) {
  run = { id, cwd, home, logs: [], count: 0, notes: 0 }
  const stopped = new Promise((_, reject) => { run.stop = reject })
  stopped.catch(() => {})
  // Put back each time: a script may have reused a helper's name for a variable.
  Object.assign(context, helpers)
  const done = {}
  try {
    done.result = await format(await Promise.race([vm.runInContext(compile(code), context, { filename: 'script.js', timeout: 30_000 }), stopped]))
  } catch (error) {
    done.error = cut(String(error?.message ? `${error.name ?? 'Error'}: ${error.message}` : error), 8000)
  }
  done.logs = cut(run.logs.join('\n'))
  done.count = run.count
  run = undefined
  for (const t of timers) clearTimeout(t)
  timers.clear()
  for (const { reject } of waiting.values()) reject(new Error('The script ended before this call did.'))
  waiting.clear()
  send({ id, done })
}

let buffered = ''
process.on('unhandledRejection', () => {})
process.stdin.setEncoding('utf8').on('data', piece => {
  buffered += piece
  const lines = buffered.split('\n')
  buffered = lines.pop()
  for (const line of lines) {
    const message = JSON.parse(line)
    if (message.run) void evaluate(message.run)
    else {
      const call = waiting.get(message.reply)
      waiting.delete(message.reply)
      if (message.error === undefined) call?.resolve(message.value)
      else call?.reject(new Error(message.error))
    }
  }
}).on('end', () => process.exit(0))
