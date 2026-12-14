import type { EngineInterface, On } from 'claude-code'

// Local workers: on the person's own computer the desktop app won't start a session without a
// click, so the plugin runs Claude Code headless itself, one process per task, each in its own
// git worktree. A worker's final reply is saved as a result file that the watcher hands to
// whichever session is the coordinator.

export const WORKER_ENV = 'SESSION_KIT_WORKER'

export const WORKER_RULES = `You are a worker for a coordinator session, running headless: nobody reads your output but the coordinator. Your task is in your first message.
- Do only your task, in this folder (your own git worktree, on your own branch). Commit your work to this branch. Do not push, merge or switch branches.
- Never message other sessions. Your final reply is passed to the coordinator.
- Start your final reply with exactly one of these lines:
  DONE <task id>: then what you changed, the checks you ran and their results, and anything the coordinator should know.
  QUESTION <task id>: only if you are truly stuck or the task is unclear; then the question with its background. Decide small things yourself. The coordinator's answer arrives as your next message.
  FAILED <task id>: then what you tried and why it failed.
- A later message from the coordinator may ask you to fix something: do it, commit, and reply with DONE again.`

type Args = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
export const safeId = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || 'task'

export async function isLocal($: EngineInterface) {
  return !(await $.tool.list()).some(t => t.name === 'mcp__claude-code-remote__create_session')
}

export async function isWorker($: EngineInterface) {
  return (await $.env.get('SESSION_KIT_WORKER')) === '1'
}

// The session that hears local workers' results for this project: set by the worker tools, and
// passed on to the next part of a handoff chain.
export const coordKey = (root: string) => `coordinator:${root}`

async function git($: EngineInterface, root: string, args: string[]) {
  return $.process.run(['git', '-C', root, ...args])
}

// The repository's top folder, where .coordination/ lives; the session's root outside git.
export async function repoRoot($: EngineInterface) {
  const root = await $.session.root()
  const top = await git($, root, ['rev-parse', '--show-toplevel']).catch(() => undefined)
  return top?.exitCode === 0 ? top.stdout.trim() : root
}

async function ensureExcluded($: EngineInterface, root: string) {
  const file = `${root}/.git/info/exclude`
  const text = (await $.fs.exists(file)) ? await $.fs.read(file) : ''
  if (!text.split(/\r?\n/).includes('.coordination/')) await $.fs.write(file, `${text.replace(/\n?$/, '\n')}.coordination/\n`)
}

// Runs one headless turn of a worker and saves its final reply. Not awaited by the tool call.
async function runWorker($: EngineInterface, task: string, cwd: string, argv: string[], prompt: string, out: string) {
  let stdout = ''
  let stderr = ''
  let code: number | null = null
  // shortcut: the worker lives as long as this session's plugin; a reload or closing the session
  // stops it (the coordinator can resume it by session id). Detach it if that bites.
  for (const head of [['claude'], ['cmd', '/c', 'claude']]) {
    try {
      const run = $.process.spawn({ argv: [...head, ...argv], cwd, input: prompt, env: { [WORKER_ENV]: '1' } })
      for await (const c of run) c.stream === 'stdout' ? (stdout += c.text) : (stderr += c.text)
      code = (await run.result).code
      break
    } catch (err) {
      stderr = String(err) // claude not found this way (Windows npm installs need cmd /c): try the next
    }
  }
  let result = ''
  let sessionId: string | undefined
  try {
    const j = JSON.parse(stdout) as { result?: string; session_id?: string }
    result = j.result ?? ''
    sessionId = j.session_id
  } catch {
    result = stdout.trim()
  }
  if (!result) result = `(no reply; exit ${code}) ${stderr.trim().slice(-2000)}`
  await $.fs.write(out, JSON.stringify({ task, sessionId, code, result }, null, 2))
}

// advisor: the worker consults Opus at hard points instead of running on Opus throughout.
// Only when the coordinator's advisor check passed: an unknown --advisor flag would stop the worker from starting.
const modelArgs = (model: string, advisor: boolean) => ['--model', model, ...(advisor && model !== 'opus' ? ['--advisor', 'opus'] : [])]

