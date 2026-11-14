import type { APIRoute } from 'astro';
import { getUserFromRequest, assertSameOrigin } from '../../../lib/auth';
import { deleteGrant } from '../../../lib/mcp/oauth';

export const prerender = false;

// Disconnect an AI app the user connected through patapim.ai/mcp (the account
// page's "Connected AI apps" list). Deleting the grant invalidates its access
// and refresh tokens at once.
export const POST: APIRoute = async (context) => {
  const env = context.locals.runtime.env;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

  if (!assertSameOrigin(context.request, new URL(context.request.url).origin)) {
    return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers });
  }
  const user = await getUserFromRequest(env.SESSIONS, context.request);
  if (!user) {
    return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers });
  }

  let body: { gid?: unknown } = {};
  try { body = await context.request.json(); } catch { /* handled below */ }
  if (typeof body.gid !== 'string' || !body.gid) {
    return new Response(JSON.stringify({ error: 'gid_required' }), { status: 400, headers });
  }

  const removed = await deleteGrant(env, user.googleId, body.gid);
  return new Response(JSON.stringify({ ok: removed }), { status: removed ? 200 : 404, headers });
};
