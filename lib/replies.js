// Reply checking: client replies land in the agent's AgentMail inbox (the
// reminder sets no Reply-To, so nothing bypasses the agent to the owner).
// Each scheduler tick polls that inbox, matches messages to invoices,
// classifies them, pauses/stops the chase appropriately, and emails the
// owner a summary at the address saved with the invoice.
const { classifyReply, applyReply } = require('./chaser');
const memory = require('./memory');

const emailOf = v => {
  const s = Array.isArray(v) ? v[0] : v;
  const str = typeof s === 'string' ? s : (s && (s.email || s.address)) || '';
  const m = /[\w.+-]+@[\w-]+(\.[\w-]+)+/.exec(String(str));
  return m ? m[0].toLowerCase() : '';
};
const textOf = m => String(m.text || m.body || m.preview || '').trim();

// Match by invoice number mentioned in subject/body first (strongest),
// else by sender address against the client email on open invoices.
function matchInvoice(invoices, msg) {
  const hay = `${msg.subject || ''}\n${textOf(msg)}`.toLowerCase();
  const token = /ref:([a-f0-9]{6,})/.exec(hay);
  if (token) {
    const byToken = invoices.find(i => i.replyToken && i.replyToken.toLowerCase() === token[1]);
    if (byToken) return byToken;
  }
  const byNumber = invoices.filter(i => i.number && hay.includes(String(i.number).toLowerCase()));
  if (byNumber.length) return byNumber.find(i => i.status !== 'paid') || byNumber[0];
  const from = emailOf(msg.from);
  if (!from) return null;
  const bySender = invoices.filter(i => emailOf(i.email) === from && i.status !== 'paid');
  if (!bySender.length) return null;
  // Same client, several invoices: the most recently created open one.
  return bySender.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
}

const KIND_LABEL = {
  'paid-claim': 'says they have paid',
  promise: 'promised a payment date',
  dispute: 'disputes the invoice',
  question: 'asked a question',
  other: 'replied',
};
const ACTION = {
  'paid-claim': 'Reminders are paused. Check your account, then mark the invoice paid to close it, or resume the chase.',
  promise: 'Reminders are paused until the promised date, then resume automatically if still unpaid.',
  dispute: 'Reminders are paused until you resume them.',
  question: 'Reminders are paused until you resume them.',
  other: 'The chase continues on schedule.',
};

function ownerSummary(inv, entry) {
  const business = inv.businessName || 'your business';
  const amt = `${inv.currency || 'USD'} ${Number(inv.amount).toLocaleString('en-US')}`;
  return {
    to: inv.ownerEmail || inv.replyToEmail,
    subject: `[Invoice Chaser] ${inv.client} ${KIND_LABEL[entry.kind]} — ${inv.number}`,
    body: `Hello,\n\n${inv.client} replied about invoice ${inv.number} (${amt}, due ${inv.dueDate}) for ${business}.\n\n` +
      `What they said:\n"${entry.text.slice(0, 600)}"\n\n${ACTION[entry.kind]}\n\n` +
      `Ledger: https://invoice-chaser-carb3.sprites.app\n\n— Invoice Chaser, your agent`,
    displayName: business,
    businessName: business,
  };
}

// Process one inbox listing. `processed` is a Set of message ids already
// handled (persisted by the caller); ids are added only once handled, so a
// failed owner notification retries next tick without duplicating the reply.
async function processReplies(invoices, messages, { sendEmail, now = new Date(), processed = new Set(), ownAddress = '', ownAddresses = [] } = {}) {
  const own = new Set([ownAddress, ...ownAddresses].map(emailOf).filter(Boolean));
  const summary = { checked: messages.length, matched: [], unmatched: 0, notified: [], notifyFailed: [] };
  // Oldest first so a thread applies in order.
  const ordered = [...messages].sort((a, b) =>
    String(a.timestamp || a.createdAt || '').localeCompare(String(b.timestamp || b.createdAt || '')));
  for (const msg of ordered) {
    const id = msg.message_id || msg.id || null;
    if (id && processed.has(id)) continue;
    const from = emailOf(msg.from);
    const labels = msg.labels || [];
    // Skip our own sends and owner summaries sitting in the same inbox.
    if (own.has(from) || labels.includes('sent') ||
        /^\[Invoice Chaser\]/.test(msg.subject || '')) {
      if (id) processed.add(id);
      continue;
    }
    const inv = matchInvoice(invoices, msg);
    if (!inv) { summary.unmatched++; if (id) processed.add(id); continue; }
    const already = id && (inv.replies || []).some(r => r.messageId === id);
    let entry;
    if (already) {
      entry = inv.replies.find(r => r.messageId === id);
    } else {
      const kind = applyReply(inv, {
        messageId: id, from, subject: msg.subject || null,
        text: textOf(msg), at: msg.timestamp || msg.createdAt || now.toISOString(),
      }, now);
      entry = inv.lastReply;
      memory.remember(inv, entry.kind, entry.text).catch(() => {});
      summary.matched.push({ id: inv.id, number: inv.number, kind, status: inv.status });
    }
    // Notify the owner (their saved email). No owner address = nothing to do.
    if ((inv.ownerEmail || inv.replyToEmail) && sendEmail) {
      const res = await sendEmail(ownerSummary(inv, entry));
      if (!res.ok) { summary.notifyFailed.push({ id: inv.id, number: inv.number, error: res.error || res.mode }); continue; }
      summary.notified.push({ id: inv.id, number: inv.number, kind: entry.kind });
    }
    if (id) processed.add(id);
  }
  return summary;
}

module.exports = { processReplies, matchInvoice, ownerSummary, emailOf, classifyReply };
