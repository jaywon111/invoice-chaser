// Email-code login. Codes and session tokens are stored only as SHA-256
// hashes; the plain code travels by AgentMail, the plain token lives in the
// owner's browser. Sessions last 30 days, codes 10 minutes / 5 attempts.
const crypto = require('crypto');
const hash = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const normEmail = e => String(e || '').trim().toLowerCase();
const CODE_TTL_MS = 10 * 60 * 1000, SESSION_TTL_MS = 30 * 24 * 3600 * 1000, RESEND_MS = 60 * 1000;

function createAuth({ load, save }) {
  const state = () => { const d = load() || {}; d.codes = d.codes || {}; d.sessions = d.sessions || {}; d.users = d.users || {}; d.oauth = d.oauth || {}; return d; };
  return {
    // Returns {code} to email to the user, or {error} if rate-limited.
    requestCode(email, now = new Date()) {
      email = normEmail(email);
      const d = state(), prev = d.codes[email];
      if (prev && now - new Date(prev.sentAt) < RESEND_MS) return { error: 'wait a minute before requesting another code' };
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      d.codes[email] = { hash: hash(email + ':' + code), sentAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + CODE_TTL_MS).toISOString(), attempts: 0 };
      save(d);
      return { code };
    },
    hasPassword(email) { return !!state().users[normEmail(email)]?.password; },
    setPassword(email, password) {
      email = normEmail(email);
      if (String(password || '').length < 8) return { error: 'password must be at least 8 characters' };
      const d = state(), salt = crypto.randomBytes(16).toString('hex');
      d.users[email] = { ...(d.users[email] || {}),
        password: { salt, hash: crypto.scryptSync(String(password), salt, 64).toString('hex') } };
      save(d); return { ok: true };
    },
    loginPassword(email, password, now = new Date()) {
      email = normEmail(email);
      const d = state(), rec = d.users[email]?.password;
      if (!rec) return { error: 'no password set for this email yet — use an email code' };
      const got = crypto.scryptSync(String(password || ''), rec.salt, 64);
      if (!crypto.timingSafeEqual(got, Buffer.from(rec.hash, 'hex'))) return { error: 'wrong password' };
      const token = crypto.randomBytes(32).toString('hex');
      d.sessions[hash(token)] = { email, createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString() };
      save(d); return { token, email, hasPassword: true };
    },
    // Returns {token, email, hasPassword} or {error}.
    verifyCode(email, code, now = new Date()) {
      email = normEmail(email);
      const d = state(), rec = d.codes[email];
      if (!rec) return { error: 'request a code first' };
      if (new Date(rec.expiresAt) < now) { delete d.codes[email]; save(d); return { error: 'code expired, request a new one' }; }
      if (rec.attempts >= 5) { delete d.codes[email]; save(d); return { error: 'too many tries, request a new code' }; }
      rec.attempts++;
      const ok = crypto.timingSafeEqual(Buffer.from(hash(email + ':' + String(code || '').trim())), Buffer.from(rec.hash));
      if (!ok) { save(d); return { error: 'wrong code' }; }
      delete d.codes[email];
      const token = crypto.randomBytes(32).toString('hex');
      d.sessions[hash(token)] = { email, createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString() };
      save(d);
      return { token, email, hasPassword: !!d.users[email]?.password };
    },
    createSession(email, now = new Date()) {
      email = normEmail(email); const d = state();
      const token = crypto.randomBytes(32).toString('hex');
      d.sessions[hash(token)] = { email, createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString() };
      save(d); return { token, email, hasPassword: !!d.users[email]?.password };
    },
    putOauth(stateKey, verifier, now = new Date()) {
      const d = state();
      for (const k in d.oauth) if (new Date(d.oauth[k].expiresAt) < now) delete d.oauth[k];
      d.oauth[hash(stateKey)] = { verifier, expiresAt: new Date(now.getTime() + 10 * 60 * 1000).toISOString() };
      save(d);
    },
    takeOauth(stateKey, now = new Date()) {
      const d = state(), rec = d.oauth[hash(stateKey || '')];
      delete d.oauth[hash(stateKey || '')]; save(d);
      return rec && new Date(rec.expiresAt) >= now ? rec.verifier : null;
    },
    sessionEmail(token, now = new Date()) {
      if (!token) return null;
      const d = state(), s = d.sessions[hash(token)];
      if (!s || new Date(s.expiresAt) < now) return null;
      return s.email;
    },
    logout(token) {
      const d = state(); delete d.sessions[hash(token || '')]; save(d);
    },
  };
}
module.exports = { createAuth, normEmail, hash };
