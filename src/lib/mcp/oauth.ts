/**
 * OAuth 2.1 authorization server for the remote MCP endpoint (patapim.ai/mcp).
 *
 * AI apps (ChatGPT, Claude.ai, any MCP client) connect as PUBLIC clients:
 * dynamic client registration (RFC 7591) → authorization code + PKCE S256 →
 * access token (1 h) + rotating refresh token. The user signs in with their
 * normal PATAPIM account on /oauth/authorize and approves the app there.
 *
 * Storage (LICENSES KV unless noted):
 *   mcp-client:<client_id>   registered client (30-day TTL until first grant)
 *   mcp-grant:<gid>          one approved app for one user — deleting it revokes
 *   mcp-grants:<googleId>    the user's grant ids (for the account page)
 *   SESSIONS mcp-code-used:<jti>   replay marker for authorization codes
 *
 * Authorization codes and access tokens are self-verifying signed blobs (see
 * crypto.ts): the code is written at the user's POP and redeemed seconds later
 * from the AI vendor's servers at another POP, exactly the window in which a
 * KV-stored code is not visible yet. Revocation still works because every
 * access-token check reads the grant.
 */

import { signBlob, verifyBlob, sha256B64url, randomId, nowSec } from './crypto';

export const SCOPE = 'patapim';
export const ACCESS_TTL = 3600;
export const CODE_TTL = 300;
const CLIENT_UNBOUND_TTL = 30 * 24 * 3600;
const MAX_GRANTS_PER_USER = 30;
const REGISTRATIONS_PER_HOUR = 40;

export interface McpEnv {
  LICENSES: KVNamespace;
  SESSIONS: KVNamespace;
  SITE_URL: string;
  MCP_OAUTH_SECRET?: string;
}

export interface McpClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  client_uri?: string;
  created_at: number;
  bound?: boolean;
}

export interface McpGrant {
  gid: string;
  googleId: string;
  email: string;
  clientId: string;
  clientName: string;
  scope: string;
  resource: string;
  createdAt: string;
  lastUsedAt: string;
  /** sha256 of the current refresh secret. */
  rt: string;
  /** sha256 of the one before it — still accepted, see rotateAndIssue. */
  prevRt: string | null;
}

export interface McpPrincipal {
  googleId: string;
  email: string;
  clientId: string;
  clientName: string;
  gid: string;
}

interface CodePayload {
  cid: string; ru: string; cc: string; sub: string; email: string;
  res: string; scope: string; jti: string; exp: number;
}

interface AccessPayload {
  sub: string; email: string; cid: string; gid: string; aud: string; scope: string; iat: number; exp: number;
}

export class OAuthError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

// ── Basics ──────────────────────────────────────────────────────────────────

/**
 * Canonical issuer — always the configured SITE_URL, never derived from the
 * request: the issuer, the resource id and every advertised endpoint must be
 * one stable origin whichever hostname served the request (apex or www).
 * For local testing: `wrangler dev --var SITE_URL:http://localhost:8788`.
 */
export function issuerFor(env: McpEnv): string {
  return (env.SITE_URL || 'https://patapim.ai').replace(/\/+$/, '');
}

export function resourceFor(issuer: string): string {
  return `${issuer}/mcp`;
}

function secret(env: McpEnv, context: string): string {
  if (!env.MCP_OAUTH_SECRET) throw new OAuthError('server_error', 'MCP_OAUTH_SECRET is not configured', 500);
  return `${env.MCP_OAUTH_SECRET}:${context}`;
}

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
  'Access-Control-Max-Age': '86400',
};

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...extra },
  });
}

function oauthErrorResponse(err: unknown): Response {
  if (err instanceof OAuthError) {
    return json({ error: err.code, error_description: err.message }, err.status);
  }
  console.error('[mcp-oauth] unexpected error', err);
  return json({ error: 'server_error', error_description: 'Unexpected error' }, 500);
}

