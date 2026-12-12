import { atom, read, update } from 'claude-code'
import type { EngineInterface, McpToolResult, On } from 'claude-code'
import type { CoordView } from '../types'
import { coordKey, isLocal, newResults, repoRoot } from './local'

// The coordinator's watcher: workers can't message the coordinator without a person's approval,
// so this polls their status and hands the coordinator each worker's final message. Polling is
// plain code, so a coordinator waiting on workers spends no tokens.

const PANE = 'coordinator'
const POLL_MS = 60_000
const view = atom({ plugin: 'session-kit', key: 'view' } as const, { goal: '', tasks: [] }, { shape: 'view-1' })

type Task = { id: string; title: string; status: string; model?: string; session?: string | null }
type State = { goal: string; tasks: Task[] }

let stopTimer: { cancel: () => void } | undefined // module variables: a reload restarts the watcher, which is fine
const lastStatus: Record<string, string> = {}

async function readState($: EngineInterface): Promise<State | undefined> {
  const file = `${await repoRoot($)}/.coordination/state.json`
  try {
    if (await $.fs.exists(file)) return JSON.parse(await $.fs.read(file)) as State
  } catch { /* half-written by the coordinator: try again next tick */ }
  return undefined
}

// The session service answers JSON as text: { ccr: ... }.
export function ccrOf(r: McpToolResult): any {
  const t = r.content.map(c => ('text' in c ? c.text : '')).join('')
  const a = t.indexOf('{'), b = t.lastIndexOf('}')
  return a < 0 ? undefined : JSON.parse(t.slice(a, b + 1)).ccr
}

async function call($: EngineInterface, tool: string, args: Record<string, unknown>) {
  return ccrOf(await $.mcp.call('claude-code-remote', tool, args))
}

async function report($: EngineInterface, task: Task, key: string, text: string) {
  const store = `watch:${task.id}`
  if ((await $.store.get(store)) === key) return // already handed to the coordinator
  await $.store.set(store, key)
  await $.prompt.submit({ text: `[session-kit watcher] ${text}` })
}

async function tick($: EngineInterface) {
  const st = await readState($)
  if (!st) return
  await update($, view, () => ({ goal: st.goal, tasks: st.tasks.map(t => ({ id: t.id, title: t.title, status: t.status, model: t.model })) }))

  for (const t of st.tasks) {
    const prev = lastStatus[t.id]
    lastStatus[t.id] = t.status
    if (prev !== undefined && prev !== t.status && (t.status === 'done' || t.status === 'failed')) {
      void $.ui.notify(`${t.title}: ${t.status}`, { title: st.goal.slice(0, 60), key: `task-${t.id}` })
    }
  }

  if (await isLocal($)) {
    // Local workers leave result files; only the coordinator of this project hands them on.
    const root = await repoRoot($)
    if ((await $.store.get(coordKey(root))) !== (await $.session.id())) return
    for (const r of await newResults($, root)) {
      await $.store.set(r.key, true)
      await $.prompt.submit({ text: `[session-kit watcher] Worker ${r.task} (session ${r.sessionId ?? 'unknown'}) stopped. Its final message:\n\n${r.result.slice(-6000)}` })
    }
    return
  }

  for (const t of st.tasks) {
    if (t.status !== 'running' || !t.session) continue
    const s = await call($, 'get_session', { session_id: t.session })
    const bucket = String(s?.status_bucket ?? '')
    if (!bucket || bucket.includes('WORKING')) continue
    if (bucket.includes('BLOCKED')) {
      const why = String(s?.post_turn_summary?.status_detail ?? 'waiting for input')
      void $.ui.notify(`Worker "${t.title}" is waiting: ${why}`, { title: st.goal.slice(0, 60), key: `blocked-${t.id}` })
      await report($, t, `${t.session}:blocked:${why}`, `Worker ${t.id} (${t.title}, session ${t.session}) is blocked: ${why}. If only the user can unblock it, tell them; otherwise help it.`)
      continue
    }
    const events = await call($, 'list_events', { session_id: t.session, kinds: ['result'], limit: 100 })
    const last = events?.data?.at(-1)?.result
    const text = String(last?.internal_anthropic_catchall?.result ?? last?.result ?? '(no final message: read it with list_events)')
    await report($, t, `${t.session}:${last?.uuid ?? bucket}`, `Worker ${t.id} (${t.title}, session ${t.session}) stopped. Its final message:\n\n${text.slice(-6000)}`)
  }
}

async function watch($: EngineInterface) {
  if (stopTimer || !(await readState($))) return
  stopTimer = $.clock.every(POLL_MS, () => void tick($).catch(err => $.ui.log(`session-kit watcher: ${String(err)}`)))
  void $.ui.open({ id: PANE, title: 'Coordinator' })
  await tick($).catch(() => undefined)
}

// Called from the module's own session.start and turn.complete hooks (one hook per event).
export async function coordinatorStart($: EngineInterface) {
  await $.command.register({ name: 'coordinate-panel', description: "Show the coordinator's progress panel" })
  await watch($)
}

// The coordinator writes its state file during a turn: start watching once it exists.
export async function coordinatorTurnEnd($: EngineInterface) {
  await watch($)
}

export function registerCoordinator(on: On) {
  on('command.run', { command: 'coordinate-panel' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Coordinator' })
    return { text: 'Coordinator panel opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const v: CoordView = await read($, view)
    const mark: Record<string, string> = { planned: '·', running: '▶', review: '?', done: '✓', failed: '✗' }
    return (
      <Box flexDirection="column">
        {v.tasks.length === 0 && <Text dimColor>No coordination in this session.</Text>}
        {v.goal && <Text bold>{v.goal}</Text>}
        {v.tasks.map(t => (
          <Text dimColor={t.status === 'done'}>
            {mark[t.status] ?? '·'} {t.id} {t.title}{t.model ? ` (${t.model})` : ''}: {t.status}
          </Text>
        ))}
      </Box>
    )
  })
}
