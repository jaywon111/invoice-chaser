// Shared chase logic (browser + server). Keep lib/, public/ and root copies identical.
//
// Stage rule: the CURRENT stage is the latest stage whose day has arrived
// relative to the due date. Earlier stages that were never sent are skipped
// (superseded), never sent late out of order. So an invoice added on its due
// date is at "Due today", not stuck on the missed "Gentle heads-up".
const STEPS = [
  { day: -3, tone: 'Gentle heads-up' },
  { day: 0, tone: 'Due today' },
  { day: 3, tone: 'Polite follow-up' },
  { day: 7, tone: 'Firm reminder' },
  { day: 14, tone: 'Final notice' },
];

// Calendar-day difference between the due date and "today" in the invoice's
// timezone (browser sends its IANA zone; server falls back to its own date).
function todayParts(now, timeZone) {
  try {
    const p = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now);
    const g = t => Number(p.find(x => x.type === t).value);
    return [g('year'), g('month'), g('day')];
  } catch {
    return [now.getFullYear(), now.getMonth() + 1, now.getDate()];
  }
}
function daysOverdue(inv, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(inv.dueDate || ''));
  if (!m) return 0;
  const due = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const [y, mo, d] = todayParts(new Date(now), inv.timeZone);
  return Math.round((Date.UTC(y, mo - 1, d) - due) / 864e5);
}
const sentOf = inv => (inv.sentSteps || []).filter(d => STEPS.some(s => s.day === d));
// Latest stage whose day has arrived (null before the gentle heads-up window).
function currentStep(inv, now = new Date()) {
  const d = daysOverdue(inv, now);
  return [...STEPS].reverse().find(s => d >= s.day) || null;
}
// First stage still in the future.
function upcomingStep(inv, now = new Date()) {
  const d = daysOverdue(inv, now);
  return STEPS.find(s => d < s.day) || null;
}
// Stage the scheduler should send right now: current stage, if not sent yet.
// Reply-driven pauses: a client who says they paid, disputes, or asks a
// question must not keep getting reminders. A promise pauses until the
// promised date, then the chase resumes on its own.
const PAUSED_STATUSES = ['paid-claim', 'disputed', 'question'];
function isPaused(inv, now = new Date()) {
  if (PAUSED_STATUSES.includes(inv.status)) return true;
  if (inv.status === 'promise') return !inv.pausedUntil || new Date(inv.pausedUntil) > now;
  return false;
}
function dueStep(inv, now = new Date()) {
  if (inv.status === 'paid' || isPaused(inv, now)) return null;
  const cur = currentStep(inv, now);
  return cur && !sentOf(inv).includes(cur.day) ? cur : null;
}
// Next stage that will be sent: the due one now, else the next upcoming unsent.
function nextStep(inv, now = new Date()) {
  if (inv.status === 'paid' || isPaused(inv, now)) return null;
  const due = dueStep(inv, now);
  if (due) return due;
  const d = daysOverdue(inv, now);
  return STEPS.find(s => s.day > d && !sentOf(inv).includes(s.day)) || null;
}
// Stages already passed without being sent (superseded by the current stage).
function skippedSteps(inv, now = new Date()) {
  const cur = currentStep(inv, now);
  if (!cur) return [];
  return STEPS.filter(s => s.day < cur.day && !sentOf(inv).includes(s.day)).map(s => s.day);
}
function stageDate(inv, step) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(inv.dueDate || ''));
  if (!m) return null;
  const t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) + step.day * 864e5);
  return t.toISOString().slice(0, 10);
}
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
// One honest line describing exactly where the chase stands.
function deriveLog(inv, now = new Date()) {
  if (inv.status === 'paid') return 'Settled. The agent has stopped writing to this client.';
  if (inv.status === 'paid-claim') return 'Client says they have paid. Reminders paused — check, then mark paid.';
  if (inv.status === 'disputed') return 'Client disputes this invoice. Reminders paused until you resume.';
  if (inv.status === 'question') return 'Client asked a question. Reminders paused until you resume.';
  if (inv.status === 'promise' && isPaused(inv, now))
    return 'Client promised payment. Reminders paused until ' + String(inv.pausedUntil).slice(0, 10) + '.';
  const sent = sentOf(inv), due = dueStep(inv, now), next = nextStep(inv, now);
  const sentTxt = sent.length ? plural(sent.length, 'reminder') + ' sent. ' : 'No reminders sent yet. ';
  if (due) return sentTxt + 'Due now: the ' + due.tone.toLowerCase() + ' — the agent sends it automatically.';
  if (next) return sentTxt + 'Next: the ' + next.tone.toLowerCase() + ' on ' + stageDate(inv, next) + ', sent automatically.';
  return sentTxt + 'All reminders sent. Mark paid to close it out.';
}
// Unique per-invoice reply token: quoted in every reminder so a client reply
// matches exactly one invoice, even across owners with identical numbers.
function newReplyToken() {
  const c = globalThis.crypto;
  if (c && c.getRandomValues) {
    return [...c.getRandomValues(new Uint8Array(5))].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(16).slice(2, 12);
}
function emailFor(inv, step) {
  const business = String(inv.businessName || inv.from || '').trim();
  const amt = `${inv.currency || 'USD'} ${Number(inv.amount).toLocaleString('en-US')}`;
  const due = inv.dueDate;
  const intro = business ? `This is a reminder from ${business} about invoice ${inv.number}.` : `This is a reminder about invoice ${inv.number}.`;
  const pay = inv.paymentLink ? `\n\nPayment link: ${inv.paymentLink}` : '';
  // No Reply-To header: replies land in the agent's AgentMail inbox, where
  // the agent reads them, pauses the chase, and emails the owner a summary.
  const memory = inv.memoryHint ? '\n\n' + inv.memoryHint : '';
  const contact = memory + '\n\nPlease reply to this email to confirm payment, give a payment date, or ask a question. Your reply goes to the agent handling this invoice for ' + (business || 'us') + ', and it will pass your message on.';
  const sign = business ? `\n\nKind regards,\n${business}` : '\n\nKind regards';
  const messages = {
    '-3': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, due on ${due}.\n\nThis note is just a heads-up before the due date.${pay}${contact}${sign}`,
    '0': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, and it is due today, ${due}.\n\nPlease let us know when payment has been made.${pay}${contact}${sign}`,
    '3': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, and the due date was ${due}.\n\nCould you please check on payment and let us know the expected date?${pay}${contact}${sign}`,
    '7': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, and it was due on ${due}.\n\nPlease arrange payment, or reply with the date you expect to pay.${pay}${contact}${sign}`,
    '14': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, and it was due on ${due}.\n\nPlease arrange payment, or reply if any detail on the invoice needs correction.${pay}${contact}${sign}`,
  };
  const ref = inv.replyToken ? ` [ref:${inv.replyToken}]` : '';
  const subject = (business ? `Invoice ${inv.number} from ${business}` : `Invoice ${inv.number}`) + ref;
  return {
    subject,
    body: messages[String(step.day)] + (inv.replyToken ? `\n\nReference: ref:${inv.replyToken}` : ''),
    to: inv.email,
    businessName: business || undefined,
    displayName: business || undefined,
    // replyTo intentionally unset: client replies must reach the agent inbox.
  };
}

// Show/classify only the client's new words. Mail clients append the whole
// quoted reminder ("On Tue, ... AgentMail <...> wrote: > Hello ..."), which
// otherwise pollutes the ledger and can mislead classification.
function cleanReplyText(text = '') {
  let t = String(text || '').replace(/\r\n?/g, '\n').trim();
  const cuts = [
    /\n\s*On .{0,240}?wrote:\s*(?:\n|$)/i,
    /\s+On (?:Mon|Tue|Tues|Wed|Thu|Thur|Fri|Sat|Sun)[a-z]*,?\s+.{0,240}?wrote:\s*>?/i,
    /\s+On \d{1,2}[\s/-].{0,240}?wrote:\s*>?/i,
    /\n\s*-{2,}\s*Original Message\s*-{2,}/i,
    /\n\s*Begin forwarded message:/i,
    /\n\s*From:\s*.+\n\s*(?:Sent|Date):\s*.+/i,
  ];
  for (const re of cuts) {
    const m = re.exec(t);
    if (m && m.index > 0) t = t.slice(0, m.index).trim();
  }
  t = t.split('\n')
    .filter(line => !/^\s*>/.test(line))
    .filter(line => !/^\s*Reference:\s*ref:[a-f0-9]+\s*$/i.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t;
}

function classifyReply(text = '') {
  const t = ' ' + String(text).toLowerCase().replace(/\s+/g, ' ') + ' ';
  if (/dispute|wrong|incorrect|not agree|chargeback|never (received|agreed)/.test(t)) return 'dispute';
  const notPaid = /(haven't|have not|hasn't|not|n't|yet to) (paid|sent|transferred)|unpaid|not yet paid/.test(t);
  if (!notPaid && /\bpaid\b|payment (sent|made|done)|transferred|receipt attached|sent the (money|payment)/.test(t)) return 'paid-claim';
  if (/will pay|pay (on|by|tomorrow|next|this)|tomorrow|next week|promise|by (monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in \d+ days/.test(t)) return 'promise';
  if (/\?|how (do|can|to)|where (do|to)|payment link|bank details|invoice copy/.test(t)) return 'question';
  return 'other';
}
// When a promise expires and reminders may resume.
function parsePromiseUntil(text = '', now = new Date()) {
  const t = String(text).toLowerCase();
  const at = d => new Date(new Date(now).getTime() + d * 864e5).toISOString();
  if (/tomorrow/.test(t)) return at(1);
  const inDays = /in (\d+) days?/.exec(t); if (inDays) return at(Math.min(30, +inDays[1]));
  if (/next week/.test(t)) return at(7);
  const days = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
  const wd = days.findIndex(d => new RegExp('\\b' + d + '\\b').test(t));
  if (wd >= 0) { let diff = (wd - new Date(now).getDay() + 7) % 7; if (!diff) diff = 7; return at(diff); }
  return at(3);
}
function applyReply(inv, reply, now = new Date()) {
  const r = typeof reply === 'string' ? { text: reply } : (reply || {});
  const cleanText = cleanReplyText(r.text || '');
  const kind = r.kind || classifyReply(cleanText);
  const entry = { messageId: r.messageId || null, from: r.from || null, subject: r.subject || null,
    text: cleanText.slice(0, 2000), kind, at: r.at || now.toISOString() };
  inv.replies = [...(inv.replies || []), entry];
  inv.lastReply = entry;
  if (inv.status !== 'paid') {
    if (kind === 'paid-claim') inv.status = 'paid-claim';
    else if (kind === 'dispute') inv.status = 'disputed';
    else if (kind === 'question') inv.status = 'question';
    else if (kind === 'promise') { inv.status = 'promise'; inv.pausedUntil = parsePromiseUntil(entry.text, now); }
  }
  return kind;
}
function markPaid(inv) { inv.status = 'paid'; inv.paidAt = new Date().toISOString(); return inv; }
if (typeof module !== 'undefined') module.exports = {
  STEPS, daysOverdue, currentStep, upcomingStep, dueStep, nextStep,
  skippedSteps, stageDate, deriveLog, emailFor, cleanReplyText, classifyReply, applyReply, markPaid, isPaused, parsePromiseUntil, PAUSED_STATUSES, newReplyToken,
};
