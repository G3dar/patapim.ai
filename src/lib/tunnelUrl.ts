/**
 * Which addresses a device may publish as its tunnel.
 *
 * SECURITY (N-7): this worker later fetches the address itself (device/list,
 * device/debug, mcp/bridge), so a device must not be able to aim it at an
 * internal host. Quick tunnels (*.trycloudflare.com) and *.patapim.ai are the
 * usual values; a user with their own Cloudflare named tunnel (`namedTunnelUrl`
 * in the app's tunnel-config.json) publishes a hostname on their own domain.
 * So: any public https DNS name, and never an IP address, an internal or
 * reserved name, a port, credentials, a path or a query.
 *
 * Fetches to a tunnel must also pass `redirect: 'manual'`, or the host could
 * answer with a redirect to an address this check would have refused.
 */

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// Reserved / private-use suffixes that never name a public host.
const INTERNAL_SUFFIXES = [
  'localhost', 'local', 'localdomain', 'internal', 'intranet', 'private', 'lan',
  'home', 'corp', 'arpa', 'test', 'example', 'invalid', 'onion',
];

/** The address as a bare origin (`https://host`), or null when not allowed. */
export function normalizeTunnelUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 300) return null;
  let u: URL;
  try { u = new URL(value); } catch { return null; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  if (!/^\/*$/.test(u.pathname) || u.search || u.hash) return null;
  const host = u.hostname.toLowerCase();
  const labels = host.split('.');
  // new URL() turns every IPv4 spelling (decimal, hex, octal) into dotted
  // form, whose last label is numeric; IPv6 keeps its brackets and fails LABEL.
  if (host.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1];
  if (!/^([a-z]{2,63}|xn--[a-z0-9-]+)$/.test(tld)) return null;
  if (INTERNAL_SUFFIXES.includes(tld)) return null;
  return `https://${host}`;
}
