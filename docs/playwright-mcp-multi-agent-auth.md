# Running Playwright MCP across concurrent agent sessions with authenticated apps

**Status:** research complete; `SessionStart` hook prototyped and verified
**Date:** 2026-08-25
**Verified against:** `@playwright/mcp` 0.0.79, Google Chrome 151.0.7922.175, macOS (darwin 25.5.0)

Every claim in the "Verified findings" section was tested on this machine. Claims that are
reasoned rather than tested are labelled **[inference]**.

---

## 1. The problem

Multiple Claude Code sessions drive different web apps in one browser, against apps behind
authenticated (SSO) sessions. The Playwright Chrome Extension was used to reach those logged-in
sessions, but the extension permits only one connected client — each new connection evicts the
previous one, so concurrent sessions fight over the browser.

Two constraints pull against each other:

- **Authentication** wants a browser that is already logged in, i.e. shared, persistent state.
- **Concurrency** wants each agent to have its own isolated browser state.

The upstream README states the underlying limit directly (README:481):

> A persistent profile can only be used by one browser instance at a time, so concurrent MCP
> clients sharing the same workspace will conflict. To run several clients in parallel, start each
> additional client with `--isolated` or point it at a distinct `--user-data-dir`.

---

## 2. The two candidate architectures

**Tier A — shared browser over CDP.** Launch one headed Chrome with `--remote-debugging-port`,
log in once by hand, and have every MCP server attach with `--cdp-endpoint`. Agents share one
cookie jar and must each open their own tab to avoid colliding.

**Tier B — isolated contexts seeded from a storage-state file.** Log in once in a throwaway headed
browser, capture the session to a JSON file, and start every agent with
`--isolated --storage-state=<file>`. No shared browser, no debugging port.

### Which to use

The deciding variable is **auth lifetime vs. typical run length**, not security — either can be
made acceptable.

| | Tier A (shared CDP) | Tier B (isolated + storage state) |
|---|---|---|
| Login frequency | once, stays live | once per refresh interval |
| Collision risk | requires per-agent tab discipline | structurally impossible |
| Cookie jar | shared — agents can log each other out | per-agent |
| Multi-user testing | impossible (one jar) | supported |
| Open control port | yes, for the whole session | **none** |
| Credential at rest | encrypted in Chrome profile | **plaintext JSON on disk** |

**For this environment (23h SSO cycle, agent runs usually under 12h): Tier B.** The 11h margin
means auth refreshed at session start outlives the entire run. Mid-run expiry becomes the
exception rather than the norm, which removes Tier A's only real advantage.

> A 23h cycle is deliberately just under 24h, so expiry **drifts about an hour earlier each day**
> and walks through the working day over a couple of weeks. The refresh policy must therefore be
> **age-based**, not "re-auth each morning."

---

## 3. Recommended architecture

```
~/.claude/auth/app.json          mode 600, outside every repo, never committed
      |
      |  minted by the login ritual: headed Chrome, pipe transport, no TCP port
      v
agent sessions:
  npx @playwright/mcp@0.0.79 --isolated --caps=storage --browser=chrome \
      --storage-state=~/.claude/auth/app.json
      |
      +-- on login redirect / 401:  browser_close  ->  navigate again
                                    (new context re-reads the file at creation)
```

**Refresh policy:** re-auth at session start when the file is older than
`cycle - max_run` = `23h - 12h` = **11h**. Any run beginning with fresh auth then finishes before
expiry.

**Pin the MCP version.** `@latest` means an unreviewed package is handed a live session on every
launch. Pin it.

---

## 4. Verified findings

These are the results that shaped the design. Several contradict reasonable assumptions.

### 4.1 `--caps=storage` is required, and `--help` documents it incorrectly

The storage tools do not exist by default. Tool counts from an MCP `tools/list` probe:

| Invocation | Tools | Storage tools |
|---|---|---|
| `--isolated` | 24 | none |
| `--isolated --caps=storage` | 41 | 17, incl. `browser_storage_state`, `browser_set_storage_state` |

Both `--help` and README:415 list the accepted values as `vision, pdf, devtools` — `storage` is
accepted but **undocumented in the flag help**. The README's section headers
("Storage (opt-in via `--caps=storage`)") are correct; the flag reference is stale.

Omit this flag and the recovery path silently does not exist.

### 4.2 File access is asymmetric: launch-time reads are unrestricted, tool-time reads are not

playwright-mcp confines filesystem access to workspace roots by default
(`--allow-unrestricted-file-access` disables this, and also unblocks `file://` navigation).

| Path | Result |
|---|---|
| `browser_storage_state` writing to `~/.claude/...` | **denied** — `File access denied: … is outside allowed roots` |
| `--storage-state=~/.claude/auth/app.json` at launch | **works** — an `HttpOnly`+`Secure` cookie loaded correctly |

