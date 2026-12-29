// Send chase email. On a Sprite, uses the AgentMail Sprites connector gateway:
// the API key stays in the Fly org, never on the Sprite. Discovery via
// `sprite-env connectors find agentmail` (cached). Falls back to a direct
// AGENTMAIL_API_KEY (local dev only), then to simulated mode (demo-safe).
const { execFile } = require('child_process');
let gatewayCache;
function discoverGateway() {
  if (process.env.AGENTMAIL_GATEWAY_URL) return Promise.resolve(process.env.AGENTMAIL_GATEWAY_URL.replace(/\/$/, ''));
  if (gatewayCache !== undefined) return Promise.resolve(gatewayCache);
  return new Promise(resolve => {
    execFile('sprite-env', ['connectors', 'find', 'agentmail'], { timeout: 8000 }, (err, stdout) => {
      try { const d = JSON.parse(stdout); const url = d.match === 'connected' && d.connector && d.connector.gateway_base_url; gatewayCache = url ? url.replace(/\/$/, '') : null; }
      catch { gatewayCache = null; }
      resolve(gatewayCache);
    });
  });
}
let inboxCache = {};
const preferredEmail = () => String(process.env.AGENTMAIL_PREFERRED_EMAIL || 'ledgerpost-700@agentmail.to').trim().toLowerCase();
const addressesOf = box => [...new Set([box && box.inbox_id, box && box.email, ...((box && box.aliases) || [])].filter(Boolean).map(x => String(x).toLowerCase()))];
let displayNameCache = {};
async function getJson(url, headers) {
  try {
    const r = await fetch(url, { headers });
    return await r.json().catch(() => ({}));
  } catch { return {}; }
}
async function inboxInfo(base, headers) {
  const wantedId = String(process.env.AGENTMAIL_INBOX_ID || '').trim().toLowerCase();
  if (wantedId) return { inbox_id: wantedId, email: preferredEmail(), aliases: [], addresses: [...new Set([wantedId, preferredEmail()])] };
  if (inboxCache[base]) return inboxCache[base];
  // Org-scoped keys can list inboxes. Inbox-scoped keys cannot (403
  // missing_permission / inbox_read), so fall back to /v0/auth/me, which
  // returns the key's own inbox_id, before trying to create an inbox.
  // AgentMail inbox_id never changes when the main email is renamed; the
  // old address stays as an alias. Prefer the renamed main address when
  // listing, and never guess between multiple unrelated inboxes.
  const d = await getJson(`${base}/v0/inboxes`, headers);
  const list = d.inboxes || d.data || [];
  let box = list.find(x => String(x.email || '').toLowerCase() === preferredEmail()) ||
    list.find(x => addressesOf(x).includes(preferredEmail())) ||
    (list.length === 1 ? list[0] : null);
  if (!box && list.length > 1) return null;
  if (!box) {
    const me = await getJson(`${base}/v0/auth/me`, headers);
    const id = me.inbox_id || (me.scope_type === 'inbox' && me.scope_id) ||
      (me.inbox && (me.inbox.inbox_id || me.inbox.email)) || null;
    if (id) box = { inbox_id: id, email: (me.inbox && me.inbox.email) || null, aliases: (me.inbox && me.inbox.aliases) || [] };
  }
  if (!box) {
    const c = await fetch(`${base}/v0/inboxes`, { method: 'POST', headers, body: JSON.stringify({ username: 'ledgerpost-700', display_name: 'Invoice Chaser', client_id: 'invoice-chaser-sprite' }) });
    box = await c.json().catch(() => ({}));
    if (!box.inbox_id && !box.email) box = null;
  }
  if (box) {
    box = { ...box, inbox_id: box.inbox_id || box.email, addresses: [...new Set([...addressesOf(box), preferredEmail()])] };
    inboxCache[base] = box;
  }
  return box;
}
async function inboxId(base, headers) {
  const box = await inboxInfo(base, headers);
  return box && box.inbox_id;
}
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function htmlFor(body) {
  return '<!doctype html><html><body style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#222">' +
    String(body || '').split(/\n{2,}/).map(p => `<p>${escHtml(p).replace(/\n/g, '<br>')}</p>`).join('') +
    '</body></html>';
}
// AgentMail controls the From display name on the inbox, not per message.
// Best effort: update it to the business name before sending. Inbox-scoped
// keys may be refused (403); the subject, body and Reply-To still identify
// the business, so a refusal never blocks the reminder.
async function setDisplayName(base, headers, inbox, displayName) {
  const name = String(displayName || '').trim().slice(0, 120);
  if (!name) return false;
  const key = `${base}|${inbox}`;
  if (displayNameCache[key] === name) return true;
  try {
    const r = await fetch(`${base}/v0/inboxes/${encodeURIComponent(inbox)}`, {
      method: 'PATCH', headers, body: JSON.stringify({ display_name: name }),
    });
    if (r.ok) displayNameCache[key] = name;
    return r.ok;
  } catch { return false; }
}
// Programmatic send used by the scheduler and manual-send endpoint.
// ok=true only when AgentMail accepted the message; simulated mode (no
// connector/key) is ok=false so stages are never falsely marked sent.
async function sendEmail({ to, subject, body, replyTo, displayName, businessName }) {
  const gateway = await discoverGateway();
  const key = process.env.AGENTMAIL_API_KEY;
  if (!gateway && !key) return { ok: false, mode: 'simulated', to, subject, error: 'AgentMail connector not connected' };
  const base = gateway || 'https://api.agentmail.to';
  const headers = { 'Content-Type': 'application/json', ...(gateway ? {} : { Authorization: `Bearer ${key}` }) };
  try {
    const box = await inboxInfo(base, headers);
    const inbox = box && box.inbox_id;
    if (!inbox) return { ok: false, mode: 'live', error: 'no AgentMail inbox available' };
    const displayNameSet = await setDisplayName(base, headers, inbox, displayName || businessName);
    const payload = { to: [to], subject, text: body, html: htmlFor(body) };
    if (replyTo) payload.reply_to = [replyTo];
    const r = await fetch(`${base}/v0/inboxes/${encodeURIComponent(inbox)}/messages/send`, { method: 'POST', headers, body: JSON.stringify(payload) });
    const text = await r.text().catch(() => '');
    return { ok: r.ok, mode: gateway ? 'live-connector' : 'live', from: (box && box.email) || inbox, from_id: inbox, from_email: (box && box.email) || null, display_name: displayName || businessName || null, display_name_set: displayNameSet, reply_to: replyTo || null, status: r.status, body: text.slice(0, 500), ...(r.ok ? {} : { error: 'AgentMail HTTP ' + r.status }) };
  } catch (e) { return { ok: false, mode: 'live', error: String(e.message || e) }; }
}

