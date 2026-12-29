const test = require('node:test'), assert = require('assert');
const memory = require('../lib/memory');
const workos = require('../lib/workos');
const { emailFor } = require('../lib/chaser');
const { createAuth } = require('../lib/auth');

test('local memory fallback derives hint from same client history only', () => {
  const inv = { client: 'Acme', email: 'a@acme.test', ownerEmail: 'o@test.dev' };
  const other = { email: 'a@acme.test', ownerEmail: 'o@test.dev', replies: [{ kind: 'promise' }] };
  const stranger = { email: 'a@acme.test', ownerEmail: 'x@test.dev', replies: [{ kind: 'dispute' }] };
  const h = memory.localRecall([inv, other, stranger], inv);
  assert.equal(h.source, 'local'); assert.match(h.hint, /expected payment date/);
});
test('memory hint lands in reminder wording', () => {
  const e = emailFor({ client: 'Acme', email: 'a@acme.test', amount: 10, dueDate: '2026-12-29', number: 'INV-1', memoryHint: 'MEMORY-LINE' }, { day: 0 });
  assert.match(e.body, /MEMORY-LINE/);
});
test('workos pkce + start url, no secret', () => {
  process.env.WORKOS_CLIENT_ID = 'client_test123';
  const { verifier, challenge } = workos.pkce();
  assert.ok(verifier.length > 20 && challenge.length > 20 && verifier !== challenge);
  const u = workos.startUrl('state1', challenge);
  assert.match(u, /provider=authkit/); assert.match(u, /code_challenge_method=S256/);
  assert.doesNotMatch(u, /secret/i);
});
test('workos exchange maps user email via gateway', async () => {
  process.env.WORKOS_CLIENT_ID = 'client_test123';
  process.env.WORKOS_GATEWAY_URL = 'http://sprite.internal/v1/gateway/custom_api/conn1';
  let seen;
  const fake = async (url, opts) => { seen = { url, body: JSON.parse(opts.body) };
    return { ok: true, json: async () => ({ user: { email: 'Jay@Test.dev', first_name: 'Jay' } }) }; };
  const r = await workos.exchange('code1', 'verifier1', fake);
  assert.equal(r.email, 'jay@test.dev');
  assert.match(seen.url, /custom_api\/conn1\/user_management\/authenticate/);
  assert.equal(seen.body.code_verifier, 'verifier1');
  delete process.env.WORKOS_GATEWAY_URL;
});
test('oauth state single-use + session creation preserves users', () => {
  let d = { users: { 'o@test.dev': { password: { salt: 's', hash: 'h' } } } };
  const auth = createAuth({ load: () => d, save: v => { d = v; } });
  auth.putOauth('st', 'ver');
  assert.equal(auth.takeOauth('st'), 'ver');
  assert.equal(auth.takeOauth('st'), null);
  const s = auth.createSession('o@test.dev');
  assert.equal(auth.sessionEmail(s.token), 'o@test.dev');
  assert.equal(s.hasPassword, true);
});
