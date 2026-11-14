/**
 * Machine-facing routes of the remote MCP server, dispatched from worker.ts
 * BEFORE Astro. They are called by AI vendors' servers and native apps, not
 * by our own pages, and Astro's origin check (security.checkOrigin) rejects
 * exactly what OAuth requires here: cross-origin `application/x-www-form-
 * urlencoded` POSTs to the token endpoint. Handling them here keeps that
 * protection on for every other route of the site.
 *
 * The one browser-facing step, the consent screen, is a normal Astro page:
 * src/pages/oauth/authorize.astro.
 */

import {
  CORS_HEADERS, issuerFor, json,
  protectedResourceMetadata, authorizationServerMetadata,
  handleRegister, handleToken, handleRevoke,
  type McpEnv,
} from './oauth';
import { handleMcp } from './server';

type Ctx = { waitUntil(p: Promise<unknown>): void };

const preflight = () => new Response(null, { status: 204, headers: CORS_HEADERS });

function methodNotAllowed(allow: string): Response {
  return json({ error: 'method_not_allowed' }, 405, { Allow: allow });
}

/** Returns a Response for an MCP/OAuth machine route, or null to let Astro handle the request. */
export async function routeMcp(request: Request, env: McpEnv, ctx: Ctx): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  // Cheap reject first: this runs on every request to the site.
  if (!pathname.startsWith('/mcp') && !pathname.startsWith('/oauth/') && !pathname.startsWith('/.well-known/oauth-')) return null;
  const path = pathname.replace(/\/+$/, '');

  try {
    switch (path) {
      case '/mcp':
        return await handleMcp(request, env, ctx);

      // RFC 9728 — also at the path-suffixed location derived from the /mcp resource.
      case '/.well-known/oauth-protected-resource':
      case '/.well-known/oauth-protected-resource/mcp':
        if (request.method === 'OPTIONS') return preflight();
        if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS');
        return protectedResourceMetadata(issuerFor(env));

      // RFC 8414 — older MCP clients look next to the server path.
      case '/.well-known/oauth-authorization-server':
      case '/.well-known/oauth-authorization-server/mcp':
        if (request.method === 'OPTIONS') return preflight();
        if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS');
        return authorizationServerMetadata(issuerFor(env));

      case '/oauth/register':
        if (request.method === 'OPTIONS') return preflight();
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS');
        return await handleRegister(request, env);

      case '/oauth/token':
        if (request.method === 'OPTIONS') return preflight();
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS');
        return await handleToken(request, env);

      case '/oauth/revoke':
        if (request.method === 'OPTIONS') return preflight();
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS');
        return await handleRevoke(request, env);

      default:
        return null; // e.g. /oauth/authorize — an Astro page
    }
  } catch (err) {
    console.error('[mcp] route failed', path, err);
    return json({ error: 'server_error' }, 500);
  }
}
