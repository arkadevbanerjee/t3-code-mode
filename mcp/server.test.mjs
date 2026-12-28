// node --test mcp/
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'

const here = import.meta.dirname
const dir = mkdtempSync(join(tmpdir(), 't3-code-mode-'))
const orders = [join(here, '../bench/orders-mcp.mjs'), join(dir, 'pages')]
let web, child, lastId = 0
const waiting = new Map()
const request = (method, params, id = ++lastId) => new Promise(resolve => {
  waiting.set(id, resolve)
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
})
const run = async (code, id) => (await request('tools/call', { name: 'run', arguments: { code } }, id)).result
const textOf = async code => (await run(code)).content[0].text

before(async () => {
  await new Promise(done => spawn(process.execPath, [join(here, '../bench/make-pages.mjs'), orders[1], join(dir, 'key.json')]).on('exit', done))
  // A server reached over HTTP that answers as an event stream and wants its header and session.
  web = createServer((req, res) => {
    let body = ''
    req.on('data', piece => { body += piece }).on('end', () => {
      const { id, method } = JSON.parse(body)
      if (req.headers.authorization !== 'Bearer abc' || (method !== 'initialize' && req.headers['mcp-session-id'] !== 's1')) return res.writeHead(401).end()
      if (id === undefined) return res.writeHead(202).end()
      const result = { initialize: { protocolVersion: '2025-06-18', capabilities: {} }, 'tools/list': { tools: [{ name: 'time', inputSchema: {}, annotations: { readOnlyHint: true } }] }, 'tools/call': { content: [], structuredContent: { hour: 7 } } }[method]
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`)
    })
  })
  await new Promise(done => web.listen(0, '127.0.0.1', done))
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ mcpServers: {
    orders: { command: process.execPath, args: orders },
    open: { command: process.execPath, args: orders, allow: ['cancel_order'] },
    web: { url: `http://127.0.0.1:${web.address().port}`, headers: { Authorization: 'Bearer ${TEST_TOKEN}' } },
    broken: { command: 'no-such-command-here' },
  } }))
  child = spawn(process.execPath, [join(here, 'server.mjs'), join(dir, 'config.json')], { env: { ...process.env, TEST_TOKEN: 'abc' }, stdio: ['pipe', 'pipe', 'inherit'] })
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    waiting.get(message.id)?.(message)
  })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
})
after(() => {
  child.kill()
  web.close()
  rmSync(dir, { recursive: true, force: true })
})

test('one tool is offered, and it names what works and what does not', async () => {
  const { result } = await request('tools/list')
  assert.deepEqual(result.tools.map(tool => tool.name), ['run'])
  assert.match(result.tools[0].description, /mcp__orders__list_orders/)
  assert.doesNotMatch(result.tools[0].description, /mcp__orders__cancel_order/)
  assert.match(result.tools[0].description, /Not reachable: broken/)
})

test('a script follows a list to its end', async () => {
  const text = await textOf(`let cursor, failed = 0, amount = 0
do {
  const page = await tools.mcp__orders__list_orders({ cursor })
  for (const order of page.orders) if (order.status === 'failed') { failed++; amount += order.amount }
  cursor = page.next ?? undefined
} while (cursor);
({ failed, amount })`)
  const key = JSON.parse(readFileSync(join(dir, 'key.json')))
  assert.equal(text, `failed: ${key.failed}\namount: ${key.amount}\n(20 calls in this script)`)
})

test('variables stay for the next script', async () => {
  await run('let kept = 41')
  assert.match(await textOf('kept + 1'), /^42/)
})

test('a tool that is not read-only is refused until the user allows it', async () => {
  const refused = await run('await tools.mcp__orders__cancel_order({ id: 1 })')
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /not marked read-only/)
  assert.match(await textOf('await tools.mcp__open__cancel_order({ id: 1 })'), /^cancelled/)
})

test('a server over HTTP gets its header and session', async () => {
  assert.match(await textOf('(await tools.mcp__web__time({})).hour'), /^7/)
})

test('there is no shell and there are no files', async () => {
  assert.match(await textOf('await $`id`.text()'), /no shell and no files/)
  assert.match(await textOf("await file('/etc/hosts').text()"), /no shell and no files/)
})

test('a script that gets out of its context still has no network, files, processes or environment', async () => {
  const text = await textOf(`const own = log.constructor('return process')()
const from = own.getBuiltinModule
const attempt = async work => { try { return await work() } catch (error) { return error.code } }
;({
  net: attempt(() => new Promise((done, stop) => from('net').connect(${web.address().port}, '127.0.0.1').on('connect', () => done('open')).on('error', stop))),
  read: attempt(() => from('fs').readFileSync('/etc/hosts')),
  start: attempt(() => from('child_process').execSync('id')),
  env: Object.keys(own.env).filter(name => name !== '__CF_USER_TEXT_ENCODING').length,
})`)
  assert.equal(text, 'net: ERR_ACCESS_DENIED\nread: ERR_ACCESS_DENIED\nstart: ERR_ACCESS_DENIED\nenv: 0\n(0 calls in this script)')
})

test('a cancelled script stops, and the next one runs', async () => {
  const id = ++lastId
  const slow = run('await sleep(60000)', id)
  setTimeout(() => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }) + '\n'), 300)
  assert.match((await slow).content[0].text, /was stopped/)
  assert.match(await textOf('1 + 1'), /2\n/)
})

test('a script may use return, and a tool name without its server when only one tool has it', async () => {
  assert.equal(await textOf('return (await tools.time()).hour'), '7\n(1 calls in this script)')
  assert.match(await textOf('await tools.list_orders({})'), /There is no tool list_orders/)
})
