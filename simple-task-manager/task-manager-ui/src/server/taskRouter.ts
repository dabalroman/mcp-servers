// connect/express-compatible middleware router for the /api/tasks surface.
// Works as a Vite configureServer middleware and as an Express sub-app.
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTaskApi, type TaskApi } from './taskApi.js';
import { logUiCall } from '../../../mcp/callLog.js';
import { isStaleSchemaError, isValidationError } from './taskStore.js';

type Next = (err?: unknown) => void;
type Handler = (req: IncomingMessage & { body?: unknown }, res: ServerResponse, next?: Next) => void;
export type MiddlewareStack = { use: (path: string, handler: Handler) => void };

export type MountOptions = { dbPath?: string };

export function mountTaskApi(middlewareStack: MiddlewareStack, opts: MountOptions = {}): { dispose: () => void } {
  const dbPath = opts.dbPath ?? resolveDefaultDbPath();
  const api = createTaskApi({ dbPath });

  middlewareStack.use('/api/tasks', withBody(api, dispatch, { stream: true, actionOf: taskAction }));
  middlewareStack.use('/api/projects', withBody(api, dispatchProjects, { stream: false, actionOf: projectAction }));
  middlewareStack.use('/api/keys', withBody(api, dispatchKeys, { stream: false, actionOf: keyAction }));
  return { dispose: () => api.dispose() };
}

type Dispatch = typeof dispatch;

// A UI write as a call-log row (#641): the tool name, the path ids merged into
// the body as args, and the project when the route names one.
type UiAction = { tool: string; args: Record<string, unknown>; project?: string };
type ActionOf = (method: string, pathname: string, body: Record<string, unknown>) => UiAction | undefined;

function bodyProject(body: Record<string, unknown>): string | undefined {
  return typeof body.project === 'string' && body.project.trim() !== '' ? body.project.trim() : undefined;
}

function withProject(action: Omit<UiAction, 'project'>, project: string | undefined): UiAction {
  return project === undefined ? action : { ...action, project };
}

function taskAction(method: string, pathname: string, body: Record<string, unknown>): UiAction | undefined {
  const id = pathname.match(/^\/(\d+)$/)?.[1];
  const reorder = pathname.match(/^\/(\d+)\/reorder$/)?.[1];
  const project = bodyProject(body);
  if (method === 'POST' && pathname === '/') return withProject({ tool: 'ui:add', args: body }, project);
  if (method === 'PATCH' && id !== undefined) return withProject({ tool: 'ui:patch', args: { id: Number(id), ...body } }, project);
  if (method === 'POST' && reorder !== undefined) return { tool: 'ui:reorder', args: { id: Number(reorder), ...body } };
  if (method === 'DELETE' && id !== undefined) return { tool: 'ui:delete', args: { id: Number(id) } };
  return undefined;
}

function projectAction(method: string, pathname: string, body: Record<string, unknown>): UiAction | undefined {
  const segments = pathname.split('/').slice(1).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  const [project, kind, name] = segments;
  if (method === 'POST' && pathname === '/') return { tool: 'ui:createProject', args: body };
  if (project === undefined || project === '') return undefined;
  if (method === 'PATCH' && segments.length === 1) return { tool: 'ui:patchProject', args: body, project };
  if (segments.length !== 3 || name === undefined) return undefined;
  if (kind === 'repos' && method === 'PUT') return { tool: 'ui:setRepo', args: { ...body, repo: name }, project };
  if (kind === 'repos' && method === 'DELETE') return { tool: 'ui:deleteRepo', args: { repo: name }, project };
  if (kind === 'contracts' && method === 'PUT') return { tool: 'ui:setContract', args: { ...body, contract: name }, project };
  if (kind === 'contracts' && method === 'DELETE') return { tool: 'ui:deleteContract', args: { contract: name }, project };
  return undefined;
}

function keyAction(method: string, pathname: string, body: Record<string, unknown>): UiAction | undefined {
  const revoke = pathname.match(/^\/(\d+)\/revoke$/)?.[1];
  if (method === 'POST' && pathname === '/') return withProject({ tool: 'ui:createKey', args: body }, bodyProject(body));
  if (method === 'POST' && revoke !== undefined) return { tool: 'ui:revokeKey', args: { id: Number(revoke) } };
  return undefined;
}

function outcomeOf(status: number): 'ok' | 'validation_error' | 'error' {
  if (status < 400) return 'ok';
  return status < 500 ? 'validation_error' : 'error';
}

// Logged once the response is sent, so the status code says how it went.
function logWhenDone(res: ServerResponse, action: UiAction | undefined, start: number): void {
  if (action === undefined) return;
  res.once('finish', () => {
    logUiCall({ ...action, outcome: outcomeOf(res.statusCode), ms: Math.round(performance.now() - start) });
  });
}

function withBody(api: TaskApi, route: Dispatch, { stream, actionOf }: { stream: boolean; actionOf: ActionOf }): Handler {
  return (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    // SSE stream — must come before the JSON body check
    if (stream && method === 'GET' && pathname === '/stream') {
      return api.stream(req, res);
    }

    if (method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE') {
      const start = performance.now();
      const write = () => {
        const body = req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        logWhenDone(res, actionOf(method, pathname, body), start);
        void route(req, res, next, pathname, method, api);
      };
      if (req.body !== undefined) return write();

      let raw = '';
      req.on('data', (c: Buffer | string) => { raw += c; });
      req.on('end', () => {
        try { req.body = raw ? JSON.parse(raw) : {}; } catch { req.body = {}; }
        write();
      });
      return;
    }

    void route(req, res, next, pathname, method, api);
  };
}

