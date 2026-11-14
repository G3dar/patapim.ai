/**
 * Device bridge — forwards MCP tool requests from patapim.ai/mcp to the user's
 * desktop app through its tunnel (`POST <tunnelUrl>/mcp-bridge/v1`).
 *
 * Each request carries a short-lived token only this worker and the device
 * can produce:
 *   `mb1.<b64url(payloadJson)>.<b64url(hmacSha256(key, payloadJson))>`
 *   payload = { googleId, email, dt8, jti, iat, exp, bh, client, gid }
 *   key     = sha256(deviceToken + ':patapim-mcp-bridge-v1')
 *   dt8     = hex(sha256(deviceToken)).slice(0, 16)
 *   bh      = b64url(sha256(bodyJson))   — the token only covers this body
 * Same trust model as the v2 connect tokens (connectToken.ts). The desktop
 * verifies it in src/main/mcpBridge.js (verifyBridgeToken) — keep in sync.
 */

import { signBlob, sha256B64url, sha256Hex, randomId, nowSec } from './crypto';
import type { McpEnv, McpPrincipal } from './oauth';

const ONLINE_THRESHOLD_MS = 15 * 60 * 1000; // same window as api/device/list.ts
const BRIDGE_TOKEN_TTL = 60;
const KEY_CONTEXT = ':patapim-mcp-bridge-v1';

export interface Computer {
  token: string;
  name: string;
  tunnelUrl: string | null;
  lastSeen: string | null;
  appVersion: string | null;
  platform: string | null;
  /** Heartbeat is recent and a tunnel is published. */
  online: boolean;
  /** true / false as published by the app; null = app too old to have the bridge. */
  mcpBridge: boolean | null;
}

export type BridgeResult =
  | { ok: true; result: any }
  | { ok: false; code: 'unreachable' | 'outdated' | 'disabled' | 'unauthorized' | 'error'; message: string };

function isTunnelUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  try {
    const u = new URL(value);
    const h = u.hostname.toLowerCase();
    return u.protocol === 'https:' && (h.endsWith('.trycloudflare.com') || h === 'patapim.ai' || h.endsWith('.patapim.ai'));
  } catch {
    return false;
  }
}

/** The account's computers, one per name (a re-paired machine leaves stale records behind). */
export async function listComputers(env: McpEnv, googleId: string): Promise<Computer[]> {
  const raw = await env.LICENSES.get(`devices:${googleId}`);
  if (!raw) return [];
  let entries: Array<{ token: string; deviceName?: string }> = [];
  try { entries = JSON.parse(raw); } catch { return []; }
  const now = Date.now();
  const records = await Promise.all(entries.map(async (entry) => {
    const deviceRaw = await env.LICENSES.get(`device:${entry.token}`);
    if (!deviceRaw) return null;
    let d: any;
    try { d = JSON.parse(deviceRaw); } catch { return null; }
    const seen = d.lastSeen ? new Date(d.lastSeen).getTime() : 0;
    const tunnelUrl = isTunnelUrl(d.tunnelUrl) ? d.tunnelUrl : null;
    const computer: Computer = {
      token: entry.token,
      name: String(d.deviceName || entry.deviceName || 'PATAPIM Desktop'),
      tunnelUrl,
      lastSeen: d.lastSeen || null,
      appVersion: typeof d.appVersion === 'string' ? d.appVersion : null,
      platform: typeof d.platform === 'string' ? d.platform : null,
      online: !!tunnelUrl && now - seen < ONLINE_THRESHOLD_MS,
      mcpBridge: typeof d.mcpBridge === 'boolean' ? d.mcpBridge : null,
    };
    return computer;
  }));

  const seenMs = (c: Computer) => (c.lastSeen ? new Date(c.lastSeen).getTime() || 0 : 0);
  const byName = new Map<string, Computer>();
  for (const c of records) {
    if (!c) continue;
    const key = c.name.trim().toLowerCase();
    const prev = byName.get(key);
    if (!prev || (c.online !== prev.online ? c.online : seenMs(c) > seenMs(prev))) byName.set(key, c);
  }
  return Array.from(byName.values()).sort((a, b) => seenMs(b) - seenMs(a));
}

/** Computers a tool call can be routed to right now. */
export function reachable(computers: Computer[]): Computer[] {
  return computers.filter((c) => c.online && c.mcpBridge === true);
}

async function mintBridgeToken(deviceToken: string, principal: McpPrincipal, bodyJson: string): Promise<string> {
  const iat = nowSec();
  return signBlob('mb1', deviceToken + KEY_CONTEXT, {
    googleId: principal.googleId,
    email: principal.email,
    dt8: (await sha256Hex(deviceToken)).slice(0, 16),
    jti: randomId(16),
    iat,
    exp: iat + BRIDGE_TOKEN_TTL,
    bh: await sha256B64url(bodyJson),
    client: principal.clientName,
    gid: principal.gid,
  });
}

/**
 * Send one bridge request to a computer. Never throws: transport and device
 * errors come back as a typed failure the MCP layer turns into a readable
 * tool result.
 */
export async function callComputer(
  computer: Computer,
  principal: McpPrincipal,
  method: 'tools/list' | 'tools/call' | 'ping',
  params: unknown,
  timeoutMs: number,
): Promise<BridgeResult> {
  if (!computer.tunnelUrl) return { ok: false, code: 'unreachable', message: `${computer.name} is offline.` };
  // The device re-serialises the parsed body to check `bh`, so the body must
  // be exactly JSON.stringify of a plain value (it is a fixed point of
  // parse → stringify).
  const bodyJson = JSON.stringify({ v: 1, method, params: params === undefined ? null : params });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${computer.tunnelUrl.replace(/\/+$/, '')}/mcp-bridge/v1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${await mintBridgeToken(computer.token, principal, bodyJson)}`,
      },
      body: bodyJson,
      signal: ctrl.signal,
    });
    let data: any = null;
    try { data = await res.json(); } catch { /* tunnel error pages are HTML */ }
    if (res.ok && data && data.ok) return { ok: true, result: data.result };
    if (res.status === 404 && !(data && data.code)) {
      return { ok: false, code: 'outdated', message: `PATAPIM on ${computer.name} is too old for AI app connections — update it.` };
    }
    if (res.status === 403 && data && data.code === 'DISABLED') {
      return { ok: false, code: 'disabled', message: `AI app connections are turned off on ${computer.name} (PATAPIM → Preferences → Local API).` };
    }
    if (res.status === 401) {
      return { ok: false, code: 'unauthorized', message: `${computer.name} rejected the request (${(data && data.error) || 'not signed in'}). Open PATAPIM there and check it is signed in.` };
    }
    if (res.status >= 500 && !(data && data.code)) {
      // Cloudflare answers 502/530 when the tunnel has no live origin.
      return { ok: false, code: 'unreachable', message: `Could not reach ${computer.name} — it may be asleep, offline, or PATAPIM is closed.` };
    }
    return { ok: false, code: 'error', message: (data && data.error) || `${computer.name} answered HTTP ${res.status}` };
  } catch (err: any) {
    const timedOut = err && err.name === 'AbortError';
    return {
      ok: false,
      code: 'unreachable',
      message: timedOut
        ? `${computer.name} did not answer in time.`
        : `Could not reach ${computer.name} — it may be asleep, offline, or PATAPIM is closed.`,
    };
  } finally {
    clearTimeout(timer);
  }
}
