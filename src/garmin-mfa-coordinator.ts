interface MfaClaim {
  stateHash: string;
  expiresAt: number;
  consumed: boolean;
}

const CLAIM_KEY = "mfa-claim";
const OWNER_INSTANCE = "owner";

async function stateHash(state: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state)),
  );
  return btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export class GarminMfaCoordinator {
  constructor(private readonly durableState: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (path === "/reset") {
      await this.durableState.storage.delete(CLAIM_KEY);
      return new Response(null, { status: 204 });
    }
    let input: { stateHash?: unknown; expiresAt?: unknown };
    try {
      input = (await request.json()) as typeof input;
    } catch {
      return new Response(null, { status: 400 });
    }
    if (
      typeof input.stateHash !== "string" ||
      input.stateHash.length !== 43 ||
      !Number.isSafeInteger(input.expiresAt)
    ) {
      return new Response(null, { status: 400 });
    }
    if (path === "/arm") {
      await this.durableState.storage.put<MfaClaim>(CLAIM_KEY, {
        stateHash: input.stateHash,
        expiresAt: input.expiresAt as number,
        consumed: false,
      });
      return new Response(null, { status: 204 });
    }
    if (path !== "/claim") return new Response(null, { status: 404 });

    const claimed = await this.durableState.storage.transaction(async (transaction) => {
      const current = await transaction.get<MfaClaim>(CLAIM_KEY);
      if (
        !current ||
        current.consumed ||
        current.stateHash !== input.stateHash ||
        current.expiresAt < Date.now()
      ) {
        return false;
      }
      await transaction.put(CLAIM_KEY, { ...current, consumed: true });
      return true;
    });
    return new Response(null, { status: claimed ? 204 : 409 });
  }
}

function coordinator(namespace: DurableObjectNamespace): DurableObjectStub {
  return namespace.get(namespace.idFromName(OWNER_INSTANCE));
}

export async function armMfaContinuation(
  namespace: DurableObjectNamespace,
  state: string,
  expiresAt: number,
): Promise<void> {
  const response = await coordinator(namespace).fetch("https://mfa.internal/arm", {
    method: "POST",
    body: JSON.stringify({ stateHash: await stateHash(state), expiresAt }),
  });
  if (!response.ok) throw new Error("MFA coordinator unavailable");
}

export async function claimMfaContinuation(
  namespace: DurableObjectNamespace,
  state: string,
  expiresAt: number,
): Promise<boolean> {
  const response = await coordinator(namespace).fetch("https://mfa.internal/claim", {
    method: "POST",
    body: JSON.stringify({ stateHash: await stateHash(state), expiresAt }),
  });
  return response.status === 204;
}

export async function resetMfaContinuation(namespace: DurableObjectNamespace): Promise<void> {
  await coordinator(namespace).fetch("https://mfa.internal/reset", {
    method: "POST",
  });
}
