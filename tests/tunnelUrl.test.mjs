// Run: node --experimental-strip-types --test tests/tunnelUrl.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTunnelUrl as n } from '../src/lib/tunnelUrl.ts';

test('quick tunnels and patapim.ai hosts are unchanged', () => {
  for (const u of ['https://response-thinks-carry.trycloudflare.com', 'https://patapim.ai', 'https://casa.patapim.ai']) assert.equal(n(u), u);
});
test('a hostname on the user\'s own domain is accepted', () => {
  assert.equal(n('https://houston.mydomain.com'), 'https://houston.mydomain.com');
  assert.equal(n('https://Houston.MyDomain.com/'), 'https://houston.mydomain.com');
  assert.equal(n('https://pc.empresa.com.ar'), 'https://pc.empresa.com.ar');
  assert.equal(n('https://mañana.com'), 'https://xn--maana-pta.com');
});
test('IP addresses in any spelling are refused', () => {
  for (const h of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '8.8.8.8', '2130706433', '0x7f.1', '0177.0.0.1', '127.0.0.1.', '[::1]', '[::ffff:127.0.0.1]']) assert.equal(n(`https://${h}`), null, h);
});
test('internal and reserved names are refused', () => {
  for (const h of ['localhost', 'foo.localhost', 'router.local', 'metadata.google.internal', 'nas.lan', 'x.home.arpa', 'intranet', 'a.test', 'localhost.']) assert.equal(n(`https://${h}`), null, h);
});
test('only a bare https origin is accepted', () => {
  for (const u of ['http://a.mydomain.com', 'wss://a.mydomain.com', 'https://a.mydomain.com:8443', 'https://u:p@a.mydomain.com',
    'https://a.mydomain.com/path', 'https://a.mydomain.com/?q=1', 'https://a.mydomain.com/#x', 'javascript:alert(1)', 'nope', '', null, undefined, 42, {},
    `https://${'a.'.repeat(200)}com`]) assert.equal(n(u), null, String(u));
});