async function dispatchProjects(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
  next: Next | undefined,
  pathname: string,
  method: string,
  api: TaskApi,
): Promise<void> {
  const projectMatch = pathname.match(/^\/([^/]+)$/);
  const reposMatch = pathname.match(/^\/([^/]+)\/repos$/);
  const repoMatch = pathname.match(/^\/([^/]+)\/repos\/([^/]+)$/);
  const contractMatch = pathname.match(/^\/([^/]+)\/contracts\/([^/]+)$/);
  const body = (req.body ?? {}) as Record<string, unknown>;
  let result: unknown;
  try {
    if (method === 'GET' && reposMatch) {
      result = api.repos(decodeURIComponent(reposMatch[1]!));
    } else if (method === 'PUT' && repoMatch) {
      result = await api.setRepo(decodeURIComponent(repoMatch[1]!), decodeURIComponent(repoMatch[2]!), withoutKey(body, 'id'));
    } else if (method === 'DELETE' && repoMatch) {
      if (!(await api.deleteRepo(decodeURIComponent(repoMatch[1]!), decodeURIComponent(repoMatch[2]!)))) return sendNotFound(res, 'repo not found');
      result = { ok: true };
    } else if (method === 'PUT' && contractMatch) {
      result = await api.setContract(decodeURIComponent(contractMatch[1]!), decodeURIComponent(contractMatch[2]!), withoutKey(body, 'name'));
    } else if (method === 'DELETE' && contractMatch) {
      if (!(await api.deleteContract(decodeURIComponent(contractMatch[1]!), decodeURIComponent(contractMatch[2]!)))) return sendNotFound(res, 'contract not found');
      result = { ok: true };
    } else if (method === 'GET' && pathname === '/') {
      result = api.projects();
    } else if (method === 'POST' && pathname === '/') {
      result = await api.createProject(req.body as { name?: unknown; description?: unknown });
    } else if (method === 'PATCH' && projectMatch) {
      result = await api.updateProject(decodeURIComponent(projectMatch[1]!), req.body as { name?: unknown; trackPrs?: unknown; description?: unknown });
    } else {
      if (next) return next();
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
  } catch (err: unknown) {
    return sendError(res, err);
  }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(result));
}

// Keys for /mcp. The plaintext key is only in the POST response; list rows
// carry no hash. The UI is unauthenticated on the LAN by decision, so anyone
// who can open it can mint a key.
async function dispatchKeys(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
  next: Next | undefined,
  pathname: string,
  method: string,
  api: TaskApi,
): Promise<void> {
  const revokeMatch = pathname.match(/^\/(\d+)\/revoke$/);
  let result: unknown;
  try {
    if (method === 'GET' && pathname === '/') {
      result = api.keys();
    } else if (method === 'POST' && pathname === '/') {
      result = await api.createKey(req.body as { label?: unknown; project?: unknown });
    } else if (method === 'POST' && revokeMatch) {
      result = await api.revokeKey(parseInt(revokeMatch[1]!, 10));
      if (result === null) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'key not found' }));
        return;
      }
    } else {
      if (next) return next();
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
  } catch (err: unknown) {
    return sendError(res, err);
  }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(result));
}

// The URL segment is the key; a body copy of it must not rename the entry.
function withoutKey(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _key, ...rest } = body;
  return rest;
}

function sendNotFound(res: ServerResponse, error: string): void {
  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error }));
}

function sendError(res: ServerResponse, err: unknown): void {
  const e = err as Error;
  console.error('[task-api]', e);
  res.statusCode = 500;
  // URIError: a malformed %-escape in a path segment is the client's fault.
  if (isValidationError(err) || err instanceof URIError) res.statusCode = 400;
  else if (isStaleSchemaError(err)) res.statusCode = 409;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: e.message }));
}

async function dispatch(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
  next: Next | undefined,
  pathname: string,
  method: string,
  api: TaskApi,
): Promise<void> {
  const idMatch = pathname.match(/^\/(\d+)$/);
  const id = idMatch ? parseInt(idMatch[1]!, 10) : null;
  const reorderMatch = pathname.match(/^\/(\d+)\/reorder$/);

  try {
    let result: unknown;

    if (method === 'GET' && pathname === '/') {
      result = api.list();
    } else if (method === 'POST' && pathname === '/') {
      result = await api.add(req.body as Parameters<TaskApi['add']>[0]);
    } else if (method === 'PATCH' && id !== null) {
      result = await api.patch(id, req.body as Parameters<TaskApi['patch']>[1]);
    } else if (method === 'POST' && reorderMatch) {
      result = await api.reorder(parseInt(reorderMatch[1]!, 10), req.body as { order?: unknown });
    } else if (method === 'DELETE' && id !== null) {
      result = await api.remove(id);
    } else {
      if (next) return next();
      res.statusCode = 404;
      res.end('Not found');
      return;
    }

    const body = JSON.stringify(result);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(body);
  } catch (err: unknown) {
    sendError(res, err);
  }
}

function resolveDefaultDbPath(): string {
  if (process.env.TASKS_DB) return path.resolve(process.env.TASKS_DB);
  // Fall back to the cwd of the process — matches MCP behaviour.
  return path.resolve(process.cwd(), 'tasks.db');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Re-export so server.ts can find the static-assets directory.
export const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');
