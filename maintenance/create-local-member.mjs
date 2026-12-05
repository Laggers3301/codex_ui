// Provision a local Web login or update its display name without resetting credentials.
// Password is entered via stdin. No service restart or external account changes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, scryptSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function createLocalMember(username, password, displayName, root = fileURLToPath(new URL('../', import.meta.url)), { createOnly = false, createdBy } = {}) {
  if (!username || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(username)) throw Error('Invalid member username');
  if (displayName !== undefined) {
    if (typeof displayName !== 'string' || /[\p{Cc}\p{Cf}]/u.test(displayName)) throw Error('姓名不能包含控制字符');
    displayName = displayName.trim();
    if (!displayName || [...displayName].length > 80) throw Error('姓名须为 1–80 个字符');
  }
  const file = path.join(root, 'data/auth/member-passwords.json');
  const before = fs.readFileSync(file, 'utf8');
  const auth = JSON.parse(before);
  if (!auth.users || typeof auth.users !== 'object' || Array.isArray(auth.users)) throw Error('Invalid member database');
  if (Object.hasOwn(auth.deletedUsers ?? {}, username)) throw Object.assign(Error('Member was deleted; not restoring access'), { code: 'member_deleted' });
  const previous = Object.hasOwn(auth.users, username) ? auth.users[username] : undefined;
  const db = new DatabaseSync(path.join(root, 'data/backend/codex-web.sqlite'));
  const temp = file + '.member-' + process.pid + '.tmp';
  try {
    db.exec('PRAGMA busy_timeout=8000');
    const user = db.prepare('SELECT id,name FROM users WHERE id=?').get(username);
    const created = !previous && !user;
    if (!created && createOnly) throw Object.assign(Error('Member already exists'), { code: 'member_exists' });
    if (!created && !previous) throw Error('Member exists without active credentials; not changing access');
    if (!created && displayName === undefined) throw Error('Member already exists; supply a name to update only their name');
    password = typeof password === 'string' ? password.trimEnd() : '';
    if (created && !password) throw Error('Password required via stdin');
    const now = new Date().toISOString();
    const salt = created ? randomBytes(16).toString('hex') : null;
    const entry = created
      ? { salt, hash: scryptSync(password, salt, 64).toString('hex'), createdAt: now, updatedAt: now }
      : { ...previous, updatedAt: now };
    if (displayName !== undefined) entry.displayName = displayName;
    if (created && createdBy) entry.createdBy = createdBy;
    const result = { created, username, ...(entry.displayName ? { displayName: entry.displayName } : {}),
      passwordChanged: created, host: 'local-account-pool', servicesRestarted: false };
    if (!created && previous.displayName === displayName && user?.name === displayName) return result;
    const backupDir = path.join(root, 'data/auth/member-provision-backups');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(backupDir, `${username}-${Date.now()}-${randomBytes(4).toString('hex')}.json`),
      JSON.stringify({ username, createdAt: now, previouslyPresent: !created,
        previousDisplayName: previous?.displayName ?? null, previousUserName: user?.name ?? null }), { mode: 0o600, flag: 'wx' });
    auth.users[username] = entry;
    let replaced = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (user) db.prepare('UPDATE users SET name=?,updated_at=? WHERE id=?').run(displayName, now, username);
      else db.prepare('INSERT INTO users (id,name,created_at,updated_at) VALUES (?,?,?,?)')
        .run(username, displayName ?? username, now, now);
      fs.writeFileSync(temp, JSON.stringify(auth, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      if (fs.readFileSync(file, 'utf8') !== before) throw Error('Member database changed concurrently; retry safely');
      fs.renameSync(temp, file);
      replaced = true;
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      if (replaced) {
        // Restore just this entry, preserving unrelated concurrent edits.
        const current = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (JSON.stringify(current.users?.[username]) === JSON.stringify(entry)) {
          if (previous) current.users[username] = previous;
          else delete current.users[username];
          fs.writeFileSync(temp, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 });
          fs.renameSync(temp, file);
        }
      }
      throw error;
    }
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
    db.close();
    password = '';
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2) throw Error('用法：create-local-member.mjs <用户名> [中文姓名]，密码通过 stdin 输入');
  let password = '';
  for await (const chunk of process.stdin) password += chunk;
  try { console.log(JSON.stringify(createLocalMember(args[0], password, args[1]))); }
  finally { password = ''; }
}
