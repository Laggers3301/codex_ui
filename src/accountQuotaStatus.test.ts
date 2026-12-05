import { expect, it } from 'vitest';
import type { CodexAccountPoolAccount } from './types';
import { accountQuotaNeedsLogin, accountQuotaRemaining, accountQuotaStatus } from './accountQuotaStatus';
const account = {health:'degraded',lastError:null,quota:{errors:['rateLimits: request timed out'],rateLimits:{primary:{usedPercent:25}}}} as unknown as CodexAccountPoolAccount;
it('distinguishes usable cached quota from failed authentication and unknown availability',()=>{
  expect(accountQuotaStatus(account)).toBe('cached');
  for (const error of ['refresh_token_reused','refresh_token_invalidated','invalid_grant','登录失效，请重新授权']) {
    expect(accountQuotaStatus({...account,lastError:error})).toBe('unavailable');
  }
  expect(accountQuotaStatus({...account,health:'ready'})).toBe('cached');
  expect(accountQuotaStatus({...account,quota:{...account.quota,errors:['usage: temporary failure']}})).toBe('ready');
  expect(accountQuotaStatus({...account,quota:{...account.quota,errors:['rateLimits: HTTP 401']}})).toBe('unavailable');
  expect(accountQuotaStatus({...account,quota:{...account.quota,rateLimits:null}})).toBe('unavailable');
});

it('classifies the native HTTP transport error as cached, not an auth failure', () => {
  const failure = { ...account, quota: { ...account.quota, errors:['rateLimits: failed to fetch codex rate limits: error sending request for url (https://chatgpt.com/backend-api/wham/usage)'] } };
  expect(accountQuotaStatus(failure)).toBe('cached');
  expect(accountQuotaNeedsLogin(failure)).toBe(false);
  expect(accountQuotaNeedsLogin({ ...failure, quota: { ...failure.quota, errors: ['account: refresh_token_expired'] } })).toBe(true);
  expect(accountQuotaStatus({ ...failure, quota: { ...failure.quota, errors: ['account: refresh_token_expired'] } })).toBe('unavailable');
});

it('shows exhausted weekly quota even when the five-hour window has room', () => {
  const cap = { ...account, quota: { ...account.quota, rateLimits: { primary: { usedPercent: 0 }, secondary: { usedPercent: 100 } } } } as unknown as CodexAccountPoolAccount;
  expect(accountQuotaRemaining(cap)).toBe(0);
  expect(accountQuotaRemaining(account)).toBe(75);
  expect(accountQuotaRemaining({ ...account, quota: { ...account.quota, rateLimits: null } })).toBeNull();
});

it('does not display cached allowance after the account has been signed out', () => {
  const signedOut = { ...account, quotaLogout: 'complete' as const };
  expect(accountQuotaNeedsLogin(signedOut)).toBe(true);
  expect(accountQuotaRemaining(signedOut)).toBeNull();
  expect(accountQuotaStatus(signedOut)).toBe('unavailable');
});
