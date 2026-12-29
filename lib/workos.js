// WorkOS AuthKit login (optional). PKCE public-client flow: no client secret
// on the Sprite. Code exchange goes through the WorkOS Custom API Sprites
// connector gateway when configured, else direct api.workos.com.
// Existing email-code/password login remains untouched fallback.
const crypto = require('crypto');
const connectors = require('./connectors');
const clientId = () => process.env.WORKOS_CLIENT_ID || '';
const redirectUri = () => process.env.WORKOS_REDIRECT_URI || 'https://invoice-chaser-carb3.sprites.app/api/auth/workos/callback';
async function configured() { return !!(clientId() && (await connectors.discover('custom_api').catch(() => null) || process.env.WORKOS_GATEWAY_URL)); }
function startUrl(state, challenge) {
  const q = new URLSearchParams({ client_id: clientId(), redirect_uri: redirectUri(),
    response_type: 'code', provider: 'authkit', state, code_challenge: challenge, code_challenge_method: 'S256' });
  return 'https://api.workos.com/user_management/authorize?' + q;
}
const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};
async function exchange(code, verifier, fetchImpl = fetch) {
  const base = process.env.WORKOS_GATEWAY_URL || (await connectors.discover('custom_api')) || 'https://api.workos.com';
  const r = await fetchImpl(base.replace(/\/$/, '') + '/user_management/authenticate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId(), grant_type: 'authorization_code', code, code_verifier: verifier }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.user || !d.user.email) return { error: (d && (d.message || d.error)) || ('WorkOS HTTP ' + r.status) };
  return { email: String(d.user.email).toLowerCase(), name: [d.user.first_name, d.user.last_name].filter(Boolean).join(' ') };
}
module.exports = { configured, startUrl, pkce, exchange, clientId, redirectUri };
