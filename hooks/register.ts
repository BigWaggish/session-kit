import type { Register, EngineInterface } from 'claude-code'
import { coordinatorStart, coordinatorTurnEnd, registerCoordinator } from './coordinator'
import { coordKey, isWorker, localStart, registerLocal, repoRoot } from './local'

// Written by a fork of the main conversation: the writer sees the whole chat, served from cache.
export const HANDOFF_PROMPT = `Write a handoff document for a fresh session that will continue this work. The new session will NOT see this conversation, only what you write. It must be able to continue as if it had been here: the user never re-explains anything, it never re-discovers what you already know, and it never repeats a mistake.

Rules:
- Completeness over brevity. Cut only fluff: greetings, repetition, abandoned exploration, raw tool output. Keep every fact, decision, constraint and detail that could matter.
- Quote the user's own words for requirements, preferences, corrections and prohibitions. Do not paraphrase them.
- Only messages the user typed count as the user's words. Hook feedback, system reminders, plugin messages (such as [session-kit] ones) and your own text do not. Something you proposed and the user merely accepted is a decision, not a user requirement.
- Keep exact values: file paths, commands, names, IDs, numbers, versions, error messages. Mark anything unconfirmed as "(unconfirmed)".
- Include short code snippets only where a paraphrase would lose meaning.
- Write "None" for an empty section. Write in the language the user used.

Start with two lines: "HANDOFF: <the goal in one sentence>", then "TITLE: <a plain title of 3 to 6 words for this work, e.g. Fix login redirect bug>". Then these sections, in order:

## 0. Chain history
If this conversation began from an earlier [session-kit] handoff, carry that history forward: a condensed account of every earlier part (what each achieved and decided) and the list of earlier handoff files, so nothing from earlier parts is lost. Otherwise "None".
## 1. Goal and scope
What is being built or done, and what the user ruled out.
## 2. User's instructions, preferences and corrections
Verbatim quotes where possible: how they like to work, tone, format, what needs asking first, what must never be done.
## 3. Current state
The last completed step and where things stand right now.
## 4. Verified
Checks actually run and seen to pass (tests, builds, command output), with results.
## 5. Done but unverified / discussed but not done
Two separate lists.
## 6. Failed or rejected approaches
What was tried or decided against, and why, so it is not retried.
## 7. Key facts found
Files and what they do now, root causes, names, numbers, API shapes, config values.
## 8. Tools and environment
Exact commands to build, run and test (working directory, env vars), required versions or logins, hooks or guards that block actions and the right way around them.
## 9. Loose ends
Running processes, uncommitted or unsaved changes, temp files.
## 10. Decisions and reasons
## 11. Next step
Quote the user's most recent explicit request verbatim, then say exactly where you stopped on it and the concrete next action. If it is finished, write "Wait for the user's next instruction." Do not invent new work.
## 12. Open questions for the user
Each with its background, the options, and your recommendation.`

const NUDGE = `[session-kit] This conversation is past its context limit. Finish the step you are on, then stop and end your turn so the session can hand off to a fresh one. Do not start new work.`

// The chain index, one file per project: which session is which part of which chain.
type Part = { chain: string; part: number; file?: string }
type Chains = { sessions: Record<string, Part>; chains: Record<string, string[]>; titles?: Record<string, string> }

let busy = false // module variables: a reload resets them, which only re-arms the nudge
let nudged = false
let worker = false // set at session.start: a headless worker the local coordinator started

async function dirOf($: EngineInterface) {
  // Transcripts live in ~/.claude/projects/<project>/: keep handoffs beside them, global and per project.
  const { transcriptPath } = await $.session.info()
  const cut = transcriptPath.lastIndexOf('/')
  return { dir: cut > 0 ? `${transcriptPath.slice(0, cut)}/handoffs` : `${await $.session.root()}/.claude/handoffs`, transcriptPath }
}

