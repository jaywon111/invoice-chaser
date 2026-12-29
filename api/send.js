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
async function getJson(url, headers) {
  try {
    const r = await fetch(url, { headers });
    return await r.json().catch(() => ({}));
  } catch { return {}; }
}
async function inboxId(base, headers) {
  if (process.env.AGENTMAIL_INBOX_ID) return process.env.AGENTMAIL_INBOX_ID;
  if (inboxCache[base]) return inboxCache[base];
  // Org-scoped keys can list inboxes. Inbox-scoped keys cannot (403
  // missing_permission / inbox_read), so fall back to /v0/auth/me, which
  // returns the key's own inbox_id, before trying to create an inbox.
  const d = await getJson(`${base}/v0/inboxes`, headers);
  const list = d.inboxes || d.data || [];
  let inbox = list[0] && (list[0].inbox_id || list[0].email);
  if (!inbox) {
    const me = await getJson(`${base}/v0/auth/me`, headers);
    inbox = me.inbox_id || (me.scope_type === 'inbox' && me.scope_id) ||
      (me.inbox && (me.inbox.inbox_id || me.inbox.email)) || null;
  }
  if (!inbox) {
    const c = await fetch(`${base}/v0/inboxes`, { method: 'POST', headers, body: JSON.stringify({ username: 'invoice-chaser', display_name: 'Invoice Chaser', client_id: 'invoice-chaser-sprite' }) });
    const cd = await c.json().catch(() => ({}));
    inbox = cd.inbox_id || cd.email || null;
  }
  if (inbox) inboxCache[base] = inbox;
  return inbox;
}
// Programmatic send used by the scheduler and manual-send endpoint.
// ok=true only when AgentMail accepted the message; simulated mode (no
// connector/key) is ok=false so stages are never falsely marked sent.
async function sendEmail({ to, subject, body }) {
  const gateway = await discoverGateway();
  const key = process.env.AGENTMAIL_API_KEY;
  if (!gateway && !key) return { ok: false, mode: 'simulated', to, subject, error: 'AgentMail connector not connected' };
  const base = gateway || 'https://api.agentmail.to';
  const headers = { 'Content-Type': 'application/json', ...(gateway ? {} : { Authorization: `Bearer ${key}` }) };
  try {
    const inbox = await inboxId(base, headers);
    if (!inbox) return { ok: false, mode: 'live', error: 'no AgentMail inbox available' };
    const r = await fetch(`${base}/v0/inboxes/${encodeURIComponent(inbox)}/messages/send`, { method: 'POST', headers, body: JSON.stringify({ to: [to], subject, text: body }) });
    const text = await r.text().catch(() => '');
    return { ok: r.ok, mode: gateway ? 'live-connector' : 'live', from: inbox, status: r.status, body: text.slice(0, 500), ...(r.ok ? {} : { error: 'AgentMail HTTP ' + r.status }) };
  } catch (e) { return { ok: false, mode: 'live', error: String(e.message || e) }; }
}
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { to, subject, body } = req.body || {};
  if (!to || !subject) return res.status(400).json({ error: 'to+subject required' });
  const r = await sendEmail({ to, subject, body });
  if (r.mode === 'simulated') return res.json({ ...r, note: 'AgentMail connector not connected yet; connect it in Fly dashboard (Connectors > AgentMail, grant invoice-chaser) for live send' });
  res.status(r.ok ? 200 : 502).json(r);
};
module.exports.sendEmail = sendEmail;
module.exports.discoverGateway = discoverGateway;
module.exports.inboxId = inboxId;
module.exports._clearInboxCache = () => { inboxCache = {}; };