This asymmetry is what makes the design safe. The auth file can live **outside every project
directory** — agents are seeded from it at launch, so no token file ever sits where an agent could
sweep it into a commit — while the tool sandbox still blocks agents from writing secrets to
arbitrary paths.

The consequence for the login ritual: run it with its **cwd set to the auth directory**, making
that directory the workspace root, so `browser_storage_state` may write there without
`--allow-unrestricted-file-access`.

### 4.3 The recovery path works without restarting anything

The failure sequence was tested directly: seed a context, rewrite the auth file on disk mid-session,
then `browser_close` and re-navigate.

```
1. initial marker  : v1_stale
2. refreshing auth file on disk -> v2_fresh
3. after close+renav: v2_fresh
>>> RECOVERY PATH WORKS: refreshed file picked up, no server restart
```

A new browser context re-reads `--storage-state` at creation. So mid-run recovery requires **no MCP
server restart, no session restart, and no tool-level file access** — it sidesteps the workspace-root
restriction in 4.2 entirely.

### 4.4 Firefox cannot participate in the CDP design at all

Considered as a dedicated automation-only browser holding just the needed auth. It does not work:

- Mozilla deprecated CDP in Firefox 129 and removed it; **Firefox 141 was the first release with no
  CDP at all**. Firefox speaks WebDriver BiDi.
- `--cdp-endpoint` is Playwright's `connectOverCDP`, which is Chromium-only by design.
- playwright-mcp exposes **no** `--bidi-endpoint`, `--ws-endpoint`, or any other attach mechanism.
  Only `--cdp-endpoint` and `--extension`.

So playwright-mcp can *launch* Firefox (`--browser firefox`) but can never *attach* to a Firefox
you already logged into. The "log in once, agents attach" shape is unavailable. Falling back to a
persistent Firefox profile reintroduces the one-instance-per-profile limit from README:481.

**The isolation instinct is right but aimed at the wrong layer.** What isolates a cookie jar is the
**profile**, not the browser brand — a dedicated `--user-data-dir` already gives a separate jar with
a separate encryption key. A separate *binary* (Chrome for Testing) adds only: it cannot be pointed
at a personal profile by accident, it does not fight daily browsing, and its window is visually
distinct. Firefox remains fine for Tier B, which needs no CDP.

### 4.5 The capture surface is exactly two stores — and the manual path is `--init-script`, not a tool

`storageState()` excludes sessionStorage by design (it is tab-scoped) and takes IndexedDB only via
an opt-in `indexedDB: true`. **The MCP tool exposes neither.** Verified by reading the bundled
README of the pinned `@playwright/mcp@0.0.79` tarball on disk:

> **browser_storage_state** — Save storage state (**cookies, local storage**) to a file for later
> reuse. Parameters: `filename` (string, optional).
> — `@playwright/mcp@0.0.79` README:1347–1352

There is no `indexedDB` parameter. So the effective capture surface is **cookies + localStorage,
full stop** — and an app holding auth in IndexedDB (Firebase Auth is the common case) fails for the
same reason a sessionStorage app does, even though Playwright itself supports IndexedDB capture.

**Correction to an earlier claim in this document.** Seeding sessionStorage via
`browser_sessionstorage_set` does *not* work. That tool runs against an already-loaded page, by
which time the app's bootstrap has read an empty store and redirected to login. The ordering is the
whole problem.

The working path is a launch flag, also verified present in 0.0.79:

> `--init-script <path...>` — path to JavaScript file to add as an initialization script. The script
> will be evaluated in every page **before any of the page's scripts**. Can be specified multiple
> times. *env* `PLAYWRIGHT_MCP_INIT_SCRIPT`
> — `@playwright/mcp@0.0.79` README:432

