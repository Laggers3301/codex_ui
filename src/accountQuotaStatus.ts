import type { CodexAccountPoolAccount } from './types';
import { limitsReadError, quotaAccessDenied } from '../shared/poolQuotaFreshness';

export function accountQuotaNeedsLogin(account: CodexAccountPoolAccount): boolean {
  if (account.quotaLogout) return true;
  const errors = [account.lastError ?? '', ...(account.quota.errors ?? [])].join('\n');
  return /refresh_token_(?:reused|invalidated|expired|unavailable)|invalid_grant|account_missing|登录失效|重新.*授权|需.*登录/i.test(errors);
}

/** Whichever window is tighter can block a new request, including the week. */
export function accountQuotaRemaining(account: CodexAccountPoolAccount): number | null {
  if (account.quotaLogout) return null;
  const limits = account.quota.rateLimits;
  const used = [limits?.primary?.usedPercent, limits?.secondary?.usedPercent]
    .filter((p): p is number => typeof p === 'number' && Number.isFinite(p));
  return used.length ? Math.max(0, Math.min(100, 100 - Math.max(...used))) : null;
}

/** Cached quota is not proof of current authentication or current allowance. */
export function accountQuotaStatus(account: CodexAccountPoolAccount): 'ready' | 'cached' | 'unavailable' {
  const error = limitsReadError(account.quota.errors ?? []);
  if (accountQuotaNeedsLogin(account) || accountQuotaRemaining(account) === null || (error && quotaAccessDenied([error]))) return 'unavailable';
  return error ? 'cached' : 'ready';
}
