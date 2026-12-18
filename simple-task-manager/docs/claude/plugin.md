# The `tm` plugin (`plugin/`)

Read before touching anything under `plugin/`, `bump-version.ts`, or the plugin version check in `health`.

- Layout: `.claude-plugin/plugin.json`, `skills/<name>/SKILL.md` (the 5 skills, single source) plus optional `skills/<name>/reference/*.md` a skill opens on demand at a named step (they ship: the install copies all of `plugin/`; not counted toward a SKILL.md word cap), `hooks/hooks.json`, `hooks/session-rules.mjs`, `hooks/session-title.mjs`, `RULES.md`. The marketplace is `.claude-plugin/marketplace.json` at the repo root; `marketplace add owner/repo` reads only that path.
- `plugin/` must be self-contained: a git-marketplace install copies only that folder into the plugin cache. No `../` references, no symlinks out, no `CLAUDE.md` inside it (not loaded; validate warns).
- The plugin carries no MCP entry: project binding is per repo (`.mcp.json`) and plugin config (`pluginConfigs`) is user/managed-scope only; a plugin MCP would also connect in unbound repos.

## Versioning

- plugin.json `version` = `VERSION`, written by `bump-version.ts` on every commit (#367). A git install updates only when the version changes, so never hand-edit it or bump it selectively: a stale value pins every user. Every commit, not only `plugin/` changes, so plugin and server versions compare 1:1. The date format works as a plugin version (2.1.312: validates, and a bump is picked up by `claude plugin update`). A local-path marketplace loads in place regardless.
- `health` (stdio only) compares the installed plugin's recorded version with `VERSION`: ⚠ with the plugin-update command when older or sha-format, ⚠ with the server-update steps when newer; skipped for `directory` marketplaces (`known_marketplaces.json`), whose recorded version is frozen at install time.
- `package.json` versions (2.0.0, UI 1.0.0) are frozen on purpose: nothing is published to npm and nothing reads them. Don't sync them.
- Auto-update is off by default for third-party marketplaces; the README tells users how to enable it.

## SessionStart hook

Exec-form `node` + `args`, not a shell one-liner: shell-form hooks run in PowerShell on Windows when Git Bash is missing. The script is `.mjs` (not TS) because it runs unbuilt from the cache; it locates `RULES.md` via `$CLAUDE_PLUGIN_ROOT`, which changes on every plugin update — never cache it. It strips a UTF-8 BOM before parsing `.mcp.json` (Windows editors write one). The binding counts if `$CLAUDE_PROJECT_DIR/.mcp.json`, or `~/.claude.json` at user scope (top-level `mcpServers`) or local scope (`projects[<dir>].mcpServers`), has a `task-manager` entry. Each read fails to "not bound", and tests set `HOME` to a tmp dir.

## UserPromptSubmit hook (session titles)

`session-title.mjs` titles a `/tm` session `#NN Verb · task title` (one id, task or epic), `Verb · scope`, `Verb · queue` or `Verb · #45 #50` (#693). Claude Code 2.1.325 takes `hookSpecificOutput.sessionTitle` only from SessionStart and UserPromptSubmit, and the mod API has no title setter: nothing renames mid-turn. Queue runs start the next task in the lgtm turn, so a per-task title would always be one task behind. The hook therefore names the **run** (the command), never the task in progress, and ignores all task activity (the active-model band's touch-guessing showed random tasks).
- Signals, latest wins: the typed prompt `/tm:<skill> <args>` (raw in stdin), else the transcript's last stored command (user text `<command-name>/tm:x</command-name>` + `<command-args>`, anchored, never the raw form) or `Skill` tool_use with `tm:*`. Sidechain lines and tool_result text never count.
- Title source: stateless JSON-RPC `tools/call getById` to an HTTP binding (no `initialize`; headers verbatim, `${VAR}` headers skipped), else the last task tool_result in the transcript, else `#NN Verb`.
- Hook and `/rename` both write `custom-title` lines. A latest title not matching `OWN_TITLE` is manual: plain prompts leave it, a new typed `/tm:` command overrides it. A format change must keep `OWN_TITLE` matching old titles.
- Emits only on change. Errors (not timeouts, not unknown ids) go to `$CLAUDE_PLUGIN_DATA/session-title.log` (tmpdir fallback), trimmed to 200 lines past 500; always exit 0. Transcripts are streamed with a substring pre-filter (~100 ms on 7.6 MB).
- Tests: `sessionTitle.test.ts` spawns the script async (its getById stub is in-process, so `spawnSync` would deadlock).

## Skills

- Write the prefixed form (`/tm:implement`) in docs, rules, server instructions and the UI. Bare `/implement` resolves only when SKILL.md sets frontmatter `name` and no other command owns the name, and some sessions list only `tm:<skill>`, so a printed bare name can fail with "Unknown command" (#468). Keep `name:` on every skill anyway, so bare still works where it can. Skill-tool invocations inside skills use `tm:<skill>` (no slash). `/plan` is Claude Code's built-in plan mode, not ours: never prefix it.
- Skills are self-contained: an invocation loads only that skill, so never point at another skill's text unless the reader runs that skill (the coordinator's brief can cite `/tm:implement`'s OCR step because its subagent runs it). Shared text such as scope matching is restated in each skill (#476).
- The five skills (init, refine, implement, implement-as-coordinator, assess) stay separate skills.

## Dev

- Dev loop: `claude --plugin-dir <repo>/simple-task-manager/plugin`.
- User-facing hints are built from `PACKAGE_DIR` (`packageDir.ts`, works from source and `dist/`) — never hard-code the clone location.
