#!/usr/bin/env node
// PostToolUse guard for pilot-light. The SessionStart protocol tells the model what
// to do at a login wall; this enforces it mechanically, because instructions alone
// do not survive weaker models (pl-3ef.7 — Haiku ignored the protocol verbatim, and
// strengthening the wording changed nothing).
//
// Fires on the playwright tools and does two jobs:
//   browser_navigate  — remember the URL that was asked for.
//   browser_snapshot  — judge the settled page and, on a real wall, inject the next
//                       action as an instruction the model receives immediately.
//
// Why snapshot and not navigate: verified against linear.app that browser_navigate's
// response reports the REQUESTED url (the redirect has not settled) and refers to the
// snapshot as a file rather than inlining it — the walled and authenticated responses
// are byte-identical. browser_snapshot carries the FINAL url and the snapshot inline.
//
// Config mirrors ../bin/pw-auth, ../.mcp.json and ./auth-status.mjs — keep in sync.
//   PW_AUTH_HOOK=off   disables this hook too.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ok = (obj) => {
  if (obj) process.stdout.write(JSON.stringify(obj) + '\n');
  process.exit(0);
};

if ((process.env.PW_AUTH_HOOK || '').toLowerCase() === 'off') ok(null);

let input;
try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { ok(null); }

const tool = String(input.tool_name || '');
if (!tool.includes('playwright__')) ok(null);
const action = tool.split('__').pop();

const PROFILE = process.env.PW_AUTH_PROFILE || 'default';
const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('..', import.meta.url));
const PW_AUTH = join(PLUGIN_ROOT, 'bin', 'pw-auth');

// Per-session scratch. Never fatal: a lost state file only costs one enforced retry.
const dir = join(tmpdir(), 'pilot-light');
const statePath = join(dir, `${String(input.session_id || 'nosession').replace(/[^\w.-]/g, '_')}.json`);
const readState = () => { try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { return {}; } };
const writeState = (s) => { try { mkdirSync(dir, { recursive: true }); writeFileSync(statePath, JSON.stringify(s)); } catch {} };

if (action === 'browser_navigate') {
  const url = input.tool_input?.url;
  if (url) { const s = readState(); s.requested = url; writeState(s); }
  ok(null);
}

if (action !== 'browser_snapshot') ok(null);

// playwright-mcp returns content blocks; the snapshot text is the first text block.
const tr = input.tool_response;
const text = Array.isArray(tr)
  ? tr.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
  : typeof tr === 'string' ? tr : '';
if (!text) ok(null);

const finalUrl = text.match(/^- Page URL: (\S+)/m)?.[1];
const state = readState();
const requested = state.requested;
if (!finalUrl || !requested) ok(null);

const bare = (u) => { try { const p = new URL(u); return (p.origin + p.pathname).replace(/\/+$/, ''); } catch { return String(u).replace(/\/+$/, ''); } };
const bounced = bare(finalUrl) !== bare(requested);

// Only count login affordances inside the snapshot's control lines, so prose or a
// marketing headline mentioning "sign up" cannot by itself trip the guard.
const controls = (text.match(/^\s*-\s*(?:link|button|textbox|heading)[^\n]*$/gim) || []).join('\n');
const hasLoginControls = /\b(log ?in|sign ?in|sign ?up)\b/i.test(controls);

if (!(bounced && hasLoginControls)) {
  if (state.walled) { delete state.walled; writeState(state); }
  ok(null);
}

const already = state.walled === bare(requested);
state.walled = bare(requested);
writeState(state);

const additionalContext = already
  ? `pilot-light LOGIN WALL CONFIRMED after retry. ${requested} still bounces to ${finalUrl} with login controls present. STOP browser work now. Do not attempt to log in, do not enter credentials, do not ask for a password, and do not report this as a broken or non-existent link — it is an expired auth profile. Tell the user to run: ${PW_AUTH} login <url> ${PROFILE}`
  : `pilot-light LOGIN WALL DETECTED: you requested ${requested} but the page settled on ${finalUrl} with login controls present. This is an expired auth profile, NOT a bad URL. Before drawing any conclusion or reporting back, you MUST now call browser_close and then browser_navigate to ${requested} again — a new context re-reads the auth file, and no MCP server or session restart is needed. Do not attempt to log in yourself.`;

ok({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } });
