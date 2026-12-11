import type { APIRoute } from 'astro';
import { getCorsHeaders, corsOptions } from '../../../lib/cors';
import { normalizeIndex, INDEX_TTL_SEC, INDEX_MAX_BYTES } from '../../../lib/mcp/deviceIndex';

export const prerender = false;

export const OPTIONS: APIRoute = ({ request }) => corsOptions(request);

/**
 * A desktop app publishes its project/terminal index for the remote MCP's
 * `get_index` tool (see lib/mcp/deviceIndex.ts). Bearer = device token.
 * `{ clear: true }` withdraws it (the machine turned AI app connections off).
 * Nothing is stored unless the account has an AI app connected.
 */
export const POST: APIRoute = async (context) => {
  const env = context.locals.runtime.env;
  const headers = { 'Content-Type': 'application/json', ...getCorsHeaders(context.request) };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

  const auth = context.request.headers.get('Authorization');
  const deviceToken = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!deviceToken) return reply({ error: 'Unauthorized' }, 401);
  const raw = await env.LICENSES.get(`device:${deviceToken}`);
  if (!raw) return reply({ error: 'Device not found' }, 404);
  let device: any;
  try { device = JSON.parse(raw); } catch { return reply({ error: 'Device not found' }, 404); }

  const text = await context.request.text();
  if (text.length > INDEX_MAX_BYTES) return reply({ error: 'Index too large' }, 413);
  let body: any;
  try { body = JSON.parse(text); } catch { return reply({ error: 'Invalid JSON' }, 400); }

  const key = `mcp-index:${deviceToken}`;
  if (body && body.clear === true) {
    await env.LICENSES.delete(key);
    return reply({ ok: true, stored: false });
  }

  const grantsRaw = device.googleId ? await env.LICENSES.get(`mcp-grants:${device.googleId}`) : null;
  let grants: unknown = [];
  try { grants = grantsRaw ? JSON.parse(grantsRaw) : []; } catch { /* treated as none */ }
  if (!Array.isArray(grants) || !grants.length) {
    await env.LICENSES.delete(key);
    return reply({ ok: true, stored: false, mcpConnected: false });
  }

  const index = normalizeIndex(body);
  if (!index) return reply({ error: 'Invalid index' }, 400);
  if (!index.computer) index.computer = String(device.deviceName || '');
  await env.LICENSES.put(key, JSON.stringify(index), { expirationTtl: INDEX_TTL_SEC });
  return reply({ ok: true, stored: true });
};
