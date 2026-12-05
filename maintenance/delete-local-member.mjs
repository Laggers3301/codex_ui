// Revoke a local Web login and hide its rankings, preserving chats and billing.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export function deleteLocalMember(username, root = fileURLToPath(new URL('../', import.meta.url)), { deletedBy } = {}) {
  if (typeof username !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(username)) {
    throw Error('用户名须为 1–64 位字母、数字、点、下划线或短横线，并以字母或数字开头。');
  }
  if (username === 'admin') throw Error('不能通过此命令删除 admin 管理员。');
  const authPath = path.join(root, 'data/auth/member-passwords.json');
  const before = fs.readFileSync(authPath, 'utf8');
  const auth = JSON.parse(before);
  if (!auth.users || typeof auth.users !== 'object' || Array.isArray(auth.users)
    || (auth.deletedUsers !== undefined && (!auth.deletedUsers || typeof auth.deletedUsers !== 'object' || Array.isArray(auth.deletedUsers)))) {
    throw Error('账号文件格式异常，未作修改。');
  }
  if (Object.hasOwn(auth.deletedUsers ?? {}, username)) {
    return { deleted: true, alreadyDeleted: true, username, historyPreserved: true, servicesRestarted: false };
  }
  const database = new DatabaseSync(path.join(root, 'data/backend/codex-web.sqlite'), { readOnly: true });
  let knownUser;
  try { knownUser = database.prepare('SELECT id FROM users WHERE id = ?').get(username); }
  finally { database.close(); }
  if (!Object.hasOwn(auth.users, username) && !knownUser) throw Object.assign(Error(`用户 ${username} 不存在，未作修改。`), { code: 'member_not_found' });

  const deletedAt = new Date().toISOString();
  const backupDirectory = path.join(root, 'data/auth/member-deletion-backups');
  fs.mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
  const backupPath = path.join(backupDirectory, `${username}-${randomUUID()}.json`);
  fs.writeFileSync(backupPath, `${JSON.stringify({ username, deletedAt, ...(deletedBy ? { deletedBy } : {}), authUser: auth.users[username] ?? null }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  auth.deletedUsers ??= {};
  auth.deletedUsers[username] = { deletedAt, ...(deletedBy ? { deletedBy } : {}) };
  delete auth.users[username];
  const temporary = `${authPath}.delete-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (fs.readFileSync(authPath, 'utf8') !== before) throw Error('账号文件被并发修改，请重试；原文件未覆盖。');
    fs.renameSync(temporary, authPath);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return { deleted: true, username, historyPreserved: true, backupPath, servicesRestarted: false };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw Error('用法：delete-local-member.mjs <用户名>');
    console.log(JSON.stringify(deleteLocalMember(process.argv[2])));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
