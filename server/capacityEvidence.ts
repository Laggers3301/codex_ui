/** Evidence that "at capacity" is a problem of one account rather than of the model.
 *
 * The capacity fast retry stays on the conversation's account by default: moving costs the
 * whole prompt cache (the new account's first request re-reads the full context) and copies
 * the rollout. It only moves early when this rolling window says the account itself is the
 * problem: for the same model it keeps failing while another account gets through.
 *
 * What is counted, per (account, model), over the last 15 minutes:
 *   - a failure for every "at capacity" retry record Codex logs (UpstreamRetryMonitor →
 *     CapacityFastRetry.onUpstreamRetry), sampling and context compaction alike;
 *   - a success the first time a turn shows a model response (isModelProgress), counted once
 *     when the turn starts and once again after each "at capacity" record on that turn. A fast
 *     retry continuation that connects is such a turn; a long turn that answers many requests
 *     still counts once, so the rate reads "share of attempts that hit capacity", not a
 *     per-request rate.
 * The window is in memory only; after a restart it fills again within minutes. */

export const CAPACITY_EVIDENCE_WINDOW_MS = 15 * 60_000;
/** The current account counts as the problem from this failure share of its recent attempts… */
export const EVIDENCE_SOURCE_MIN_FAILURE_RATE = 0.5;
/** …measured over at least this many attempts. */
export const EVIDENCE_SOURCE_MIN_SAMPLES = 6;
/** A candidate needs at least this many recent attempts with the same model to be judged… */
export const EVIDENCE_CANDIDATE_MIN_SAMPLES = 4;
/** …and a failure rate at least this much lower (absolute, 0.25 = 25 percentage points). */
export const EVIDENCE_MIN_FAILURE_RATE_GAP = 0.25;
/** Per (account, model) cap, so a capacity storm cannot grow the window without bound. */
const MAX_EVENTS_PER_KEY = 500;

export interface CapacityEvidenceStats { samples: number; failures: number; failureRate: number | null }
export interface EvidenceCandidate { accountId: string; source: CapacityEvidenceStats; target: CapacityEvidenceStats }

interface Sample { at: number; failed: boolean }

export class CapacityEvidence {
  private readonly samples = new Map<string, Sample[]>();

  constructor(private readonly now: () => number = Date.now, private readonly windowMs = CAPACITY_EVIDENCE_WINDOW_MS) {}

  failure(accountId: string, model: string, at = this.now()): void { this.add(accountId, model, { at, failed: true }); }
  success(accountId: string, model: string, at = this.now()): void { this.add(accountId, model, { at, failed: false }); }

  stats(accountId: string, model: string): CapacityEvidenceStats {
    const list = this.prune(key(accountId, model));
    const failures = list.reduce((count, sample) => count + (sample.failed ? 1 : 0), 0);
    return { samples: list.length, failures, failureRate: list.length ? failures / list.length : null };
  }

  /** The current account failed at least half of its last six or more attempts with this model. */
  sourceIsFailing(accountId: string, model: string): boolean {
    const stats = this.stats(accountId, model);
    return stats.samples >= EVIDENCE_SOURCE_MIN_SAMPLES && (stats.failureRate ?? 0) >= EVIDENCE_SOURCE_MIN_FAILURE_RATE;
  }

  /** The candidate (from those given, in their order on ties) with enough attempts of its own and a
   *  failure rate at least 25 points below the current account's; null when none qualifies. */
  betterCandidate(sourceAccountId: string, model: string, candidates: readonly string[]): EvidenceCandidate | null {
    const source = this.stats(sourceAccountId, model);
    if (source.failureRate === null) return null;
    let best: EvidenceCandidate | null = null;
    for (const accountId of candidates) {
      if (accountId === sourceAccountId) continue;
      const target = this.stats(accountId, model);
      if (target.samples < EVIDENCE_CANDIDATE_MIN_SAMPLES || target.failureRate === null) continue;
      if (source.failureRate - target.failureRate < EVIDENCE_MIN_FAILURE_RATE_GAP - 1e-9) continue;
      if (!best || target.failureRate < best.target.failureRate!) best = { accountId, source, target };
    }
    return best;
  }

  clear(): void { this.samples.clear(); }

  private add(accountId: string, model: string, sample: Sample): void {
    if (!accountId || !model) return;
    const name = key(accountId, model);
    const list = this.prune(name);
    list.push(sample);
    if (list.length > MAX_EVENTS_PER_KEY) list.splice(0, list.length - MAX_EVENTS_PER_KEY);
    this.samples.set(name, list);
  }

  private prune(name: string): Sample[] {
    const list = this.samples.get(name) ?? [];
    const from = this.now() - this.windowMs;
    let drop = 0;
    while (drop < list.length && list[drop].at < from) drop += 1;
    if (drop) list.splice(0, drop);
    if (!list.length) this.samples.delete(name);
    return list;
  }
}

const key = (accountId: string, model: string) => `${accountId}\u0000${model}`;
