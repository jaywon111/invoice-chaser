const http = require('http'), fs = require('fs'), path = require('path');
const send = require('./api/send');
const store = require('./lib/store');
const scheduler = require('./lib/scheduler');
const { createAuth, normEmail } = require('./lib/auth');
const { classifyReply, cleanReplyText, nextStep, dueStep, deriveLog, emailFor, markPaid, newReplyToken, STEPS } = require('./lib/chaser');
const connectors = require('./lib/connectors');
const memory = require('./lib/memory');
const workos = require('./lib/workos');
const crypto = require('crypto');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function cleanInvoice(raw, existing, ownerEmail) {
  const inv = existing || {};
  const str = (v, max) => String(v ?? '').trim().slice(0, max);
  inv.id = raw.id ?? inv.id ?? Date.now();
  inv.number = str(raw.number || inv.number || ('INV-' + Math.floor(1000 + Math.random() * 9000)), 32);
  inv.businessName = str(raw.businessName ?? raw.from ?? inv.businessName ?? inv.from, 120);
  // Owner is set by the server from the session, never trusted from the client.
  if (ownerEmail) inv.ownerEmail = ownerEmail;
  inv.replyToEmail = inv.ownerEmail || str(raw.replyToEmail ?? inv.replyToEmail, 200);
  if (!inv.replyToken) inv.replyToken = newReplyToken();
  inv.client = str(raw.client ?? inv.client, 120);
  inv.email = str(raw.email ?? inv.email, 200);
  inv.amount = Number(raw.amount ?? inv.amount);
  inv.currency = str(raw.currency || inv.currency || 'USD', 8);
  inv.dueDate = str(raw.dueDate ?? inv.dueDate, 10);
  if (raw.timeZone || inv.timeZone) inv.timeZone = str(raw.timeZone || inv.timeZone, 64);
  if (raw.paymentLink || inv.paymentLink) inv.paymentLink = str(raw.paymentLink || inv.paymentLink, 500);
  // Paid is sticky; reply pauses outrank a stale browser 'open', so sync can
  // never un-pause a chase the agent paused after reading a client reply.
  const rank = { paid: 5, disputed: 4, 'paid-claim': 3, question: 2, promise: 1, open: 0 };
  inv.status = (rank[raw.status] || 0) > (rank[inv.status] || 0) ? raw.status : (inv.status || raw.status || 'open');
  if (inv.status === 'promise') inv.pausedUntil = inv.pausedUntil || raw.pausedUntil;
  const seenReply = new Set((inv.replies || []).map(r => r.messageId).filter(Boolean));
  inv.replies = [...(inv.replies || []), ...(raw.replies || []).filter(r => !r.messageId || !seenReply.has(r.messageId))];
  inv.lastReply = inv.lastReply || raw.lastReply || null;
  if (inv.status === 'paid') inv.paidAt = raw.paidAt || inv.paidAt || new Date().toISOString();
  inv.sentSteps = [...new Set([...(inv.sentSteps || []), ...(raw.sentSteps || [])])]
    .filter(d => STEPS.some(s => s.day === d)).sort((a, b) => a - b);
  inv.createdAt = inv.createdAt || raw.createdAt || new Date().toISOString();
  return inv;
}
function valid(inv) {
  return inv.client && EMAIL_RE.test(inv.email) && !inv.email.endsWith('.example') &&
    Number.isFinite(inv.amount) && inv.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(inv.dueDate);
}
const present = inv => ({ ...inv, log: deriveLog(inv),
  replies: (inv.replies || []).map(r => ({ ...r, text: cleanReplyText(r.text || '') })),
  lastReply: inv.lastReply ? { ...inv.lastReply, text: cleanReplyText(inv.lastReply.text || '') } : null });

