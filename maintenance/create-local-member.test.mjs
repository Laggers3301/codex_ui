import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scryptSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createLocalMember } from './create-local-member.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'create-web-member-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data/auth'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data/backend'), { recursive: true });
  const authPath = path.join(root, 'data/auth/member-passwords.json');
  const stored = { salt: 'fixture', hash: scryptSync('personal-password', 'fixture', 64).toString('hex'), createdAt: 'old', updatedAt: 'old' };
  const auth = { users: { kept: stored }, deletedUsers: { removed: { deletedAt: 'old' } }, metadata: { preserve: true } };
  fs.writeFileSync(authPath, JSON.stringify(auth));
  const dbPath = path.join(root, 'data/backend/codex-web.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT, updated_at TEXT); INSERT INTO users VALUES ('kept','kept','old','old'),('removed','removed','old','old'); CREATE TABLE thread_owners (thread_id TEXT,user_id TEXT); INSERT INTO thread_owners VALUES ('kept-thread','kept');");
  db.close();
  return { root, authPath, dbPath, auth };
}

test('creates a named member with the supplied password and preserves unrelated members and deletion records', t => {
  const f = fixture(t);
  const result = createLocalMember('newuser', 'ls', ' 新用户 ', f.root);
  assert.equal(result.created, true);
  assert.equal(result.displayName, '新用户');
  const after = JSON.parse(fs.readFileSync(f.authPath, 'utf8'));
  assert.equal(after.users.newuser.displayName, '新用户');
  assert.equal(after.users.newuser.hash, scryptSync('ls', after.users.newuser.salt, 64).toString('hex'));
  assert.deepEqual(after.users.kept, f.auth.users.kept);
  assert.deepEqual(after.deletedUsers, f.auth.deletedUsers);
  assert.deepEqual(after.metadata, f.auth.metadata);
  assert.equal(fs.statSync(f.authPath).mode & 0o777, 0o600);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  assert.equal(db.prepare('SELECT name FROM users WHERE id=?').get('newuser').name, '新用户');
  db.close();
});

test('updates an existing name without resetting the password or changing thread ownership', t => {
  const f = fixture(t);
  const result = createLocalMember('kept', 'ls', '张三', f.root);
  assert.equal(result.created, false);
  assert.equal(result.passwordChanged, false);
  const after = JSON.parse(fs.readFileSync(f.authPath, 'utf8'));
  assert.equal(after.users.kept.displayName, '张三');
  for (const key of ['salt', 'hash', 'createdAt']) assert.equal(after.users.kept[key], f.auth.users.kept[key]);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  assert.equal(db.prepare('SELECT name FROM users WHERE id=?').get('kept').name, '张三');
  assert.equal(db.prepare('SELECT user_id FROM thread_owners').get().user_id, 'kept');
  db.close();
  const beforeRepeat = fs.readFileSync(f.authPath, 'utf8');
  createLocalMember('kept', 'ls', '张三', f.root);
  assert.equal(fs.readFileSync(f.authPath, 'utf8'), beforeRepeat);
});

test('keeps username-only provisioning compatible and still rejects existing accounts without a name', t => {
  const f = fixture(t);
  assert.equal(createLocalMember('legacy', 'ls', undefined, f.root).created, true);
  assert.throws(() => createLocalMember('kept', 'ls', undefined, f.root), /already exists/);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  assert.equal(db.prepare('SELECT name FROM users WHERE id=?').get('legacy').name, 'legacy');
  db.close();
});

test('rejects deleted logins, invalid usernames and invalid names without changing access', t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.authPath, 'utf8');
  for (const [id, name] of [['removed', '张三'], ['../bad', '张三'], ['newuser', ' '], ['newuser', '张\n三'], ['newuser', '张'.repeat(81)]]) {
    assert.throws(() => createLocalMember(id, 'ls', name, f.root));
  }
  assert.throws(() => createLocalMember('newuser', '', '张三', f.root), /Password required/);
  assert.equal(fs.readFileSync(f.authPath, 'utf8'), before);
});
