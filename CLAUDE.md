# Project Instructions for AI Agents

This file provides instructions and context for AI coding agents working on this project.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:6cd5cc61 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->


## Build & Test

No build step — the plugin is plain files. Everything is verified by running it.

```bash
# validate the marketplace + plugin manifests
claude plugin validate .

# exercise the auth CLI (safe, read-only)
./plugins/pilot-light/bin/pw-auth status
./plugins/pilot-light/bin/pw-auth inspect

# exercise the SessionStart hook in any auth state
PW_AUTH_DIR=/tmp/x PW_AUTH_PROFILE=absent ./plugins/pilot-light/hooks/auth-status.mjs

# exercise the wall guard — it reads a PostToolUse payload on stdin and emits
# additionalContext only when a snapshot shows a genuine wall
echo '{"session_id":"t","tool_name":"...playwright__browser_navigate",
       "tool_input":{"url":"https://example.com/app"}}' | ./plugins/pilot-light/hooks/wall-guard.mjs

# see what Claude Code actually registers
claude plugin details pilot-light
```

**Test plugin changes in a throwaway config, never your real one:**

```bash
export CLAUDE_CONFIG_DIR=/tmp/pl-test/cfg
claude plugin marketplace add ~/code/agent-skill-pilot-light
claude plugin install pilot-light@agent-skill-pilot-light
claude mcp list          # shows the resolved server args
```

A local-path marketplace serves the plugin **live from this directory**, so edits take effect next
session with no reinstall. Note `claude -p` will not run in a throwaway config dir — it is not
logged in.

## Architecture Overview

This repo is both a **marketplace** (`.claude-plugin/marketplace.json`) and the home of the
**pilot-light** plugin under `plugins/`.

pilot-light lets concurrent agent sessions drive an *already authenticated* browser without any
agent handling credentials:

1. A human logs in once via `pw-auth login`, which captures cookies + localStorage to
   `~/.claude/auth/<profile>.json` (mode 600, outside every repo).
2. Every agent session launches playwright-mcp with `--isolated --storage-state=<that file>`, so
   each gets its own isolated context, already logged in.
3. A `SessionStart` hook injects a resident recovery protocol, plus a staleness warning when the
   profile is old enough that a run could outlive it.
4. A `PostToolUse` hook watches every `browser_snapshot` and, on a real login wall, injects the next
   action directly. Instructions alone are not enough — see the enforcement note below.

```
.claude-plugin/marketplace.json   marketplace manifest
docs/                             the research and every verified finding
plugins/pilot-light/
  .claude-plugin/plugin.json      plugin manifest
  .mcp.json                       playwright server + flags  (pre-session)
  bin/pw-auth                     login / status / inspect / prune  (absolute path only)
  hooks/auth-status.mjs           SessionStart: protocol + staleness  (at failure time)
  hooks/wall-guard.mjs            PostToolUse: detects a login wall, forces the retry
  hooks/hooks.json                registers both
```

`docs/playwright-mcp-multi-agent-auth.md` is the source of truth for *why* each piece is shaped the
way it is. Read §4 before changing anything — most of it contradicts a reasonable assumption.

## Conventions & Patterns

- **Verify, never assume.** Every claim in the doc was tested against the shipped package or a real
  session. Flags and options get checked against the pinned tarball or canonical docs, and anything
  inferred is labelled as inference.
- **Pin `@playwright/mcp`.** Never `@latest` — this package is handed a live session on every launch.
- **`--caps=storage` is mandatory and undocumented in `--help`.** Without it the storage tools do
  not exist and the recovery path silently cannot work.
- **`--output-dir` is mandatory, in both spawn sites.** Without it playwright-mcp writes snapshots
  and console logs to `<cwd>/.playwright-mcp` — inside whatever repo the session is working in, and,
  for `pw-auth login` (whose cwd is the auth dir by design), right next to the credential file. Both
  `.mcp.json` and `bin/pw-auth` point it under `$TMPDIR`, never under `~/.claude`: the output dir
  becomes an allowed root for tool-time writes, so `~/.claude` must not be one. It does not redirect
  agent-supplied filenames — those still resolve against cwd, which is also what keeps the storage
  capture landing in the auth dir.
- **Three files share one config surface** — `.mcp.json`, `bin/pw-auth`, `hooks/auth-status.mjs` all
  read `PW_AUTH_*`. A change to the profile default or browser must land in all three; they are
  independent copies of the same convention.
- **`pw-auth` is never on PATH.** Claude Code does not add a plugin's `bin/` to it, so it must be
  invoked by absolute path. The SessionStart hook resolves that path itself — `CLAUDE_PLUGIN_ROOT`
  when the harness sets it, `import.meta.url` otherwise — so its recovery advice always names a
  command the user can actually run. Never hardcode either path: a `directory` marketplace resolves
  to this source tree, a git-installed one to the versioned plugin cache.
- **Enforce, do not instruct, anything that must survive a weak model.** The SessionStart protocol
  told agents to retry `browser_close` + renavigate at a login wall. Sonnet complied; Haiku ignored
  it every time — no hydration wait, no retry, and it offered to log in, which the protocol forbids
  outright. Strengthening the wording changed nothing. `wall-guard.mjs` fixed it by injecting the
  instruction at the moment of failure instead of hoping it was remembered from session start.
- **The wall guard hooks `browser_snapshot`, never `browser_navigate`.** Verified against a real
  wall: `browser_navigate`'s response reports the *requested* URL because the redirect has not
  settled, and refers to the snapshot as a file rather than inlining it — the walled and
  authenticated responses are byte-identical. Only `browser_snapshot` carries the final URL and the
  snapshot inline.
- **A wall needs both signals.** Final URL bounced away from the requested deep link AND login
  controls in the snapshot. Either alone false-positives: apps legitimately redirect, and marketing
  copy legitimately says "sign up".
- **Captures are pruned to the target site by default.** An SSO login sweeps in identity-provider
  cookies, so an unpruned profile grants far more reach than the task needs.
- **Never commit a captured profile.** They live outside every repo by design.
- Task tracking is `bd` (prefix `pl-`), and durable findings go in `bd remember`, not markdown.
