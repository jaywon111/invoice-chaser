const http = require('http'), fs = require('fs'), path = require('path');
const send = require('./api/send');
const { classifyReply, nextStep, emailFor } = require('./lib/chaser');
const port = process.env.PORT || 8080;
http.createServer((req, res) => {
  const json = (code, o) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
  const readBody = cb => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { cb(JSON.parse(b || '{}')); } catch { json(400, { error: 'bad json' }); } }); };
  if (req.url === '/api/health') return send.discoverGateway().then(g => json(200, { ok: true, agent: 'invoice-chaser', sprite: process.env.SPRITE_NAME || null, agentmail_connector: g ? 'connected' : 'not-connected' }));
  if (req.url === '/api/send') return readBody(body => { req.body = body; res.json = o => json(res.statusCode || 200, o); res.status = c => { res.statusCode = c; return res; }; send(req, res); });
  if (req.url === '/api/classify') return readBody(b => json(200, { kind: classifyReply(b.text || '') }));
  if (req.url === '/api/next') return readBody(b => { const s = nextStep(b.invoice || {}); json(200, s ? { step: s, email: emailFor(b.invoice, s) } : { step: null, note: 'paid or nothing due' }); });
  const f = req.url === '/' ? 'index.html' : req.url.slice(1).split('?')[0];
  const p = path.join(__dirname, 'public', path.basename(f));
  if (fs.existsSync(p)) { res.setHeader('Content-Type', f.endsWith('.js') ? 'text/javascript' : 'text/html'); fs.createReadStream(p).pipe(res); }
  else json(404, { error: 'not found' });
}).listen(port, () => console.log('Invoice Chaser on :' + port));
