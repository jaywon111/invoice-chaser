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

test.beforeEach(() => { delete process.env.AGENTMAIL_INBOX_ID; send._clearInboxCache(); });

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
