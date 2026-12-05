import { expect, it } from "vitest";
import { shouldLogRequest, SLOW_REQUEST_MS } from "./requestLogging.js";

it("drops routine successful, redirect, auth and not-found requests", () => {
  for (const status of [200, 204, 304, 401, 404]) expect(shouldLogRequest(status, 12)).toBe(false);
});

it("keeps server errors, other client errors and slow responses", () => {
  for (const status of [400, 403, 409, 422, 429, 500, 502, 503]) expect(shouldLogRequest(status, 12)).toBe(true);
  expect(shouldLogRequest(200, SLOW_REQUEST_MS + 1)).toBe(true);
  expect(shouldLogRequest(200, SLOW_REQUEST_MS)).toBe(false);
});
