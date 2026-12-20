# task-manager-ui

Web UI (and the HTTP `/mcp` endpoint) for the `simple-task-manager` MCP. Sibling package to `simple-task-manager/`. Runs either as a bundled stdio MCP's child process (the MCP sets `TASK_UI_BUNDLED=1`) or as **the server**, the long-lived pm2 app from `install.ts --server on`.

## Runtime

- Express HTTP server on port `TASK_UI_PORT` (default **7374**, prints URL to stderr on startup).
- Server runs via tsx — no compile step (`node --import tsx server.ts`). MCP spawns it with `cwd` set to this package so node resolves the `tsx` loader from local `node_modules`.
- `npm run build` only refreshes `dist/` (the client); server code (`src/server/*`, `../tasks.ts`) is loaded once at start, so a new route 404s until `pm2 restart task-manager`. A new client calling an old server looks like a generic "Failed to …" toast with no reason.
- Static client bundled by Vite to `dist/`. Built on `npm install` via `prepare`. `dist/` is tracked in git — commit the rebuilt bundle alongside client changes.
- Imports the tasks store directly from `../tasks.js` (the parent simple-task-manager package) via relative path — **no vendor mirror**, no `EXPECTED_MIGRATIONS` validation. Schema changes touch the MCP only; this package picks up the change at next tsx import.

## File layout

