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
function dueStep(inv, now = new Date()) {
  if (inv.status === 'paid') return null;
  const cur = currentStep(inv, now);
  return cur && !sentOf(inv).includes(cur.day) ? cur : null;
}
// Next stage that will be sent: the due one now, else the next upcoming unsent.
function nextStep(inv, now = new Date()) {
  if (inv.status === 'paid') return null;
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
  const sent = sentOf(inv), due = dueStep(inv, now), next = nextStep(inv, now);
  const sentTxt = sent.length ? plural(sent.length, 'reminder') + ' sent. ' : 'No reminders sent yet. ';
  if (due) return sentTxt + 'Due now: the ' + due.tone.toLowerCase() + ' — the agent sends it automatically.';
  if (next) return sentTxt + 'Next: the ' + next.tone.toLowerCase() + ' on ' + stageDate(inv, next) + ', sent automatically.';
  return sentTxt + 'All reminders sent. Mark paid to close it out.';
}
function emailFor(inv, step) {
  const business = String(inv.businessName || inv.from || '').trim();
  const replyToEmail = String(inv.replyToEmail || '').trim();
  const amt = `${inv.currency || 'USD'} ${Number(inv.amount).toLocaleString('en-US')}`;
  const due = inv.dueDate;
  const intro = business ? `This is a reminder from ${business} about invoice ${inv.number}.` : `This is a reminder about invoice ${inv.number}.`;
  const pay = inv.paymentLink ? `\n\nPayment link: ${inv.paymentLink}` : '';
  const contact = replyToEmail ? `\n\nIf you have a question, reply to this email or contact ${business || 'us'} at ${replyToEmail}.` : '\n\nIf you have a question, please reply to this email.';
  const sign = business ? `\n\nKind regards,\n${business}${replyToEmail ? '\n' + replyToEmail : ''}` : '\n\nKind regards';
  const messages = {
    '-3': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, due on ${due}.\n\nThis note is just a heads-up before the due date.${pay}${contact}${sign}`,
    '0': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, and it is due today, ${due}.\n\nPlease let us know when payment has been made.${pay}${contact}${sign}`,
    '3': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, and the due date was ${due}.\n\nCould you please check on payment and let us know the expected date?${pay}${contact}${sign}`,
    '7': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, and it was due on ${due}.\n\nPlease arrange payment, or reply with the date you expect to pay.${pay}${contact}${sign}`,
    '14': `Hello ${inv.client},\n\n${intro} The amount is ${amt}, and it was due on ${due}.\n\nPlease arrange payment, or reply if any detail on the invoice needs correction.${pay}${contact}${sign}`,
  };
  const subject = business ? `Invoice ${inv.number} from ${business}` : `Invoice ${inv.number}`;
  return {
    subject,
    body: messages[String(step.day)],
    to: inv.email,
    businessName: business || undefined,
    displayName: business || undefined,
    replyTo: replyToEmail ? (business ? `${business} <${replyToEmail}>` : replyToEmail) : undefined,
  };
}
function classifyReply(text = '') {
  const t = text.toLowerCase();
  if (/paid|payment sent|transferred|receipt/.test(t)) return 'paid-claim';
  if (/dispute|wrong|incorrect|not agree|chargeback/.test(t)) return 'dispute';
  if (/tomorrow|next week|friday|monday|will pay|promise|by \w+/.test(t)) return 'promise';
  if (/\?|how|where|link/.test(t)) return 'question';
  return 'other';
}
function applyReply(inv, text) {
  const kind = classifyReply(text);
  inv.replies = [...(inv.replies || []), { text, kind, at: new Date().toISOString() }];
  if (kind === 'paid-claim') inv.status = 'paid-claim';
  if (kind === 'dispute') inv.status = 'disputed';
  return inv;
}
function markPaid(inv) { inv.status = 'paid'; inv.paidAt = new Date().toISOString(); return inv; }
if (typeof module !== 'undefined') module.exports = {
  STEPS, daysOverdue, currentStep, upcomingStep, dueStep, nextStep,
  skippedSteps, stageDate, deriveLog, emailFor, classifyReply, applyReply, markPaid,
};