async function readChains($: EngineInterface, file: string): Promise<Chains> {
  try {
    if (await $.fs.exists(file)) return JSON.parse(await $.fs.read(file)) as Chains
  } catch { /* a broken index starts over; the handoff files themselves stay */ }
  return { sessions: {}, chains: {} }
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'session'

// A readable chain name: the date and the title, with -2, -3 where that name is taken.
export function newChain(chains: Chains, date: string, title: string) {
  const base = `${date}-${slug(title)}`
  let name = base
  for (let n = 2; chains.chains[name] || Object.values(chains.sessions).some(p => p.chain === name); n++) name = `${base}-${n}`
  return name
}

async function handedOff($: EngineInterface) {
  const { dir } = await dirOf($)
  return (await readChains($, `${dir}/chains.json`)).sessions[await $.session.id()]?.file !== undefined
}

async function agentsBusy($: EngineInterface) {
  return (await $.agent.list()).some(a => a.status === 'running' || a.status === 'pending')
}

// The desktop app's own tool for starting a session: a card the person clicks, the old chat left as it is.
const DESKTOP_START = 'mcp__ccd_session__start_session'
const PROMPT_MAX = 30_000 // the app's session prompts are capped near 32k characters
// A cloud session's own tool: starts a session at once, nested under this one, no click.
const CLOUD_START = 'mcp__claude-code-remote__create_session'

// The repo and revision a cloud continuation starts from. Uncommitted work (untracked files too) is
// snapshotted into a commit through a scratch index, so the person's branch and files stay untouched.
async function cloudSource($: EngineInterface, snapshot: string): Promise<{ source_url?: string; source_revision?: string; outcome_branch?: string }> {
  const root = await repoRoot($)
  const git = (args: string[], env?: Record<string, string>) => $.process.run(['git', '-C', root, ...args], { env, timeoutMs: 120_000 })
  const url = (await git(['remote', 'get-url', 'origin'])).stdout.trim()
  const gh = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)?.[1]
  if (!gh) return {}
  const branch = (await git(['branch', '--show-current'])).stdout.trim()
  const head = (await git(['rev-parse', 'HEAD'])).stdout.trim()
  let rev = head
  if ((await git(['status', '--porcelain'])).stdout.trim()) {
    const env = { GIT_INDEX_FILE: `${(await git(['rev-parse', '--absolute-git-dir'])).stdout.trim()}/session-kit-handoff-index` }
    await git(['read-tree', 'HEAD'], env)
    await git(['add', '-A'], env)
    const tree = (await git(['write-tree'], env)).stdout.trim()
    rev = (await git(['commit-tree', tree, '-p', head, '-m', 'session-kit handoff: uncommitted work'])).stdout.trim()
  }
  // A clean checkout pushes its own branch; unsaved work, or a branch that won't push, goes to the snapshot branch.
  let target = rev === head && branch ? branch : snapshot
  let pushed = await git(['push', 'origin', `${rev}:refs/heads/${target}`])
  if (pushed.exitCode !== 0 && target !== snapshot) pushed = await git(['push', 'origin', `${rev}:refs/heads/${(target = snapshot)}`])
  if (pushed.exitCode !== 0) throw new Error(`could not push ${target}: ${pushed.stderr.trim()}`)
  return { source_url: `https://github.com/${gh}`, source_revision: target, ...(branch ? { outcome_branch: branch } : {}) }
}

export const marker = (chain: string, part: number, from: string) => `[session-kit chain=${chain} part=${part} from=${from}]`
const MARKER = /\[session-kit chain=([a-z0-9-]+) part=(\d+)(?: from=([A-Za-z0-9_-]+))?\]/

export const intro = (file: string, transcript: string, earlier: string[]) =>
  `[session-kit] The previous session reached its context limit and handed off to this one. The handoff below is saved at ${file}.` +
  (earlier.length ? ` Earlier handoffs in this chain: ${earlier.join(', ')}.` : '') +
  (transcript ? ` The previous full transcript is at ${transcript}: search it (e.g. with grep) for any exact detail the handoff lacks.` : '') +
  ` Continue the work now from "Next step"; only if it says to wait for the user, reply with a one-line status and wait.\n\n`

