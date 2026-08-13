import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import {
  armMfaContinuation,
  claimMfaContinuation,
  resetMfaContinuation,
} from "../src/garmin-mfa-coordinator";

describe("Garmin MFA application-state coordinator", () => {
  it("grants exactly one claim under concurrent submissions", async () => {
    const state = crypto.randomUUID().repeat(2);
    const expiresAt = Date.now() + 60_000;
    await resetMfaContinuation(env.GARMIN_MFA_COORDINATOR);
    await armMfaContinuation(env.GARMIN_MFA_COORDINATOR, state, expiresAt);
    const claims = await Promise.all(
      Array.from({ length: 8 }, () =>
        claimMfaContinuation(env.GARMIN_MFA_COORDINATOR, state, expiresAt),
      ),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});
