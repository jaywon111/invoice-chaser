// Persistent invoice store: one JSON file on the Sprite's disk.
// Writes are atomic (tmp file + rename) so a restart mid-write cannot
// corrupt the ledger. DATA_DIR overrides the location (tests, local dev).
const fs = require('fs'), path = require('path');

function storePath() {
  const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  return path.join(dir, 'invoices.json');
}
function load() {
  try {
    const d = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
    return Array.isArray(d.invoices) ? d.invoices : [];
  } catch { return []; }
}
function save(invoices) {
  const p = storePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ invoices }, null, 2));
  fs.renameSync(tmp, p);
}
function metaPath() { return path.join(path.dirname(storePath()), 'meta.json'); }
function loadMeta() { try { return JSON.parse(fs.readFileSync(metaPath(), 'utf8')) || {}; } catch { return {}; } }
function saveMeta(meta) {
  const p = metaPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
  fs.renameSync(tmp, p);
}
function authPath() { return path.join(path.dirname(storePath()), 'auth.json'); }
function loadAuth() { try { return JSON.parse(fs.readFileSync(authPath(), 'utf8')) || {}; } catch { return {}; } }
function saveAuth(d) {
  const p = authPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
  fs.renameSync(tmp, p);
}
module.exports = { load, save, storePath, loadMeta, saveMeta, loadAuth, saveAuth };
