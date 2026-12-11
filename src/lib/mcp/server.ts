/**
 * Remote MCP endpoint — https://patapim.ai/mcp (Streamable HTTP, stateless).
 *
 * Lets AI apps (ChatGPT, Claude.ai, any MCP client) reach the terminals of the
 * signed-in user's own computers. This worker owns OAuth and computer routing;
 * the tool catalog and the tool implementations live in the desktop app
 * (src/main/mcpBridge.js), reached through bridge.ts. So new tools ship with
 * an app release and need no site deploy.
 *
 * tools/list is answered from, in order: a reachable computer (live), the
 * account's last known catalog (KV), the catalog baked in at build time —
 * AI apps snapshot the tool list when the connector is added, which must work
 * even if every computer is asleep at that moment.
 */

import defaultCatalog from './defaultCatalog.json';
import { SCOPE, CORS_HEADERS, issuerFor, json, verifyAccessToken, type McpEnv, type McpPrincipal } from './oauth';
import { listComputers, reachable, callComputer, type Computer } from './bridge';
import { loadIndex, renderIndex } from './deviceIndex';

const SERVER_VERSION = '1.0.0';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LIST_TIMEOUT_MS = 6000;
const CALL_TIMEOUT_MS = 55000;
/** Read-only tools answered by every reachable computer when none is named. */
const FAN_OUT_TOOLS = new Set(['get_overview', 'list_projects']);

const INSTRUCTIONS = [
  'PATAPIM is the user\'s desktop cockpit for AI coding agents (Claude Code, Codex and others) running in terminals on their own computers.',
  'Call get_overview first to see the terminals and what each agent is doing. Use read_terminal to read an agent\'s output, send_to_terminal to give it a request or answer its question, then wait_for_terminal for the result.',
  'Prefer continuing in a terminal that already has the context over start_agent.',
  'If the user has several computers online, pass `computer` (names come from list_computers).',
  'To find where something lives across ALL of the user computers — including ones that are asleep or off — call get_index (optionally with a search query): it is the map of every project and terminal on every machine. Then use the live tools on the computer it points to.',
].join(' ');

const COMPUTER_PARAM = {
  type: 'string',
  description: 'Which of the user\'s computers to use (a name from list_computers). Omit it when only one computer is online.',
};

const SECURITY = [{ type: 'oauth2', scopes: [SCOPE] }];

const LIST_COMPUTERS_TOOL = {
  name: 'list_computers',
  title: 'List computers',
  description: 'Lists the computers linked to the user\'s PATAPIM account and whether each one is online and reachable right now. Use a name from here as the `computer` argument of the other tools when more than one is online.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { title: 'List computers', readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  securitySchemes: SECURITY,
};

const GET_INDEX_TOOL = {
  name: 'get_index',
  title: 'Index of all computers',
  description: 'The map of everything in PATAPIM across ALL of the user computers, including ones that are asleep or off: every project (folder) with its path, its terminals (which AI agent, state, last request it was given, when it was last active) and its open tasks. Answered from a snapshot each computer publishes every few minutes, so it works when a computer cannot be reached. Use it to find which computer and project something lives in, then use the live tools there. Pass `query` to search instead of listing everything.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Only show projects where the project name or path, a terminal name, a last request or a task contains all of these words.' },
      computer: { type: 'string', description: 'Only show this computer (a name from list_computers).' },
    },
    additionalProperties: false,
  },
  annotations: { title: 'Index of all computers', readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  securitySchemes: SECURITY,
};

/** Tools answered by this worker itself, with no computer involved. */
const SITE_TOOLS = [LIST_COMPUTERS_TOOL, GET_INDEX_TOOL];

type Ctx = { waitUntil(p: Promise<unknown>): void };

// ── Tool catalog ────────────────────────────────────────────────────────────

function decorate(tool: any): any {
  const schema = tool && tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object' };
  return {
    ...tool,
    inputSchema: { ...schema, type: 'object', properties: { ...(schema.properties || {}), computer: COMPUTER_PARAM } },
    securitySchemes: SECURITY,
  };
}

async function loadCatalog(env: McpEnv, ctx: Ctx, principal: McpPrincipal, live: Computer[]): Promise<any[]> {
  const cacheKey = `mcp-tools:${principal.googleId}`;
  for (const computer of live.slice(0, 2)) {
    const res = await callComputer(computer, principal, 'tools/list', null, LIST_TIMEOUT_MS);
    if (res.ok && Array.isArray(res.result?.tools) && res.result.tools.length) {
      const version = String(res.result.catalogVersion || '');
      ctx.waitUntil((async () => {
        const cached = await env.LICENSES.get(cacheKey, 'json') as { version?: string } | null;
        if (!cached || cached.version !== version) {
          await env.LICENSES.put(cacheKey, JSON.stringify({ version, tools: res.result.tools }));
        }
      })().catch(() => {}));
      return res.result.tools;
    }
  }
  const cached = await env.LICENSES.get(cacheKey, 'json') as { tools?: any[] } | null;
  if (cached && Array.isArray(cached.tools) && cached.tools.length) return cached.tools;
  return (defaultCatalog as { tools: any[] }).tools;
}

// ── Tool calls ──────────────────────────────────────────────────────────────

function text(message: string, isError = false) {
  return { content: [{ type: 'text', text: message }], ...(isError ? { isError: true } : {}) };
}