async function handoff($: EngineInterface, why: string) {
  if (busy) return
  busy = true
  try {
    $.ui.status('session-kit: writing handoff…')
    const reply = await $.model.fork({ prompt: HANDOFF_PROMPT })
    // Nothing is cleared unless the handoff exists: a failure leaves the chat as it was.
    if (!reply.isAnswered || !reply.text.trim()) {
      $.ui.log(`session-kit: handoff not written (${reply.isAnswered ? 'empty reply' : reply.reason}); conversation left as is`)
      return
    }
    const text = reply.text.trim()
    const { dir, transcriptPath } = await dirOf($)
    const index = `${dir}/chains.json`
    const chains = await readChains($, index)
    const sid = await $.session.id()
    const goal = /^HANDOFF:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? 'session'
    const title = /^TITLE:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? goal
    const me = chains.sessions[sid] ?? { chain: newChain(chains, new Date(await $.clock.now()).toISOString().slice(0, 10), title), part: 1 }
    const titles = (chains.titles ??= {})
    titles[me.chain] ??= title.slice(0, 60)
    const file = `${dir}/${me.chain}-part${me.part}.md`
    const earlier = chains.chains[me.chain] ?? []
    await $.fs.write(file, `<!-- part ${me.part} of ${me.chain} · ${why} · transcript: ${transcriptPath || 'none'} -->\n${text}\n`)
    chains.sessions[sid] = { ...me, file }
    chains.chains[me.chain] = [...earlier, file]
    // Saved only once the next part has started: a failed start leaves this session free to try again.
    const save = () => $.fs.write(index, JSON.stringify(chains, null, 2))

    const part = me.part + 1
    const head = `${marker(me.chain, part, sid)}\n${intro(file, transcriptPath, earlier)}`
    const tools = await $.tool.list()
    const body = text.length > PROMPT_MAX - head.length ? `${text.slice(0, PROMPT_MAX - head.length - 200)}\n\n[cut short: read the rest in ${file}]` : text
    if (tools.some(t => t.name === CLOUD_START)) {
      // Cloud: the new session gets its own container, so it gets the repo and any unsaved work through git.
      // The old session stays in the sidebar, and its full transcript can be read with list_events.
      const src = await cloudSource($, `handoff/${me.chain}-part${part}`)
      const r = await $.mcp.call('claude-code-remote', 'create_session', {
        title: `${titles[me.chain]} (part ${part})`,
        prompt: `${head}The previous session's container (and the files named above) is gone: read anything the handoff lacks from session ${sid} with the list_events tool.${src.source_revision ? ` You start on ${src.source_revision}, which holds its saved and unsaved work.` : ''}\n\n${body}`,
        ...src,
      })
      if (r.isError) throw new Error(r.content.map(c => ('text' in c ? c.text : '')).join(' '))
      await save()
      $.ui.toast(`Handed off: part ${part} started in a new session`, { timeoutMs: 15_000 })
      $.ui.log(`session-kit: handoff saved to ${file}. Part ${part} is running in a new session; this chat stays as it is.`)
      return
    }
    if (tools.some(t => t.name === DESKTOP_START)) {
      // Desktop app: a new session from a card, so the old chat stays where it is. It records itself on its first prompt.
      const r = await $.mcp.call('ccd_session', 'start_session', {
        title: `${titles[me.chain]} (part ${part})`,
        prompt: head + body,
        // A fresh session (not a fork of this 400k chat) must say what it continues, in 80 characters or more.
        context: 'fresh',
        background: `Part ${part} of "${titles[me.chain]}": this continues a session that reached its context limit. Goal: ${goal}. The prompt holds the full handoff; it is also saved at ${file}.`,
        initiation: why.startsWith('manual') ? 'user_asked' : 'own_initiative',
      })
      if (r.isError) throw new Error(r.content.map(c => ('text' in c ? c.text : '')).join(' '))
      await save()
      $.ui.toast(`Handoff ready: click the card to continue in a new session (part ${part})`, { timeoutMs: 15_000 })
      $.ui.log(`session-kit: handoff saved to ${file}. Start part ${part} from the new-session card; this chat stays as it is.`)
      return
    }
    // Terminal: no new window to open, so continue here. The old chat stays saved and /resume reopens it.
    await $.command.run({ command: 'clear' })
    nudged = false
    const next = await $.session.id()
    chains.sessions[next] = { chain: me.chain, part }
    const key = coordKey(await repoRoot($))
    if ((await $.store.get(key)) === sid) await $.store.set(key, next)
    await save()
    await $.prompt.submit({ text: head + text })
    $.ui.toast(`Handed off: ${me.chain} part ${part}`)
  } catch (err) {
    $.ui.log(`session-kit: handoff failed: ${String(err)}. Any saved handoff is in the project's handoffs folder. It will try again at the next turn end.`)
    $.ui.toast(`session-kit: handoff failed, will retry: ${String(err).slice(0, 120)}`, { timeoutMs: 15_000 })
  } finally {
    busy = false
    $.ui.status(undefined)
  }
}

