// The linked pages as a real MCP tool: node orders-mcp.mjs <pages folder>
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const FIRST = 'avgh2kv34g'
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const page = cursor => {
  if (!/^[a-z0-9]+$/.test(cursor)) throw new Error('Unknown cursor')
  return readFileSync(join(process.argv[2], cursor + '.json'), 'utf8')
}
const answers = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'orders', version: '1' } }),
  ping: () => ({}),
  'tools/list': () => ({ tools: [
    { name: 'list_orders', description: 'One page of orders: {"orders":[{"id","city","status","amount"}],"next"}. Pass next as cursor for the next page; it is null on the last one.', inputSchema: { type: 'object', properties: { cursor: { type: 'string' } } }, annotations: { readOnlyHint: true } },
    { name: 'cancel_order', description: 'Cancels an order (does nothing here).', inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } },
  ] }),
  'tools/call': ({ name, arguments: input }) => ({ content: [{ type: 'text', text: name === 'list_orders' ? page(input?.cursor || FIRST) : 'cancelled' }] }),
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  try {
    send(answers[method] ? { id, result: answers[method](params ?? {}) } : { id, error: { code: -32601, message: 'Unknown method' } })
  } catch (error) {
    send({ id, result: { content: [{ type: 'text', text: error.message }], isError: true } })
  }
})
