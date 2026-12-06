/** One Web Push to every web administrator when a pool account starts needing a new device
 *  login (token revoked, signed out, or automatic renewal no longer possible).
 *  Administrators are the users who may manage web members (canCreateWebMember); the push
 *  reaches only devices on which they enabled notifications. Repeats of the same account and
 *  code are suppressed for 6 h, and a restart does not re-alert a failure that was persisted. */
import type { ProjectStore } from "./db.js";
import { canCreateWebMember } from "../shared/memberManagement.js";
import { sendUserPush } from "./webPush.js";

export interface AccountReauthEvent { accountId: string; label: string; code: string }
type Sender = typeof sendUserPush;

const REPEAT_MS = 6 * 60 * 60_000;
const lastAlertAt = new Map<string, number>();

export function resetAccountAuthAlertsForTest(): void { lastAlertAt.clear(); }

export function accountReauthMessage(event: AccountReauthEvent): { title: string; body: string } {
  const renewal = event.code.startsWith("refresh_token_") && event.code !== "refresh_token_unavailable";
  return {
    title: `账号 ${event.label} 需要重新登录`,
    body: renewal
      ? `${event.label} 的自动续期已失败（${event.code}），现有登录到期后将无法使用；新会话已不再分配到该账号。请尽快重新完成设备授权。`
      : `${event.label} 的登录已失效（${event.code}）。新会话已不再分配到该账号，已绑定的会话发送时会提示一键换号继续。请重新完成设备授权。`
  };
}

export async function alertAdminsOfReauth(store: ProjectStore, event: AccountReauthEvent,
  options: { now?: number; send?: Sender; isAdmin?: (userId: string) => boolean } = {}): Promise<{ admins: number; accepted: number }> {
  const now = options.now ?? Date.now();
  const key = `${event.accountId}:${event.code}`;
  if (now - (lastAlertAt.get(key) ?? Number.NEGATIVE_INFINITY) < REPEAT_MS) return { admins: 0, accepted: 0 };
  lastAlertAt.set(key, now);
  const isAdmin = options.isAdmin ?? canCreateWebMember;
  const send = options.send ?? sendUserPush;
  const admins = store.listUsers().map(user => user.id).filter(isAdmin);
  const { title, body } = accountReauthMessage(event);
  let accepted = 0;
  for (const userId of admins) {
    try {
      // No conversation is attached: an empty threadId opens the app without selecting one.
      accepted += (await send(store, userId, { type: "account", threadId: "", title, body })).accepted;
    } catch (error) {
      console.warn("Account re-login push failed", { userId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { admins: admins.length, accepted };
}
