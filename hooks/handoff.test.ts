import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

type Fork = { isAnswered: true; text: string } | { isAnswered: false; reason: string }
type World = { desktop?: boolean; cloud?: { dirty: boolean };  tokens: number; fork?: Fork; verdict?: string; agents?: string[]; startFails?: boolean; files?: Record<string, string> }

const DIR = '/home/u/.claude/projects/p/handoffs'

// The engine beneath the mod: a session at `tokens`, and a record of what the mod did.
function world(on: On, w: World) {
  const did: string[] = []
  const files: Record<string, string> = { ...w.files }
  let sid = 'aaaaaa-old'
  const clock = mock.clock(on)
  mock.store(on)
  on('process.run', (_$, e) => {
    const a = e.argv.slice(3).join(' ')
    if (!w.cloud) return { value: { exitCode: 1, stdout: '', stderr: 'not a git repository' } as never }
    did.push(`git ${a}`)
    const out: Record<string, string> = { 'rev-parse --show-toplevel': '/proj', 'remote get-url origin': 'https://github.com/me/proj.git', 'branch --show-current': 'work', 'rev-parse HEAD': 'head1', 'status --porcelain': w.cloud.dirty ? ' M a.ts' : '', 'write-tree': 'tree1', 'rev-parse --absolute-git-dir': '/proj/.git' }
    return { value: { exitCode: 0, stdout: out[a] ?? (a.startsWith('commit-tree') ? 'snap1' : ''), stderr: '' } as never }
  })
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: w.tokens, window: 1_000_000 } } as never }))
  on('session.root', () => ({ value: '/proj' }))
  on('session.id', () => ({ value: sid }))
  on('session.info', () => ({ value: { transcriptPath: '/home/u/.claude/projects/p/old.jsonl' } as never }))
  on('agent.list', () => ({ value: (w.agents ?? []).map(status => ({ status })) as never }))
  on('model.fork', () => ({ value: (w.fork ?? { isAnswered: true, text: 'HANDOFF: Build the thing\nTITLE: Build the thing\n## 0. Chain history\nNone' }) as never }))
  on('model.classify', () => ({ value: w.verdict as never }))
  on('fs.exists', (_$, e) => ({ value: e.path in files }))
  on('fs.read', (_$, e) => ({ value: files[e.path] as never }))
  on('fs.write', (_$, e) => { files[e.path] = e.text; did.push(`write ${e.path}`); return { value: undefined } })
  on('command.run', (_$, e) => { did.push(`/${e.command}`); if (e.command === 'clear') sid = 'bbbbbb-new'; return { text: '' } })
  on('prompt.submit', (_$, e) => { did.push(`submit ${e.text}`); return { text: e.text } })
  on('turn.complete', () => ({ text: '' }))
  on('tool.list', () => ({ value: [...(w.desktop || w.cloud ? [{ name: 'mcp__ccd_session__start_session' }] : []), ...(w.cloud ? [{ name: 'mcp__claude-code-remote__create_session' }] : [])] as never }))
  on('mcp.call', (_$, e) => { did.push(`start ${JSON.stringify(e)}`); return { value: { content: [{ type: 'text', text: w.startFails ? 'boom' : 'task_1' }], isError: !!w.startFails } as never } })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', (_$, e) => { did.push(`log ${(e as { text: string }).text}`); return { value: undefined } })
  return { did, files, clock }
}

const endTurn = { answer: 'All done, the feature works and tests pass.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const
const handedOff = (did: string[]) => did.includes('/clear')

test('past 420k: hands off at the turn end, whatever the stopping point', async ($, on) => {
  const { did, files, clock } = world(on, { tokens: 425_000, verdict: 'midway' })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  const file = `${DIR}/1970-01-01-build-the-thing-part1.md`
  expect(files[file]).toContain('HANDOFF: Build the thing')
  const chains = JSON.parse(files[`${DIR}/chains.json`]!)
  expect(chains.sessions['aaaaaa-old']).toEqual({ chain: '1970-01-01-build-the-thing', part: 1, file })
  expect(chains.sessions['bbbbbb-new']).toEqual({ chain: '1970-01-01-build-the-thing', part: 2 })
  const submit = did.findIndex(d => d.startsWith('submit'))
  expect(submit).toBeGreaterThan(did.indexOf('/clear'))
  expect(did[submit]).toContain(file)
  expect(did[submit]).toContain('old.jsonl')
  expect(did[submit]).toContain('Continue the work now')
})

test('380k-420k: hands off only at a finished piece of work', async ($, on) => {
  const { did, clock } = world(on, { tokens: 390_000, verdict: 'finished' })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(handedOff(did)).toBe(true)
})

test('380k-420k: midway through work, it waits', async ($, on) => {
  const { did, clock } = world(on, { tokens: 390_000, verdict: 'midway' })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did).toEqual([])
})

test('below 380k: nothing happens', async ($, on) => {
  const { did, clock } = world(on, { tokens: 100_000, verdict: 'finished' })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did).toEqual([])
})

test('a running agent holds the handoff back', async ($, on) => {
  const { did, clock } = world(on, { tokens: 450_000, agents: ['running'] })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did).toEqual([])
})

test('a failed fork never clears the conversation', async ($, on) => {
  const { did, clock } = world(on, { tokens: 450_000, fork: { isAnswered: false, reason: 'api-error' } })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(handedOff(did)).toBe(false)
  expect(did.some(d => d.startsWith('write'))).toBe(false)
})

