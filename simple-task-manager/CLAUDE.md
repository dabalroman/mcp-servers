# Public repo

`~/.claude/mcp-servers/` is a **public** GitHub repository. Anything committed is world-readable and permanent (rewriting history later does not unpublish leaked content). Before writing or editing any file here:

1. **Do not commit user-specific paths.** Use `~/` or `<user-home>` in examples — never `/home/<username>/...` or any absolute home path.
2. **Do not commit real project names, task content, DB paths, or host names.** Use placeholders: `/abs/path/tasks.db`, `<project-name>`, `<host>`.
3. **Test fixtures and migration examples use synthetic data only** — invented titles, IDs starting from 1, fake scopes like `example-scope`.
4. **Scrub before every commit.** Run `git diff --staged` and reject anything matching the above.
5. **When in doubt, redact.** A placeholder is always safer than a real value.

---

# simple-task-manager — Development

**These are dev docs and they are deliberately not imported globally** — they load only when working
in this repo. Content reaches an agent through three channels, and mixing them is a real cost:

| Channel | Loads | Holds |
|---|---|---|
| `instructions.ts` | on MCP connect | core usage rules only (lifecycle, refinement-by-default, notes) — hard cap 4,096 chars |
| `plugin/RULES.md` | SessionStart hook of the `task-manager` plugin, only in repos whose `.mcp.json` has a `task-manager` entry | extended rules: epics, user prefixes, refs, projects, knowledge capture — cap 10,000 chars |
| `CLAUDE.md` (this file) + `docs/claude/*.md` | on demand, when working in this repo; the topic files only when their row in **Context on demand** applies | everything about developing the package |

