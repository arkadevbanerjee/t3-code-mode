import { expect, mock, test } from 'claude-code/testing'

const TOOL = 'mcp__t3-code-mode__run'

// Stands in for the script runner: the script asks for one shell command, and its result is the answer it got.
for (const [who, ran] of [['the main conversation', true], ['a helper agent', true], ['the main conversation', false]] as const) {
  test(`a script's call is made as ${who} and ${ran ? 'its result' : 'its refusal'} comes back`, async ($, on) => {
    const callers: (string | undefined)[] = []
    const lines: string[] = []
    let wake = () => {}
    const say = (message: unknown) => { lines.push(JSON.stringify(message) + '\n'); wake() }
    on('session.cwd', () => ({ value: '/' }))
    on('env.get', () => ({ value: '/bin' }))
    mock.clock(on)
    on('process.open', () => ({ value: { token: 'child' } }) as never)
    on('process.close', () => ({ value: undefined }) as never)
    on('process.send', (_, e) => {
      const message = JSON.parse(e.text)
      if (message.run) say({ id: message.run.id, call: 1, op: 'shell', args: { command: 'date' } })
      else say({ id: 1, done: { result: message.error ?? message.value.stdout, logs: '', count: 1 } })
      return { value: undefined } as never
    })
    on('process.read', async () => {
      while (lines.length === 0) await new Promise<void>(resolve => { wake = resolve })
      return { value: { stream: 'stdout', text: lines.shift()! } } as never
    })
    on('tool.check', () => ({ decision: 'allow' }))
    // A direct tool call would skip the person's deny rules.
    on('tool.call', { tool: 'Bash' }, () => { throw new Error('not checked against the rules') })
    on('agent.call', (_, e) => {
      callers.push(e.agentId)
      return { value: ran ? { result: { stdout: 'today', stderr: '', interrupted: false } } : { deny: 'the rule' } } as never
    })
    const agentId = who === 'a helper agent' ? 'helper' : undefined

    const answer = await $.tool.call({ tool: TOOL, code: 'x', description: 'x', ...(agentId && { agentId }) } as never)

    expect(callers).toEqual([agentId])
    expect(JSON.stringify(answer)).toContain(ran ? 'today' : 'the rule')
  })
}

for (const decision of ['deny', 'allow'] as const) {
  test(`file().text() on a path the Read rules ${decision}`, async ($, on) => {
    const commands: string[] = []
    const lines: string[] = []
    let wake = () => {}
    const say = (message: unknown) => { lines.push(JSON.stringify(message) + '\n'); wake() }
    on('session.cwd', () => ({ value: '/' }))
    on('env.get', () => ({ value: '/bin' }))
    mock.clock(on)
    on('process.open', () => ({ value: { token: 'child' } }) as never)
    on('process.close', () => ({ value: undefined }) as never)
    on('process.send', (_, e) => {
      const message = JSON.parse(e.text)
      if (message.run) say({ id: message.run.id, call: 1, op: 'read', args: { path: '/secret' } })
      else say({ id: 1, done: { result: message.error ?? message.value, logs: '', count: 1 } })
      return { value: undefined } as never
    })
    on('process.read', async () => {
      while (lines.length === 0) await new Promise<void>(resolve => { wake = resolve })
      return { value: { stream: 'stdout', text: lines.shift()! } } as never
    })
    on('tool.check', (_, e) => ({ decision: e.tool === 'Read' ? decision : 'allow', reason: 'the rule' }) as never)
    on('agent.call', (_, e) => {
      commands.push((e.input as { command: string }).command)
      return { value: { result: { stdout: 'x\n text \nx', stderr: '', interrupted: false } } } as never
    })

    const answer = JSON.stringify(await $.tool.call({ tool: TOOL, code: 'x', description: 'x' } as never))

    expect(commands.length).toEqual(decision === 'deny' ? 0 : 1)
    expect(answer).toContain(decision === 'deny' ? 'Read refused: the rule' : ' text ')
  })
}

// An open chat keeps the hooks it started with, so a changed runner can send it calls it does not know.
// T3 Code fails the whole turn on a row with no name, so such a call must end as an error in the script, with no row.
for (const [what, call] of [
  ['of an unknown kind', { op: 'newer', args: { path: '/a' } }],
  ['with no tool name', { op: 'tool', args: { input: {} } }],
  ['with no input', { op: 'tool', args: { name: 'Read', input: null } }],
  ['with no command', { op: 'shell', args: {} }],
  ['with no arguments', { op: 'read' }],
] as const) {
  test(`a call ${what} is refused and never shown as a row`, async ($, on) => {
    const rows: unknown[] = []
    const lines: string[] = []
    let wake = () => {}
    const say = (message: unknown) => { lines.push(JSON.stringify(message) + '\n'); wake() }
    on('session.cwd', () => ({ value: '/' }))
    on('session.id', () => ({ value: 'session' }) as never)
    on('env.get', () => ({ value: '/bin' }))
    mock.clock(on)
    on('process.open', () => ({ value: { token: 'child' } }) as never)
    on('process.close', () => ({ value: undefined }) as never)
    on('process.send', (_, e) => {
      const message = JSON.parse(e.text)
      if (message.type) rows.push(message)
      else if (message.run) say({ id: message.run.id, call: 1, ...call })
      else say({ id: 1, done: { result: message.error ?? 'ran', logs: '', count: 1 } })
      return { value: undefined } as never
    })
    on('process.read', async () => {
      while (lines.length === 0) await new Promise<void>(resolve => { wake = resolve })
      return { value: { stream: 'stdout', text: lines.shift()! } } as never
    })
    on('tool.check', () => ({ decision: 'allow' }))
    on('agent.call', () => ({ value: { result: { stdout: 'x', stderr: '', interrupted: false } } }) as never)

    const answer = JSON.stringify(await $.tool.call({ tool: TOOL, code: 'x', description: 'x' } as never))

    expect(answer).toContain('not a call Code Mode knows')
    expect(rows).toEqual([])
  })
}
