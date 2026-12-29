const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { tick, sendManual } = require('../lib/scheduler');

const base = { id: 1, number: 'INV-1', client: 'Jay studio', email: 'a@b.c', amount: 1000, currency: 'USD', dueDate: '2026-12-29', status: 'open', sentSteps: [], timeZone: 'UTC' };
const at = offset => new Date(Date.UTC(2026, 11, 29 + offset, 12));
const okSender = calls => async email => { calls.push(email); return { ok: true, mode: 'live-connector' }; };

test('tick sends due-today stage automatically, skips missed gentle', async () => {
  const calls = [], invoices = [{ ...base, sentSteps: [] }];
  const s = await tick(invoices, okSender(calls), at(0));
  assert.equal(calls.length, 1);
  assert.match(calls[0].subject, /Invoice INV-1/);
  assert.deepEqual(invoices[0].sentSteps, [0]);
  assert.equal(invoices[0].sentLog[0].auto, true);
  assert.equal(s.sent.length, 1);
});

test('tick is idempotent and sends nothing before -3 or after paid', async () => {
  const calls = [], invoices = [{ ...base, sentSteps: [] }];
  await tick(invoices, okSender(calls), at(-4));
  assert.equal(calls.length, 0);
  await tick(invoices, okSender(calls), at(0));
  await tick(invoices, okSender(calls), at(0));
  assert.equal(calls.length, 1);
  invoices[0].status = 'paid';
  await tick(invoices, okSender(calls), at(3));
  assert.equal(calls.length, 1);
});

test('late-added invoice gets only the current stage, not a backlog blast', async () => {
  const calls = [], invoices = [{ ...base, sentSteps: [] }];
  await tick(invoices, okSender(calls), at(20));
  assert.equal(calls.length, 1);
  assert.match(calls[0].subject, /Invoice INV-1/);
  assert.deepEqual(invoices[0].sentSteps, [14]);
});

test('failed send is not marked sent and backs off', async () => {
  const invoices = [{ ...base, sentSteps: [] }];
  const fail = async () => ({ ok: false, mode: 'simulated', error: 'connector down' });
  const s = await tick(invoices, fail, at(0));
  assert.equal(s.failed.length, 1);
  assert.deepEqual(invoices[0].sentSteps, []);
  assert.ok(invoices[0].nextAttemptAt > at(0).toISOString());
  // Backoff: immediate re-tick does not retry.
  let calls = 0;
  await tick(invoices, async () => { calls++; return { ok: true, mode: 'live' }; }, at(0));
  assert.equal(calls, 0);
});

test('manual send: due stage first, upcoming early, paid refused', async () => {
  const calls = [];
  const early = { ...base, sentSteps: [] };
  const out1 = await sendManual(early, okSender(calls), at(-10));
  assert.equal(out1.step.day, -3);
  assert.deepEqual(early.sentSteps, [-3]);
  const due = { ...base, sentSteps: [] };
  const out2 = await sendManual(due, okSender(calls), at(0));
  assert.equal(out2.step.day, 0);
  assert.equal(await sendManual({ ...base, status: 'paid' }, okSender(calls), at(0)), null);
});

test('store persists invoices to disk atomically', () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'chaser-'));
  delete require.cache[require.resolve('../lib/store')];
  const store = require('../lib/store');
  assert.deepEqual(store.load(), []);
  store.save([{ ...base, sentSteps: [0] }]);
  assert.equal(store.load()[0].sentSteps[0], 0);
  assert.ok(!fs.existsSync(store.storePath() + '.tmp'));
  delete process.env.DATA_DIR;
});
