# Garmin Cloud MCP

A personal, stateless [Model Context Protocol](https://modelcontextprotocol.io/) server for
Cloudflare Workers. The protected MCP endpoint currently exposes only a harmless, read-only `ping`
tool. Garmin account linking and Garmin API tools are intentionally not part of this slice.

The MCP endpoint uses Cloudflare's `createMcpHandler()` with a fresh MCP server for every request.
There are no Durable Objects, protocol sessions, SSE endpoints, or retained MCP transport state.
OAuth grants, authorization codes, and tokens are the only retained state, stored in Cloudflare KV.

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

## Requirements

- Node.js 24 or newer
- Corepack with pnpm 11.3.0

## Local setup

```sh
corepack enable
pnpm install
pnpm typegen
printf 'OWNER_PASSWORD=replace-with-a-long-random-password\n' > .dev.vars
pnpm dev
```

`.dev.vars` is ignored by Git. Use a long, unique password; never put it in `wrangler.jsonc` or
commit it. Local Wrangler supplies an in-memory/local-persistence KV namespace for the configured
`OAUTH_KV` binding. Vite starts the Worker locally and prints its URL. Check the public health
endpoint with:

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
pnpm wrangler secret put OWNER_PASSWORD
pnpm typegen
```

Alternatively, add `--update-config` to the KV command and review its `wrangler.jsonc` edit. Never
commit a real password or `.dev.vars`. A namespace ID is configuration rather than a secret, but
this repository deliberately does not commit an account-specific ID.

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
and public health.

This project does not include an automatic deploy command or workflow. Task 1 is intended to be
built and tested locally without deploying to Cloudflare; this authorization slice likewise does
not deploy.