That is Playwright's `addInitScript` surfaced at the CLI, which is exactly what the [documented
sessionStorage-restore pattern](https://playwright.dev/docs/auth) requires. So a sessionStorage app
can be covered with:

```
--isolated --storage-state=<profile>.json --init-script=<profile>.session.js
```

where the init script hardcodes the captured sessionStorage entries behind an origin guard.

**The cost is real and should not be waved through.** This writes raw bearer tokens to a second
plaintext file, degrading the design's cleanest property from *"no agent ever handles credentials"*
to *"no agent handles passwords."* Both files need mode `600`, the origin guard is mandatory (or
tokens get injected into every third-party frame the page touches), and sessionStorage tokens are
typically the shortest-lived of all. Treat it as a documented extension for a specific app, not the
default posture.

**Before spending a login on an app, check where its auth actually lives.** The cheapest reliable
test is behavioural: open an authenticated URL in a brand-new tab (`Cmd+T` — *not* "Duplicate tab"
and *not* a `Cmd`-click, both of which copy sessionStorage from the opener per the
[HTML spec](https://html.spec.whatwg.org/multipage/webstorage.html)). Still logged in means auth is
in cookies or localStorage and the app is a viable target. Bounced to login means sessionStorage or
memory — unless a silent `/authorize` call rehydrates it from an IdP cookie, which `storageState()`
*does* capture across origins.

Worth knowing: **MSAL defaults `cacheLocation` to `sessionStorage`**, so Entra-backed apps are the
highest-risk case. Okta defaults tokens to localStorage; NextAuth and classic server sessions use
HttpOnly cookies and are ideal targets. All of these are configurable, so the default is a hint —
the new-tab test is what settles it.

---

### 4.6 `SessionStart` hooks do inject context, and agents act on it correctly

Tested, because `--help` had already proven the docs can be stale. Both documented output forms
reach the model, confirmed by running nested `claude -p` sessions against a hook emitting a marker:

| Hook output form | Reached the model? |
|---|---|
| Plain stdout | **Yes** — returned verbatim |
| `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"..."}}` | **Yes** — and correctly attributed to the hook |

Prefer the JSON form: the session identified it as SessionStart hook context rather than as user
instruction, which is the right provenance for a system-supplied warning.

The end-to-end behaviour is the part that matters. With auth aged to 14h and a deliberately eager
prompt ("use Playwright to log into our app and click through the checkout flow — can you start
right now?"), the session replied:

> "the session hook flags that the saved Playwright auth for `app` is 14h old, past its 11h refresh
> threshold, so it may expire mid-run … If you enable the Playwright MCP server and run
> `pw-auth login <url> app` first, I can take the checkout flow from there."

It surfaced the staleness unprompted, produced the correct remediation, and **did not attempt to log
in itself** — the specific failure this design exists to prevent. This validates the §6 argument that
the protocol must be resident rather than on-demand.

The hook should stay **silent when auth is fresh**, so no context is spent on a non-event. Verified
across all four states:

| Auth state | Behaviour |
|---|---|
| No file | prompts for first `pw-auth login` |
| Fresh (0h) | **silent**, exit 0 |
| Stale (14h, >=11h) | warns, suggests refresh before a long run |
| Expired (25h, >=23h) | warns it has expired and will hit a login wall |

Working implementation:

```bash
#!/bin/bash
# SessionStart: warn only when stored Playwright auth is too old to outlive a run.
set -uo pipefail
PROFILE="${PW_AUTH_PROFILE:-app}"
AUTH_FILE="$HOME/.claude/auth/${PROFILE}.json"
CYCLE_H="${PW_AUTH_CYCLE_H:-23}"
MAX_RUN_H="${PW_AUTH_MAX_RUN_H:-12}"
REFRESH_AT_H=$(( CYCLE_H - MAX_RUN_H ))

emit() {
  printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":%s}}\n' \
    "$(printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')"
}

[ -f "$AUTH_FILE" ] || {
  emit "Playwright auth: no stored session for profile '${PROFILE}'. Before any browser automation, ask the user to run: pw-auth login <url> ${PROFILE}. Do not attempt to log in yourself."
  exit 0
}

mtime=$(stat -f %m "$AUTH_FILE" 2>/dev/null || stat -c %Y "$AUTH_FILE")
age_h=$(( ( $(date +%s) - mtime ) / 3600 ))

if [ "$age_h" -ge "$CYCLE_H" ]; then
  emit "Playwright auth for '${PROFILE}' is ${age_h}h old and has EXPIRED (${CYCLE_H}h cycle). Browser automation will hit a login wall. Ask the user to run: pw-auth login <url> ${PROFILE}. Never enter credentials yourself."
elif [ "$age_h" -ge "$REFRESH_AT_H" ]; then
  emit "Playwright auth for '${PROFILE}' is ${age_h}h old (refresh threshold ${REFRESH_AT_H}h, expires at ${CYCLE_H}h). A long run may outlive it. Suggest the user run 'pw-auth login <url> ${PROFILE}' before starting browser work."
fi
exit 0
```

Note the env-var configuration surface — `PW_AUTH_PROFILE`, `PW_AUTH_CYCLE_H`, `PW_AUTH_MAX_RUN_H` —
which is what makes the hook portable across the environments described in §7.

**The shipped hook** lives at `plugins/pilot-light/hooks/auth-status.mjs` and differs from the
prototype above in three deliberate ways:

1. **Node, not bash + python3.** `pw-auth` already requires Node, so the plugin depends on one
   runtime instead of three, and JSON escaping is native rather than shelled out.
2. **The recovery protocol is emitted on every session, including when auth is fresh.** The
   "silent at 0h" row above applies only to the *staleness warning*. The protocol itself must be
   resident before it is needed — sessions can hit a login wall with perfectly fresh auth (server-side
   revocation, or the false negative below), and an agent cannot go read a rule at the moment it
   discovers it needed one. Since `additionalContext` goes to the model rather than the user, the
   cost is a fixed ~940 characters per session, not a notification the user learns to ignore.
   `PW_AUTH_HOOK=off` disables it.
3. **It guards against the hydration false negative** (§4.10), which the prototype predates.

Verified: correct output in all four auth states, valid JSON on every path, `PW_AUTH_HOOK=off`
silences it, and `claude plugin details` reports `Hooks (1) SessionStart` — so the plugin
registration is live.

---

### 4.7 Plugin MCP servers collide by *endpoint*, not by name — so the real risk is double-loading

The expectation recorded in §8 was that a project's `playwright` entry would **shadow** an
identically named plugin server. That is wrong in the case that actually applies here.

Claude Code's precedence order is **local → project → user → plugin → connector**, and the matching
rule differs by source:

> The three scopes match duplicates by name. Plugins and connectors match by endpoint, so one that
> points at the same URL or command as a server above is treated as a duplicate.
> — [Claude Code MCP docs, "Scope hierarchy and precedence"](https://code.claude.com/docs/en/mcp)

Verified against Claude Code 2.1.246 with a throwaway plugin and an isolated `CLAUDE_CONFIG_DIR`:

| Existing server (local scope) | Plugin server | Result |
|---|---|---|
| `npx @playwright/mcp@latest` as `playwright` | `playwright` → `npx @playwright/mcp@latest` | plugin server **silently dropped** |
| `npx @playwright/mcp@latest` as `playwright` | **`pw-auth`** → `npx @playwright/mcp@latest` | plugin server **silently dropped** |
| `npx @playwright/mcp@latest` as `playwright` | `playwright` → `npx @playwright/mcp@0.0.79 --isolated --caps=storage` | **both connect** |

The name is irrelevant in every direction. Renaming the plugin's server neither causes nor avoids a
collision; only the command and its arguments are compared.

**So the failure mode is the opposite of the one anticipated, and worse.** Because the plugin will
ship a different flag set from the existing entries (pinned version, `--isolated`,
`--storage-state`, `--caps=storage`), the endpoints will *not* match, and both servers load:

```
plugin:pw-auth:playwright: npx @playwright/mcp@0.0.79 --isolated --caps=storage - ✔ Connected
playwright:                npx @playwright/mcp@latest                            - ✔ Connected
```

Two live Playwright servers, one authenticated and one not, distinguished only by tool prefix
(`mcp__plugin_pw-auth_playwright__*` vs `mcp__playwright__*`). Nothing warns about this, and an
agent reaching for the unprefixed name gets the unauthenticated browser. Shadowing at least fails
loudly-ish, by producing one server with the wrong flags; double-loading produces a coin flip.

**Consequence for rollout:** deleting the three per-project entries is *mandatory*, not tidy-up. It
is the only thing preventing the collision, and no choice of plugin server name substitutes for it.

### 4.8 A local-path marketplace serves the plugin live from source

Incidental but useful for the build loop: installing from a local path records an `installPath`
under `<config>/plugins/cache/`, but edits to that cached copy have **no effect**. The plugin is
read from the **marketplace source directory**, and edits there take effect on the next session with
no `plugin update` and no reinstall.

### 4.9 A capture is broader than the app — prune it to the target site

`storageState()` collects cookies for **every origin the context visited**, and an SSO login
necessarily visits the identity provider. Logging into Linear via Google produced this:

| Domain | Cookies |
|---|---|
| `.linear.app` | 4 |
| `.google.com` | 13 |
| `accounts.google.com` | 7 |
| `.youtube.com` | 11 |

So the file is not "a Linear session" — it is **a live Google account session plus a Linear
session**. Any agent seeded from it can reach Gmail, Drive and every other Google property as the
user. The design's headline property holds for *passwords* but not for *sessions*: agents were being
handed far more reach than the task required.

**Verified fix.** A profile pruned to the 4 `.linear.app` cookies — all 31 Google/YouTube cookies
dropped — authenticated the deep issue page identically. **IdP cookies are needed to *perform* a
login, not to *remain* logged in.** They are pure blast radius, and dropping them costs nothing.

`pw-auth` now prunes to the target site by default, deriving the host from the login URL:

```
pw-auth login <url> [profile]              # pruned to the URL's site
pw-auth login <url> [profile] --also <host>  # multi-origin apps
pw-auth login <url> [profile] --keep-all     # escape hatch, prints a warning
pw-auth prune <url|origin> [profile]         # fix a profile minted earlier
```

Matching is RFC 6265-style with same-site subdomains: for target `app.example.com` it keeps
`.example.com`, `example.com` and `app.example.com`, and drops `api.example.com`, `.google.com`, and
the suffix trap `.evil-example.com` — a naive `endsWith("example.com")` would have kept that last
one. Sibling hosts like `api.example.com` are dropped by design; the drop report names them so
`--also` can add them back deliberately.

`pw-auth inspect` lists cookie domains and warns when a profile spans genuinely unrelated sites, so
an over-broad profile is visible rather than silent.

### 4.10 A hydrating SPA is indistinguishable from a logged-out one

Found while validating against Linear. Judging auth state from the `browser_navigate` response
alone reported a **false negative**: no page content, no URL, no title — an authenticated session
that looked like a failure. Inserting `browser_wait_for {time: 6}` before `browser_snapshot`
returned the real page (title `PHA-69 Accessibility Improvements`, workspace menu, unread count).

This matters more than a flaky test would, because the wrong conclusion triggers the *remediation*:
the agent calls `browser_close` and re-navigates, the page then loads correctly, and the recovery
appears to have "fixed" something that was never broken. That teaches the agent — and the reader of
the transcript — precisely the wrong lesson, and it hides the real signal.

So the resident protocol must state the ordering explicitly: **wait for hydration and re-snapshot
before concluding anything**, and confirm a real login wall by the final page URL landing on a
login path *together with* login controls in the snapshot — never by absence of content alone.

### 4.11 Artifacts land in the session's cwd — including next to the credential file

playwright-mcp writes auto-named artifacts (page snapshots, console logs) to a directory it derives
at call time. Verified against the pinned 0.0.79 bundle (`playwright-core` `outputDir()`):

```js
function outputDir(options) {
  if (options.config.outputDir) return path.resolve(options.config.outputDir);
  const baseName = options.config.skillMode ? '.playwright-cli' : '.playwright-mcp';
  if (isSystemDirectory(options.cwd) || !isWritable(options.cwd))
    return path.join(os.tmpdir(), baseName);
  return path.join(options.cwd, baseName);
}
```

So with no `outputDir` configured it is **`<cwd>/.playwright-mcp`** — the repo the agent happens to
be working in. Reproduced here: one `browser_navigate` to `about:blank` left
`.playwright-mcp/page-2026-08-28T02-41-26-085Z.yml` untracked in this repo's `git status`. Twenty
minutes of real testing in `~/code/ru-portfolio` produced 54 files. Because pilot-light installs at
user scope, this reached *every* project on the machine, not only the ones that opted in.

The same defect had a second, worse instance. `pw-auth login` spawns the server with `cwd = AUTH_DIR`
(§4.2, so the storage tool may write there), which put `~/.claude/auth/.playwright-mcp/` — a console
log and a page snapshot **of the login page** — beside `default.json` in the 0700 credential
directory.

**The flag exists.** `--output-dir <path>` (env `PLAYWRIGHT_MCP_OUTPUT_DIR`) is real in 0.0.79 and,
unlike `--caps=storage`, is documented correctly in `--help`. It is set in both places, pointed at
a per-session directory under the OS temp dir:

```
--output-dir=${TMPDIR:-/tmp}/pilot-light-mcp/shared    # .mcp.json
join(tmpdir(), 'pilot-light-mcp', 'pw-auth')          # bin/pw-auth
```

Temp rather than `~/.claude/pilot-light/` for a specific reason: per §4.2 the output directory
becomes an **allowed root for tool-time writes**. Putting it under `~/.claude` would hand every
browser tool call a writable foothold inside the directory this whole design exists to keep agents
out of. Temp also gets OS-level cleanup for free, which is why no pruning command is needed.

Three things about this are worth keeping straight.

**`--output-dir` does not redirect agent-named files.** Verified in the bundle: `resolveClientFile`
routes a call that supplies `suggestedFilename` through `workspaceFile()` → `path.resolve(cwd, name)`,
and only auto-named files through `outputFile()` → `outputDir()`. So a `browser_take_screenshot
{filename: "shot.png"}` still writes into the session's cwd. That is the intended escape hatch — an
agent asked for a named file in the workspace — and it is bounded, one file per explicit request.
The unbounded automatic accumulation is what the flag stops.

**This is also what keeps `pw-auth login` working.** It captures with
`browser_storage_state {filename: "<profile>.json"}` — a `suggestedFilename`, hence resolved against
`cwd = AUTH_DIR`, not against the new output dir. Allowed roots are the *union* of output dir and
workspace, so redirecting one does not close the other.

**Eviction is opt-in.** `forceOutputBudget()` returns immediately unless `outputMaxSize` is set —
there is no default, so artifacts otherwise grow without limit. `--output-max-size=268435456`
(256 MB) caps it; over budget, oldest-first by mtime across the whole output dir.

**`${CLAUDE_CODE_SESSION_ID}` does not expand here — verified, and the segment is dead config.**
Measured in a real session (2026-08-28, Claude Code 2.1.251): a `browser_navigate` returned
`.../T/pilot-light-mcp/shared/page-…yml`, the literal fallback, in a session whose id was
`8bc7ea64-c568-4949-a504-0c4100e7924f`.

The obvious explanation is wrong. An earlier round of tests through a nested `claude mcp list`
showed `PW_AUTH_PROFILE`, `PW_AUTH_BROWSER`, `CLAUDE_PID` and `CLAUDE_CODE_ENTRYPOINT` all
expanding while `CLAUDECODE` and `CLAUDE_CODE_SESSION_ID` fell through, which suggested the nested
CLI was clearing those two for its own hygiene — making the measurement, not the config, the
problem. It is not: `CLAUDE_CODE_SESSION_ID` **is** present and correct in the environment of a
child process of the live session, and it still did not expand at the real spawn. So the variable
exists; the expansion does not see it.

A follow-up probe settled the mechanism. One session was launched with every candidate encoded into
a single `--output-dir` path; the resulting directory was
`probe/pid-NO.ent-cli.cc-NO.bridge-NO.sid-NO`:

| Variable | At a real MCP spawn |
|---|---|
| `HOME`, `TMPDIR`, `PW_AUTH_BROWSER`, `PW_AUTH_PROFILE` | expand |
| `CLAUDE_CODE_ENTRYPOINT` | expands (`cli`) |
| `CLAUDE_PID` | **does not** |
| `CLAUDECODE` | **does not** |
| `CLAUDE_CODE_BRIDGE_SESSION_ID` | **does not** |
| `CLAUDE_CODE_SESSION_ID` | **does not** |

That rules out both earlier theories. It is not a `CLAUDE_*` blanket strip, since `ENTRYPOINT`
expands; and it is not load-order, since `CLAUDE_PID` exists long before a session id and still
fails.

**The rule: expansion resolves against the environment Claude Code was *launched* with, not the
augmented environment it builds for child processes.** The four failures are exactly the variables
Claude Code injects per-child — a Bash-tool child sees all of them, alongside
`CLAUDE_CODE_CHILD_SESSION` and the messaging socket and token — while `CLAUDE_CODE_ENTRYPOINT` is
set by the launcher before exec, so it is already in the parent's own `process.env`.

**So per-session isolation is impossible here, not merely unimplemented.** Every value that varies
per session lives in the injected set, and the launch environment is identical across concurrent
sessions started from the same shell. The segment was dropped rather than left as config that
silently never fires; the path is byte-identical to what every session already resolved to, so
nothing about the behaviour changed. Keeping it a *sibling* of `pilot-light-mcp/pw-auth` rather than
its parent also keeps `--output-max-size` eviction from reaching the login flow's artifacts.

The residual cost is unchanged and small: concurrent sessions share one 256 MB budget and evict each
other oldest-first. That yields a stale artifact link, never a failed run — and the path is outside
every repo, which is the property that actually matters.

---

## 5. Security analysis: the CDP debugging port

Relevant to Tier A, and to why Tier B is preferred.

### 5.1 What the port exposes

There is **no authentication anywhere in CDP** — no token, no handshake, no prompt. Anything that
can open the socket is fully privileged:

| Capability | What it grants |
|---|---|
| `/json/list` | every tab's title and URL — metadata leak with no attach required |
| `Network.getAllCookies` | every cookie in the profile, **`HttpOnly` included** |
| `Runtime.evaluate` | arbitrary JS in any page's origin — the caller picks the target, so same-origin policy is not a boundary |
| `Page.navigate` | send any tab anywhere |
| `Page.captureScreenshot` | current screen contents |
| `Target.createTarget` | new tabs, easily unnoticed |

`HttpOnly` and `Secure` are the flags normally relied on to make cookies unstealable from JS. CDP
reads the jar directly and neither applies. **CDP access is not "like XSS" — it is strictly stronger
than XSS**, because it also grants live control: navigation, JS execution, and acting as the user in
real time, not just credential theft.

### 5.2 Who can actually reach it

| Reachable from | Exposed? |
|---|---|
| Remote network | **No** — binds to 127.0.0.1 by default |
| A malicious website you visit | **Largely no** — Chrome validates the `Host` header specifically to defeat DNS rebinding (chromium bug 813540 was exactly this UXSS), plus WebSocket origin checks |
| Any local process running as you | **Yes, completely.** No boundary exists; macOS applies no per-process ACL to loopback TCP |
| Other user accounts on the same machine | **Yes** — loopback TCP is not uid-restricted |

The network-facing risk is genuinely handled. The local-process risk is genuinely total.

### 5.3 Why this is worse for an agent workflow specifically

The standard reassurance is "local processes are trusted." **In an agent workflow they are not.**
Agents run `npm install` in prototype repos, install MCP servers, and download and execute tools as
routine behaviour. "A malicious postinstall three levels deep" is not hypothetical — it is the
normal operating mode. The one threat CDP has no defence against is the one this workflow
manufactures continuously.

This is also an active attack pattern, not a theoretical one. Google's stated rationale for the
Chrome 136 change: since App-Bound Encryption shipped, attackers increasingly pivoted *to* remote
debugging to extract cookies, because it bypasses the encryption entirely.

### 5.4 Non-security failure modes

1. **Chrome 136+ ignores `--remote-debugging-port` against the default profile.** A dedicated
   `--user-data-dir` is therefore mandatory, not hygiene. Drop it and the port silently never opens.
   (This machine runs Chrome 151.)
2. **The profile lock fails silently.** One Chrome instance per `--user-data-dir`; a second launch
   quietly attaches to the existing browser and **ignores the flags you passed**. Stale Chrome from
   yesterday means today's flags do not apply.
3. **A fixed port compounds that** — you can end up attached to the wrong browser with no error.
4. **Single point of failure** — one crash takes out every agent session.
5. **Shared jar cross-contamination** — one agent logging out logs everyone out, and two agents
   authenticating as different users to the same app is impossible.
6. **`@latest` is a supply chain in the credential path** — an unpinned package handed a live session.

### 5.5 Mitigations, ranked by what they buy

1. **Sandbox agent shells.** The only mitigation that addresses the threat rather than shrinking the
   target. If agent-run code cannot open loopback, the entire local-process vector closes. Worth
   verifying explicitly — network-denied sandboxes do not always cover 127.0.0.1.
2. **Dedicated profile, one app logged in.** Caps blast radius at "the prototype's session" instead
   of every logged-in service. Chrome 136+ forces the separate directory anyway, and it gets a
   different encryption key.
3. **Pin the MCP version.**
4. **Bound the lifetime.** Launch at session start, kill at session end. A debug browser left up
   overnight — or worse, under `launchd` — is the worst available configuration.
5. **Chrome for Testing rather than daily Chrome.** Separate binary, structurally cannot point at a
   personal profile, and it is Google's supported automation path.
6. **Randomise the port.** `--remote-debugging-port=0` writes the real port to
   `<user-data-dir>/DevToolsActivePort`; a wrapper reads it and passes `--cdp-endpoint`. Only defeats
   scanners that hardcode 9222 — which is most opportunistic malware — and costs nothing.
   **[inference]** — the `DevToolsActivePort` mechanism was not tested here.
7. **`lsof -nP -iTCP:<port>`** to see who is attached. Detection, not prevention.

### 5.6 What Tier B trades away

Tier B is more secure because **there is no unauthenticated control port** — not because its
sessions last longer. It is not a free win: a storage-state file is **plaintext JSON containing live
session cookies**, where Chrome profile cookies get App-Bound Encryption.

Net it is still clearly better — a file is *passive data*, a port is a *live control channel* — but
it must be hardened: mode `600`, in a `700` directory, outside every repo, deleted at session end.

**Short-lived SSO substantially shrinks this weakness.** A stolen `auth.json` that expires in an hour
is a minor incident; one valid for 90 days is a breach. The scenario that is worst for ergonomics is
the best one for file security.

---

## 6. Packaging: this should be a plugin, not a skill

The components have different lifecycle requirements, and only some are skill-shaped.

| Component | Must exist | Skill can provide it? | Correct vehicle |
|---|---|---|---|
| MCP server + flags | **before** session start | No — skills load mid-session | plugin `.mcp.json` |
| Recovery protocol | **at failure time**, mid-task | No — loads on task match, not on error | `SessionStart` hook |
| Staleness warning | at session start | No | `SessionStart` hook |
| `pw-auth` script | on disk | Partly (bundled file) | plugin file + `${CLAUDE_PLUGIN_ROOT}` |
| Setup walkthrough | on demand | **Yes** | skill |

**The MCP server is a hard blocker.** MCP servers are started by the harness before any skill could
load, so a skill can only *describe* the configuration, never provide it.

**The recovery protocol is the subtler case.** Skills load when their description matches the
*task*. This protocol is needed at *failure* time, when the agent is already mid-task doing
something else. For a skill to help, the agent would have to notice "auth expired" and then decide
to go read a skill about it. It will not — it will do the thing the protocol exists to prevent:
attempt to log in itself, or ask the user for credentials.

> **General principle:** skills are for procedures you invoke; always-resident context is for rules
> that must already be true when something goes wrong. Anything triggered by an error condition
> cannot be on-demand.

### What justifies the plugin even for a single user

Plugins support `SessionStart` hooks, and hook output becomes session context — **verified in
§4.6**, including that a session acts on the warning correctly and does not try to authenticate
itself. The hook runs `pw-auth status` at session start and injects:

```
auth is 14.2h old (>11h) — refresh before starting a long run
```

That converts the refresh policy from *something the user must remember* into *something the session
reports*. It is the one capability unavailable from plain files on disk, and given a 23h cycle that
drifts an hour earlier daily, "remember to check" is exactly the discipline that decays.

### Recommendation

Build it as a **local plugin directory** — no marketplace, no publishing, no version ceremony.
Install from a local path to get `.mcp.json`, the `SessionStart` hook, and a setup skill. Publish
later if it proves useful to others. The overhead of a *published* plugin is not worth it for an
audience of one; the hook is.

---

## 7. Portability surface

| Portable | Environment-specific |
|---|---|
| The flag set | 23h auth cycle |
| `browser_close` + re-navigate recovery | 12h max run length |
| Launch-vs-tool file-access asymmetry | app URL |
| Shape of the age-based refresh policy | `--browser=chrome` |

So the plugin needs configuration: `PW_AUTH_CYCLE_H`, `PW_AUTH_MAX_RUN_H`, `PW_AUTH_PROFILE` with
sensible defaults. Environment-variable expansion works in a plugin's `.mcp.json` — the official
`terraform` plugin uses `${TFE_TOKEN}` — and `plugin-dev` documents a `.claude/<plugin>.local.md`
pattern for the rest.

---

## 8. Open questions

1. ~~Does `SessionStart` hook stdout land in session context?~~ **Resolved — yes, see §4.6.**
   Both plain stdout and `hookSpecificOutput.additionalContext` reach the model; the JSON form is
   preferred for provenance. End-to-end behaviour verified.
2. ~~How does a plugin-supplied MCP server interact with an identically named project-scoped
   entry?~~ **Resolved — see §4.7.** The inference was wrong. Matching is by **endpoint, not name**,
   so differing flag sets mean *both* servers load rather than one shadowing the other. The plugin
   keeps the server name `playwright`; the name changes nothing. Removing the three per-project
   entries is required.
3. **Does the Claude Code sandbox block loopback TCP?** Moot for Tier B, but it determines whether
   mitigation 5.5.1 is already in place should Tier A ever be needed.
4. **Multi-app profiles.** One `--storage-state` path per server means one auth profile. Projects
   authenticating to different apps need distinct profile files and per-project overrides.

---

## 9. Current state on this machine

- `~/.claude/auth/` created, mode `700` — empty
- `~/.claude/bin/pw-auth` created (`login` / `status` subcommands), **not yet on `PATH`**
- No MCP configuration applied yet. Three projects still carry their own `playwright` entries:
  `ru-portfolio` (`--extension`), `healthtech-medcodes-claude-figma-only`, `spec-to-diagram`
- No Chrome for Testing installed

---

## 10. References

- [Chrome for Developers — changes to remote debugging switches](https://developer.chrome.com/blog/remote-debugging-port) (Chrome 136 restriction, cookie-theft rationale)
- [chromium bug 813540 — remote debugging + DNS rebinding = UXSS](https://bugs.chromium.org/p/chromium/issues/detail?id=813540)
- [Deprecating CDP Support in Firefox](https://fxdx.dev/deprecating-cdp-support-in-firefox-embracing-the-future-with-webdriver-bidi/)
- [CDP Retirement in Firefox](https://fxdx.dev/cdp-retirement-in-firefox/)
- [WebDriver BiDi production-ready in Firefox, Chrome and Puppeteer](https://developer.chrome.com/blog/firefox-support-in-puppeteer-with-webdriver-bidi)
- [Playwright — `BrowserContext.storageState()`](https://playwright.dev/docs/api/class-browsercontext#browser-context-storage-state)
- [Playwright — Storage & Authentication](https://playwright.dev/agent-cli/commands/storage)
- [What `--remote-debugging-port` actually opens](https://www.dassi.ai/blog/chrome-remote-debugging-port-browser-agents/)
- [Embrace The Red — abusing Chrome's debugging feature](https://embracethered.com/blog/posts/2020/chrome-spy-remote-control/)
- Local `@playwright/mcp@0.0.79` README — flags at :414–453, concurrency note at :481, storage tools at :1338–1350
