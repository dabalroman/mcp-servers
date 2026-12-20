import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { PACKAGE_DIR } from '../packageDir.js';
import type { Store } from '../tasks.js';

// Event log of every tool call (#598): one JSON line per call in a daily file
// under <package>/task-logs/, so how agents actually use the tools can be
// replayed. Hooked on the transport, not the tool callbacks: the SDK rejects
// schema-invalid args before a callback runs, and those calls are the point.

// String args kept verbatim: enum values and identifiers. Every other string
// is free text and is logged as its length only.
const VERBATIM_KEYS = new Set(['status', 'type', 'priority', 'relation', 'field', 'project', 'scope', 'repo', 'touches', 'contract', 'position']);
const ERROR_MAX = 500;
// McpError(InvalidParams) text: schema rejection or unknown tool.
const INVALID_PARAMS = `MCP error ${ErrorCode.InvalidParams}`;

let dir = resolve(PACKAGE_DIR, 'task-logs');
let dirReady = false;
let lastWriteError: string | undefined;
const seqBySession = new Map<string, number>();
// MCP session -> Claude session, learnt from plugin tags (`_client`), so untagged
// agent calls on the same connection get the Claude session too. Process-wide:
// HTTP builds a server per request. Lost on restart until the next tagged call.
const claudeSessionByMcp = new Map<string, string>();
const CLAUDE_SESSION_CAP = 1000;
const CLAUDE_SESSION_MAX = 100;
const PLUGIN_CLIENTS = new Set(['task-watch', 'active-model', 'pr-watch']);
// Claude Code puts its tool_use id on every tools/call; plugin calls get this prefix.
const TOOL_USE_ID_META = 'claudecode/toolUseId';
const PLUGIN_TOOL_USE_PREFIX = 'toolu_plugin_';

/** Tests only: point the log at a temp dir and reset the write state. */
export function setCallLogDir(path: string): void {
  dir = path;
  dirReady = false;
  lastWriteError = undefined;
}

export function callLogFile(now: Date = new Date()): string {
  return join(dir, `${now.toISOString().slice(0, 10)}.jsonl`);
}

export function redactArgs(value: unknown, key?: string): unknown {
  if (typeof value === 'string') return key !== undefined && VERBATIM_KEYS.has(key) ? value : `<${value.length} chars>`;
  if (Array.isArray(value)) return value.map((v) => redactArgs(v, key));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactArgs(v, k)]));
  }
  return value;
}

export type ProjectSource = 'arg' | 'header' | 'key' | 'env' | 'fallback' | 'ui';
export type CallClient = 'agent' | 'task-watch' | 'active-model' | 'pr-watch' | 'plugin' | 'ui' | 'unknown';

export type CallLogLine = {
  ts: string;
  session: string;
  claudeSession?: string;
  seq: number;
  client: CallClient;
  toolUseId?: string;
  // Absent only on UI rows whose route names no project.
  project?: string;
  projectSource: ProjectSource;
  transport: 'stdio' | 'http' | 'ui';
  tool: string;
  args: unknown;
  from?: string;
  outcome: 'ok' | 'validation_error' | 'error';
  error?: string;
  ms: number;
};

// One appendFileSync per line: O_APPEND + a single write keeps lines from
// concurrent processes (stdio sessions, the pm2 server) from interleaving.
// Never throws: logging must not break a call.
export function appendCallLog(line: CallLogLine): void {
  try {
    if (!dirReady) {
      mkdirSync(dir, { recursive: true });
      dirReady = true;
    }
    appendFileSync(callLogFile(new Date(line.ts)), `${JSON.stringify(line)}\n`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (lastWriteError === undefined) process.stderr.write(`[simple-task-manager] call log write failed: ${msg}\n`);
    lastWriteError = `${new Date().toISOString()} ${msg}`;
  }
}

export function callLogState(): { file: string; lines: number; lastWriteError?: string } {
  const file = callLogFile();
  let lines = 0;
  try {
    const body = readFileSync(file, 'utf-8');
    for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) lines++;
  } catch { /* no calls logged today */ }
  return lastWriteError === undefined ? { file, lines } : { file, lines, lastWriteError };
}

function nextSeq(session: string): number {
  const seq = (seqBySession.get(session) ?? 0) + 1;
  seqBySession.set(session, seq);
  return seq;
}

function currentStatus(store: Store, args: unknown): string | undefined {
  const id = Number((args as { id?: unknown } | undefined)?.id);
  if (!Number.isInteger(id) || id <= 0) return undefined;
  try {
    return store.getById(id)?.status;
  } catch {
    return undefined;
  }
}

function outcomeOf(msg: JSONRPCMessage): Pick<CallLogLine, 'outcome' | 'error'> {
  if ('error' in msg) return { outcome: 'error', error: msg.error.message.slice(0, ERROR_MAX) };
  if (!('result' in msg) || msg.result.isError !== true) return { outcome: 'ok' };
  const content = msg.result.content as { type?: string; text?: string }[] | undefined;
  const text = content?.find((c) => c.type === 'text')?.text ?? '';
  return { outcome: text.includes(INVALID_PARAMS) ? 'validation_error' : 'error', error: text.slice(0, ERROR_MAX) };
}

export type CallLogMeta = { store: Store; session: string; project: string; projectSource: 'header' | 'key' | 'env' | 'fallback'; transport: 'stdio' | 'http' };

type Identity = { client: CallClient; claudeSession?: string; toolUseId?: string };

