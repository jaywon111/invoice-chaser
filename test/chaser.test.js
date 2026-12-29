const test = require('node:test'), assert = require('node:assert');
const { STEPS, daysOverdue, currentStep, upcomingStep, dueStep, nextStep, skippedSteps, deriveLog, emailFor, classifyReply, markPaid } = require('../lib/chaser');

// Due 2026-12-29 (the user's case). now = dueDate + offset days, midday UTC.
const base = { number: 'INV-1', client: 'Jay studio', email: 'a@b.c', amount: 1000, currency: 'USD', dueDate: '2026-12-29', status: 'open', sentSteps: [], timeZone: 'UTC' };
const at = offset => new Date(Date.UTC(2026, 11, 29 + offset, 12));
const inv = (sentSteps = []) => ({ ...base, sentSteps: [...sentSteps] });

test('date boundaries: current stage by due-date offset', () => {
  const cases = [
    [-10, null], [-4, null], [-3, -3], [-2, -3], [-1, -3],
    [0, 0], [1, 0], [2, 0], [3, 3], [6, 3], [7, 7], [13, 7], [14, 14], [30, 14],
  ];
  for (const [offset, day] of cases) {
    assert.equal(daysOverdue(inv(), at(offset)), offset, `offset ${offset}`);
    const cur = currentStep(inv(), at(offset));
    assert.equal(cur ? cur.day : null, day, `offset ${offset}`);
  }
});

test('before -3: nothing due, gentle heads-up is next', () => {
  assert.equal(dueStep(inv(), at(-4)), null);
  assert.equal(nextStep(inv(), at(-4)).day, -3);
  assert.equal(upcomingStep(inv(), at(-4)).day, -3);
  assert.match(deriveLog(inv(), at(-4)), /No reminders sent yet\. Next: the gentle heads-up on 2026-12-26/);
});

test('added on due date: Due today is current, gentle heads-up skipped', () => {
  assert.equal(dueStep(inv(), at(0)).day, 0);
  assert.equal(nextStep(inv(), at(0)).day, 0);
  assert.deepEqual(skippedSteps(inv(), at(0)), [-3]);
  assert.match(deriveLog(inv(), at(0)), /Due now: the due today/);
});

test('each stage becomes due on its day, earlier unsent stages skipped', () => {
  for (const s of STEPS) {
    assert.equal(dueStep(inv(), at(s.day)).day, s.day);
    assert.deepEqual(skippedSteps(inv(), at(s.day)), STEPS.filter(x => x.day < s.day).map(x => x.day));
  }
});

test('sent current stage: next is the upcoming stage, count accurate', () => {
  const i = inv([-3, 0]);
  assert.equal(dueStep(i, at(1)), null);
  assert.equal(nextStep(i, at(1)).day, 3);
  assert.match(deriveLog(i, at(1)), /^2 reminders sent\. Next: the polite follow-up on 2027-01-01/);
});

test('missed stages never resurface: at +7 with only -3 sent, firm is due', () => {
  const i = inv([-3]);
  assert.equal(dueStep(i, at(7)).day, 7);
  assert.deepEqual(skippedSteps(i, at(7)), [0, 3]);
});

test('all sent: nothing due or next', () => {
  const i = inv([-3, 0, 3, 7, 14]);
  assert.equal(dueStep(i, at(20)), null);
  assert.equal(nextStep(i, at(20)), null);
  assert.match(deriveLog(i, at(20)), /^5 reminders sent\. All reminders sent\./);
});

test('paid stops everything', () => {
  const i = markPaid(inv());
  assert.equal(dueStep(i, at(0)), null);
  assert.equal(nextStep(i, at(0)), null);
  assert.match(deriveLog(i, at(0)), /Settled/);
});

test('timezone decides today', () => {
  // 2026-12-29T02:00Z is still 2026-12-28 in New York, already 29th in Lagos.
  const now = new Date('2026-12-29T02:00:00Z');
  assert.equal(daysOverdue({ ...base, timeZone: 'Africa/Lagos' }, now), 0);
  assert.equal(daysOverdue({ ...base, timeZone: 'America/New_York' }, now), -1);
});

test('email has payment link', () => {
  const i = { ...inv(), paymentLink: 'https://pay.example/1' };
  assert.match(emailFor(i, { day: 3, tone: 'x' }).body, /pay\.example/);
});
test('classify', () => {
  assert.equal(classifyReply('Paid, receipt attached'), 'paid-claim');
  assert.equal(classifyReply('Will pay Friday'), 'promise');
  assert.equal(classifyReply('Amount is wrong'), 'dispute');
});

test('personalized email: business signature, replies go to the agent inbox', () => {
  const e = emailFor({ ...inv(), businessName: 'Jay Studio', replyToEmail: 'jay@example.com' }, { day: 0, tone: 'Due today' });
  assert.equal(e.subject, 'Invoice INV-1 from Jay Studio');
  assert.match(e.body, /reminder from Jay Studio/);
  assert.match(e.body, /Kind regards,\nJay Studio$/);
  assert.match(e.body, /reply to this email.*agent handling this invoice for Jay Studio/s);
  assert.equal(e.replyTo, undefined); // no owner bypass: agent reads replies
  assert.doesNotMatch(e.body, /jay@example\.com/);
  assert.equal(e.displayName, 'Jay Studio');
  assert.doesNotMatch(e.subject + e.body, /final notice|pay now|urgent|act now/i);
});
