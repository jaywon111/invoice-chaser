const test = require('node:test'), assert = require('node:assert');
const { createApp } = require('../server');

// Two owners, same client + same invoice number: isolation must hold, and a
// token-quoting reply must update only the right owner's invoice.
test('multi-user: login codes, isolation, reply token matching, notify owner', async () => {
  let invoices = [], meta = {}, authDb = {};
  const sent = [];
  let inboxMessages = [];
  const app = createApp({
    startScheduler: false,
    sendEmail: async email => { sent.push(email); return { ok: true, mode: 'live-connector' }; },
    listMessages: async () => ({ ok: true, inbox: 'agent@agentmail.to', messages: inboxMessages }),
    discoverGateway: async () => 'gateway',
    load: () => JSON.parse(JSON.stringify(invoices)),
    save: v => { invoices = JSON.parse(JSON.stringify(v)); },
    loadMeta: () => meta, saveMeta: v => { meta = v; },
    loadAuth: () => authDb, saveAuth: v => { authDb = v; },
  });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (path, { method = 'GET', token, body } = {}) => {
    const r = await fetch(base + path, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const login = async email => {
    assert.equal((await call('/api/auth/request', { method: 'POST', body: { email } })).status, 200);
    const code = /code is (\d{6})/.exec(sent[sent.length - 1].body)[1];
    assert.equal((await call('/api/auth/verify', { method: 'POST', body: { email, code: '000000' } })).status, 401);
    const v = await call('/api/auth/verify', { method: 'POST', body: { email, code } });
    assert.equal(v.status, 200);
    return v.body.token;
  };
  try {
    // Unauthenticated ledger access is refused.
    assert.equal((await call('/api/invoices')).status, 401);
    const tokA = await login('alice@studio.com');
    const tokB = await login('bob@studio.com');
    const mk = (token, id) => call('/api/invoices', { method: 'POST', token, body: {
      id, number: 'INV-100', businessName: 'Studio', client: 'Same Client',
      email: 'client@x.com', amount: 500, dueDate: '2999-01-01', timeZone: 'UTC' } });
    const a = await mk(tokA, 1), b = await mk(tokB, 1); // same id+number, different owners
    assert.equal(a.status, 201); assert.equal(b.status, 201);
    assert.notEqual(a.body.invoice.replyToken, b.body.invoice.replyToken);
    assert.equal(a.body.invoice.ownerEmail, 'alice@studio.com');

    const listA = await call('/api/invoices', { token: tokA });
    const listB = await call('/api/invoices', { token: tokB });
    assert.equal(listA.body.invoices.length, 1);
    assert.equal(listA.body.invoices[0].ownerEmail, 'alice@studio.com');
    assert.equal(listB.body.invoices[0].ownerEmail, 'bob@studio.com');

    // Bob cannot pay/resume/send Alice's invoice by guessing; sync can't leak.
    // (Same numeric id exists for both, so use a fresh Alice-only id.)
    await mk(tokA, 777);
    assert.equal((await call('/api/invoices/777/paid', { method: 'POST', token: tokB, body: {} })).status, 404);
    const syncB = await call('/api/invoices/sync', { method: 'POST', token: tokB, body: { invoices: [] } });
    assert.ok(syncB.body.invoices.every(i => i.ownerEmail === 'bob@studio.com'));

    // Client replies quoting Bob's token: only Bob's invoice pauses, Bob notified.
    sent.length = 0;
    inboxMessages = [{ message_id: 'r1', from: 'client@x.com',
      subject: `Re: Invoice INV-100 from Studio [ref:${b.body.invoice.replyToken}]`,
      text: 'This amount is wrong, I dispute it.', timestamp: new Date().toISOString(), labels: ['received'] }];
    await app.sched.run();
    const afterA = await call('/api/invoices', { token: tokA });
    const afterB = await call('/api/invoices', { token: tokB });
    assert.ok(afterA.body.invoices.every(i => i.status === 'open'));
    assert.equal(afterB.body.invoices[0].status, 'disputed');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'bob@studio.com');

    // Logout kills the session.
    await call('/api/auth/logout', { method: 'POST', token: tokA, body: {} });
    assert.equal((await call('/api/invoices', { token: tokA })).status, 401);
  } finally {
    app.server.close();
  }
});