// deps injectable for tests: {sendEmail, listMessages, discoverGateway,
// load/save/loadMeta/saveMeta/loadAuth/saveAuth, startScheduler}
function createApp(deps = {}) {
  const sendEmail = deps.sendEmail || send.sendEmail;
  const listMessages = deps.listMessages || (() => send.listMessages(50));
  const discoverGateway = deps.discoverGateway || send.discoverGateway;
  const db = {
    load: deps.load || store.load, save: deps.save || store.save,
    loadMeta: deps.loadMeta || store.loadMeta, saveMeta: deps.saveMeta || store.saveMeta,
    loadAuth: deps.loadAuth || store.loadAuth, saveAuth: deps.saveAuth || store.saveAuth,
  };
  const auth = createAuth({ load: db.loadAuth, save: db.saveAuth });
  // Automatic reminders + reply polling run here, on the Sprite, whether or
  // not anyone has the page open. Tick on boot + every minute.
  const sched = scheduler.start({
    load: db.load, save: db.save, sendEmail, fetchReplies: listMessages,
    loadMeta: db.loadMeta, saveMeta: db.saveMeta,
    intervalMs: deps.intervalMs || Number(process.env.SCHEDULER_INTERVAL_MS || 60 * 1000),
    autostart: deps.startScheduler !== false,
  });
  const own = (invoices, email) => invoices.filter(i => normEmail(i.ownerEmail) === email);

  const server = http.createServer((req, res) => {
    // CORS so the Vercel mirror can talk to this Sprite (the agent's home).
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    const json = (code, o) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    const readBody = cb => {
      let b = '';
      req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
      req.on('end', () => { try { cb(JSON.parse(b || '{}')); } catch { json(400, { error: 'bad json' }); } });
    };
    const url = req.url.split('?')[0];
    const token = (/^Bearer\s+(.+)$/.exec(req.headers.authorization || '') || [])[1];
    const me = auth.sessionEmail(token);
    const requireAuth = () => { if (!me) json(401, { error: 'login required' }); return me; };

    if (url === '/api/health') return Promise.all([discoverGateway(), connectors.discover('pinecone'), workos.configured()]).then(([g, pc, wo]) => json(200, {
      ok: true, agent: 'invoice-chaser', sprite: process.env.SPRITE_NAME || null,
      agentmail_connector: g ? 'connected' : 'not-connected',
      pinecone_connector: pc ? 'connected' : 'not-connected', client_memory: pc ? 'pinecone' : 'local-fallback',
      workos_login: !!wo,
      scheduler: { running: sched.state.running, interval_ms: sched.state.intervalMs, last_tick_at: sched.state.lastTickAt, last_result: sched.state.lastResult },
      reply_polling: true, multi_user: true, store: 'disk',
    }));

    // --- optional WorkOS AuthKit login (PKCE); fallback below untouched ---
    if (url === '/api/auth/workos/start' && req.method === 'GET') return (async () => {
      if (!(await workos.configured())) return json(501, { error: 'WorkOS not configured yet' });
      const state = crypto.randomBytes(24).toString('base64url');
      const { verifier, challenge } = workos.pkce();
      auth.putOauth(state, verifier);
      res.statusCode = 302; res.setHeader('Location', workos.startUrl(state, challenge)); res.end();
    })();
    if (url === '/api/auth/workos/callback' && req.method === 'GET') return (async () => {
      const q = new URL(req.url, 'http://x').searchParams;
      const verifier = auth.takeOauth(q.get('state'));
      if (!verifier || !q.get('code')) { res.statusCode = 302; res.setHeader('Location', '/#workos_error=expired'); return res.end(); }
      const r = await workos.exchange(q.get('code'), verifier);
      if (r.error) { res.statusCode = 302; res.setHeader('Location', '/#workos_error=' + encodeURIComponent(r.error)); return res.end(); }
      const sess = auth.createSession(r.email);
      const invoices = db.load(); let claimed = 0;
      for (const inv of invoices) if (!inv.ownerEmail && normEmail(inv.replyToEmail) === r.email) { inv.ownerEmail = r.email; claimed++; }
      if (claimed) db.save(invoices);
      res.statusCode = 302;
      res.setHeader('Location', '/#workos_token=' + sess.token + '&email=' + encodeURIComponent(r.email));
      res.end();
    })();
    // --- login: 6-digit code by AgentMail ---
    if (url === '/api/auth/request' && req.method === 'POST') return readBody(async body => {
      const email = normEmail(body.email);
      if (!EMAIL_RE.test(email)) return json(400, { error: 'valid email required' });
      const { code, error } = auth.requestCode(email);
      if (error) return json(429, { error });
      const r = await sendEmail({ to: email, subject: 'Your Invoice Chaser login code',
        body: `Hello,\n\nYour Invoice Chaser login code is ${code}. It expires in 10 minutes.\n\nIf you did not request this, ignore this email.\n\n— Invoice Chaser`,
        displayName: 'Invoice Chaser', businessName: 'Invoice Chaser' });
      if (!r.ok) return json(502, { error: 'could not send code email: ' + (r.error || r.mode) });
      json(200, { sent: true });
    });
    if (url === '/api/auth/verify' && req.method === 'POST') return readBody(body => {
      const { token: t, email, error } = auth.verifyCode(body.email, body.code);
      if (error) return json(401, { error });
      // Claim pre-login legacy invoices addressed to this owner.
      const invoices = db.load(); let claimed = 0;
      for (const inv of invoices) if (!inv.ownerEmail && normEmail(inv.replyToEmail) === email) {
        inv.ownerEmail = email; if (!inv.replyToken) inv.replyToken = newReplyToken(); claimed++;
      }
      if (claimed) db.save(invoices);
      json(200, { token: t, email, claimed, hasPassword: auth.hasPassword(email) });
    });
    if (url === '/api/auth/password' && req.method === 'POST') return readBody(body => {
      const r = auth.loginPassword(body.email, body.password);
      if (r.error) return json(401, { error: r.error });
      json(200, r);
    });
    if (url === '/api/auth/set-password' && req.method === 'POST') {
      if (!requireAuth()) return;
      return readBody(body => {
        const r = auth.setPassword(me, body.password);
        if (r.error) return json(400, { error: r.error });
        json(200, { ok: true, hasPassword: true });
      });
    }
    if (url === '/api/auth/me' && req.method === 'GET') {
      if (!requireAuth()) return;
      return json(200, { email: me, hasPassword: auth.hasPassword(me) });
    }
    if (url === '/api/auth/logout' && req.method === 'POST') {
      auth.logout(token); return json(200, { ok: true });
    }

    if (url.startsWith('/api/invoices') || url === '/api/send') { if (!requireAuth()) return; }

    if (url === '/api/invoices' && req.method === 'GET')
      return json(200, { invoices: own(db.load(), me).map(present) });
    if (url === '/api/invoices' && req.method === 'POST') return readBody(async body => {
      const invoices = db.load();
      if (own(invoices, me).length >= 200) return json(400, { error: 'ledger full' });
      const inv = cleanInvoice(body, null, me);
      if (!valid(inv)) return json(400, { error: 'client, valid email, amount and due date required' });
      if (invoices.some(i => String(i.id) === String(inv.id) && normEmail(i.ownerEmail) === me))
        return json(409, { error: 'already exists' });
      invoices.unshift(inv); db.save(invoices);
      await sched.run(); // due stage (if any) goes out now, automatically
      json(201, { invoice: present(db.load().find(i => i.replyToken === inv.replyToken) || inv) });
    });
    // Browser sync: merge this owner's local invoices into the backend ledger.
    // Other owners' rows are never read back or touched.
    if (url === '/api/invoices/sync' && req.method === 'POST') return readBody(async body => {
      const invoices = db.load();
      for (const raw of (body.invoices || []).slice(0, 200)) {
        const existing = invoices.find(i => String(i.id) === String(raw.id) && normEmail(i.ownerEmail) === me);
        const inv = cleanInvoice(raw, existing, me);
        if (!valid(inv)) continue;
        if (!existing) invoices.unshift(inv);
      }
      db.save(invoices);
      await sched.run();
      json(200, { invoices: own(db.load(), me).map(present) });
    });
    const m = /^\/api\/invoices\/([^/]+)\/(paid|send|resume|delete)$/.exec(url);
    if (m && req.method === 'POST') return readBody(async () => {
      const invoices = db.load();
      const inv = invoices.find(i => String(i.id) === decodeURIComponent(m[1]) && normEmail(i.ownerEmail) === me);
      if (!inv) return json(404, { error: 'invoice not found' });
      if (m[2] === 'delete') { db.save(invoices.filter(i => i !== inv)); return json(200, { ok: true }); }
      if (m[2] === 'paid') { markPaid(inv); db.save(invoices); memory.remember(inv, inv.paidAt.slice(0,10) > inv.dueDate ? 'paid-late' : 'paid', 'Invoice settled.').catch(()=>{}); return json(200, { invoice: present(inv) }); }
      if (m[2] === 'resume') {
        if (inv.status !== 'paid') { inv.status = 'open'; delete inv.pausedUntil; }
        db.save(invoices); await sched.run();
        return json(200, { invoice: present(db.load().find(i => i.replyToken === inv.replyToken) || inv) });
      }
      const out = await scheduler.sendManual(inv, sendEmail, new Date(), invoices);
      db.save(invoices);
      if (!out) return json(200, { invoice: present(inv), note: 'paid, paused, or all reminders sent' });
      json(out.res.ok ? 200 : 502, { invoice: present(inv), step: out.step, mode: out.res.mode, error: out.res.error || null });
    });
    if (url === '/api/send') return readBody(body => { req.body = body; res.json = o => json(res.statusCode || 200, o); res.status = c => { res.statusCode = c; return res; }; send(req, res); });
    if (url === '/api/classify') return readBody(b => json(200, { kind: classifyReply(b.text || '') }));
    if (url === '/api/next') return readBody(b => { const s = nextStep(b.invoice || {}); json(200, s ? { step: s, due: !!dueStep(b.invoice || {}), email: emailFor(b.invoice, s) } : { step: null, note: 'paid or nothing due' }); });
    const f = url === '/' ? 'index.html' : url.slice(1);
    const p = path.join(__dirname, 'public', path.basename(f));
    if (fs.existsSync(p)) { res.setHeader('Content-Type', f.endsWith('.js') ? 'text/javascript' : 'text/html'); fs.createReadStream(p).pipe(res); }
    else json(404, { error: 'not found' });
  });
  return { server, sched, auth };
}

if (require.main === module) {
  const port = process.env.PORT || 8080;
  createApp().server.listen(port, () => console.log('Invoice Chaser on :' + port));
}
module.exports = { createApp, cleanInvoice, valid };