function cleanText(value: unknown, max: number): string {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

// ── Redirect URIs ───────────────────────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:']);

export function isAllowedRedirectUri(uri: unknown): boolean {
  if (typeof uri !== 'string' || !uri || uri.length > 600) return false;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (FORBIDDEN_SCHEMES.has(u.protocol)) return false;
  // Plain http only for loopback (native apps, RFC 8252); anything else must
  // be https or a private-use scheme of a native client (cursor://, vscode://).
  if (u.protocol === 'http:') return LOOPBACK_HOSTS.has(u.hostname);
  return true;
}

/** Exact match — except loopback URIs, which may use any port (RFC 8252 §7.3). */
export function redirectUriMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  try {
    const a = new URL(registered);
    const b = new URL(presented);
    if (a.protocol !== 'http:' || b.protocol !== 'http:') return false;
    if (!LOOPBACK_HOSTS.has(a.hostname) || !LOOPBACK_HOSTS.has(b.hostname)) return false;
    return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

export function withParams(uri: string, params: Record<string, string>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== '') u.searchParams.set(k, v);
  }
  return u.toString();
}

// ── Discovery metadata ──────────────────────────────────────────────────────

export function protectedResourceMetadata(issuer: string): Response {
  return json({
    resource: resourceFor(issuer),
    authorization_servers: [issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'PATAPIM',
    resource_documentation: `${issuer}/docs/extensibility/remote-mcp`,
  }, 200, { 'Cache-Control': 'public, max-age=3600' });
}

export function authorizationServerMetadata(issuer: string): Response {
  return json({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${issuer}/docs/extensibility/remote-mcp`,
  }, 200, { 'Cache-Control': 'public, max-age=3600' });
}

// ── Clients (dynamic registration) ──────────────────────────────────────────

export async function getClient(env: McpEnv, clientId: string): Promise<McpClient | null> {
  if (!clientId || clientId.length > 200) return null;
  const raw = await env.LICENSES.get(`mcp-client:${clientId}`);
  if (!raw) return null;
  try { return JSON.parse(raw) as McpClient; } catch { return null; }
}

export async function handleRegister(request: Request, env: McpEnv): Promise<Response> {
  try {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const bucket = `mcp-reg-rl:${ip}:${Math.floor(Date.now() / 3600000)}`;
    const used = parseInt((await env.SESSIONS.get(bucket)) || '0', 10) || 0;
    if (used >= REGISTRATIONS_PER_HOUR) {
      throw new OAuthError('temporarily_unavailable', 'Too many client registrations from this address', 429);
    }

    let body: Record<string, unknown> | null = null;
    try { body = await request.json(); } catch { /* handled below */ }
    if (!body || typeof body !== 'object') throw new OAuthError('invalid_client_metadata', 'Body must be a JSON object');

    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(isAllowedRedirectUri)) {
      throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be 1-10 https, loopback or app-scheme URIs');
    }
    const method = body.token_endpoint_auth_method;
    if (method !== undefined && method !== 'none') {
      throw new OAuthError('invalid_client_metadata', 'Only public clients are supported (token_endpoint_auth_method "none")');
    }

    const client: McpClient = {
      client_id: `mcpc_${randomId(18)}`,
      client_name: cleanText(body.client_name, 80) || 'MCP client',
      redirect_uris: uris as string[],
      created_at: nowSec(),
    };
    const clientUri = cleanText(body.client_uri, 300);
    if (clientUri && /^https:\/\//.test(clientUri)) client.client_uri = clientUri;

    await Promise.all([
      env.LICENSES.put(`mcp-client:${client.client_id}`, JSON.stringify(client), { expirationTtl: CLIENT_UNBOUND_TTL }),
      env.SESSIONS.put(bucket, String(used + 1), { expirationTtl: 3600 }),
    ]);

    return json({
      client_id: client.client_id,
      client_id_issued_at: client.created_at,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPE,
    }, 201);
  } catch (err) {
    return oauthErrorResponse(err);
  }
}

// ── Authorization request (used by the /oauth/authorize page) ───────────────

export interface AuthorizeRequest {
  client: McpClient;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource: string;
}

export type AuthorizeCheck =
  | { ok: true; req: AuthorizeRequest }
  /** Cannot trust the redirect URI: show an error page, never redirect. */
  | { ok: false; fatal: true; message: string }
  /** Report the error back to the client's redirect URI. */
  | { ok: false; fatal: false; redirect: string };

export async function parseAuthorizeRequest(env: McpEnv, issuer: string, params: URLSearchParams): Promise<AuthorizeCheck> {
  const client = await getClient(env, params.get('client_id') || '');
  if (!client) {
    return { ok: false, fatal: true, message: 'This app is not registered with PATAPIM (unknown client_id). Remove the connector in the app and add it again.' };
  }
  const presented = params.get('redirect_uri') || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
  if (!presented || !client.redirect_uris.some((r) => redirectUriMatches(r, presented))) {
    return { ok: false, fatal: true, message: 'The app sent a redirect address it did not register (redirect_uri mismatch).' };
  }
  const state = params.get('state') || '';
  const fail = (error: string, description: string): AuthorizeCheck => ({
    ok: false,
    fatal: false,
    redirect: withParams(presented, { error, error_description: description, state, iss: issuer }),
  });

  if (params.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported');
  const codeChallenge = params.get('code_challenge') || '';
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || params.get('code_challenge_method') !== 'S256') {
    return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
  }
  // RFC 8707 resource indicator: must be this server. Tokens are always issued
  // for the canonical resource.
  const resource = params.get('resource');
  if (resource) {
    let sameOrigin = false;
    try { sameOrigin = new URL(resource).origin === new URL(issuer).origin; } catch { /* malformed */ }
    if (!sameOrigin) return fail('invalid_target', 'Unknown resource');
  }
  return { ok: true, req: { client, redirectUri: presented, state, codeChallenge, resource: resourceFor(issuer) } };
}

/** CSRF token for the consent form, bound to the session and to this exact request. */
export async function consentCsrf(env: McpEnv, sessionId: string, req: AuthorizeRequest): Promise<string> {
  return sha256B64url([secret(env, 'csrf'), sessionId, req.client.client_id, req.redirectUri, req.state, req.codeChallenge].join('|'));
}

export async function mintAuthorizationCode(env: McpEnv, req: AuthorizeRequest, user: { googleId: string; email: string }): Promise<string> {
  const payload: CodePayload = {
    cid: req.client.client_id,
    ru: req.redirectUri,
    cc: req.codeChallenge,
    sub: user.googleId,
    email: user.email,
    res: req.resource,
    scope: SCOPE,
    jti: randomId(16),
    exp: nowSec() + CODE_TTL,
  };
  return signBlob('pc1', secret(env, 'code'), payload);
}

// ── Grants ──────────────────────────────────────────────────────────────────

async function readGrantIds(env: McpEnv, googleId: string): Promise<string[]> {
  const raw = await env.LICENSES.get(`mcp-grants:${googleId}`);
  if (!raw) return [];
  try {
    const ids = JSON.parse(raw);
    return Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function getGrant(env: McpEnv, gid: string): Promise<McpGrant | null> {
  const raw = await env.LICENSES.get(`mcp-grant:${gid}`);
  if (!raw) return null;
  try { return JSON.parse(raw) as McpGrant; } catch { return null; }
}

export async function listGrants(env: McpEnv, googleId: string): Promise<McpGrant[]> {
  const ids = await readGrantIds(env, googleId);
  const grants = await Promise.all(ids.map((gid) => getGrant(env, gid)));
  return grants.filter((g): g is McpGrant => !!g && g.googleId === googleId);
}

export async function deleteGrant(env: McpEnv, googleId: string, gid: string): Promise<boolean> {
  const grant = await getGrant(env, gid);
  if (!grant || grant.googleId !== googleId) return false;
  const ids = await readGrantIds(env, googleId);
  await Promise.all([
    env.LICENSES.delete(`mcp-grant:${gid}`),
    env.LICENSES.put(`mcp-grants:${googleId}`, JSON.stringify(ids.filter((id) => id !== gid))),
  ]);
  return true;
}

async function createGrant(env: McpEnv, client: McpClient, code: CodePayload): Promise<McpGrant> {
  const now = new Date().toISOString();
  const grant: McpGrant = {
    gid: randomId(18),
    googleId: code.sub,
    email: code.email,
    clientId: client.client_id,
    clientName: client.client_name,
    scope: code.scope,
    resource: code.res,
    createdAt: now,
    lastUsedAt: now,
    rt: '',
    prevRt: null,
  };
  // Re-authorizing the same app replaces its previous grant; the list is also
  // capped so abandoned connections cannot pile up forever.
  const existing = await listGrants(env, code.sub);
  const stale = existing.filter((g) => g.clientId === client.client_id);
  const kept = existing.filter((g) => g.clientId !== client.client_id);
  while (kept.length >= MAX_GRANTS_PER_USER) stale.push(kept.shift() as McpGrant);
  await Promise.all([
    ...stale.map((g) => env.LICENSES.delete(`mcp-grant:${g.gid}`)),
    env.LICENSES.put(`mcp-grants:${code.sub}`, JSON.stringify([...kept.map((g) => g.gid), grant.gid])),
    // First grant: the client is in real use — keep its registration for good.
    client.bound
      ? Promise.resolve()
      : env.LICENSES.put(`mcp-client:${client.client_id}`, JSON.stringify({ ...client, bound: true })),
  ]);
  return grant;
}

/**
 * Rotate the refresh token and mint an access token. The PREVIOUS refresh
 * token stays valid until the new one is used: a client that never received
 * this response (network drop) can retry instead of losing the connection.
 */
async function rotateAndIssue(env: McpEnv, grant: McpGrant, presentedHash: string | null): Promise<Record<string, unknown>> {
  const refreshSecret = randomId(32);
  if (presentedHash === null || presentedHash === grant.rt) grant.prevRt = grant.rt || null;
  grant.rt = await sha256B64url(refreshSecret);
  grant.lastUsedAt = new Date().toISOString();
  await env.LICENSES.put(`mcp-grant:${grant.gid}`, JSON.stringify(grant));

  const iat = nowSec();
  const access: AccessPayload = {
    sub: grant.googleId, email: grant.email, cid: grant.clientId, gid: grant.gid,
    aud: grant.resource, scope: grant.scope, iat, exp: iat + ACCESS_TTL,
  };
  return {
    access_token: await signBlob('pa1', secret(env, 'access'), access),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL,
    refresh_token: `pr1.${grant.gid}.${refreshSecret}`,
    scope: grant.scope,
  };
}

// ── Token endpoint ──────────────────────────────────────────────────────────

async function readParams(request: Request): Promise<URLSearchParams> {
  const type = (request.headers.get('content-type') || '').toLowerCase();
  const text = await request.text();
  if (type.includes('application/json')) {
    const out = new URLSearchParams();
    try {
      const obj = JSON.parse(text);
      for (const [k, v] of Object.entries(obj || {})) if (typeof v === 'string') out.set(k, v);
    } catch { /* empty */ }
    return out;
  }
  return new URLSearchParams(text);
}

async function redeemCode(env: McpEnv, params: URLSearchParams): Promise<Record<string, unknown>> {
  const code = await verifyBlob<CodePayload>('pc1', secret(env, 'code'), params.get('code') || '');
  if (!code || code.exp < nowSec()) throw new OAuthError('invalid_grant', 'Authorization code is invalid or expired');
  if (params.get('client_id') !== code.cid) throw new OAuthError('invalid_grant', 'Authorization code was issued to another client');
  const redirectUri = params.get('redirect_uri');
  if (redirectUri && redirectUri !== code.ru) throw new OAuthError('invalid_grant', 'redirect_uri does not match the authorization request');
  const verifier = params.get('code_verifier') || '';
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || (await sha256B64url(verifier)) !== code.cc) {
    throw new OAuthError('invalid_grant', 'PKCE verification failed');
  }
  const usedKey = `mcp-code-used:${code.jti}`;
  const usedBy = await env.SESSIONS.get(usedKey);
  if (usedBy) {
    // A replayed code means it leaked: drop the grant it produced as well.
    await deleteGrant(env, code.sub, usedBy);
    throw new OAuthError('invalid_grant', 'Authorization code was already used');
  }
  const client = await getClient(env, code.cid);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client', 401);

  const grant = await createGrant(env, client, code);
  await env.SESSIONS.put(usedKey, grant.gid, { expirationTtl: CODE_TTL + 300 });
  return rotateAndIssue(env, grant, null);
}

async function redeemRefreshToken(env: McpEnv, params: URLSearchParams): Promise<Record<string, unknown>> {
  const parts = (params.get('refresh_token') || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'pr1') throw new OAuthError('invalid_grant', 'Refresh token is invalid');
  const grant = await getGrant(env, parts[1]);
  if (!grant) throw new OAuthError('invalid_grant', 'This connection was revoked — connect the app again');
  const clientId = params.get('client_id');
  if (clientId && clientId !== grant.clientId) throw new OAuthError('invalid_grant', 'Refresh token was issued to another client');
  const hash = await sha256B64url(parts[2]);
  if (hash !== grant.rt && hash !== grant.prevRt) throw new OAuthError('invalid_grant', 'Refresh token is no longer valid');
  return rotateAndIssue(env, grant, hash);
}

export async function handleToken(request: Request, env: McpEnv): Promise<Response> {
  try {
    const params = await readParams(request);
    const grantType = params.get('grant_type');
    if (grantType === 'authorization_code') return json(await redeemCode(env, params));
    if (grantType === 'refresh_token') return json(await redeemRefreshToken(env, params));
    throw new OAuthError('unsupported_grant_type', 'Supported grant types: authorization_code, refresh_token');
  } catch (err) {
    return oauthErrorResponse(err);
  }
}

/** RFC 7009. Always answers 200; revoking either token ends the whole grant. */
export async function handleRevoke(request: Request, env: McpEnv): Promise<Response> {
  try {
    const token = (await readParams(request)).get('token') || '';
    if (token.startsWith('pr1.')) {
      const parts = token.split('.');
      const grant = parts.length === 3 ? await getGrant(env, parts[1]) : null;
      if (grant) {
        const hash = await sha256B64url(parts[2]);
        if (hash === grant.rt || hash === grant.prevRt) await deleteGrant(env, grant.googleId, grant.gid);
      }
    } else if (token.startsWith('pa1.')) {
      const access = await verifyBlob<AccessPayload>('pa1', secret(env, 'access'), token);
      if (access) await deleteGrant(env, access.sub, access.gid);
    }
    return json({});
  } catch (err) {
    return oauthErrorResponse(err);
  }
}

// ── Access-token check (used by the MCP endpoint) ───────────────────────────

export async function verifyAccessToken(env: McpEnv, issuer: string, token: string): Promise<McpPrincipal | null> {
  if (!token) return null;
  const access = await verifyBlob<AccessPayload>('pa1', secret(env, 'access'), token);
  if (!access || access.exp < nowSec() || access.aud !== resourceFor(issuer)) return null;
  // Reading the grant is what makes revocation effective before the token expires.
  const grant = await getGrant(env, access.gid);
  if (!grant || grant.googleId !== access.sub) return null;
  return { googleId: grant.googleId, email: grant.email, clientId: grant.clientId, clientName: grant.clientName, gid: grant.gid };
}
