// Client memory via Pinecone Sprites connector, with local-ledger fallback.
// Pinecone stores semantic records of replies/payments per owner namespace;
// before a reminder, similar past behaviour adjusts wording (never schedule).
const crypto = require('crypto');
const connectors = require('./connectors');
const INDEX = process.env.PINECONE_INDEX || 'invoice-chaser-memory';
const MODEL = 'multilingual-e5-large', DIM = 1024;
const nsOf = owner => 'owner-' + crypto.createHash('sha256').update(String(owner || '').toLowerCase()).digest('hex').slice(0, 24);
let indexReady = null;

async function gateway() { return connectors.discover('pinecone'); }
async function call(path, body, method = 'POST') {
  const base = await gateway(); if (!base) return null;
  try {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'X-Pinecone-Api-Version': '2025-10' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    return r.ok ? d : null;
  } catch { return null; }
}
async function ensureIndex() {
  if (indexReady !== null) return indexReady;
  const list = await call('/indexes', undefined, 'GET');
  if (!list) return (indexReady = false);
  const names = (list.indexes || []).map(i => i.name);
  if (!names.includes(INDEX)) {
    const made = await call('/indexes', { name: INDEX, dimension: DIM, metric: 'cosine',
      spec: { serverless: { cloud: 'aws', region: 'us-east-1' } } });
    if (!made) return (indexReady = false);
  }
  return (indexReady = true);
}
async function embed(text, type) {
  const d = await call('/embed', { model: MODEL, inputs: [{ text: String(text).slice(0, 2000) }],
    parameters: { input_type: type, truncate: 'END' } });
  return d && d.data && d.data[0] && d.data[0].values;
}
// Record a reply/payment event. Fire-and-forget safe: returns bool.
async function remember(inv, kind, text) {
  if (!inv || !inv.ownerEmail) return false;
  if (!(await ensureIndex())) return false;
  const body = `Client ${inv.client} (${inv.email}) invoice ${inv.number}: ${kind}. ${text || ''}`;
  const values = await embed(body, 'passage'); if (!values) return false;
  const id = crypto.createHash('sha256').update(nsOf(inv.ownerEmail) + '|' + inv.number + '|' + kind + '|' + body).digest('hex').slice(0, 32);
  const d = await call(`/indexes/${INDEX}/vectors/upsert`, { namespace: nsOf(inv.ownerEmail),
    vectors: [{ id, values, metadata: { client_email: String(inv.email).toLowerCase(), kind, text: String(text || '').slice(0, 500), at: new Date().toISOString() } }] });
  return !!d;
}
function hintFromKinds(kinds) {
  if (kinds.includes('dispute')) return 'Last time there was a question about the details, so please reply if anything on this invoice needs correcting.';
  if (kinds.includes('question')) return 'If anything about payment is unclear, just reply and we will sort it out.';
  if (kinds.includes('promise')) return 'A short reply with your expected payment date helps us plan.';
  if (kinds.includes('paid-late')) return 'Please arrange payment by the due date this time, or reply early if timing is tight.';
  if (kinds.includes('paid')) return 'Thank you for settling the last invoice; hoping this one is just as smooth.';
  return null;
}
// Semantic recall for this client; null when connector/index unavailable.
async function recall(inv) {
  if (!inv || !inv.ownerEmail || !(await ensureIndex())) return null;
  const values = await embed(`Payment behaviour and replies from client ${inv.client} ${inv.email}`, 'query');
  if (!values) return null;
  const d = await call(`/indexes/${INDEX}/query`, { namespace: nsOf(inv.ownerEmail), vector: values, topK: 5,
    includeMetadata: true, filter: { client_email: { $eq: String(inv.email).toLowerCase() } } });
  const kinds = ((d && d.matches) || []).map(m => m.metadata && m.metadata.kind).filter(Boolean);
  return kinds.length ? { source: 'pinecone', kinds, hint: hintFromKinds(kinds) } : null;
}
// Fallback: derive same hint from local ledger history (other invoices, same client).
function localRecall(invoices, inv) {
  const kinds = [];
  for (const o of invoices || []) {
    if (o === inv || String(o.email).toLowerCase() !== String(inv.email).toLowerCase()) continue;
    if (String(o.ownerEmail).toLowerCase() !== String(inv.ownerEmail).toLowerCase()) continue;
    for (const r of o.replies || []) kinds.push(r.kind);
    if (o.status === 'paid') kinds.push(o.paidAt && o.dueDate && o.paidAt.slice(0, 10) > o.dueDate ? 'paid-late' : 'paid');
  }
  return kinds.length ? { source: 'local', kinds, hint: hintFromKinds(kinds) } : null;
}
async function hintFor(invoices, inv) {
  try { return (await recall(inv)) || localRecall(invoices, inv); }
  catch { return localRecall(invoices, inv); }
}
module.exports = { remember, recall, localRecall, hintFor, hintFromKinds, nsOf, INDEX, _reset: () => { indexReady = null; } };
