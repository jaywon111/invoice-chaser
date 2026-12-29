const test = require('node:test'), assert = require('node:assert');
const { processReplies, matchInvoice } = require('../lib/replies');
const { tick } = require('../lib/scheduler');
const { classifyReply, cleanReplyText, dueStep } = require('../lib/chaser');

const now = new Date(Date.UTC(2026, 11, 29, 12)); // due date
const base = { id: 1, number: 'INV-8788', client: 'Jay studio', email: 'client@x.com', amount: 1000,
  currency: 'USD', dueDate: '2026-12-29', status: 'open', sentSteps: [0], timeZone: 'UTC',
  businessName: 'Jay Studio', replyToEmail: 'owner@x.com', createdAt: '2026-12-20T00:00:00Z' };
const msg = (over = {}) => ({ message_id: 'm1', from: 'Jay studio <client@x.com>',
  subject: 'Re: Invoice INV-8788 from Jay Studio', text: 'Paid today, receipt attached.',
  timestamp: '2026-12-29T10:00:00Z', labels: ['received', 'unread'], ...over });
const sender = calls => async email => { calls.push(email); return { ok: true, mode: 'live-connector' }; };

test('classify: negation, dispute, question', () => {
  assert.equal(classifyReply("Haven't paid yet, will pay Friday"), 'promise');
  assert.equal(classifyReply('The amount is wrong, I dispute this'), 'dispute');
  assert.equal(classifyReply('How do I pay? Bank details please'), 'question');
  assert.equal(classifyReply('Thanks for sending'), 'other');
});

test('paid claim: pauses chase, notifies owner, dedupes on re-poll', async () => {
  const calls = [], invoices = [{ ...base }], processed = new Set();
  const s = await processReplies(invoices, [msg()], { sendEmail: sender(calls), now, processed, ownAddress: 'agent@agentmail.to' });
  assert.equal(invoices[0].status, 'paid-claim');
  assert.equal(dueStep(invoices[0], now), null);
  assert.equal(s.matched[0].kind, 'paid-claim');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, 'owner@x.com');
  assert.match(calls[0].subject, /\[Invoice Chaser\].*INV-8788/);
  assert.match(calls[0].body, /Reminders are paused/);
  // Re-poll same message: nothing happens twice.
  const s2 = await processReplies(invoices, [msg()], { sendEmail: sender(calls), now, processed, ownAddress: 'agent@agentmail.to' });
  assert.equal(s2.matched.length, 0);
  assert.equal(invoices[0].replies.length, 1);
  assert.equal(calls.length, 1);
});

test('promise pauses until promised day, then tick resumes and sends', async () => {
  const calls = [], invoices = [{ ...base, sentSteps: [] }];
  await processReplies(invoices, [msg({ text: 'Sorry, will pay tomorrow.' })],
    { sendEmail: sender(calls), now, processed: new Set(), ownAddress: 'agent@agentmail.to' });
  assert.equal(invoices[0].status, 'promise');
  assert.equal(invoices[0].pausedUntil.slice(0, 10), '2026-12-30');
  // Same day: scheduler sends nothing. Next day: promise expired, due stage sends.
  const sent = [];
  await tick(invoices, sender(sent), now);
  assert.equal(sent.length, 0);
  await tick(invoices, sender(sent), new Date(Date.UTC(2026, 11, 30, 12)));
  assert.equal(invoices[0].status, 'open');
  assert.equal(sent.length, 1);
  assert.deepEqual(invoices[0].sentSteps, [0]);
});

