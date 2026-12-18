// UserPromptSubmit hook: titles a /tm session by its run ("#NN Verb · task title",
// "Verb · scope"), only in repos bound to the task-manager MCP. Claude Code takes a
// sessionTitle only at prompt time, and queue runs start the next task in the same
// turn as the user's lgtm, so the title names the run (the command), never the task
// in progress: a per-task title would always be one task behind.
// Plain ESM with no deps because it runs straight from the plugin cache, unbuilt.
// Always exits 0 and never blocks the prompt; errors go to a small log file.
import { appendFileSync, createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';

const VERBS = { refine: 'Refine', implement: 'Implement', 'implement-as-coordinator': 'Coordinate', assess: 'Assess' };
const TITLE_MAX = 60;
const LOOKUP_TIMEOUT_MS = 2000;
const LOG_MAX_LINES = 500;
const LOG_KEEP_LINES = 200;

// Titles this hook writes. Any other custom-title came from /rename and is left alone.
// A future format change must keep matching titles written by the old one.
const OWN_TITLE = /^(#\d+ )?(Refine|Implement|Coordinate|Assess) · |^#\d+ (Refine|Implement|Coordinate|Assess)$/;
const TYPED_COMMAND = /^\/tm:([\w-]+)(?:\s+([\s\S]*))?$/;
// Earlier typed commands are stored as this user text, never as the raw "/tm:x args".
// Anchored so a pasted or quoted tag inside a longer message doesn't count.
const STORED_COMMAND =
  /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/tm:([\w-]+)<\/command-name>\s*(?:<command-args>([\s\S]*?)<\/command-args>)?/;
// Cheap pre-filter: only lines carrying one of these get JSON.parse.
const MARKERS = ['command-name', '"Skill"', 'custom-title', '\\"task\\"'];

// Strip a BOM: Windows editors write one and JSON.parse rejects it.
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

// Same lookup order Claude Code uses: local scope, then the project's .mcp.json, then user scope.
export function findBinding(projectDir, home = homedir()) {
  if (!projectDir) return null;
  const claudeJson = readJson(join(home, '.claude.json'));
  return (
    claudeJson?.projects?.[projectDir]?.mcpServers?.['task-manager'] ??
    readJson(join(projectDir, '.mcp.json'))?.mcpServers?.['task-manager'] ??
    claudeJson?.mcpServers?.['task-manager'] ??
    null
  );
}

export function commandSignal(skill, args) {
  const name = String(skill).replace(/^\/?tm:/, '');
  return { verb: VERBS[name] ?? null, args: typeof args === 'string' ? args : '' };
}

export function parsePrompt(prompt) {
  const m = typeof prompt === 'string' ? TYPED_COMMAND.exec(prompt.trim()) : null;
  return m ? commandSignal(m[1], m[2] ?? '') : null;
}

function textOf(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text);
}

function taskFromResult(block) {
  for (const text of textOf(block.content)) {
    try {
      const task = JSON.parse(text)?.task;
      if (Number.isInteger(task?.id) && typeof task.title === 'string') return task;
    } catch {
      // Not a task-manager result.
    }
  }
  return null;
}

// Folds one parsed transcript entry into the scan state.
export function applyEntry(state, entry) {
  if (entry?.isSidechain) return;
  if (entry?.type === 'custom-title' && typeof entry.customTitle === 'string') {
    state.lastTitle = entry.customTitle;
    return;
  }
  const content = entry?.message?.content;
  if (entry?.type === 'user') {
    for (const text of textOf(content)) {
      const m = STORED_COMMAND.exec(text);
      if (m) state.signal = commandSignal(m[1], m[2] ?? '');
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type !== 'tool_result') continue;
        const task = taskFromResult(block);
        if (task) state.titles.set(task.id, task.title);
      }
    }
  } else if (entry?.type === 'assistant' && Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'tool_use' && block.name === 'Skill' && /^tm:/.test(block.input?.skill ?? '')) {
        state.signal = commandSignal(block.input.skill, block.input.args);
      }
    }
  }
}

export async function scanTranscript(path) {
  const state = { signal: null, lastTitle: null, titles: new Map() };
  if (!path) return state;
  const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!MARKERS.some((m) => line.includes(m))) continue;
      try {
        applyEntry(state, JSON.parse(line));
      } catch {
        // A torn or foreign line: skip it.
      }
    }
  } catch (err) {
    // The first prompt of a session can arrive before the transcript exists.
    if (err?.code !== 'ENOENT') throw err;
  }
  return state;
}

