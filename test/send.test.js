const test = require('node:test'), assert = require('node:assert');
const send = require('../api/send');

function mockFetch(routes) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push(`${method} ${url}`);
    const key = `${method} ${url.replace(/^https:\/\/api\.test/, '')}`;
    const body = routes[key];
    assert.ok(body !== undefined, `unexpected fetch ${key}`);
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return calls;
}

test.beforeEach(() => { delete process.env.AGENTMAIL_INBOX_ID; delete process.env.AGENTMAIL_PREFERRED_EMAIL; send._clearInboxCache(); });

test('inbox-scoped key: /v0/inboxes forbidden, falls back to /v0/auth/me inbox_id', async () => {
  const calls = mockFetch({
    'GET /v0/inboxes': { name: 'ForbiddenError', code: 'missing_permission', message: 'Forbidden' },
    'GET /v0/auth/me': { scope_type: 'inbox', scope_id: 'me@agentmail.to', inbox_id: 'me@agentmail.to', permissions: ['message_read', 'message_send'] },
  });
  assert.equal(await send.inboxId('https://api.test', {}), 'me@agentmail.to');
  assert.deepEqual(calls, ['GET https://api.test/v0/inboxes', 'GET https://api.test/v0/auth/me']);
});

test('org-scoped key: lists inboxes, no auth/me needed', async () => {
  const calls = mockFetch({
    'GET /v0/inboxes': { inboxes: [{ inbox_id: 'org@agentmail.to' }] },
  });
  assert.equal(await send.inboxId('https://api.test', {}), 'org@agentmail.to');
  assert.equal(calls.length, 1);
});

test('no inbox anywhere: creates one', async () => {
  mockFetch({
    'GET /v0/inboxes': { inboxes: [] },
    'GET /v0/auth/me': { scope_type: 'organization', inbox_id: null },
    'POST /v0/inboxes': { inbox_id: 'invoice-chaser@agentmail.to' },
  });
  assert.equal(await send.inboxId('https://api.test', {}), 'invoice-chaser@agentmail.to');
});

test('env override wins without any fetch', async () => {
  process.env.AGENTMAIL_INBOX_ID = 'env@agentmail.to';
  global.fetch = async () => { throw new Error('should not fetch'); };
  assert.equal(await send.inboxId('https://api.test', {}), 'env@agentmail.to');
  delete process.env.AGENTMAIL_INBOX_ID;
});

test('send payload includes reply_to, text+html, and sets inbox display name', async () => {
  process.env.AGENTMAIL_GATEWAY_URL = 'https://api.test';
  const seen = [];
  global.fetch = async (url, opts = {}) => {
    seen.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    const body = url.endsWith('/v0/inboxes') ? { inboxes: [{ inbox_id: 'agent@agentmail.to' }] } : { ok: true };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const r = await send.sendEmail({ to: 'client@example.com', subject: 'Invoice INV-1 from Jay Studio', body: 'Hello <client>,\n\nKind regards,\nJay Studio', replyTo: 'Jay Studio <jay@example.com>', displayName: 'Jay Studio' });
  assert.equal(r.ok, true);
  assert.equal(r.display_name_set, true);
  const patch = seen.find(x => x.method === 'PATCH');
  assert.deepEqual(patch.body, { display_name: 'Jay Studio' });
  const post = seen.find(x => x.url.endsWith('/messages/send'));
  assert.deepEqual(post.body.reply_to, ['Jay Studio <jay@example.com>']);
  assert.match(post.body.text, /Jay Studio/);
  assert.match(post.body.html, /Hello &lt;client&gt;/);
  delete process.env.AGENTMAIL_GATEWAY_URL;
});

test('listMessages polls agent inbox and fetches missing bodies', async () => {
  process.env.AGENTMAIL_GATEWAY_URL = 'https://api.test';
  const calls = mockFetch({
    'GET /v0/inboxes': { inboxes: [{ inbox_id: 'agent@agentmail.to' }] },
    'GET /v0/inboxes/agent%40agentmail.to/messages?limit=50': { messages: [
      { message_id: 'm1', from: 'client@x.com', subject: 'Re: Invoice INV-1', preview: 'Paid today', labels: ['received'] },
      { message_id: 'm2', from: 'client@x.com', subject: 'Re: Invoice INV-1', labels: ['received'] },
    ] },
    'GET /v0/inboxes/agent%40agentmail.to/messages/m2': { message_id: 'm2', text: 'Will pay Friday' },
  });
  const box = await send.listMessages(50);
  assert.equal(box.ok, true);
  assert.equal(box.inbox, 'agent@agentmail.to');
  assert.equal(box.messages[0].preview, 'Paid today');
  assert.equal(box.messages[1].text, 'Will pay Friday');
  delete process.env.AGENTMAIL_GATEWAY_URL;
});


test('renamed inbox: org list prefers ledgerpost-700 main address, keeps old id/alias', async () => {
  mockFetch({
    'GET /v0/inboxes': { inboxes: [
      { inbox_id: 'other@agentmail.to', email: 'other@agentmail.to', aliases: [] },
      { inbox_id: 'oluwajuwonlo-8592@agentmail.to', email: 'ledgerpost-700@agentmail.to', aliases: ['oluwajuwonlo-8592@agentmail.to'] },
    ] },
  });
  const box = await send.inboxInfo('https://api.test', {});
  assert.equal(box.inbox_id, 'oluwajuwonlo-8592@agentmail.to');
  assert.equal(box.email, 'ledgerpost-700@agentmail.to');
  assert.deepEqual(box.addresses.sort(), ['ledgerpost-700@agentmail.to', 'oluwajuwonlo-8592@agentmail.to']);
});

test('org list with multiple unrelated inboxes does not guess or create', async () => {
  const calls = mockFetch({
    'GET /v0/inboxes': { inboxes: [
      { inbox_id: 'a@agentmail.to', email: 'a@agentmail.to' },
      { inbox_id: 'b@agentmail.to', email: 'b@agentmail.to' },
    ] },
  });
  assert.equal(await send.inboxId('https://api.test', {}), null);
  assert.equal(calls.length, 1);
});
