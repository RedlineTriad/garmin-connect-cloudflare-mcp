# Operating Garmin Cloud MCP

## OAuth and account state

The MCP endpoint uses authorization code flow with S256 PKCE and binds access tokens to the exact
MCP resource URL. The authorization server publishes
`/.well-known/oauth-authorization-server`, and the MCP resource publishes
`/.well-known/oauth-protected-resource/mcp`. Request `offline_access` for rotating refresh tokens.
Client ID Metadata Documents are preferred. The compatibility endpoint `/register` supports
constrained dynamic registration. Metadata clients use `token_endpoint_auth_method: none`;
the Worker keeps `global_fetch_strictly_public` enabled for outbound metadata requests.

Garmin credentials and MFA codes are never stored. Garmin session tokens and pending MFA
continuations are encrypted in KV. A Durable Object enforces single use of each MFA continuation.
Unlinking deletes local Garmin state. For source attribution, see [source notices](../NOTICE.md).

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

## Cloudflare configuration and deployment

The committed `OAUTH_KV` and `GARMIN_KV` IDs identify this Worker's production namespaces. For a
new Cloudflare account, create replacement namespaces, update those IDs, put the independent
secrets, generate fresh types, and deploy with Wrangler:

```sh
pnpm wrangler kv namespace create OAUTH_KV --binding OAUTH_KV
pnpm wrangler kv namespace create GARMIN_KV --binding GARMIN_KV
pnpm wrangler secret put OWNER_PASSWORD
pnpm wrangler secret put GARMIN_TOKEN_ENCRYPTION_KEY
pnpm typegen
pnpm wrangler deploy
```

Set `GARMIN_TOKEN_ENCRYPTION_KEY` to `v1:` followed by a base64url-encoded 32-byte random key, as in
the local setup example. It must be independent of `OWNER_PASSWORD`. Alternatively, add
`--update-config` to each KV command and review its `wrangler.jsonc` edit. Never commit a real
password, encryption key, or `.dev.vars`. Namespace IDs are non-secret configuration and are
intentionally committed for this private application.

Rotating the encryption key makes existing Garmin records unreadable. For recovery, restore the
old key or use the authenticated `/garmin` recovery button to discard unreadable state, then link
again. The current envelope/key version is `v1`; unsupported versions fail closed.

## Unofficial Garmin integration and recovery

Garmin Connect does not provide a supported public API for this personal workflow. The endpoint
sequence is adapted from the MIT-licensed `garth`, `garmin-connect`, and `python-garminconnect`
projects (see [source notices](../NOTICE.md)), uses an explicit cookie jar and Worker-native Web Crypto/fetch, and may
break when Garmin changes SSO HTML or private endpoints. There is no runtime dependency on those
projects.

Garmin and Cloudflare aggressively limit automated sign-in (commonly HTTP 429 with Cloudflare 1015
pages). The Worker never automatically retries a credential or MFA submission. It records generic
failure counts and increasing backoff in `GARMIN_KV`; an upstream limit enforces at least a one-hour
cooldown. If limited, stop retrying, wait for the displayed/reported cooldown, confirm Garmin's
service status, and sign in through Garmin's official site if account recovery is required.

If linking reports an account lock or required phone-number update, complete that recovery on
Garmin's official site and retry later. If saved tokens stop refreshing, unlink and link again.

## Production releases

GitHub Actions validates each push to `main` and deploys the latest passing commit to
`garmin-cloud-mcp`. Production releases run one at a time. The job tags the Worker version with
the commit SHA, checks that the new version serves all traffic, and probes health and OAuth metadata.

For initial setup, add a dedicated `CLOUDFLARE_API_TOKEN` Actions secret to the GitHub environment
named `production`. Restrict the environment's deployment branches to `main`. The token needs
Cloudflare Account → Workers Scripts → Edit on the account that owns the Worker. Keep automatic
deployments free of required manual reviewers. After setting the secret, select **Re-run all jobs**
on the latest `main` CI run to deploy the current commit.

To roll back persistently, revert the faulty change on `main`. For an immediate rollback, promote
the previous version from the Worker's Cloudflare Deployments tab, then merge the revert. Check
that no production job is active before promoting a version manually.
