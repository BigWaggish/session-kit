# session-kit

A personal Claude Code toolkit (a mod). Current features:

## Context handoff

Long sessions lose quality as context fills. When a session nears 400k tokens, session-kit:

1. Waits for a natural stopping point between 380k and 420k (a finished piece of work, not a pause to ask a small question), and for any running agents to finish. Past 420k it asks Claude to finish its current step and hands off at the end of that turn.
2. Has the session write a detailed handoff (goal, the user's instructions quoted verbatim, verified vs unverified work, failed approaches, exact commands, next step, and the history of the whole chain).
3. Saves it to `~/.claude/projects/<project>/handoffs/<date>-<title>-part<N>.md` (e.g. `2026-12-13-fix-login-redirect-bug-part1.md`) and records the chain in `chains.json` there.
4. Continues in a fresh session:
   - **Cloud session:** the next part starts by itself, no click, nested under the old session in the sidebar. Any uncommitted work is pushed to a `handoff/<chain>-partN` branch first (your branch and files are left as they are), and the new session starts from it.
   - **Desktop app:** a new-session card appears; one click starts the next part as its own session, which continues the work immediately. The old chat stays untouched in the sidebar.
   - **Terminal:** the conversation is cleared and continues in place immediately. The old chat stays saved; `/resume` reopens it.

If writing the handoff or starting the next part fails, nothing is cleared: a notice says so, and it tries again at the next turn end.

- `/session-handoff`: hand off now
- `/session-handoff status`: shows it is running and the context size
- Settings (in `/config`): `handoff_threshold` (default 400000), `auto_handoff` (default on)

## Coordinator (early)

`/coordinate <goal>` in a cloud session turns it into a coordinator (use Opus). It first rewrites your goal into a sharper prompt (shown to you, no approval needed), checks that Sonnet workers get Opus as their advisor (if not, it says so and uses Opus for tricky tasks), plans it into tasks, starts a worker cloud session per task (each on its own branch, with a model sized to the task, at most 2 at once), answers their questions, reviews and tests their work, and asks your approval before the final merge. Workers never message the coordinator (that needs approval each time): they end with a DONE / QUESTION / FAILED line and stop, and the plugin's watcher checks them once a minute and hands each final message to the coordinator. A Coordinator panel shows progress (`/coordinate-panel` reopens it) and you get a notification per finished task. State is in `.coordination/state.json`.

**Local projects** (any folder that is a git repository, no GitHub needed): the same `/coordinate <goal>` in a local session runs workers headless on your computer, each in its own git worktree under `.coordination/worktrees/` on its own branch. Their permission mode is the `worker_permission_mode` setting (default `auto`). Local workers run as long as the coordinator's session is open: closing it or reloading the plugin stops them (the coordinator can resume them). They may not appear in the desktop sidebar; the Coordinator panel shows them.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install session-kit --marketplace BigWaggish/session-kit
```

From a shell:

```
claude plugin install session-kit --marketplace BigWaggish/session-kit
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `BigWaggish/session-kit`, then Add plugin.

A private repository installs only on machines that hold a git credential for github.com (an SSH key, or `gh auth login` then `gh auth setup-git`).

## Develop

`claude plugin validate .` and `claude plugin test .`
