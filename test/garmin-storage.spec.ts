import { describe, expect, it } from "vitest";

import { GarminSafeError } from "../src/garmin-errors";
import {
  GARMIN_STORAGE_KEYS,
  deleteMfaContinuation,
  loadGarminTokens,
  loadMfaContinuation,
  openGarminState,
  saveGarminTokens,
  saveMfaContinuation,
  sealGarminState,
  type GarminTokenRecord,
} from "../src/garmin-storage";
import { MemoryKv } from "./helpers/memory-kv";

const KEY = "v1:ERERERERERERERERERERERERERERERERERERERERERE";

function tokens(now = 1_700_000_000_000): GarminTokenRecord {
  return {
    schema: 1,
    owner: "owner",
    createdAt: now,
    updatedAt: now,
    oauth1: { oauthToken: "oauth-one-secret", oauthTokenSecret: "oauth-one-signing-secret" },
    oauth2: {
      accessToken: "access-token-secret",
      refreshToken: "refresh-token-secret",
      tokenType: "Bearer",
      scope: "connect:all",
      expiresAt: now + 60_000,
      refreshExpiresAt: now + 120_000,
    },
  };
}

describe("encrypted Garmin KV state", () => {
  it("authenticates token records and keeps every token out of durable plaintext", async () => {
    const memory = new MemoryKv();
    const original = tokens();
    await saveGarminTokens(memory.namespace(), KEY, original);

    const raw = memory.values.get(GARMIN_STORAGE_KEYS.tokens) ?? "";
    expect(raw).not.toContain("oauth-one-secret");
    expect(raw).not.toContain("oauth-one-signing-secret");
    expect(raw).not.toContain("access-token-secret");
    expect(raw).not.toContain("refresh-token-secret");
    await expect(loadGarminTokens(memory.namespace(), KEY)).resolves.toEqual(original);
  });

  it("rejects tampering, the wrong context, and unsupported key versions", async () => {
    const envelope = await sealGarminState({ secret: "canary" }, KEY, "record-a");
    const tampered = {
      ...envelope,
      ciphertext: `${envelope.ciphertext[0] === "A" ? "B" : "A"}${envelope.ciphertext.slice(1)}`,
    };
    await expect(openGarminState(tampered, KEY, "record-a")).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    await expect(openGarminState(envelope, KEY, "record-b")).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    await expect(sealGarminState({ value: 1 }, `v2:${KEY.slice(3)}`, "record-a")).rejects.toEqual(
      new GarminSafeError("invalid_configuration"),
    );
  });

  it("expires MFA continuation and stores no plaintext login material", async () => {
    const memory = new MemoryKv();
    const now = 1_700_000_000_000;
    const continuation = {
      schema: 1 as const,
      owner: "owner" as const,
      state: "state-state-state-state-state-state-state-state",
      createdAt: now,
      expiresAt: now + 60_000,
      cookies: { CASTGC: "cookie-secret" },
      csrf: "mfa-csrf-secret",
      signinUrl: "https://sso.garmin.com/sso/signin",
      referer: "https://sso.garmin.com/sso/signin",
    };
    await saveMfaContinuation(memory.namespace(), KEY, continuation);
    const raw = memory.values.get(GARMIN_STORAGE_KEYS.mfa) ?? "";
    expect(raw).not.toContain("cookie-secret");
    expect(raw).not.toContain("mfa-csrf-secret");

    await expect(
      loadMfaContinuation(memory.namespace(), KEY, continuation.state, now),
    ).resolves.toEqual(continuation);
    await deleteMfaContinuation(memory.namespace());
    await expect(
      loadMfaContinuation(memory.namespace(), KEY, continuation.state, now),
    ).rejects.toMatchObject({ code: "mfa_failed" });

    await saveMfaContinuation(memory.namespace(), KEY, continuation);
    await expect(
      loadMfaContinuation(memory.namespace(), KEY, continuation.state, continuation.expiresAt + 1),
    ).rejects.toMatchObject({ code: "mfa_failed" });
  });
});
