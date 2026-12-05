import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deleteLocalMember } from './delete-local-member.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-web-member-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data/auth'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data/backend'), { recursive: true });
  const authPath = path.join(root, 'data/auth/member-passwords.json');
  const auth = { users: { removed: { salt: 'old', hash: 'private-fixture' }, kept: { salt: 'kept', hash: 'kept-hash' } }, metadata: { preserve: true } };
  fs.writeFileSync(authPath, JSON.stringify(auth));
  const dbPath = path.join(root, 'data/backend/codex-web.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('removed'), ('kept'); CREATE TABLE thread_owners (thread_id TEXT, user_id TEXT); INSERT INTO thread_owners VALUES ('old-thread', 'removed');");
  db.close();
  return { root, authPath, dbPath, auth };
}

test('deletes only the requested login, retaining a private backup and all ownership records', (t) => {
  const f = fixture(t);
  const result = deleteLocalMember('removed', f.root);
  const after = JSON.parse(fs.readFileSync(f.authPath, 'utf8'));
  assert.equal(result.deleted, true);
  assert.equal(Object.hasOwn(after.users, 'removed'), false);
  assert.deepEqual(after.users.kept, f.auth.users.kept);
  assert.deepEqual(after.metadata, f.auth.metadata);
  assert.ok(after.deletedUsers.removed.deletedAt);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.backupPath, 'utf8')).authUser, f.auth.users.removed);
  assert.equal(fs.statSync(result.backupPath).mode & 0o777, 0o600);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM users").get().n, 2);
  assert.equal(db.prepare("SELECT user_id FROM thread_owners WHERE thread_id='old-thread'").get().user_id, 'removed');
  db.close();
  assert.equal(deleteLocalMember('removed', f.root).alreadyDeleted, true);
});

test('the real startup seeder cannot resurrect a deleted login from seed credentials or retained user rows', (t) => {
  const f = fixture(t);
  deleteLocalMember('removed', f.root);
  const sourcePath = path.join(f.root, 'source-auth.json');
  fs.writeFileSync(sourcePath, JSON.stringify(f.auth));
  const seedPath = fileURLToPath(new URL('../scripts/seed-auth-allowlist.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [seedPath, sourcePath, f.dbPath, f.authPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const after = JSON.parse(fs.readFileSync(f.authPath, 'utf8'));
  assert.equal(Object.hasOwn(after.users, 'removed'), false);
  assert.ok(after.deletedUsers.removed);
  assert.deepEqual(after.users.kept, f.auth.users.kept);
  assert.deepEqual(after.metadata, f.auth.metadata);
});

test('rejects unknown users, invalid names, and admin without modifying the auth file', (t) => {
  const f = fixture(t);
  const before = fs.readFileSync(f.authPath, 'utf8');
  for (const name of ['missing', '../removed', 'admin']) assert.throws(() => deleteLocalMember(name, f.root));
  assert.equal(fs.readFileSync(f.authPath, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(f.root, 'data/auth/member-deletion-backups')), false);
});
