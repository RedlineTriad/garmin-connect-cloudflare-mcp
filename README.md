# Garmin Cloud MCP

A personal, stateless [Model Context Protocol](https://modelcontextprotocol.io/) server for
Cloudflare Workers. The protected MCP endpoint currently exposes only a harmless, read-only `ping`
tool. The owner can securely link one personal Garmin Connect account in the browser, but Garmin
data tools are intentionally not part of this slice.

The MCP endpoint uses Cloudflare's `createMcpHandler()` with a fresh MCP server for every request.
There are no MCP protocol sessions, SSE endpoints, or retained MCP transport state. Inbound OAuth
grants/codes/tokens and encrypted Garmin linking state are retained in separate Cloudflare KV
namespaces. A narrowly scoped, single-owner Durable Object coordinates one-time MFA consumption;
it is application security state, not MCP transport state.

## Authorization

`/mcp` is protected by the current
[`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)
OAuth 2.1 implementation. The Worker provides:

- authorization code flow with S256 PKCE; implicit flow and plain PKCE are disabled;
- rotating refresh tokens when `offline_access` is granted;
- exact resource/audience binding to the MCP URL;
- RFC 9728 protected-resource metadata and RFC 8414 authorization-server discovery;
- `garmin:read` and `offline_access` scopes, with unknown or excess scopes rejected;
- Client ID Metadata Documents (CIMD) as the preferred registration mechanism; and
- constrained dynamic client registration (DCR) at `/register` only as a fallback for older MCP
  clients.

CIMD clients are public clients: their metadata must select `token_endpoint_auth_method: none`, and
they must use S256 PKCE. The Worker sets `clientIdMetadataDocumentEnabled: true`; the matching
`global_fetch_strictly_public` compatibility flag is required to keep metadata fetches SSRF-safe.

The `/authorize` endpoint uses a reusable personal-owner sign-in and explicit consent screen. The
owner password is a Worker secret, never a client secret. Login and consent use CSRF protection,
signed Secure/HttpOnly/SameSite cookies, bounded request bodies, and generic authentication errors.

## Link Garmin Connect

Open `/garmin` on the HTTPS Worker host and sign in with the same `OWNER_PASSWORD` used by the
authorization screen. The page shows whether the personal account is linked and supports:

- entering the Garmin email and password to start or retry linking;
- entering a Garmin multi-factor code in a second, one-time browser step;
- verifying the resulting Garmin token with the Garmin profile endpoint before saving it; and
- unlinking all locally stored Garmin tokens, MFA continuation, and rate-limit state.

Garmin credentials and MFA codes are submitted only over HTTPS and are never logged or written to
KV. The password exists only for the duration of the first Worker request. Garmin's widget flow
allows MFA to continue without the password: the Worker retains only Garmin cookies, an MFA CSRF
token, the sign-in context, a random state, and timestamps. That continuation is AES-GCM encrypted
in `GARMIN_KV`, expires after ten minutes, and is deleted before its single use.

KV does not offer atomic get-and-delete. To prevent two concurrent MFA submissions from both
reaching Garmin, `GARMIN_MFA_COORDINATOR` transactionally grants one claim for the SHA-256 hash of
the random continuation state. It never stores Garmin cookies, credentials, MFA codes, tokens, or
MCP session state. The encrypted continuation itself remains in `GARMIN_KV`.

OAuth1 and OAuth2 token pairs are stored as one authenticated AES-GCM record in `GARMIN_KV`.
Non-secret owner and created/updated/expiry metadata is present on the versioned envelope; token
values remain encrypted. OAuth2 refresh is performed by a signed exchange using the retained
OAuth1 pair, and the complete replacement pair is committed with one KV write only after Garmin
accepts and verifies it.

Unlinking deletes local state. This project does **not** claim to revoke tokens at Garmin because no
supported Garmin token-revocation endpoint was verified.

## Requirements

- Node.js 24 or newer
- Corepack with pnpm 11.3.0

## Local setup

```sh
corepack enable
pnpm install
pnpm typegen
GARMIN_KEY="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
printf 'OWNER_PASSWORD=replace-with-a-long-random-password\nGARMIN_TOKEN_ENCRYPTION_KEY=v1:%s\n' "$GARMIN_KEY" > .dev.vars
pnpm dev
```

`.dev.vars` is ignored by Git. Use a long, unique password; never put it in `wrangler.jsonc` or
commit it. Local Wrangler supplies local KV namespaces for the configured `OAUTH_KV` and
`GARMIN_KV` bindings and local Durable Object storage for `GARMIN_MFA_COORDINATOR`. Vite starts the
Worker locally and prints its URL. Credential linking is deliberately rejected over plain HTTP;
use an HTTPS tunnel or deployed preview when exercising `/garmin` with a real account. Check the
public health endpoint with:

```sh
curl http://localhost:5173/health
```

An unauthenticated request to `/mcp` returns a Bearer challenge pointing to:

```text
/.well-known/oauth-protected-resource/mcp
```

The authorization-server metadata is at `/.well-known/oauth-authorization-server`.

## Cloudflare configuration

The committed KV namespace ID is an all-zero placeholder, not a real namespace. Before a future
deployment, create the namespace and replace that placeholder with the returned ID:

```sh
pnpm wrangler kv namespace create OAUTH_KV --binding OAUTH_KV
pnpm wrangler kv namespace create GARMIN_KV --binding GARMIN_KV
pnpm wrangler secret put OWNER_PASSWORD
pnpm wrangler secret put GARMIN_TOKEN_ENCRYPTION_KEY
pnpm typegen
```

Set `GARMIN_TOKEN_ENCRYPTION_KEY` to `v1:` followed by a base64url-encoded 32-byte random key, as in
the local setup example. It must be independent of `OWNER_PASSWORD`. Alternatively, add
`--update-config` to each KV command and review its `wrangler.jsonc` edit. Never commit a real
password, encryption key, or `.dev.vars`. Namespace IDs are configuration rather than secrets, but
this repository deliberately does not commit account-specific IDs.

Rotating the encryption key makes existing Garmin records unreadable. For recovery, restore the
old key or use the authenticated `/garmin` recovery button to discard unreadable state, then link
again. The current envelope/key version is `v1`; unsupported versions fail closed.

## Unofficial Garmin integration and recovery

Garmin Connect does not provide a supported public API for this personal workflow. The endpoint
sequence is adapted from the MIT-licensed `garth`, `garmin-connect`, and `python-garminconnect`
projects (see `NOTICE.md`), uses an explicit cookie jar and Worker-native Web Crypto/fetch, and may
break when Garmin changes SSO HTML or private endpoints. There is no runtime dependency on those
projects.

Garmin and Cloudflare aggressively limit automated sign-in (commonly HTTP 429 with Cloudflare 1015
pages). The Worker never automatically retries a credential or MFA submission. It records generic
failure counts and increasing backoff in `GARMIN_KV`; an upstream limit enforces at least a one-hour
cooldown. If limited, stop retrying, wait for the displayed/reported cooldown, confirm Garmin's
service status, and sign in through Garmin's official site if account recovery is required.

If linking reports an account lock or required phone-number update, complete that recovery on
Garmin's official site and retry later. If saved tokens stop refreshing, unlink and link again.

## Connect from ChatGPT

ChatGPT needs a publicly reachable HTTPS deployment; it cannot connect directly to the local Vite
URL. No deployment is performed by this task.

1. In ChatGPT, enable developer mode for the workspace/account under **Settings → Apps → Advanced
   settings** (the exact controls depend on plan and workspace role).
2. Create a custom app/MCP connection and enter `https://YOUR_WORKER_HOST/mcp` as the server URL.
3. Choose OAuth and select **Client ID Metadata Document (CIMD)** for client registration when that
   choice is shown. CIMD is the preferred path for this server.
4. Request `garmin:read offline_access`. `offline_access` is required for ChatGPT to retain access
   by refreshing expired access tokens.
5. Complete the owner-password sign-in, review the explicit consent page, authorize, and let ChatGPT
   scan the tools. Only `ping` should appear in this slice.

The `/register` DCR endpoint remains advertised for older MCP clients that cannot use CIMD. It is a
compatibility fallback, not the registration option to select in ChatGPT. DCR accepts only supported
HTTPS/loopback redirects, authorization-code plus refresh-token grants, the code response type, and
supported token authentication methods.

See OpenAI's
[developer mode and custom MCP app guidance](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt)
and the [MCP authorization specification](https://modelcontextprotocol.io/specification/draft/basic/authorization)
for the client-side discovery flow.

## Checks

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm wrangler:dry-run
```

`pnpm test` runs the endpoint tests inside the Cloudflare Workers runtime. The MCP tests issue
independent authenticated initialize, list, and call requests and assert that no `Mcp-Session-Id`
is returned. The suite also covers discovery, CIMD advertisement, DCR constraints, PKCE/scope/
resource rejection, login and consent CSRF, bearer challenges, refresh rotation, secret leakage,
public health, streamed body bounds, encrypted storage, concurrent one-time MFA, Garmin failure
mapping, and atomic Garmin token refresh persistence.

This project does not include an automatic deploy command or workflow. Task 1 is intended to be
built and tested locally without deploying to Cloudflare; this account-linking slice likewise does
not deploy.