// Poll the agent inbox for client replies. List first; fetch the full body
// only for messages whose listing has no text (preview usually suffices).
async function listMessages(limit = 50) {
  const gateway = await discoverGateway();
  const key = process.env.AGENTMAIL_API_KEY;
  if (!gateway && !key) return { ok: false, mode: 'simulated', messages: [], error: 'AgentMail connector not connected' };
  const base = gateway || 'https://api.agentmail.to';
  const headers = { 'Content-Type': 'application/json', ...(gateway ? {} : { Authorization: `Bearer ${key}` }) };
  try {
    const box = await inboxInfo(base, headers);
    const inbox = box && box.inbox_id;
    if (!inbox) return { ok: false, mode: 'live', messages: [], error: 'no AgentMail inbox available' };
    const r = await fetch(`${base}/v0/inboxes/${encodeURIComponent(inbox)}/messages?limit=${limit}`, { headers });
    if (!r.ok) return { ok: false, mode: gateway ? 'live-connector' : 'live', inbox, email: box.email || null, addresses: box.addresses || [inbox], messages: [], error: 'AgentMail HTTP ' + r.status };
    const d = await r.json().catch(() => ({}));
    const list = d.messages || d.data || [];
    let detailFetches = 0;
    for (const m of list) {
      if (!m.text && !m.preview && (m.message_id || m.id) && detailFetches < 20) {
        detailFetches++;
        const full = await getJson(`${base}/v0/inboxes/${encodeURIComponent(inbox)}/messages/${encodeURIComponent(m.message_id || m.id)}`, headers);
        if (full.text) m.text = full.text;
        if (!m.subject && full.subject) m.subject = full.subject;
        if (!m.from && full.from) m.from = full.from;
      }
    }
    return { ok: true, mode: gateway ? 'live-connector' : 'live', inbox, email: box.email || null, addresses: box.addresses || [inbox], messages: list };
  } catch (e) { return { ok: false, mode: 'live', messages: [], error: String(e.message || e) }; }
}
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { to, subject, body, replyTo, reply_to, displayName, businessName } = req.body || {};
  if (!to || !subject) return res.status(400).json({ error: 'to+subject required' });
  const r = await sendEmail({ to, subject, body, replyTo: replyTo || reply_to, displayName, businessName });
  if (r.mode === 'simulated') return res.json({ ...r, note: 'AgentMail connector not connected yet; connect it in Fly dashboard (Connectors > AgentMail, grant invoice-chaser) for live send' });
  res.status(r.ok ? 200 : 502).json(r);
};
module.exports.sendEmail = sendEmail;
module.exports.listMessages = listMessages;
module.exports.discoverGateway = discoverGateway;
module.exports.inboxId = inboxId;
module.exports.inboxInfo = inboxInfo;
module.exports._clearInboxCache = () => { inboxCache = {}; displayNameCache = {}; };
module.exports.htmlFor = htmlFor;
module.exports.setDisplayName = setDisplayName;
