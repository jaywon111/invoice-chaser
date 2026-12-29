const http = require('http'), fs = require('fs'), path = require('path');
const send = require('./api/send');
const store = require('./lib/store');
const scheduler = require('./lib/scheduler');
const { classifyReply, nextStep, dueStep, deriveLog, emailFor, markPaid, STEPS } = require('./lib/chaser');
const port = process.env.PORT || 8080;

// Automatic reminders run here, on the Sprite, whether or not anyone has
// the page open. Tick on boot (catch-up after sleep/restart) + every minute.
const sched = scheduler.start({
  load: store.load, save: store.save, sendEmail: send.sendEmail,
  intervalMs: Number(process.env.SCHEDULER_INTERVAL_MS || 60 * 1000),
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function cleanInvoice(raw, existing) {
  const inv = existing || {};
  const str = (v, max) => String(v ?? '').trim().slice(0, max);
  inv.id = raw.id ?? inv.id ?? Date.now();
  inv.number = str(raw.number || inv.number || ('INV-' + Math.floor(1000 + Math.random() * 9000)), 32);
  inv.businessName = str(raw.businessName ?? raw.from ?? inv.businessName ?? inv.from, 120);
  inv.replyToEmail = str(raw.replyToEmail ?? inv.replyToEmail, 200);
  inv.client = str(raw.client ?? inv.client, 120);
  inv.email = str(raw.email ?? inv.email, 200);
  inv.amount = Number(raw.amount ?? inv.amount);
  inv.currency = str(raw.currency || inv.currency || 'USD', 8);
  inv.dueDate = str(raw.dueDate ?? inv.dueDate, 10);
  if (raw.timeZone || inv.timeZone) inv.timeZone = str(raw.timeZone || inv.timeZone, 64);
  if (raw.paymentLink || inv.paymentLink) inv.paymentLink = str(raw.paymentLink || inv.paymentLink, 500);
  // Paid is sticky; sent stages union so sync can never un-send a reminder.
  inv.status = (raw.status === 'paid' || inv.status === 'paid') ? 'paid' : 'open';
  if (inv.status === 'paid') inv.paidAt = raw.paidAt || inv.paidAt || new Date().toISOString();
  inv.sentSteps = [...new Set([...(inv.sentSteps || []), ...(raw.sentSteps || [])])]
    .filter(d => STEPS.some(s => s.day === d)).sort((a, b) => a - b);
  inv.createdAt = inv.createdAt || raw.createdAt || new Date().toISOString();
  return inv;
}
function valid(inv) {
  return inv.client && EMAIL_RE.test(inv.email) && (!inv.replyToEmail || EMAIL_RE.test(inv.replyToEmail)) && !inv.email.endsWith('.example') &&
    Number.isFinite(inv.amount) && inv.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(inv.dueDate);
}
const present = inv => ({ ...inv, log: deriveLog(inv) });

http.createServer((req, res) => {
  // CORS so the Vercel mirror can sync to this Sprite (the scheduler's home).
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  const json = (code, o) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
  const readBody = cb => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { cb(JSON.parse(b || '{}')); } catch { json(400, { error: 'bad json' }); } });
  };
  const url = req.url.split('?')[0];

  if (url === '/api/health') return send.discoverGateway().then(g => json(200, {
    ok: true, agent: 'invoice-chaser', sprite: process.env.SPRITE_NAME || null,
    agentmail_connector: g ? 'connected' : 'not-connected',
    scheduler: { running: sched.state.running, interval_ms: sched.state.intervalMs, last_tick_at: sched.state.lastTickAt, last_result: sched.state.lastResult },
    invoices: store.load().length, store: 'disk',
  }));
  if (url === '/api/invoices' && req.method === 'GET')
    return json(200, { invoices: store.load().map(present) });
  if (url === '/api/invoices' && req.method === 'POST') return readBody(async body => {
    const invoices = store.load();
    if (invoices.length >= 200) return json(400, { error: 'ledger full' });
    const inv = cleanInvoice(body);
    if (!valid(inv)) return json(400, { error: 'client, valid email, amount and due date required' });
    if (invoices.some(i => String(i.id) === String(inv.id))) return json(409, { error: 'already exists' });
    invoices.unshift(inv); store.save(invoices);
    await sched.run(); // due stage (if any) goes out now, automatically
    json(201, { invoice: present(store.load().find(i => String(i.id) === String(inv.id)) || inv) });
  });
  // Browser sync: merge localStorage invoices into the backend ledger so the
  // scheduler owns them. Demo (.example) rows stay local and are ignored.
  if (url === '/api/invoices/sync' && req.method === 'POST') return readBody(async body => {
    const invoices = store.load();
    for (const raw of (body.invoices || []).slice(0, 200)) {
      const existing = invoices.find(i => String(i.id) === String(raw.id));
      const inv = cleanInvoice(raw, existing);
      if (!valid(inv)) continue;
      if (!existing) invoices.unshift(inv);
    }
    store.save(invoices);
    await sched.run();
    json(200, { invoices: store.load().map(present) });
  });
  const m = /^\/api\/invoices\/([^/]+)\/(paid|send)$/.exec(url);
  if (m && req.method === 'POST') return readBody(async () => {
    const invoices = store.load();
    const inv = invoices.find(i => String(i.id) === decodeURIComponent(m[1]));
    if (!inv) return json(404, { error: 'invoice not found' });
    if (m[2] === 'paid') { markPaid(inv); store.save(invoices); return json(200, { invoice: present(inv) }); }
    const out = await scheduler.sendManual(inv, send.sendEmail, new Date());
    store.save(invoices);
    if (!out) return json(200, { invoice: present(inv), note: 'paid or all reminders sent' });
    json(out.res.ok ? 200 : 502, { invoice: present(inv), step: out.step, mode: out.res.mode, error: out.res.error || null });
  });
  if (url === '/api/send') return readBody(body => { req.body = body; res.json = o => json(res.statusCode || 200, o); res.status = c => { res.statusCode = c; return res; }; send(req, res); });
  if (url === '/api/classify') return readBody(b => json(200, { kind: classifyReply(b.text || '') }));
  if (url === '/api/next') return readBody(b => { const s = nextStep(b.invoice || {}); json(200, s ? { step: s, due: !!dueStep(b.invoice || {}), email: emailFor(b.invoice, s) } : { step: null, note: 'paid or nothing due' }); });
  const f = url === '/' ? 'index.html' : url.slice(1);
  const p = path.join(__dirname, 'public', path.basename(f));
  if (fs.existsSync(p)) { res.setHeader('Content-Type', f.endsWith('.js') ? 'text/javascript' : 'text/html'); fs.createReadStream(p).pipe(res); }
  else json(404, { error: 'not found' });
}).listen(port, () => console.log('Invoice Chaser on :' + port));