const clip = (text) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
};

// Which run the command names: one id, several ids, a scope, or the whole queue.
export function target(args) {
  const text = args.replace(/\s+/g, ' ').trim();
  if (text === '') return { kind: 'queue' };
  const tokens = text.split(' ');
  if (tokens.every((t) => /^#?\d+$/.test(t))) {
    const ids = tokens.map((t) => Number(t.replace('#', '')));
    return ids.length === 1 ? { kind: 'id', id: ids[0] } : { kind: 'ids', ids };
  }
  return { kind: 'scope', text };
}

export function formatTitle(verb, tgt, taskTitle) {
  switch (tgt.kind) {
    case 'queue':
      return `${verb} · queue`;
    case 'scope':
      return `${verb} · ${clip(tgt.text)}`;
    case 'ids':
      return `${verb} · ${tgt.ids.map((id) => `#${id}`).join(' ')}`;
    default:
      return taskTitle ? `#${tgt.id} ${verb} · ${clip(taskTitle)}` : `#${tgt.id} ${verb}`;
  }
}

class LookupError extends Error {}

// getById over the binding's HTTP endpoint; a stateless tools/call needs no initialize.
// Returns null when the binding can't be called (stdio, ${VAR} headers) or times out.
export async function lookupTitle(binding, id) {
  if (typeof binding?.url !== 'string') return null;
  const headers = binding.headers ?? {};
  if (Object.values(headers).some((v) => String(v).includes('${'))) return null;
  let res;
  try {
    res = await fetch(binding.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'getById', arguments: { id } } }),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError') return null;
    throw new LookupError(`getById #${id}: ${err?.message ?? err}`);
  }
  if (!res.ok) throw new LookupError(`getById #${id}: HTTP ${res.status}`);
  const text = (await res.json())?.result?.content?.[0]?.text;
  // An unknown id answers with an error payload: not a fault, just no title.
  try {
    const title = JSON.parse(text)?.task?.title;
    return typeof title === 'string' ? title : null;
  } catch {
    return null;
  }
}

export function logError(sessionId, message, dir = process.env.CLAUDE_PLUGIN_DATA || tmpdir()) {
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'session-title.log');
    appendFileSync(file, `${new Date().toISOString()} ${sessionId ?? '-'} ${String(message).replace(/\s+/g, ' ')}\n`);
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > LOG_MAX_LINES) writeFileSync(file, `${lines.slice(-LOG_KEEP_LINES).join('\n')}\n`);
  } catch {
    // Logging must never fail the hook.
  }
}

export async function computeTitle(input, projectDir, home = homedir()) {
  const binding = findBinding(projectDir, home);
  if (!binding) return null;
  const typed = parsePrompt(input.prompt);
  const state = await scanTranscript(input.transcript_path);
  // A /rename stays until the user types a new /tm command: typing one is an explicit ask.
  if (!typed && state.lastTitle !== null && !OWN_TITLE.test(state.lastTitle)) return null;
  const signal = typed ?? state.signal;
  if (!signal?.verb) return null;
  const tgt = target(signal.args);
  let taskTitle = null;
  if (tgt.kind === 'id') {
    try {
      taskTitle = await lookupTitle(binding, tgt.id);
    } catch (err) {
      logError(input.session_id, err.message);
    }
    taskTitle ??= state.titles.get(tgt.id) ?? null;
    // A flaky lookup must not downgrade a full title to the bare "#NN Verb".
    if (taskTitle === null && state.lastTitle?.startsWith(`#${tgt.id} ${signal.verb} · `)) return null;
  }
  const title = formatTitle(signal.verb, tgt, taskTitle);
  return title === state.lastTitle ? null : title;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw);
  try {
    const title = await computeTitle(input, process.env.CLAUDE_PROJECT_DIR);
    if (title) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', sessionTitle: title } }));
    }
  } catch (err) {
    logError(input.session_id, err?.stack ?? err);
  }
}

// Run only when executed as the hook, not when a test imports the helpers.
if (process.argv[1]?.endsWith('session-title.mjs')) {
  // exitCode, not process.exit(): pipe writes are async on Windows and exit() can drop the title.
  main()
    .catch((err) => logError(undefined, err?.stack ?? err))
    .finally(() => {
      process.exitCode = 0;
    });
}
