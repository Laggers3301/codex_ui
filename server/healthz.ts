import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { isAccountPoolBridge } from "./accountPoolBridge.js";

/** What GET /healthz verifies. Each check throws or returns false when unhealthy. */
export interface HealthProbe {
  /** One trivial query against the main codex-web database. */
  database(): void;
  /** At least one account runtime is ready to serve. */
  runtimeReady(): boolean;
}

export const MAX_EVENT_LOOP_DELAY_MS = 2_000;

/** Time for a setImmediate round trip: how long queued work keeps the loop from new callbacks. */
export function measureEventLoopDelay(): Promise<number> {
  const started = performance.now();
  return new Promise((resolve) => setImmediate(() => resolve(performance.now() - started)));
}

export type HealthFailure = "database" | "event-loop" | "runtime" | null;

export async function checkHealth(
  probe: HealthProbe,
  options: { maxEventLoopDelayMs?: number; measure?: () => Promise<number> } = {}
): Promise<HealthFailure> {
  try { probe.database(); } catch { return "database"; }
  const delay = await (options.measure ?? measureEventLoopDelay)();
  if (!(delay <= (options.maxEventLoopDelayMs ?? MAX_EVENT_LOOP_DELAY_MS))) return "event-loop";
  try { if (!probe.runtimeReady()) return "runtime"; } catch { return "runtime"; }
  return null;
}

/** Ready when a pool account (or the single runtime) has an initialized app-server. */
export function bridgeRuntimeReady(bridge: unknown): boolean {
  if (isAccountPoolBridge(bridge)) return bridge.hasReadyRuntime();
  const candidate = bridge as { isReady?: () => boolean } | null;
  return typeof candidate?.isReady === "function" ? candidate.isReady() : false;
}

/**
 * Public liveness/readiness probe (no login): 200 "ok" or 503 "unavailable".
 * The body never says which check failed; the reason is logged on change.
 */
export function registerHealthzRoute(
  app: FastifyInstance,
  probe: HealthProbe,
  options: { maxEventLoopDelayMs?: number; measure?: () => Promise<number>; log?: FastifyBaseLogger } = {}
): void {
  let lastFailure: HealthFailure = null;
  app.get("/healthz", async (_request, reply) => {
    const failure = await checkHealth(probe, options).catch((): HealthFailure => "runtime");
    if (failure !== lastFailure) {
      const log = options.log ?? app.log;
      if (failure) log.warn({ failure }, "Health check failing");
      else log.info({ recovered: lastFailure }, "Health check recovered");
      lastFailure = failure;
    }
    return reply
      .code(failure ? 503 : 200)
      .header("Cache-Control", "no-store")
      .type("text/plain; charset=utf-8")
      .send(failure ? "unavailable" : "ok");
  });
}