function ago(iso: string | null): string {
  if (!iso) return 'never seen';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 90) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function describeComputers(computers: Computer[]): string {
  if (!computers.length) {
    return 'No computers are linked to this PATAPIM account yet. Install PATAPIM from https://patapim.ai/download on a computer and sign in with this account.';
  }
  const lines = computers.map((c) => {
    const version = c.appVersion ? ` (PATAPIM ${c.appVersion}${c.platform ? `, ${c.platform}` : ''})` : '';
    let status: string;
    if (!c.online) status = `offline, last seen ${ago(c.lastSeen)}`;
    else if (c.mcpBridge === true) status = 'online, ready';
    else if (c.mcpBridge === false) status = 'online, but AI app connections are turned off there (PATAPIM → Preferences → Local API)';
    else status = 'online, but its PATAPIM is too old for AI app connections — update it';
    return `- ${c.name} — ${status}${version}`;
  });
  return `Computers on this PATAPIM account:\n${lines.join('\n')}`;
}

function whyNoneReachable(computers: Computer[]): string {
  if (!computers.length) return describeComputers(computers);
  return `None of the user's computers can be reached right now.\n${describeComputers(computers)}`;
}

async function callTool(env: McpEnv, principal: McpPrincipal, params: any): Promise<unknown> {
  const name = String(params?.name || '');
  const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
    ? { ...params.arguments }
    : {};
  const computers = await listComputers(env, principal.googleId);
  if (name === 'list_computers') return text(describeComputers(computers));
  if (name === 'get_index') {
    const entries = await Promise.all(computers.map(async (computer) => ({ computer, index: await loadIndex(env, computer.token) })));
    return text(renderIndex(entries, {
      query: typeof args.query === 'string' ? args.query : '',
      computer: typeof args.computer === 'string' ? args.computer : '',
    }));
  }

  const wanted = typeof args.computer === 'string' ? args.computer.trim() : '';
  delete args.computer;
  const live = reachable(computers);
  const forward = (c: Computer) => callComputer(c, principal, 'tools/call', { name, arguments: args }, CALL_TIMEOUT_MS);

  if (wanted) {
    const target = computers.find((c) => c.name.trim().toLowerCase() === wanted.toLowerCase());
    if (!target) return text(`No computer named "${wanted}".\n${describeComputers(computers)}`, true);
    if (!target.online || target.mcpBridge !== true) return text(`${target.name} cannot be reached right now.\n${describeComputers(computers)}`, true);
    const res = await forward(target);
    return res.ok ? res.result : text(res.message, true);
  }

  if (!live.length) return text(whyNoneReachable(computers), true);
  if (live.length === 1) {
    const res = await forward(live[0]);
    return res.ok ? res.result : text(res.message, true);
  }

  if (FAN_OUT_TOOLS.has(name)) {
    const results = await Promise.all(live.map(async (c) => ({ c, res: await forward(c) })));
    const parts = results.map(({ c, res }) => {
      if (!res.ok) return `# ${c.name}\n${res.message}`;
      const body = Array.isArray(res.result?.content)
        ? res.result.content.filter((x: any) => x && x.type === 'text').map((x: any) => x.text).join('\n')
        : '';
      return `# ${c.name}\n${body}`;
    });
    parts.push('Several computers are online: pass `computer` to the other tools to choose one.');
    return text(parts.join('\n\n'));
  }
  return text(
    `Several of the user's computers are online (${live.map((c) => c.name).join(', ')}). Call ${name} again with \`computer\` set to one of them.`,
    true,
  );
}

// ── JSON-RPC ────────────────────────────────────────────────────────────────

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

async function handleMessage(msg: any, env: McpEnv, ctx: Ctx, principal: McpPrincipal): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(msg?.id, -32600, 'Invalid Request');
  if (typeof msg.method !== 'string') return null; // a response from the client — nothing to answer
  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) return null;

  try {
    switch (msg.method) {
      case 'initialize': {
        const requested = String(msg.params?.protocolVersion || '');
        return rpcResult(msg.id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'patapim', title: 'PATAPIM', version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return rpcResult(msg.id, {});
      case 'tools/list': {
        const computers = await listComputers(env, principal.googleId);
        const tools = await loadCatalog(env, ctx, principal, reachable(computers));
        return rpcResult(msg.id, { tools: [...SITE_TOOLS, ...tools.map(decorate)] });
      }
      case 'tools/call':
        return rpcResult(msg.id, await callTool(env, principal, msg.params));
      default:
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (err: any) {
    console.error('[mcp] request failed', msg.method, err);
    return rpcError(msg.id, -32603, 'Internal error');
  }
}

// ── HTTP ────────────────────────────────────────────────────────────────────

function unauthorized(issuer: string, hadToken: boolean): Response {
  const challenge = [
    ...(hadToken ? ['error="invalid_token"', 'error_description="The access token is invalid or expired"'] : []),
    `resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
    `scope="${SCOPE}"`,
  ].join(', ');
  return json(
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Authentication required' } },
    401,
    { 'WWW-Authenticate': `Bearer ${challenge}` },
  );
}

export async function handleMcp(request: Request, env: McpEnv, ctx: Ctx): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  const issuer = issuerFor(env);
  const auth = request.headers.get('authorization') || '';
  const token = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
  const principal = await verifyAccessToken(env, issuer, token);
  if (!principal) return unauthorized(issuer, !!token);

  if (request.method !== 'POST') {
    // No server-initiated stream and no sessions: only POST is offered.
    return json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed' } }, 405, { Allow: 'POST, OPTIONS' });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400);
  }

  if (Array.isArray(payload)) {
    if (!payload.length) return json(rpcError(null, -32600, 'Invalid Request'), 400);
    const replies = (await Promise.all(payload.map((m) => handleMessage(m, env, ctx, principal)))).filter(Boolean);
    return replies.length ? json(replies) : new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  const reply = await handleMessage(payload, env, ctx, principal);
  return reply ? json(reply) : new Response(null, { status: 202, headers: CORS_HEADERS });
}
