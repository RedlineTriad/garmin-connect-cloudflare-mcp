import { GarminSafeError } from "./garmin-errors";

const OWNER_ID = "owner";
const TOKEN_KEY = "garmin:owner:tokens";
const MFA_KEY = "garmin:owner:mfa";
const RATE_KEY = "garmin:owner:rate-limit";
const ENVELOPE_VERSION = 1;

export interface GarminOAuth1Token {
  oauthToken: string;
  oauthTokenSecret: string;
  mfaToken?: string;
}

export interface GarminOAuth2Token {
  accessToken: string;
  refreshToken: string;
  tokenType: "Bearer";
  scope: string;
  expiresAt: number;
  refreshExpiresAt: number;
}

export interface GarminTokenRecord {
  schema: 1;
  owner: "owner";
  createdAt: number;
  updatedAt: number;
  oauth1?: GarminOAuth1Token;
  diClientId?: string;
  oauth2: GarminOAuth2Token;
}

export interface GarminMfaContinuation {
  schema: 1;
  owner: "owner";
  state: string;
  createdAt: number;
  expiresAt: number;
  cookies: Record<string, string>;
  csrf: string;
  signinUrl: string;
  referer: string;
}

interface EncryptionEnvelope {
  version: 1;
  iv: string;
  ciphertext: string;
}

interface TokenEnvelope extends EncryptionEnvelope {
  owner: "owner";
  createdAt: number;
  updatedAt: number;
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

interface MfaEnvelope extends EncryptionEnvelope {
  owner: "owner";
  createdAt: number;
  expiresAt: number;
}

export interface GarminRateLimitState {
  schema: 1;
  owner: "owner";
  failures: number;
  windowStartedAt: number;
  blockedUntil: number;
}

function base64UrlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new GarminSafeError("storage_unavailable");
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  try {
    return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
  } catch {
    throw new GarminSafeError("storage_unavailable");
  }
}

async function encryptionKey(secret: string): Promise<CryptoKey> {
  const separator = secret.indexOf(":");
  const version = separator > 0 ? secret.slice(0, separator) : "";
  const encoded = separator > 0 ? secret.slice(separator + 1) : "";
  if (version !== "v1") throw new GarminSafeError("invalid_configuration");
  const bytes = base64UrlDecode(encoded);
  if (bytes.byteLength !== 32) throw new GarminSafeError("invalid_configuration");
  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function sealGarminState<T>(
  value: T,
  secret: string,
  context: string,
): Promise<EncryptionEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: new TextEncoder().encode(`garmin-cloud-mcp:${context}:v1`),
      tagLength: 128,
    },
    await encryptionKey(secret),
    plaintext,
  );
  return {
    version: ENVELOPE_VERSION,
    iv: base64UrlEncode(iv),
    ciphertext: base64UrlEncode(new Uint8Array(ciphertext)),
  };
}

export async function openGarminState<T>(
  envelope: EncryptionEnvelope,
  secret: string,
  context: string,
): Promise<T> {
  if (envelope.version !== ENVELOPE_VERSION) {
    throw new GarminSafeError("storage_unavailable");
  }
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: base64UrlDecode(envelope.iv),
        additionalData: new TextEncoder().encode(`garmin-cloud-mcp:${context}:v1`),
        tagLength: 128,
      },
      await encryptionKey(secret),
      base64UrlDecode(envelope.ciphertext),
    );
    return JSON.parse(new TextDecoder().decode(plaintext)) as T;
  } catch (error) {
    if (error instanceof GarminSafeError && error.code === "invalid_configuration") throw error;
    throw new GarminSafeError("storage_unavailable");
  }
}

function parseEnvelope<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new GarminSafeError("storage_unavailable");
  }
}

function validTokenRecord(value: GarminTokenRecord): boolean {
  const hasLegacyOAuth =
    typeof value.oauth1?.oauthToken === "string" &&
    typeof value.oauth1?.oauthTokenSecret === "string";
  const hasDiOAuth =
    typeof value.diClientId === "string" && /^[A-Z0-9_]{8,64}$/.test(value.diClientId);
  return (
    value.schema === 1 &&
    value.owner === OWNER_ID &&
    Number.isSafeInteger(value.createdAt) &&
    Number.isSafeInteger(value.updatedAt) &&
    (hasLegacyOAuth || hasDiOAuth) &&
    typeof value.oauth2?.accessToken === "string" &&
    typeof value.oauth2?.refreshToken === "string" &&
    value.oauth2?.tokenType === "Bearer" &&
    Number.isSafeInteger(value.oauth2?.expiresAt) &&
    Number.isSafeInteger(value.oauth2?.refreshExpiresAt)
  );
}