async function startWorker($: EngineInterface, a: Args, permissionMode: string) {
  const task = str(a.task_id), prompt = str(a.prompt), model = str(a.model) || 'sonnet'
  if (!task || !prompt) return 'task_id and prompt are required.'
  const top = await git($, await $.session.root(), ['rev-parse', '--show-toplevel'])
  if (top.exitCode !== 0) return 'This folder is not a git repository. Workers need git to get their own copy: ask the user whether to run `git init` and make a first commit.'
  const root = top.stdout.trim()
  await ensureExcluded($, root)
  const id = safeId(task)
  const branch = str(a.branch) || `coord/${id}`
  const tree = `${root}/.coordination/worktrees/${id}`
  if (!(await $.fs.exists(tree))) {
    const hasBranch = (await git($, root, ['rev-parse', '--verify', '--quiet', branch])).exitCode === 0
    const add = await git($, root, hasBranch ? ['worktree', 'add', tree, branch] : ['worktree', 'add', '-b', branch, tree, str(a.base) || 'HEAD'])
    if (add.exitCode !== 0) return `Could not make the worktree: ${add.stderr.trim()}`
  }
  const dir = `${root}/.coordination/workers/${id}`
  const rules = `${dir}/rules.txt`
  await $.fs.write(rules, WORKER_RULES)
  const args = modelArgs(model, a.advisor === true)
  await $.fs.write(`${dir}/model.json`, JSON.stringify(args))
  const sessionId = crypto.randomUUID()
  const argv = ['-p', '--output-format', 'json', ...args, '--session-id', sessionId, '--permission-mode', permissionMode, '--append-system-prompt-file', rules]
  void runWorker($, task, tree, argv, prompt, `${dir}/result-${await $.clock.now()}.json`).catch(err => $.ui.log(`session-kit: worker ${task} result not saved: ${String(err)}`))
  await $.store.set(coordKey(root), await $.session.id())
  return `Started worker ${task} (session ${sessionId}, model ${model}) on branch ${branch} in ${tree}. Record the session id in the state file. Its final reply arrives as a [session-kit watcher] turn; end your turn until then.`
}

async function messageWorker($: EngineInterface, a: Args, permissionMode: string) {
  const task = str(a.task_id), sessionId = str(a.session_id), message = str(a.message)
  if (!task || !sessionId || !message) return 'task_id, session_id and message are required.'
  const root = await repoRoot($)
  const id = safeId(task)
  const tree = `${root}/.coordination/worktrees/${id}`
  if (!(await $.fs.exists(tree))) return `No worktree for ${task}: start it with start_worker.`
  const dir = `${root}/.coordination/workers/${id}`
  // Resume on the same model and advisor the worker started with.
  const args: string[] = (await $.fs.exists(`${dir}/model.json`)) ? JSON.parse(await $.fs.read(`${dir}/model.json`)) : []
  const argv = ['-p', '--output-format', 'json', '--resume', sessionId, ...args, '--permission-mode', permissionMode, '--append-system-prompt-file', `${dir}/rules.txt`]
  void runWorker($, task, tree, argv, message, `${dir}/result-${await $.clock.now()}.json`).catch(err => $.ui.log(`session-kit: worker ${task} result not saved: ${String(err)}`))
  await $.store.set(coordKey(root), await $.session.id())
  return `Sent to worker ${task} (session ${sessionId}); it is working again. Its reply arrives as a [session-kit watcher] turn.`
}

// The result files the watcher has not handed on yet, oldest first.
export async function newResults($: EngineInterface, root: string) {
  const base = `${root}/.coordination/workers`
  if (!(await $.fs.exists(base))) return []
  const found: { key: string; task: string; sessionId?: string; result: string }[] = []
  for (const d of await $.fs.list(base)) {
    if (d.kind !== 'dir') continue
    for (const f of (await $.fs.list(`${base}/${d.name}`)).filter(f => /^result-\d+\.json$/.test(f.name)).sort((x, y) => x.name.localeCompare(y.name))) {
      const key = `reported:${base}/${d.name}/${f.name}`
      if (await $.store.get(key)) continue
      try {
        const r = JSON.parse(await $.fs.read(`${base}/${d.name}/${f.name}`)) as { task: string; sessionId?: string; result: string }
        found.push({ key, ...r })
      } catch { /* still being written: next tick */ }
    }
  }
  return found
}

export function registerLocal(on: On, permissionMode: string) {
  on('tool.run', { tool: 'mcp__session-kit__start_worker' }, async ($, e) => ({ result: await startWorker($, e as unknown as Args, permissionMode) }))
  on('tool.run', { tool: 'mcp__session-kit__message_worker' }, async ($, e) => ({ result: await messageWorker($, e as unknown as Args, permissionMode) }))
}

// Called from session.start: the coordinator's tools, on a local session that is not itself a worker.
export async function localStart($: EngineInterface) {
  if (!(await isLocal($)) || (await isWorker($))) return
  await $.tool.register({
    name: 'start_worker',
    description: 'Coordinator only (local): start a worker for one task. Makes a git worktree on its own branch and runs Claude Code headless there with the task as its first message. Returns the worker session id. Its final reply comes back as a [session-kit watcher] turn.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task id from the plan, e.g. t1' },
        prompt: { type: 'string', description: 'The task brief: what done looks like, files or areas, how to verify' },
        model: { type: 'string', enum: ['haiku', 'sonnet', 'opus'] },
        advisor: { type: 'boolean', description: 'Give the worker Opus as its advisor. Only when the advisor check said ADVISOR_ON.' },
        branch: { type: 'string', description: 'Branch for the work, e.g. coord/<goal>/t1-login' },
        base: { type: 'string', description: 'Branch or commit to start from (default: current HEAD), e.g. a dependency task branch' },
      },
      required: ['task_id', 'prompt', 'model'],
    },
  })
  await $.tool.register({
    name: 'message_worker',
    description: 'Coordinator only (local): send a worker an answer or a fix request. Resumes its session for another turn; its reply comes back as a [session-kit watcher] turn.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, session_id: { type: 'string' }, message: { type: 'string' } },
      required: ['task_id', 'session_id', 'message'],
    },
  })
}