function rememberClaudeSession(mcpSession: string, claudeSession: string): void {
  if (mcpSession === 'unknown') return;
  claudeSessionByMcp.delete(mcpSession);
  claudeSessionByMcp.set(mcpSession, claudeSession);
  if (claudeSessionByMcp.size > CLAUDE_SESSION_CAP) {
    const oldest = claudeSessionByMcp.keys().next().value;
    if (oldest !== undefined) claudeSessionByMcp.delete(oldest);
  }
}

// Plugins tag their calls with an undeclared `_client: { name, session }` arg
// (the SDK strips it before the handler); everything else is told apart by
// Claude Code's tool_use id: a real one is the agent, toolu_plugin_ a plugin.
function clientOf(toolUseId: string | undefined): CallClient {
  if (toolUseId === undefined) return 'unknown';
  return toolUseId.startsWith(PLUGIN_TOOL_USE_PREFIX) ? 'plugin' : 'agent';
}

export function identify(mcpSession: string, args: unknown, meta: unknown): Identity {
  const rawId = (meta as Record<string, unknown> | undefined)?.[TOOL_USE_ID_META];
  const toolUseId = typeof rawId === 'string' && rawId !== '' ? rawId : undefined;
  const tag = (args as { _client?: unknown } | undefined)?._client;
  let client: CallClient | undefined;
  let tagged: string | undefined;
  if (tag !== null && typeof tag === 'object') {
    const { name, session } = tag as { name?: unknown; session?: unknown };
    if (typeof name === 'string' && PLUGIN_CLIENTS.has(name)) client = name as CallClient;
    if (typeof session === 'string' && session !== '' && session.length <= CLAUDE_SESSION_MAX) {
      tagged = session;
      rememberClaudeSession(mcpSession, session);
    }
  }
  client ??= clientOf(toolUseId);
  const claudeSession = tagged ?? claudeSessionByMcp.get(mcpSession);
  return {
    client,
    ...(claudeSession === undefined ? {} : { claudeSession }),
    ...(client === 'agent' && toolUseId !== undefined ? { toolUseId } : {}),
  };
}

function withoutTag(args: unknown): unknown {
  if (args === null || typeof args !== 'object' || Array.isArray(args) || !('_client' in args)) return args;
  const { _client: _, ...rest } = args as Record<string, unknown>;
  return rest;
}

function argProject(args: unknown): string | undefined {
  const raw = (args as { project?: unknown } | undefined)?.project;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed === '' ? undefined : trimmed;
}

type Pending = Identity & { ts: string; start: number; tool: string; args: unknown; from?: string; project: string; projectSource: ProjectSource };

/** Wraps a connected transport (call after server.connect) so each tools/call request and its response become one log line. */
export function attachCallLog(transport: Transport, meta: CallLogMeta): void {
  const pending = new Map<string | number, Pending>();

  const receive = transport.onmessage;
  transport.onmessage = (msg, extra) => {
    if ('method' in msg && msg.method === 'tools/call' && 'id' in msg) {
      const params = msg.params as { name?: unknown; arguments?: unknown; _meta?: unknown } | undefined;
      const tool = typeof params?.name === 'string' ? params.name : '';
      const args = params?.arguments ?? {};
      const explicit = argProject(args);
      const entry: Pending = {
        ts: new Date().toISOString(),
        start: performance.now(),
        tool,
        args: redactArgs(withoutTag(args)),
        project: explicit ?? meta.project,
        projectSource: explicit === undefined ? meta.projectSource : 'arg',
        ...identify(meta.session, args, params?._meta),
      };
      if (tool === 'setStatus') entry.from = currentStatus(meta.store, params?.arguments);
      pending.set(msg.id, entry);
    }
    receive?.(msg, extra);
  };

  const send = transport.send.bind(transport);
  transport.send = async (msg, options) => {
    const id = 'id' in msg && !('method' in msg) && msg.id !== null ? msg.id : undefined;
    const call = id === undefined ? undefined : pending.get(id);
    if (call && id !== undefined) {
      pending.delete(id);
      appendCallLog({
        ts: call.ts,
        session: meta.session,
        ...(call.claudeSession === undefined ? {} : { claudeSession: call.claudeSession }),
        seq: nextSeq(meta.session),
        client: call.client,
        ...(call.toolUseId === undefined ? {} : { toolUseId: call.toolUseId }),
        project: call.project,
        projectSource: call.projectSource,
        transport: meta.transport,
        tool: call.tool,
        args: call.args,
        ...(call.from === undefined ? {} : { from: call.from }),
        ...outcomeOf(msg),
        ms: Math.round(performance.now() - call.start),
      });
    }
    return send(msg, options);
  };
}

export type UiCall = { tool: string; args: unknown; project?: string; outcome: CallLogLine['outcome']; error?: string; ms: number };

/** One line for a task-UI write (#641): the UI's REST API bypasses MCP. */
export function logUiCall(call: UiCall): void {
  appendCallLog({
    ts: new Date().toISOString(),
    session: 'ui',
    seq: nextSeq('ui'),
    client: 'ui',
    ...(call.project === undefined ? {} : { project: call.project }),
    projectSource: 'ui',
    transport: 'ui',
    tool: call.tool,
    args: redactArgs(call.args),
    outcome: call.outcome,
    ...(call.error === undefined ? {} : { error: call.error.slice(0, ERROR_MAX) }),
    ms: call.ms,
  });
}
