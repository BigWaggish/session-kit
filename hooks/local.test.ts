import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// A local coordinator session in the git repository /repo, and a worker run that answers `reply`.
function world(on: On, reply: string, git = true) {
  let sid = 'coord-1'
  const did: string[] = []
  const files: Record<string, string> = { '/repo/.coordination/state.json': JSON.stringify({ goal: 'Ship it', tasks: [] }) }
  const clock = mock.clock(on)
  mock.store(on)
  on('tool.list', () => ({ value: [] as never }))
  on('session.root', () => ({ value: '/repo' }))
  on('session.id', () => ({ value: sid }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 } } as never }))
  on('process.run', (_$, e) => {
    did.push(`run ${e.argv.join(' ')}`)
    const top = e.argv.includes('--show-toplevel')
    if (!git) return { value: { exitCode: 128, stdout: '', stderr: 'not a git repository' } as never }
    return { value: { exitCode: top ? 0 : e.argv.includes('--verify') ? 1 : 0, stdout: top ? '/repo\n' : '', stderr: '' } as never }
  })
  on('process.spawn', async function* (_$, e) {
    did.push(`spawn ${e.argv.join(' ')} <<< ${e.input}`)
    yield { stream: 'stdout', text: reply }
    return { value: { code: 0, signal: null } } as never
  })
  on('fs.exists', (_$, e) => ({ value: e.path in files || Object.keys(files).some(f => f.startsWith(`${e.path}/`)) }))
  on('fs.read', (_$, e) => ({ value: files[e.path] as never }))
  on('fs.write', (_$, e) => { files[e.path] = e.text; return { value: undefined } })
  on('fs.list', (_$, e) => {
    const names = new Map<string, 'file' | 'dir'>()
    for (const f of Object.keys(files)) if (f.startsWith(`${e.path}/`)) {
      const rest = f.slice(e.path!.length + 1)
      names.set(rest.split('/')[0]!, rest.includes('/') ? 'dir' : 'file')
    }
    return { value: [...names].map(([name, kind]) => ({ name, kind, size: 0 })) as never }
  })
  on('prompt.submit', (_$, e) => { did.push(`submit ${e.text}`); return { text: e.text } })
  on('ui.open', () => ({ value: { isPlaced: true } as never }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'test' } as never }))
  on('ui.log', () => ({ value: undefined }))
  on('turn.complete', () => ({ text: '' }))
  return { did, files, clock, become: (id: string) => { sid = id } }
}

const endTurn = { answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const

test('start_worker makes a worktree, runs Claude headless there, and its reply reaches the coordinator once', async ($, on) => {
  const { did, files, clock } = world(on, JSON.stringify({ result: 'DONE t1: added login', session_id: 'w-1' }))
  const r = await $.tool.run({ tool: 'mcp__session-kit__start_worker', task_id: 't1', prompt: 'Add login', model: 'haiku', branch: 'coord/ship/t1' } as never)
  expect(JSON.stringify(r)).toContain('Started worker t1')
  expect(did).toContain('run git -C /repo worktree add -b coord/ship/t1 /repo/.coordination/worktrees/t1 HEAD')
  const spawn = did.find(d => d.startsWith('spawn'))!
  expect(spawn).toContain('claude -p --output-format json --model haiku --session-id')
  expect(spawn).toContain('<<< Add login')
  expect(files['/repo/.git/info/exclude']).toContain('.coordination/')
  await clock.advance(1)
  await $.turn.complete(endTurn)
  await clock.advance(60_000)
  const sent = did.filter(d => d.startsWith('submit'))
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('Worker t1 (session w-1) stopped')
  expect(sent[0]).toContain('DONE t1: added login')
})

test('another session is not the coordinator: it hands nothing on', async ($, on) => {
  const { did, clock, become } = world(on, JSON.stringify({ result: 'DONE t1', session_id: 'w-1' }))
  await $.tool.run({ tool: 'mcp__session-kit__start_worker', task_id: 't1', prompt: 'x', model: 'haiku' } as never)
  become('someone-else')
  await clock.advance(1)
  await $.turn.complete(endTurn)
  await clock.advance(60_000)
  expect(did.filter(d => d.startsWith('submit'))).toEqual([])
})

test('message_worker resumes the worker session with the message', async ($, on) => {
  const { did, files } = world(on, JSON.stringify({ result: 'DONE t1: fixed', session_id: 'w-1' }))
  files['/repo/.coordination/worktrees/t1/.git'] = 'gitdir'
  const r = await $.tool.run({ tool: 'mcp__session-kit__message_worker', task_id: 't1', session_id: 'w-1', message: 'Use bcrypt' } as never)
  expect(JSON.stringify(r)).toContain('Sent to worker t1')
  expect(did.find(d => d.startsWith('spawn'))).toContain('--resume w-1')
  expect(did.find(d => d.startsWith('spawn'))).toContain('<<< Use bcrypt')
})

test('advisor: true gives the worker Opus as advisor, also when resumed', async ($, on) => {
  const { did, files } = world(on, JSON.stringify({ result: 'DONE t1', session_id: 'w-1' }))
  await $.tool.run({ tool: 'mcp__session-kit__start_worker', task_id: 't1', prompt: 'x', model: 'sonnet', advisor: true, branch: 'coord/ship/t1' } as never)
  expect(did.find(d => d.startsWith('spawn'))).toContain('--model sonnet --advisor opus --session-id')
  files['/repo/.coordination/worktrees/t1/.git'] = 'gitdir' // the mocked git made no worktree
  await $.tool.run({ tool: 'mcp__session-kit__message_worker', task_id: 't1', session_id: 'w-1', message: 'again' } as never)
  expect(did.filter(d => d.startsWith('spawn'))[1]).toContain('--resume w-1 --model sonnet --advisor opus')
})

test('without advisor: true no --advisor flag is passed', async ($, on) => {
  const { did } = world(on, JSON.stringify({ result: 'DONE t1', session_id: 'w-1' }))
  await $.tool.run({ tool: 'mcp__session-kit__start_worker', task_id: 't1', prompt: 'x', model: 'sonnet', branch: 'coord/ship/t1' } as never)
  expect(did.find(d => d.startsWith('spawn'))).not.toContain('--advisor')
})

test('outside a git repository the coordinator is told to ask about git init', async ($, on) => {
  const { did } = world(on, '', false)
  const r = await $.tool.run({ tool: 'mcp__session-kit__start_worker', task_id: 't1', prompt: 'x', model: 'haiku' } as never)
  expect(JSON.stringify(r)).toContain('not a git repository')
  expect(did.some(d => d.startsWith('spawn'))).toBe(false)
})
