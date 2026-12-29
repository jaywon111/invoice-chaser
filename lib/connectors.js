// Sprites connector discovery. Keys stay in Fly org; app only gets gateway URL.
const { execFile } = require('child_process');
const cache = {};
function discover(provider) {
  const env = process.env[provider.toUpperCase() + '_GATEWAY_URL'];
  if (env) return Promise.resolve(env.replace(/\/$/, ''));
  if (cache[provider] !== undefined) return Promise.resolve(cache[provider]);
  return new Promise(resolve => {
    execFile('sprite-env', ['connectors', 'find', provider], { timeout: 8000 }, (err, stdout) => {
      try {
        const d = JSON.parse(stdout);
        const url = d.match === 'connected' && d.connector && d.connector.gateway_base_url;
        cache[provider] = url ? url.replace(/\/$/, '') : null;
      } catch { cache[provider] = null; }
      resolve(cache[provider]);
    });
  });
}
module.exports = { discover, _clear: () => { for (const k in cache) delete cache[k]; } };