| Path | Purpose |
|---|---|
| `server.ts` | Express bootstrap: mounts `/api/tasks`, serves built client from `dist/`, SPA fallback. Reads `TASK_UI_PORT`, `TASKS_DB`, `TASK_UI_AUTO_OPEN_IN_BROWSER`. |
| `src/server/taskStore.ts` | Thin wrapper over the MCP's `createStore`. Adds `isValidationError(err)` helper. |
| `src/server/taskApi.ts` | REST + SSE handlers. Self-write broadcast on every mutation + 1s `data_version` poll for external writes. The 20s SSE heartbeat must stay a named `event: ping`, not a `: ping` comment — `EventSource` never exposes comments, and the `useTasks` watchdog reopens the stream after 45s without one. |
| `src/server/taskRouter.ts` | connect/express middleware that fronts the API. Used by both `server.ts` and the Vite dev plugin. |
| `src/client/*` | The React SPA (TaskManager, TaskCard, TaskForm, useTasks, helpers). Copied from random-tools and stripped of the tool-registry coupling. |
| `src/client/TaskPicker.tsx` | Task search combobox (`#id`/title via `taskView.matchesTaskQuery`, arrows/Enter/Escape) shared by TaskForm's References and Parent epic fields. Add new task-picking fields with it, not another hand-rolled dropdown. `dropUpOnMobile` opens the list upwards below `sm` (References, at the dialog's bottom). Optional props for the global search: `rank` (replaces the filter with a ranked list; `[]` keeps it closed), `highlightFirst`, `escapeClears`, `renderExtra` (per-row slot), `emptyAdornment` (replaces the chevron), `listClassName`, `inputRef`. |
| Global search (#671) | Right end of the Active/Done tab row (own line below `sm`; hidden on Settings): a `TaskPicker` over every project's active + done tasks, ranked by `rankSearchResults` (exact id, open before done, id desc; nothing until typed). `/` focuses it unless focus is in a field or a `[role=dialog]` is open. **`jumpToTask` in `TaskManager` is the one jump entry point** (search, ref pills, the `#N added` toast): it first drops the target project's `ViewState.repos` entry when `revealRepoChoice` says the Repo filter would hide the target (else `scrollToTask` finds no node and nothing happens), then calls `navigateToRef`. |
| `src/client/TaskCard.tsx` views | Three views (`CardView` in `lib/taskView.ts`): `compact` (tag row + title, no footer), `collapsed` (summary, or the description clamped to 3 lines, + footer), `full` (description + notes + footer). The default is `defaultView(status, tab)`: open tasks in the Active tab are collapsed; everything else (done children in Active, every card in Done) is compact. The rightmost tag-row icon cycles them (`nextView`); the choice is session-only state held in `TaskManager` (a map keyed by task id, `resolveCardViews`), so it survives remounts such as a section move under Group by status. It resets to the default only on first sight, a tab switch, or entering `done`; every other status change (UI or MCP, reopening included) keeps it. Cards no longer shown drop their entry. TaskCard is controlled: `view` + `onViewChange`. The notes pill opens `full`. |
| `src/client/EpicChildren.tsx` | An epic's children on the tree rail (`EPIC_RAIL`), grouped per step (`groupBySeq`), with drag-to-reorder: see **Epics**. |
| `src/client/StatusPicker.tsx` | The status dropdown, the one status control on cards and in TaskForm (mobile and desktop). |
| `src/components/TaskListControls.tsx` | Group/Sort row. Its pickers are Radix `DropdownMenu`s (internal `ValuePicker`), not native `<select>`: no `color-scheme` is set, so Firefox draws native option lists white on light text. `children` is a trailing actions slot (`Settings`, `New project`, `New task`, from `TaskManager`); the tab row holds only the tabs. Below `sm` the Group/Sort wrapper is full-width, so the actions wrap to their own line. |
| `src/client/TaskCard.tsx` refs | Ref pills live in the footer (wrapping, left of the pinned buttons). List reads carry refs as `{id, relation}` only, so `TaskManager` passes a `refTargets` id→{title,status} map built from all loaded tasks; the pill's hover is `STATUS \| title` and only the `#id` takes the status colour (`REF_STATUS_CLASSES`) — the user wants refs low on colour; tinted pills and status dots were tried and rejected. Done is green app-wide via the `--success` token. |
| `src/client/ProjectSwitcher.tsx` | Project tabs from `sm` up (only with >1 project); below `sm` a Radix dropdown with `New project` as its last item (the Group/Sort row's `New project` is `hidden sm:inline-flex`). `Project settings` sits above it when a project is selected (opens the settings page; there is no edit dialog). A dialog opened from a dropdown item must wait for the menu to close (`onCloseAutoFocus` + the `pendingDialog` ref), or Radix leaves the page pointer-locked. `ProjectDialog` only creates projects. |
| `src/client/ProjectSettings.tsx` | `/<project>/settings` (#569; `settingsPath`/`isSettingsPath`, and `TaskManager`'s `replaceState` effect keeps the suffix): project name/description/Track PRs, then the repo registry and contracts. Project fields autosave (text on blur/Enter, Escape reverts; checkbox on toggle; a failed save reverts) with a Saving…/Saved status — no Save button. Repos/contracts edit in dialogs; server `Validation failed:` reasons show as toasts. Tables from `md` up, stacked cards below (tables would scroll sideways on a phone). `useRepos` loads the registry for the page, the task form and the list filter, and keeps the last good registry on a failed refetch. Server routes: `GET /api/projects/:id/repos`, `PUT`/`DELETE` `/repos/:repo` and `/contracts/:name` (URL segment is the key; unknown → 404, validation or a malformed escape → 400); `withBody` parses PUT too. |
| Repo UI (#569) | Badge, Repo filter and form fields render only when the project has registered repos. The filter matches `repo`, `touches` or no repo ("Unassigned" = no repo only), stored per project in `ViewState.repos`; an epic stays when it or any child matches, so `filterByRepo` runs over active+done together before the tab split. |
| `src/client/ConnectDialog.tsx` | Connect a machine dialog (opened from `Footer`): creates a per-repo API key, shows the `claude mcp add` line and the agent setup prompt once, lists/revokes active keys. |
| `src/lib/connectSetup.ts` | Pure builders for that add line and prompt (tested). |
| `src/components/*` | Shared UI: ToolHeader, Footer, `CodeBlock` (click-to-copy + `copyText`, execCommand fallback for plain HTTP) + shadcn primitives (Button, Dialog, DropdownMenu, Sonner). |
| `src/types/task.ts` | Shared client types — independent of the MCP's tasks.ts to keep the client compile-time clean. Shape must stay aligned. |
| `vite.config.ts` | Vite plugin mounts the task API on the dev middleware stack so `vite` is enough for full-stack dev. |

## Epics

`Task.parentId`/`epicTitle` come from the store's list reads. `lib/taskView.ts` `nestEpicChildren(own, others, sort)` nests over the whole tab before grouping, so a child sits under its epic whatever the Group by. Roots come from the tab's own tasks plus any epic from the other tab that has an own child (the Done tab passes `active`, so an open epic with a done child becomes a container holding all its children); an epic's children are drawn from own + the other tab, ordered by the current sort. A pulled-in epic is grouped by its `anchors` entry — its first own child by the current sort — so under Group by = Status it sits in Done, and under Type/Priority it follows that child. A child whose epic is in neither list stays flat with an `EPIC #N` pill. Section badges use `countOwnTasks` (pulled-in epics/children don't count), and `findTaskLocation` (takes the sort and the current tab) rebuilds the same tree and stays in the current tab when the target is visible there (nested or pulled in), else switches. The scope header's `New task` prefills the section's value, not its first card's scope (that card may be a pulled-in epic). `epicProgress` counts done/total over active+done so it doesn't change with the tab. Nested children hang off a tree rail (`EPIC_RAIL` in `TaskManager.tsx`: each child draws its own segment + tick, so the nesting stays legible after the epic scrolls away), and the epic card is `sticky top-0` while its children are shown — but not while the card is in `full` view, since it can outgrow the viewport. Epic collapse state reuses `collapseState` under key `epic:<id>`; `useRefNavigation` expands the epic before scrolling to a nested child. `TaskForm` hides the parent picker for epics and forces `parentId: null`; the picker (shared `TaskPicker` combobox, also used by References) omits done epics, because adding a not-started child leaves a done epic done; the store's epic rules arrive as HTTP 400 and `useTasks` keeps the `Validation failed: …` reason so the save toast can show it. Both pickers list only the form's project; changing the form's project clears a foreign epic. While a non-epic has a parent, the scope input is disabled and mirrors the epic's scope. Quick-add: every add-task button is one outline `New task` (Group/Sort row, epic cards not done, scope group headers on the Active tab); the latter two open TaskForm with a `prefill` (project/scope/parentId), part of the form key. TaskForm's dialog is capped at `100dvh-2rem`: fields scroll, the status/button bar stays pinned.

**Step order and drag-to-reorder** (`EpicChildren.tsx`, logic in `lib/taskView.ts`). `groupBySeq` ranks distinct seq values into steps; all unsequenced children form **one** shared final group with a `–` badge (they run after the numbered steps). With ≥2 children each nested card gets a grip handle (`TaskCard`'s `dragHandle` slot); only the handle starts a drag (mouse: 4px distance; touch: 150ms delay, `touch-none` on the handle only, so swiping a card still scrolls; keyboard sensor too). One `DndContext` per epic, so a drag can't leave its epic. Drop targets are dnd-kit droppables: each card → join its step (`join:<group>`), and an absolute `GapZone` strip straddling the gap above each group's first card (plus one after the last card when there's no no-seq group) → new step there (`gap:<before>`); the collision function prefers a gap over the card under it. `reorderAfterDrop` turns (groups, dragged, target) into the `reorder` payload — numbered groups only, so the no-seq group stays unlisted and loses its seq — or `null` for a no-op (no indicator, no request). Cards never move during a drag (`@dnd-kit/sortable` is deliberately not used: it reflows live); a portaled `DragOverlay` ghost names the outcome (`dropLabel`), and the source stays dimmed until the refetched seq values arrive (or the request fails → toast with the server's reason). `POST /api/tasks/:epicId/reorder { order }` wraps `store.reorder` (renumbers 10, 20, 30…); like every new route it 404s until `pm2 restart task-manager`. DndContext's live region and the overlay are portaled to `document.body`: rendered inline they'd become the rail's `last:` child and break the rail's end.

## Env vars

| Name | Default | Purpose |
|---|---|---|
| `TASKS_DB` | `./tasks.db` from cwd | Path to the SQLite database. The MCP forwards its own value when spawning. |
| `TASK_UI_PORT` | `7374` | HTTP port. |
| `TASK_UI_AUTO_OPEN_IN_BROWSER` | unset | When `"1"`, open the printed URL in the system browser on startup. |
| `TASK_UI_BUNDLED` | unset | Set to `"1"` by the MCP when it spawns this UI. `/api/config` reports `mode: 'bundled'` then, `'server'` otherwise. Never set it by hand. |

## Logging convention

The MCP spawns this server with `stdio: ['ignore', 'pipe', 'pipe']` and pipes both stdout and stderr to its own **stderr** — stdout in the MCP is reserved for JSON-RPC. The server itself writes startup info to stderr for the same reason: future-proofing in case anything ever spawns it on a stdio that mixes channels.

## Tests

- `*.test.ts` co-located with source — run via vitest (Node environment, no DOM).
- `src/test/setup.ts` redirects `TASKS_DB` to a fresh tmpdir before every test so no test can touch the user's real DB.
- Server tests call `createTaskStore({ dbPath })` directly with a tmp file — migrations run automatically inside the imported `createStore` from the MCP, so no test bootstrap helper is needed.

## When the MCP's schema changes

`tasks.ts` is imported live from `../tasks.ts` (parent package, via the `.js` specifier; tsx maps it back to the `.ts` source at runtime). When the MCP's schema changes:

1. Add the migration in `../migrations/` (the parent package).
2. Run `npm run verify` in both `simple-task-manager` and this sub-package.
3. No `EXPECTED_MIGRATIONS` array to update — that lived in the (now-removed) random-tools vendor mirror.

## When the public store surface changes

`taskStore.ts` wraps the MCP store. If the MCP's `Store` interface gains or loses a method that this package uses (today: `load`, `loadWithNotes`, `add`, `update`, `setStatus`, `delete`, `reorder`, `getProjects`, `createProject`, `listApiKeys`, `createApiKey`, `revokeApiKey`, `dataVersion`, `close`), update the wrapper in the same commit.

`taskApi.list()` uses `loadWithNotes()` — same as `load()` plus note bodies (oldest first) via one bulk query. MCP list tools keep `load()` (noteCount only); don't switch them, or every list call ships every note body to the model.