test('auto off: the threshold does nothing', { options: { auto_handoff: false } }, async ($, on) => {
  const { did, clock } = world(on, { tokens: 450_000 })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did).toEqual([])
})

test('a later part keeps its chain and lists the earlier handoffs', async ($, on) => {
  const part1 = `${DIR}/build-the-thing-zzzzzz-part1.md`
  const index = { sessions: { 'aaaaaa-old': { chain: 'build-the-thing-zzzzzz', part: 2 } }, chains: { 'build-the-thing-zzzzzz': [part1] } }
  const { did, files, clock } = world(on, { tokens: 450_000, files: { [`${DIR}/chains.json`]: JSON.stringify(index) } })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  const part2 = `${DIR}/build-the-thing-zzzzzz-part2.md`
  expect(files[part2]).toBeDefined()
  const chains = JSON.parse(files[`${DIR}/chains.json`]!)
  expect(chains.chains['build-the-thing-zzzzzz']).toEqual([part1, part2])
  expect(chains.sessions['bbbbbb-new'].part).toBe(3)
  expect(did.find(d => d.startsWith('submit'))).toContain(part1)
})

test('desktop: offers a new session as a card and leaves this chat as it is', async ($, on) => {
  const { did, files, clock } = world(on, { desktop: true, tokens: 425_000 })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(handedOff(did)).toBe(false)
  expect(did.some(d => d.startsWith('submit'))).toBe(false)
  const start = did.find(d => d.startsWith('start'))!
  expect(start).toContain('Build the thing (part 2)')
  expect(start).toContain('[session-kit chain=1970-01-01-build-the-thing part=2 from=aaaaaa-old]')
  expect(start).toContain('HANDOFF: Build the thing')
  const args = JSON.parse(start.slice('start '.length))
  const sent = args.args ?? args
  expect(sent.context).toBe('fresh')
  expect(sent.background.length).toBeGreaterThanOrEqual(80)
  expect(files[`${DIR}/1970-01-01-build-the-thing-part1.md`]).toBeDefined()
  // the next turn in the old chat does not offer it again
  did.length = 0
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did.filter(d => d.startsWith('start') || d.startsWith('write'))).toEqual([])
})

test('a session started from the card records itself as the next part', async ($, on) => {
  const { files } = world(on, { tokens: 1_000 })
  await $.prompt.submit({ text: '[session-kit chain=1970-01-01-build-the-thing part=2]\nhello' } as never)
  const chains = JSON.parse(files[`${DIR}/chains.json`]!)
  expect(chains.sessions['aaaaaa-old']).toEqual({ chain: '1970-01-01-build-the-thing', part: 2 })
})

test('a title already used that day gets a number', async ($, on) => {
  const index = { sessions: { other: { chain: '1970-01-01-build-the-thing', part: 1 } }, chains: { '1970-01-01-build-the-thing': ['x'] } }
  const { files, clock } = world(on, { tokens: 450_000, files: { [`${DIR}/chains.json`]: JSON.stringify(index) } })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(files[`${DIR}/1970-01-01-build-the-thing-2-part1.md`]).toBeDefined()
})

test('cloud: starts the next part itself, no card, with unsaved work on a snapshot branch', async ($, on) => {
  const { did, clock } = world(on, { cloud: { dirty: true }, tokens: 425_000 })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did).toContain('git push origin snap1:refs/heads/handoff/1970-01-01-build-the-thing-part2')
  expect(did.some(d => d.startsWith('git add -A'))).toBe(true)
  const start = JSON.parse(did.find(d => d.startsWith('start'))!.slice('start '.length))
  expect(start.server).toBe('claude-code-remote')
  expect(start.tool).toBe('create_session')
  const sent = start.args
  expect(sent.source_url).toBe('https://github.com/me/proj')
  expect(sent.source_revision).toBe('handoff/1970-01-01-build-the-thing-part2')
  expect(sent.outcome_branch).toBe('work')
  expect(sent.prompt).toContain('[session-kit chain=1970-01-01-build-the-thing part=2 from=aaaaaa-old]')
  expect(sent.prompt).toContain('HANDOFF: Build the thing')
  expect(handedOff(did)).toBe(false)
})

test('cloud, clean checkout: pushes its own branch and starts from it', async ($, on) => {
  const { did, clock } = world(on, { cloud: { dirty: false }, tokens: 425_000 })
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did).toContain('git push origin head1:refs/heads/work')
  const sent = JSON.parse(did.find(d => d.startsWith('start'))!.slice('start '.length)).args
  expect(sent.source_revision).toBe('work')
})

test('cloud: a failed start leaves the session free to hand off at the next turn end', async ($, on) => {
  const w: World = { cloud: { dirty: false }, tokens: 425_000, startFails: true }
  const { did, files, clock } = world(on, w)
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did.some(d => d.startsWith('log session-kit: handoff failed'))).toBe(true)
  expect(files[`${DIR}/chains.json`]).toBeUndefined()
  w.startFails = false
  did.length = 0
  await $.turn.complete(endTurn)
  await clock.advance(1)
  expect(did.some(d => d.startsWith('start'))).toBe(true)
  expect(JSON.parse(files[`${DIR}/chains.json`]!).sessions['aaaaaa-old'].file).toBeDefined()
})