export const register: Register = (on, options) => {
  registerCoordinator(on)
  registerLocal(on, String(options.worker_permission_mode ?? 'auto'))
  const threshold = Number(options.handoff_threshold ?? 400_000)
  const auto = options.auto_handoff !== false
  const early = threshold - 20_000 // from here, hand off at a natural stopping point
  const late = threshold + 20_000 // from here, hand off at the next turn end regardless

  on('session.start', async ($, e, next) => {
    const out = await next(e)
    await $.command.register({ name: 'session-handoff', description: 'Write a detailed handoff and continue in a fresh session', argumentHint: '[status]' })
    worker = await isWorker($)
    if (!worker) {
      await coordinatorStart($)
      await localStart($)
    }
    return out
  })

  on('command.run', { command: 'session-handoff' }, async ($, e) => {
    const { context } = await $.session.usage()
    const status = `context ${context.tokens ?? '?'} · hands off between ${early} and ${late} · auto ${auto ? 'on' : 'off'}`
    if (e.args.trim() === 'status') return { text: status }
    // Run after this command returns: /clear can't run inside the command that asked for it.
    $.clock.after(0, () => void handoff($, 'manual /session-handoff'))
    return { text: `${status}\nWriting handoff…` }
  })

  on('prompt.submit', async ($, e, next) => {
    const m = MARKER.exec(e.text)
    if (m) {
      const { dir } = await dirOf($)
      const index = `${dir}/chains.json`
      const chains = await readChains($, index)
      const sid = await $.session.id()
      if (!chains.sessions[sid]) {
        chains.sessions[sid] = { chain: m[1]!, part: Number(m[2]) }
        await $.fs.write(index, JSON.stringify(chains, null, 2))
      }
      // The previous part coordinated local workers: this session hears them now.
      const key = coordKey(await repoRoot($))
      if (m[3] && (await $.store.get(key)) === m[3]) await $.store.set(key, sid)
    }
    return next(e)
  })

  // A long autonomous turn can run past the limit with no turn end in sight: ask it to wrap up.
  on('tool.call', async ($, e, next) => {
    const out = await next(e)
    if (worker || !auto || nudged || busy || e.agentId !== undefined) return out
    const { context } = await $.session.usage()
    if ((context.tokens ?? 0) >= late && !(await handedOff($))) {
      nudged = true
      void $.prompt.submit({ text: NUDGE, wait: false })
    }
    return out
  })

  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    if (worker) return out // headless workers neither hand off nor coordinate
    if (e.agentId === undefined) await coordinatorTurnEnd($)
    if (!auto || busy || e.agentId !== undefined || e.reason !== 'answer') return out
    const tokens = (await $.session.usage()).context.tokens ?? 0
    if (tokens < early) return out
    // Wait for every agent to finish: its result arrives as a new turn, which checks again.
    if (await agentsBusy($) || await handedOff($)) return out
    if (tokens < late) {
      const verdict = await $.model.classify(
        `Context: the assistant's final message of a turn. Did the assistant finish a larger piece of work and is now waiting for the user's next task ("finished"), or is it mid-work, e.g. stopped partway to ask a small question or to report progress ("midway")?\n\n${e.answer.slice(-4000)}`,
        ['finished', 'midway'],
        { model: 'haiku' },
      ).catch(() => undefined)
      if (verdict !== 'finished') return out
    }
    $.clock.after(0, () => void handoff($, `context ${tokens} tokens`))
    return out
  })
}
