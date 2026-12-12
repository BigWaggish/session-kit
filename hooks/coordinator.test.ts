import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const STATE = '/proj/.coordination/state.json'
type Sess = { bucket: string; detail?: string; result?: { uuid: string; text: string } }

// A coordinator session whose state file lists tasks, and workers the session service reports on.
function world(on: On, tasks: object[], sessions: Record<string, Sess>) {
  const did: string[] = []
  const files: Record<string, string> = { [STATE]: JSON.stringify({ goal: 'Ship the thing', tasks }) }
  const clock = mock.clock(on)
  mock.store(on)
  on('tool.list', () => ({ value: [{ name: 'mcp__claude-code-remote__create_session' }] as never }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '' } as never }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 } } as never }))
  on('session.root', () => ({ value: '/proj' }))
  on('fs.exists', (_$, e) => ({ value: e.path in files }))
  on('fs.read', (_$, e) => ({ value: files[e.path] as never }))
  on('mcp.call', (_$, e) => {
    const s = sessions[String(e.args?.session_id)]!
    const ccr = e.tool === 'get_session'
      ? { status_bucket: s.bucket, post_turn_summary: { status_detail: s.detail } }
      : { data: s.result ? [{ result: { uuid: s.result.uuid, internal_anthropic_catchall: { result: s.result.text } } }] : [] }
    return { value: { content: [{ type: 'text', text: JSON.stringify({ ccr }) }], isError: false } as never }
  })
  on('prompt.submit', (_$, e) => { did.push(`submit ${e.text}`); return { text: e.text } })
  on('ui.notify', (_$, e) => { did.push(`notify ${(e as { text: string }).text}`); return { value: { isSent: true, channel: 'test' } as never } })
  on('ui.open', () => ({ value: { isPlaced: true } as never }))
  on('ui.log', () => ({ value: undefined }))
  on('turn.complete', () => ({ text: '' }))
  return { did, files, clock }
}

const endTurn = { answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const
const submits = (did: string[]) => did.filter(d => d.startsWith('submit'))

test("a finished worker's final message reaches the coordinator once", async ($, on) => {
  const { did, clock } = world(on,
    [{ id: 't1', title: 'Add login', status: 'running', session: 's1' }, { id: 't2', title: 'Docs', status: 'running', session: 's2' }],
    { s1: { bucket: 'SESSION_STATUS_BUCKET_REVIEW_READY', result: { uuid: 'r1', text: 'DONE t1: login added, tests pass' } }, s2: { bucket: 'SESSION_STATUS_BUCKET_WORKING' } })
  await $.turn.complete(endTurn)
  await clock.advance(60_000)
  await clock.advance(60_000)
  expect(submits(did).length).toBe(1)
  expect(submits(did)[0]).toContain('Worker t1 (Add login, session s1) stopped')
  expect(submits(did)[0]).toContain('DONE t1: login added, tests pass')
})

test('a blocked worker is flagged to the coordinator and the user', async ($, on) => {
  const { did } = world(on,
    [{ id: 't1', title: 'Add login', status: 'running', session: 's1' }],
    { s1: { bucket: 'SESSION_STATUS_BUCKET_BLOCKED', detail: 'Waiting on permission: Bash' } })
  await $.turn.complete(endTurn)
  expect(submits(did)[0]).toContain('is blocked: Waiting on permission: Bash')
  expect(did.some(d => d.startsWith('notify') && d.includes('Add login'))).toBe(true)
})

test('a task the coordinator marks done notifies the user', async ($, on) => {
  const { did, files, clock } = world(on, [{ id: 't1', title: 'Add login', status: 'review', session: 's1' }], { s1: { bucket: 'SESSION_STATUS_BUCKET_REVIEW_READY' } })
  await $.turn.complete(endTurn)
  files[STATE] = JSON.stringify({ goal: 'Ship the thing', tasks: [{ id: 't1', title: 'Add login', status: 'done', session: 's1' }] })
  await clock.advance(60_000)
  expect(did).toContain('notify Add login: done')
})

test('no state file: no watching', async ($, on) => {
  const { did, files, clock } = world(on, [], {})
  delete files[STATE]
  await $.turn.complete(endTurn)
  await clock.advance(60_000)
  expect(did).toEqual([])
})
