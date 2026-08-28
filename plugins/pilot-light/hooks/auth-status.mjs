#!/usr/bin/env node
// SessionStart hook for pilot-light. Does double duty:
//   1. the always-resident recovery protocol (needed at FAILURE time, when the
//      agent is mid-task and would never think to go read a skill), and
//   2. a staleness warning, emitted only when the stored auth is old enough to
//      matter.
//
// Output goes to the MODEL, not the user, via hookSpecificOutput.additionalContext
// — verified to be attributed to the hook rather than read as user instruction.
// Always exits 0; a hook that can block a session is worse than no hook.
//
// Config mirrors ../bin/pw-auth and ../.mcp.json — keep all three in sync.
//   PW_AUTH_DIR / PW_AUTH_PROFILE / PW_AUTH_CYCLE_H / PW_AUTH_MAX_RUN_H
//   PW_AUTH_HOOK=off   disable this hook entirely

import { statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if ((process.env.PW_AUTH_HOOK || '').toLowerCase() === 'off') process.exit(0);

const AUTH_DIR = process.env.PW_AUTH_DIR || join(homedir(), '.claude', 'auth');
const PROFILE = process.env.PW_AUTH_PROFILE || 'default';
const CYCLE_H = Number(process.env.PW_AUTH_CYCLE_H) || 23;
const MAX_RUN_H = Number(process.env.PW_AUTH_MAX_RUN_H) || 12;
const REFRESH_AT_H = CYCLE_H - MAX_RUN_H;
const file = join(AUTH_DIR, `${PROFILE}.json`);

// pw-auth is NOT on PATH — Claude Code never adds a plugin's bin/ to it, so advice
// naming a bare `pw-auth` is unrunnable at exactly the moment it is needed. Resolve
// the real path instead. CLAUDE_PLUGIN_ROOT is set by the harness for plugin hooks
// (verified live); import.meta.url covers a bare `node hooks/auth-status.mjs` run.
const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('..', import.meta.url));
const PW_AUTH = join(PLUGIN_ROOT, 'bin', 'pw-auth');

// The rule that must already be true when something goes wrong.
const PROTOCOL = [
  `Playwright auth (pilot-light): browser contexts are seeded at launch from a stored profile, so agents never handle credentials.`,
  `If a page looks unauthenticated, do NOT conclude auth expired yet. First wait for hydration (browser_wait_for, ~5s) and re-snapshot: a single-page app mid-load is indistinguishable from a logged-out page, and acting on that false negative is the most common mistake here.`,
  `Confirm a real login wall by BOTH: the final URL differing from the deep link you requested — a bounce to the app's marketing homepage counts, many apps redirect there rather than to a /login path — AND login controls ('Log in', 'Sign up') appearing in the snapshot. Never judge by absence of content alone, and never conclude the deep link is simply invalid without first completing the retry below.`,
  `If genuinely logged out: call browser_close, then navigate again. Always perform this retry once before reporting any auth failure. A new context re-reads the auth file, so a refreshed profile is picked up with no MCP server restart and no session restart.`,
  `If that retry still lands on a login wall, stop and ask the user to run: ${PW_AUTH} login <url> ${PROFILE}. Never enter credentials, never ask for a password, never attempt to log in yourself.`,
].join(' ');

let notice = '';
if (!existsSync(file)) {
  notice = `No stored Playwright auth for profile '${PROFILE}'. Browser automation will hit a login wall until the user runs: ${PW_AUTH} login <url> ${PROFILE}.`;
} else {
  const ageH = (Date.now() - statSync(file).mtimeMs) / 36e5;
  const age = ageH.toFixed(1);
  if (ageH >= CYCLE_H) {
    notice = `Stored Playwright auth for '${PROFILE}' is ${age}h old and has EXPIRED (${CYCLE_H}h cycle). Browser automation will hit a login wall. Ask the user to run: ${PW_AUTH} login <url> ${PROFILE}.`;
  } else if (ageH >= REFRESH_AT_H) {
    notice = `Stored Playwright auth for '${PROFILE}' is ${age}h old (refresh threshold ${REFRESH_AT_H}h, expires at ${CYCLE_H}h). A long run may outlive it — suggest the user refresh before starting browser work.`;
  }
}

const additionalContext = notice ? `${notice} ${PROTOCOL}` : PROTOCOL;
process.stdout.write(JSON.stringify({
  hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
}) + '\n');
process.exit(0);