test('dispute and question pause; own/summary mail ignored; unmatched counted', async () => {
  const calls = [], invoices = [{ ...base }];
  const s = await processReplies(invoices, [
    msg({ message_id: 'own', from: 'agent@agentmail.to', text: 'Invoice INV-8788 reminder' }),
    msg({ message_id: 'sum', from: 'agent@agentmail.to', subject: '[Invoice Chaser] x', text: 'summary' }),
    msg({ message_id: 'stranger', from: 'nobody@y.com', subject: 'hello', text: 'hi' }),
    msg({ message_id: 'd1', text: 'This amount is incorrect, I dispute it.' }),
  ], { sendEmail: sender(calls), now, processed: new Set(), ownAddress: 'agent@agentmail.to' });
  assert.equal(invoices[0].status, 'disputed');
  assert.equal(s.unmatched, 1);
  assert.equal(calls.length, 1); // owner notified once, for the dispute
});

test('match by sender when no invoice number; number wins over sender', () => {
  const a = { ...base }, b = { ...base, id: 2, number: 'INV-9999', email: 'other@x.com' };
  assert.equal(matchInvoice([a, b], msg({ subject: 'Re: payment', text: 'paid' })).id, 1);
  assert.equal(matchInvoice([a, b], msg({ subject: 'Re: Invoice INV-9999', text: 'paid' })).id, 2);
});

test('notify failure keeps message unprocessed for retry, reply not duplicated', async () => {
  const invoices = [{ ...base }], processed = new Set();
  const fail = async () => ({ ok: false, mode: 'simulated', error: 'down' });
  const s = await processReplies(invoices, [msg()], { sendEmail: fail, now, processed, ownAddress: 'agent@agentmail.to' });
  assert.equal(s.notifyFailed.length, 1);
  assert.equal(processed.size, 0);
  const calls = [];
  await processReplies(invoices, [msg()], { sendEmail: sender(calls), now, processed, ownAddress: 'agent@agentmail.to' });
  assert.equal(invoices[0].replies.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(processed.size, 1);
});

test('tick polls replies before sending: reply that morning blocks reminder', async () => {
  const invoices = [{ ...base, sentSteps: [] }], calls = [];
  const fetchReplies = async () => ({ ok: true, inbox: 'agent@agentmail.to', messages: [msg()] });
  const s = await tick(invoices, sender(calls), now, { fetchReplies, processed: new Set() });
  assert.equal(invoices[0].status, 'paid-claim');
  assert.equal(s.sent.length, 0); // no reminder went out
  assert.equal(calls.length, 1);  // only the owner summary
  assert.equal(calls[0].to, 'owner@x.com');
});


test('renamed sender: own mail from new main address is ignored, old alias too', async () => {
  const calls = [], invoices = [{ ...base }];
  const s = await processReplies(invoices, [
    msg({ message_id: 'new-own', from: 'Neil <ledgerpost-700@agentmail.to>', labels: [], text: 'Invoice INV-8788 reminder ref:abc123' }),
    msg({ message_id: 'old-own', from: 'Neil <oluwajuwonlo-8592@agentmail.to>', labels: [], text: 'Invoice INV-8788 reminder' }),
  ], { sendEmail: sender(calls), now, processed: new Set(), ownAddresses: ['oluwajuwonlo-8592@agentmail.to', 'ledgerpost-700@agentmail.to'] });
  assert.equal(s.matched.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(invoices[0].status, 'open');
});


test('quoted AgentMail history stripped: only actual new reply shown/classified', async () => {
  const raw = "I'll make the payment today, how do I get the money sent to you? On Tue, Dec 29, 2026, 07:49 AgentMail <oluwajuwonlo-8592@agentmail.to> wrote:\n> Hello Jay studio,\n> This is a reminder. Please arrange payment.\n> Reference: ref:abc123";
  assert.equal(cleanReplyText(raw), "I'll make the payment today, how do I get the money sent to you?");
  const calls = [], invoices = [{ ...base }];
  await processReplies(invoices, [msg({ text: raw })],
    { sendEmail: sender(calls), now, processed: new Set(), ownAddress: 'agent@agentmail.to' });
  assert.equal(invoices[0].status, 'question');
  assert.equal(invoices[0].lastReply.text, "I'll make the payment today, how do I get the money sent to you?");
  assert.doesNotMatch(calls[0].body, /AgentMail <|Hello Jay studio|Reference: ref:/);
});