export async function saveGarminTokens(
  kv: KVNamespace,
  secret: string,
  tokens: GarminTokenRecord,
): Promise<void> {
  if (!validTokenRecord(tokens)) throw new GarminSafeError("storage_unavailable");
  const encrypted = await sealGarminState(tokens, secret, TOKEN_KEY);
  const envelope: TokenEnvelope = {
    ...encrypted,
    owner: OWNER_ID,
    createdAt: tokens.createdAt,
    updatedAt: tokens.updatedAt,
    accessExpiresAt: tokens.oauth2.expiresAt,
    refreshExpiresAt: tokens.oauth2.refreshExpiresAt,
  };
  await kv.put(TOKEN_KEY, JSON.stringify(envelope));
}

export async function loadGarminTokens(
  kv: KVNamespace,
  secret: string,
): Promise<GarminTokenRecord | null> {
  const envelope = parseEnvelope<TokenEnvelope>(await kv.get(TOKEN_KEY));
  if (!envelope) return null;
  if (
    envelope.owner !== OWNER_ID ||
    !Number.isSafeInteger(envelope.createdAt) ||
    !Number.isSafeInteger(envelope.updatedAt)
  ) {
    throw new GarminSafeError("storage_unavailable");
  }
  const tokens = await openGarminState<GarminTokenRecord>(envelope, secret, TOKEN_KEY);
  if (
    !validTokenRecord(tokens) ||
    tokens.createdAt !== envelope.createdAt ||
    tokens.updatedAt !== envelope.updatedAt ||
    tokens.oauth2.expiresAt !== envelope.accessExpiresAt ||
    tokens.oauth2.refreshExpiresAt !== envelope.refreshExpiresAt
  ) {
    throw new GarminSafeError("storage_unavailable");
  }
  return tokens;
}

export async function saveMfaContinuation(
  kv: KVNamespace,
  secret: string,
  continuation: GarminMfaContinuation,
): Promise<void> {
  const encrypted = await sealGarminState(continuation, secret, MFA_KEY);
  const envelope: MfaEnvelope = {
    ...encrypted,
    owner: OWNER_ID,
    createdAt: continuation.createdAt,
    expiresAt: continuation.expiresAt,
  };
  const ttl = Math.max(60, Math.ceil((continuation.expiresAt - Date.now()) / 1_000));
  await kv.put(MFA_KEY, JSON.stringify(envelope), { expirationTtl: ttl });
}

export async function loadMfaContinuation(
  kv: KVNamespace,
  secret: string,
  state: string,
  now = Date.now(),
): Promise<GarminMfaContinuation> {
  const raw = await kv.get(MFA_KEY);
  if (!raw) throw new GarminSafeError("mfa_failed");
  const envelope = parseEnvelope<MfaEnvelope>(raw);
  if (!envelope || envelope.owner !== OWNER_ID || envelope.expiresAt < now) {
    throw new GarminSafeError("mfa_failed");
  }
  const continuation = await openGarminState<GarminMfaContinuation>(envelope, secret, MFA_KEY);
  if (
    continuation.schema !== 1 ||
    continuation.owner !== OWNER_ID ||
    continuation.state !== state ||
    continuation.expiresAt !== envelope.expiresAt ||
    continuation.expiresAt < now
  ) {
    throw new GarminSafeError("mfa_failed");
  }
  return continuation;
}

export async function deleteMfaContinuation(kv: KVNamespace): Promise<void> {
  await kv.delete(MFA_KEY);
}

export async function loadRateLimit(kv: KVNamespace): Promise<GarminRateLimitState | null> {
  const state = parseEnvelope<GarminRateLimitState>(await kv.get(RATE_KEY));
  if (!state) return null;
  if (
    state.schema !== 1 ||
    state.owner !== OWNER_ID ||
    !Number.isSafeInteger(state.failures) ||
    !Number.isSafeInteger(state.windowStartedAt) ||
    !Number.isSafeInteger(state.blockedUntil)
  ) {
    throw new GarminSafeError("storage_unavailable");
  }
  return state;
}

export async function saveRateLimit(kv: KVNamespace, state: GarminRateLimitState): Promise<void> {
  await kv.put(RATE_KEY, JSON.stringify(state), { expirationTtl: 24 * 60 * 60 });
}

export async function clearGarminState(kv: KVNamespace): Promise<void> {
  await Promise.all([kv.delete(TOKEN_KEY), kv.delete(MFA_KEY), kv.delete(RATE_KEY)]);
}

export async function clearGarminRateLimit(kv: KVNamespace): Promise<void> {
  await kv.delete(RATE_KEY);
}

export const GARMIN_STORAGE_KEYS = {
  tokens: TOKEN_KEY,
  mfa: MFA_KEY,
  rateLimit: RATE_KEY,
} as const;
