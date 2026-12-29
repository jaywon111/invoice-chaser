const test = require('node:test'), assert = require('node:assert');
const { createAuth } = require('../lib/auth');

test('password: set after code login, then password login, wrong rejected', () => {
  let db = {};
  const auth = createAuth({ load: () => db, save: v => { db = v; } });
  const { code } = auth.requestCode('a@b.com');
  const v = auth.verifyCode('a@b.com', code);
  assert.equal(v.hasPassword, false);
  assert.match(auth.loginPassword('a@b.com', 'whatever1').error, /no password/);
  assert.match(auth.setPassword('a@b.com', 'short').error, /8 characters/);
  assert.equal(auth.setPassword('a@b.com', 'correct horse').ok, true);
  assert.equal(auth.hasPassword('a@b.com'), true);
  assert.match(auth.loginPassword('a@b.com', 'wrong horse').error, /wrong/);
  const p = auth.loginPassword('a@b.com', 'correct horse');
  assert.ok(p.token);
  assert.equal(auth.sessionEmail(p.token), 'a@b.com');
  // Stored hashed, never plain.
  assert.ok(!JSON.stringify(db).includes('correct horse'));
});
