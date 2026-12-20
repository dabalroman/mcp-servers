# simple-task-manager MCP

A persistent task manager for [Claude Code](https://claude.ai/code), exposed as an
[MCP](https://modelcontextprotocol.io) server. Tasks live in one SQLite database, so they survive
session restarts and context compaction. Claude files work as you mention it, refines it with you,
implements it, and suggests what to do next.

- **Rules built in** — the server and the `tm` plugin teach Claude how to use it.
- **Skills** — `/tm:init`, `/tm:refine`, `/tm:implement`, `/tm:implement-as-coordinator` and `/tm:assess`.
- **Readable sessions** — the plugin titles each `/tm` session by its run (`#693 Refine · <task title>`, `Implement · eink`) and leaves a `/rename` alone.
- **Web UI** — browse and edit the same tasks at <http://localhost:7374>, with live updates.
- **One DB or many** — one per repo by default, or one shared server for every repo and machine.

> [!warning]
> Tested on Linux and WSL2 with the Claude Code CLI. Windows is supported as a client only.

## Quick start

You need **Claude Code**, and **Node.js 18+** on any machine that runs the server.

It comes in **two parts, and you need both**. `/plugin` lists them separately:

| Part | Brings | Installed | Shown as |
|---|---|---|---|
| `tm` plugin | the skills and the full usage rules | once per machine | `tm`, Plugin, under **User** |
| `task-manager` MCP server | the tools and the tasks | per repo | `task-manager`, MCP, under **Project** (`.mcp.json`) or **Local** (client mode) |

Without the server the skills have no tasks to work on; without the plugin the tools still work,
but the skills and extended rules are missing.

**1. Install the plugin** (once per machine). It brings the skills and the full usage rules.

```
/plugin marketplace add dabalroman/mcp-servers
/plugin install tm@dabalroman
```

Auto-update is off for third-party marketplaces: enable it under `/plugin` → Marketplaces, or
update by hand with `claude plugin marketplace update dabalroman`,
`claude plugin update tm@dabalroman` and `/reload-plugins`. The plugin
follows GitHub `main`, so pull on the server machine too, or skills may call tools it lacks. `health`
warns when the plugin and server versions differ.

**2. Bind a repo.** Clone the package once, anywhere, then run the installer from each repo:

```sh
git clone https://github.com/dabalroman/mcp-servers <dir>
cd <dir>/simple-task-manager && npm install
cd <your repo> && npx tsx <dir>/simple-task-manager/install.ts
```

This writes a `task-manager` entry into the repo's `.mcp.json`. To share one database across repos
or machines instead, see [Client mode](#client-mode-one-server-many-repos).

**3. Restart Claude Code**, approve the `task-manager` server, and ask it to run the `health` tool.
Then just talk:

- `"BUG, high priority: unsaved text is lost when the window closes"`
- `"What should I work on next?"`
- `"/tm:implement #15"`

Upgrading an existing clone? Follow [UPGRADING.md](UPGRADING.md).

## How it works

Every task moves through `refinement` → `plan` (optional) → `todo` → `in_progress` → `done`.

- **Schedule.** `"TODO …"`, `"BUG …"`, `"FEATURE …"` or `"IDEA …"` files a task and stops.
  Claude never implements it on the spot. New tasks start in `refinement`.
- **Refine.** Claude asks product and technical questions until the task is clear, then promotes it.
- **Implement.** Claude sets the task `in_progress`, builds and tests, then waits for your OK
  before it commits and marks the task `done`.
- **Next.** `getNext` picks bugs first, then tools, features and ideas; within a type, higher
  priority and newer tasks go first.

### Skills

| Skill | What it does |
|---|---|
| `/tm:init` | Binds the current repo to the MCP server (stdio or client mode). |
| `/tm:refine` | Claude acts as PM: clarifies the goal and scope, rewrites the task, and offers to group a split under an epic. |
| `/tm:implement` | Implements one task (or every `todo` in a scope), checks web UI changes in a browser while it builds, runs a code review, and commits after you confirm. |
| `/tm:implement-as-coordinator` | Supervises a queue or an epic: one subagent per task, independent checks and review, then one commit per task after you approve. |
| `/tm:assess` | Judges a scope as a product: real-usage evidence, an advocate/skeptic debate, ranked suggestions. |

If another command uses the same name, the namespaced form works too (`/tm:implement`).

### Organising tasks

- **Projects** — every task belongs to one project, so repos can share a database. A repo's
  sessions default to its project; any tool takes `project` to reach another one. Task IDs are
  global. Give each project a short description (what it covers) so Claude can tell them apart
  when it lists projects.
- **Scopes** — free-text tags for an area within a project (`"auth"`, `"api"`).
- **Epics** — an umbrella task holding the goal, order and rules for its children. Its status
  follows them; children share its project and always inherit its scope. Children carry a step
  number (`seq`, set with `reorder`; equal steps run in parallel) that orders `getNext`, the epic's
  child list and the UI. Claude ends any epic work by suggesting the next step from that order.
  `add`/`update` take a `position` (`'next'`, `'last'`, `{ after: id }`, `{ before: id }`) so the
  server picks the step, and answer with a `placement` saying where the child landed. `getEpic`
  (epic or child id) returns the whole epic with its children's summaries, which is also what
  `getById` returns for an epic; a child's `getById` carries only a short epic block.
- **Notes** — decisions made after refinement. The newest statement wins over older notes and the
  description.
- **Refs** — links like `blocks` or `depends on`. The server writes the inverse on the other task.
  Refs and epic links stay within one project.
- **Pull requests** — a task's PRs/MRs show as linked status tags on its card. Ask Claude to "turn
  on PR tracking" for a project and it records them as it opens them. `getByPr` finds the tasks of a PR by url
  or repo + number.
- **Repos** — a project that spans sibling repos can register them; a task then carries its `repo`
  (plus `touches` for other repos it edits). See [Adopting repos](#adopting-repos).
- **Polling for changes** - `getUpdates` returns tasks (and their new/edited notes) changed since a
  timestamp, filterable by ids, epic or scope, so a session can notice another session's or the UI's
  edits without re-polling every task.

Claude calls the tools itself: `add`, `update`, `setStatus`, `getNext`, `getAll`, `getById`,
`addNote`, `health`, and more. Each describes itself to Claude when it connects.
Every call is logged, with free text reduced to its length, to `task-logs/<date>.jsonl` in this
package, so you can see how agents actually use the tools. Each row says who made it (the agent, a
plugin or the UI), which Claude session it belongs to, and where its project came from.

## Recommended tools

None is needed for the basics, only for the feature in its row. The implement skills skip a step whose tool is missing and say so in one line.

| Tool | Used by | Install |
|---|---|---|
| [open-code-review](https://github.com/alibaba/open-code-review) (`ocr`) | `/tm:implement` and `/tm:implement-as-coordinator`: code review before the change reaches you, delegation mode, no API key | `npm i -g @alibaba-group/open-code-review` |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | the implement skills look at web UI changes in a browser while they build | `claude mcp add --scope user playwright -- npx -y @playwright/mcp@latest --headless`. Linux and WSL: add `--browser chromium` and run `npx playwright install chromium` (missing system libraries: `sudo npx playwright install-deps chromium`). Windows: uses the installed Chrome, or Edge with `--browser msedge` |
| [modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance) | the implement skills read its guide before a web UI edit | `/plugin marketplace add GoogleChrome/modern-web-guidance`, then `/plugin install modern-web-guidance@googlechrome` |
| [gh](https://cli.github.com/) (logged in) | PR statuses on tasks and the `pr-watch` plugin | per [cli.github.com](https://cli.github.com/), then `gh auth login` |
| [pm2](https://pm2.keymetrics.io/) | client mode: keeps the shared server running (see below) | `npm i -g pm2` |

## Web UI

A small Express + React app that shows the tasks Claude sees and pushes changes live. You can add,
edit, re-prioritise, link and delete tasks, switch projects from a tab strip (a dropdown menu on phones), and
rename, describe or turn on PR tracking for a project from **Edit project**; the URL
(`http://<host>:7374/<project>`) opens a project directly. The UI and `health` both say when a
newer version is published. Epic cards and scope headers have quick-add buttons that pre-fill
the project, epic and scope.

### Env vars

`install.ts` writes these into `.mcp.json` and prints what each one does.

| Variable | Default | Effect |
|---|---|---|
| `TASKS_DB` | `<repo>/tasks.db` | Path to the SQLite database, shared with the UI. |
| `PROJECT_NAME` | repo dir name | The project this repo's sessions work in; unset means `default`. |
| `TASK_UI_PORT` | `7374` | Port the UI binds to. |
| `TASK_UI_AUTO_OPEN_IN_BROWSER` | `0` | `1` opens the UI in your browser on startup. |

## Client mode: one server, many repos

| Mode | What runs |
|---|---|
| **bundled** (default) | Each repo's MCP owns its DB and starts its own UI, which stops with the session. |
| **client** | One long-running **server** holds the DB and serves the UI and the MCP at `/mcp`. Repos connect over HTTP with a key and run nothing of their own. |

**On the server machine, once.** From the directory that should own the server (and, by default,
its `tasks.db`):

```sh
npx tsx <dir>/simple-task-manager/install.ts --server on [dir] [--db <path>] [--port <n>]
```

This starts the pm2 app `task-manager` on port 7374 and keeps it running across sessions and
reboots (with `pm2 startup` configured). Re-run it to change the DB or port; `--server off` stops it.

**Other machines** connect to `http://<host>:7374/mcp`; `curl -i` on that URL should answer `401`.
Keep the port on a network you trust: the key travels in cleartext, and the UI has no login, so
anyone who can open it can create keys.

**For each repo** (on any machine, the server's included). A machine that only connects needs Claude
Code and the plugin; no clone or Node.

1. In the UI, click **Connect a machine** (footer). Enter a label, the repo's default project and the
   server URL as that machine will reach it, then **Create key**.
2. Run the line it shows, once, in the repo. It works as-is in bash and PowerShell:

   ```sh
   claude mcp add --transport http task-manager '<url>' --header 'Authorization: Bearer <key>' --scope local
   ```

   Local scope keeps the key in `~/.claude.json`, never in the committed `.mcp.json`. If the repo
   already has an entry, run `claude mcp remove task-manager -s local` first.
3. Restart Claude Code and run `health`: it should report `Transport = http` and your project.

The dialog also lists keys with their last use, and **Revoke** cuts a repo off on its next request.
Only a hash of each key is stored, so a lost key is replaced, not recovered.

## Adopting repos

For a project that spans sibling repos (say firmware, a watch app and a phone app that share a wire
protocol). Single-repo projects need none of this.

1. Ask Claude to register each repo, or use the project's settings page in the UI: an id, its folder
   (the sibling directory name, never a path), a one-line role and its build/test/lint commands.

   ```text
   setRepo({ id: "firmware", folder: "example-firmware", role: "board firmware", commands: { build: "make", test: "make test" } })
   setRepo({ id: "watch", folder: "example-watch-app", commands: { test: "scripts/test.sh" } })
   setRepo({ id: "android", folder: "example-android-app", commands: { test: "./gradlew test" } })
   setContract({
     name: "Wire protocol v1", owner: "firmware", source: "docs/protocol/*.yaml",
     consumers: ["watch", "android"], rule: "change the spec first, then a follow-up per app",
   })
   ```

2. Replace the copies of these commands and rules in each repo's CLAUDE.md and in epic rules with a
   one-line pointer: "Repo commands and contracts: `getRepos`."

After that `getById` on a task returns its repo's folder, commands and contracts, `/tm:implement`
picks tasks for the repo it runs in and warns when a task belongs to another one, and a task that
changes a contract (`contract: "Wire protocol v1"`) gets draft follow-ups for each consumer, filed
only when you say so.

## Troubleshooting

- **Claude doesn't see the tools** — approve the server when prompted, then restart the session.
- **Claude misses a field or tool the server has** (e.g. after an upgrade) — start a new session.
  `/mcp` reconnect can pick up new tools yet keep the old schemas of the existing ones.
- **The UI doesn't open** — reconnect with `/mcp` and read the MCP's stderr. `not found` or
  `failed to spawn` means a missing build: run `npm install` in the package. A port clash means
  setting `TASK_UI_PORT` to a free port. `TASK_UI_MODE=… is no longer supported` prints its own fix.
- **Client mode shows `failed` in `/mcp`** — `curl -i <url>`: no answer means the server is down
  or unreachable (`pm2 status` on the server, then the host and port); `404` means the URL doesn't
  end in `/mcp`. `401` is expected without a key; if sessions still fail, the key is wrong or
  revoked, so create a new one.

## Development

TypeScript, strict mode. Sources sit at the package root and build to `dist/`.

```sh
npm install      # builds dist/ and installs the pre-commit hook
npm run verify   # typecheck + test + build
```

To try plugin changes without installing, run `claude --plugin-dir <dir>/simple-task-manager/plugin`.
