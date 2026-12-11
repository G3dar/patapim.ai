/**
 * Per-computer index for the remote MCP — what lives where across the user's
 * machines, readable while a machine is asleep or off.
 *
 * The desktop app (src/main/mcpBridge.js, publishIndex) POSTs a snapshot of
 * its projects, terminals and open tasks to /api/device/index; it only does so
 * while the account has an AI app connected (the heartbeat reply's
 * `mcpConnected`) and its Preferences switch is on. Stored per device token in
 * KV (`mcp-index:<deviceToken>`) with a TTL, served by the `get_index` tool.
 */

import type { McpEnv } from './oauth';
import type { Computer } from './bridge';

export const INDEX_TTL_SEC = 15 * 24 * 60 * 60;
export const INDEX_MAX_BYTES = 256 * 1024;
const MAX_PROJECTS = 300;
const MAX_TERMINALS = 80;
const MAX_TASKS = 10;

export interface IndexTerminal { id: string; name: string; agent: string | null; state: string; lastActive: number; lastPrompt: string }
export interface IndexProject {
  name: string; path: string; archived: boolean;
  terminals: IndexTerminal[]; tasks: string[]; openTasks: number;
}
export interface DeviceIndex { v: 1; at: string; computer: string; projects: IndexProject[] }

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const num = (v: unknown) => (typeof v === 'number' && isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** Untrusted app payload → bounded, well-typed index (or null if unusable). */
export function normalizeIndex(input: any): DeviceIndex | null {
  if (!input || typeof input !== 'object' || !Array.isArray(input.projects)) return null;
  const projects: IndexProject[] = [];
  for (const p of input.projects.slice(0, MAX_PROJECTS)) {
    if (!p || typeof p !== 'object') continue;
    const path = str(p.path, 400);
    const name = str(p.name, 120) || path;
    if (!name) continue;
    const terminals: IndexTerminal[] = [];
    for (const t of (Array.isArray(p.terminals) ? p.terminals : []).slice(0, MAX_TERMINALS)) {
      if (!t || typeof t !== 'object') continue;
      const id = str(t.id, 80);
      if (!id) continue;
      terminals.push({
        id,
        name: str(t.name, 80),
        agent: str(t.agent, 24) || null,
        state: str(t.state, 48),
        lastActive: num(t.lastActive),
        lastPrompt: str(t.lastPrompt, 240),
      });
    }
    const tasks = (Array.isArray(p.tasks) ? p.tasks : []).slice(0, MAX_TASKS).map((t: unknown) => str(t, 200)).filter(Boolean);
    projects.push({ name, path, archived: p.archived === true, terminals, tasks, openTasks: Math.max(num(p.openTasks), tasks.length) });
  }
  return { v: 1, at: new Date().toISOString(), computer: str(input.computer, 120), projects };
}

export async function loadIndex(env: McpEnv, deviceToken: string): Promise<DeviceIndex | null> {
  try {
    const idx = await env.LICENSES.get(`mcp-index:${deviceToken}`, 'json') as DeviceIndex | null;
    return idx && Array.isArray(idx.projects) ? idx : null;
  } catch {
    return null;
  }
}

function ago(ms: number, now: number): string {
  if (!ms) return '';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function computerStatus(c: Computer, now: number): string {
  if (c.online && c.mcpBridge === true) return 'online now';
  if (c.online) return 'online, but not reachable by AI apps';
  return `offline, last seen ${ago(c.lastSeen ? new Date(c.lastSeen).getTime() : 0, now) || 'never'}`;
}

/**
 * Text digest of every computer's index. `query` keeps only projects where the
 * project name/path, a terminal name, a last request or a task contains every
 * word of the query; `computer` restricts to one machine.
 */
export function renderIndex(
  entries: Array<{ computer: Computer; index: DeviceIndex | null }>,
  opts: { query?: string; computer?: string; now?: number } = {},
): string {
  const now = opts.now || Date.now();
  const words = String(opts.query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const only = String(opts.computer || '').trim().toLowerCase();
  const shown = only ? entries.filter((e) => e.computer.name.trim().toLowerCase() === only) : entries;
  if (!entries.length) return 'No computers are linked to this PATAPIM account yet.';
  if (!shown.length) return `No computer named "${opts.computer}". Computers: ${entries.map((e) => e.computer.name).join(', ')}.`;

  const out: string[] = [];
  let hits = 0;
  for (const { computer, index } of shown) {
    const head = `# ${computer.name} — ${computerStatus(computer, now)}`;
    if (!index) {
      if (!words.length) out.push(head, 'No index published yet: its PATAPIM needs an update, or has not run since an AI app was connected.', '');
      continue;
    }
    const matches = (p: IndexProject) => {
      if (!words.length) return true;
      const hay = [p.name, p.path, ...p.tasks, ...p.terminals.flatMap((t) => [t.name, t.lastPrompt, t.agent || ''])].join('\n').toLowerCase();
      return words.every((w) => hay.includes(w));
    };
    const lastActive = (p: IndexProject) => Math.max(0, ...p.terminals.map((t) => t.lastActive));
    const projects = index.projects.filter(matches).sort((a, b) => lastActive(b) - lastActive(a));
    if (!projects.length) continue;
    hits += projects.length;
    out.push(`${head} — index from ${ago(new Date(index.at).getTime(), now)}`);
    for (const p of projects) {
      const flags = [p.archived ? 'archived' : '', p.openTasks ? `${p.openTasks} open task${p.openTasks === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ');
      out.push(`## ${p.name}${p.path ? ` (${p.path})` : ''}${flags ? ` — ${flags}` : ''}`);
      // With a query, a long project only lists the terminals that matched.
      const terms = words.length
        ? p.terminals.filter((t) => words.some((w) => `${t.name}\n${t.lastPrompt}`.toLowerCase().includes(w)))
        : p.terminals;
      for (const t of (terms.length ? terms : p.terminals).slice().sort((a, b) => b.lastActive - a.lastActive)) {
        const when = ago(t.lastActive, now);
        out.push(`- ${t.id}${t.name ? ` "${t.name}"` : ''} · ${t.agent ? `${t.agent} · ${t.state || 'idle'}` : 'shell'}${when ? ` · active ${when}` : ''}${t.lastPrompt ? ` · last request: "${t.lastPrompt}"` : ''}`);
      }
      for (const task of p.tasks) out.push(`- [task] ${task}`);
    }
    out.push('');
  }
  if (words.length && !hits) return `Nothing in the index matches "${opts.query}". Call get_index without a query to see everything.`;
  out.push('This is a snapshot: terminal ids and states are as of each index time. For a computer that is online, use get_overview / read_terminal with `computer` for the live picture; an offline computer cannot be read or controlled until it is back.');
  return out.join('\n').trim();
}
