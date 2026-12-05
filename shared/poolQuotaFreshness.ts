/** Only the rate-limits RPC owns the percentage and Credits. Profile and
 * runtime health are separate signals. Never aggressively retry denial. */
export function limitsReadError(errors: readonly string[]): string | undefined {
  return errors.find(error => error.startsWith("rateLimits:"));
}

export function quotaAccessDenied(errors: readonly string[]): boolean {
  return errors.some(error => /refresh_token_(?:reused|invalidated|expired|unavailable)|invalid_grant|account_missing|登录失效|重新.*授权|需.*登录|\b(?:401|403|429|unauthorized|forbidden)\b/i.test(error));
}

export function retryLimitsRead(errors: readonly string[]): boolean {
  const error = limitsReadError(errors);
  return Boolean(error && !quotaAccessDenied(errors) && /timeout|timed out|超时|temporar|ECONN|ENOTFOUND|EAI_AGAIN|network|TLS|fetch failed|connection|error sending request for url|重新验证|\b(?:502|503|504)\b/i.test(error));
}