Claude Code cuts MCP server instructions at 4,096 chars and SessionStart hook output at 10,000 (beyond it only a 2,000-char preview shows). Both caps are asserted in `server.test.ts`. A rule lives in exactly one of the two files, and never in either when a tool description or param describe already states it (#473); anything new goes to `RULES.md` unless every session without the plugin must have it.

After any change to `server.ts`, `instructions.ts`, anything in `mcp/`, `tasks.ts`, `install.ts`, `plugin/` (skills, RULES.md, hook), or these dev docs — review `simple-task-manager/README.md` and update it to reflect the change. The README is the user-facing source of truth; keep it in sync, but keep it compact (#374): no per-tool reference tables or restated rules, because the tool descriptions and plugin/RULES.md already reach Claude. Add a line, not a section.

## Context on demand

Not loaded by default. **Read the file before working on its topic.**

| Topic | Read | When |
|---|---|---|
| SQLite store, migrations, epics, external IDs, `Store` consumers | `docs/claude/storage-and-migrations.md` | Touching `tasks.ts`, `migrations/`, a schema change, a new `Store` method, epic/notes/refs storage, or the repo registry (`project_repos`/`project_contracts`/`task_touches`) |
| Projects (#360/#369/#370) | `docs/claude/projects.md` | Anything about project binding, project-aware handlers, `PROJECT_NAME`, or the UI's project tabs/URLs |
| MCP tools and handlers | `docs/claude/mcp-tools.md` | Adding or changing a tool, handler, list output, summary gate, or `updateCheck` |
| Bundled vs client mode, UI spawn, `--server on/off`, pm2 | `docs/claude/run-modes-and-server-setup.md` | `server.ts` startup/shutdown, `mcp/uiChild.ts`, `serverSetup.ts`, `/api/config`, `TASK_UI_MODE`, pm2 app names |
| Streamable HTTP MCP and API keys | `docs/claude/mcp-over-http.md` | `mcp/http.ts`, `/mcp`, API keys, the Connect a machine dialog |
| `.mcp.json` env vars and `health` config checks | `docs/claude/mcp-config-env.md` | Adding/renaming an env var, `mcpConfig.ts`, `install.ts` output, `health`'s Config/Plugin sections |
| The `tm` plugin (skills, RULES.md, hook, versioning) | `docs/claude/plugin.md` | Anything under `plugin/`, `bump-version.ts`, the plugin version check in `health` |

## Call log (#598)

Every MCP tool call, on both transports, and every task-UI write becomes one JSON line in `<package>/task-logs/YYYY-MM-DD.jsonl` (UTC day, kept forever, `.gitignore`d; each install logs its own calls). Read it with grep/jq; there is no read tool or UI. Code: `mcp/callLog.ts`.

- Line: `ts, session, claudeSession?, seq, client, toolUseId?, project, projectSource, transport, tool, args, from` (setStatus only: status before the call)`, outcome` (`ok` | `validation_error` | `error`)`, error` (≤500 chars)`, ms`.
- `client` (#641): `agent` | `task-watch` | `active-model` | `pr-watch` | `plugin` | `ui` | `unknown`. Claude Code puts `_meta["claudecode/toolUseId"]` on every tools/call: a real `toolu_…` is the agent (main and subagents alike; logged as `toolUseId` for an exact transcript join), `toolu_plugin_…` a plugin, none `unknown` (SDK or other clients). The three plugins also send an undeclared `_client: { name, session: $.session.id() }` arg; the SDK strips undeclared args before the handler, and the log drops `_client` from `args`. A plugin without the tag (older version) logs `plugin`.
- `claudeSession`: the Claude session id (= the transcript file name). Learnt from a tagged call and kept in a process-wide MCP-session → Claude-session map (newest 1,000), so agent rows on the same connection get it too. Plugins call at session start, so it is normally known before the agent's first call; restarts lose the map until the next plugin call. No session id reaches the server any other way (no header, no `_meta`).
- `project` is the effective project: the call's `project` arg when it is a non-empty string (`projectSource: arg`), else the binding: `header` (X-Project), `key` (the API key's default), `env` (`PROJECT_NAME`), `fallback` (`'default'`).
- UI rows (`taskRouter.ts`, `withBody`): written on the response's `finish`, session/client/transport/projectSource all `ui`, tool `ui:<action>`, args = body + path ids, outcome from the status (4xx = `validation_error`); `project` only when the path or body names one. GETs and `/stream` are not logged. The UI's `src/test/setup.ts` points the log at a temp dir for every test.
- `args` redaction: numbers, booleans, null and the string values of `status, type, priority, relation, field, project, scope` stay verbatim; every other string becomes `"<N chars>"`. A new enum/identifier param must be added to `VERBATIM_KEYS`, or it logs as a length.
- Hooked on the **transport** (`onmessage`/`send` wrapped after `server.connect`), not on the tool callbacks: the SDK rejects schema-invalid args before a callback runs and returns them as an `isError` result with `MCP error -32602` text. That text is what marks `validation_error` (unknown tool names land there too).
- `session`: the MCP connection, not the Claude session. stdio = a UUID per process. HTTP stays stateless. `mcp/http.ts` sets its own `Mcp-Session-Id` header on initialize responses, clients echo it (the SDK client and Claude Code do), and the transport ignores it. A request without it logs `unknown`. `seq` counters live in memory, so they restart after a process restart.
- Writes are one `appendFileSync` per line (O_APPEND, no interleaving across processes), and failures are swallowed. The first failure warns on stderr, and `health` (Runtime) shows today's file, its line count and the last write error.
- Tests call `setCallLogDir(tmp)`; never let a test write the real `task-logs/`. Don't point it under `/proc`: recursive `mkdirSync` there never returns.

## Toolchain

- TypeScript 5.6+, strict + `noUncheckedIndexedAccess` + `noImplicitOverride` + `noFallthroughCasesInSwitch`. Source `.ts` files live at the package root; production runs from `dist/` (built by `tsc`). `tsconfig.json` excludes tests from emit; `tsconfig.test.json` extends it and includes them for typecheck only.
- Tests run via `node --import tsx --test <files>` — `tsx` strips types on the fly, no precompile. The `test` script lists each test file by name: a new `*.test.ts` must be added there or it never runs.
- `npm run verify` = typecheck + test + build. The pre-commit hook (`~/.claude/mcp-servers/.git/hooks/pre-commit`) runs from the committing tree's root with relative paths (so a worktree commit acts on that worktree): it bumps `version.ts` + plugin.json and every root `*/.claude-plugin` plugin's patch version on every commit, runs all tests (`npm test`, `claude plugin test <plugin>`, the UI's), and rebuilds `dist/`. Hook text is static; rerun `npx tsx setup-hooks.ts` only when it changes.
- `dist/` is `.gitignore`d. Production entry: `node dist/server.js`. The `.mcp.json` template generated by `install.ts` points at `dist/server.js`.
- Tests must import sibling modules with the `.js` extension (NodeNext module resolution) — e.g. `from './tasks.js'` in a `.ts` file resolves to `tasks.ts` at compile time and `dist/tasks.js` at runtime.
- `server.test.ts` imports the real handlers directly — there is no copied handler logic in tests. Query handlers are async: test call sites must `await` them inside an `async` test.
- `install.ts` is a top-level script (calls `process.exit`) and cannot be imported; its testable logic lives in `mcpConfig.ts` (tested in `install.test.ts`).

## tsconfig — excluding the UI sub-package

`tsconfig.json` and `tsconfig.test.json` both list `task-manager-ui` in `exclude`. Without that, the MCP's `tsc` walks into the sub-package and tries to compile its `@/*`-aliased / DOM-typed sources with the MCP's NodeNext config, which fails. The sub-package has its own tsconfig (bundler resolution, JSX, DOM lib) and runs its own typecheck in its own `npm run verify`. Keep these worlds separate.

## task-watch (root plugin)

`task-watch/` only reads task-manager (`getById`, `getUpdates`). It suppresses the agent's own writes by applying each call to its snapshot field by field, never by a full `getById` refresh, and ignores `prs` (pr-watch owns them). The live watch sits in module memory mirrored to `$.state`, because every `$.state.get` in one dispatch returns the value from when the dispatch began.

Every task-manager call carries the `_client` tag (see Call log); the tests' `mcp.call` mock asserts it, so their harness must answer `session.id`.

No auto-joins: only `/task-watch` and the `watch` tool add tasks; a child id watches the child alone, an epic id the whole epic; a stored watch without `optIn` is dropped on load. `/tm:implement` and the coordinator start and stop it on the work they run (skills, not the plugin).

## active-model (root plugin)

A task's `updated_at` says nothing about the current session: other sessions, the UI and pr-watch's `update({prs})` bump it. The band's task is the last one this session touched (`touchedTaskIds`, copied per plugin in `hooks/watchSet.ts`) that is still `in_progress`; none touched shows no task.

## pr-watch (root plugin)

Every session polls, and the shared `$.store` ledger hands each event to whichever poller sees it first, so a session polls a task's PRs only while it owns the task (`hooks/owner.ts`: `owner:<id>`, claimed on a task write, refreshed each poll, taken over after 5 min without a refresh). `$.store` has no CAS, so two sessions can both claim an unowned task in the same minute. `/clear` changes the session id, so polling pauses for up to 5 min. Sessions running an older plugin version ignore owners: restart all of them after an update.

## Git repo location

The git repository root is `~/.claude/mcp-servers/`, **not** `~/.claude/mcp-servers/simple-task-manager/`. The `simple-task-manager/` directory has no `.git` of its own — it is a subdirectory of the `mcp-servers` repo. Always run git commands from `~/.claude/mcp-servers/` (or pass `-C ~/.claude/mcp-servers`). The pre-commit hook lives at `~/.claude/mcp-servers/.git/hooks/pre-commit` and is installed by `simple-task-manager/setup-hooks.ts`.

Every commit that implements or closes a task-manager task **must use this subject format**: `#<id>/<type>/<scope>: <description>`, e.g. `#172/fix/task-manager: always sync skills`. This keeps git history traceable back to the task that motivated the change.
