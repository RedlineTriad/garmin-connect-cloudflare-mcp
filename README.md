# Garmin Cloud MCP

Access Garmin Connect from a remote MCP client without keeping a server running on your computer.
Cloudflare Workers handles hosting and HTTPS, and the Worker uses OAuth to grant each client only
the scopes you approve. Read activities, health, and training data, or opt into tools for Jet Lag
Adviser trips, gear assignments, and private courses. The integration uses unofficial Garmin
endpoints.

A local stdio server suits a client on the same computer and needs no public endpoint. A
self-hosted remote MCP gives you more control over hosting, TLS, and authentication, along with
the work of operating them.

## Connect

1. Open [Garmin account linking](https://garmin-cloud-mcp.triad.workers.dev/garmin), sign in as the
   Worker owner, and link Garmin Connect. Complete MFA if Garmin asks.
2. In ChatGPT developer mode, create a custom app with the server URL
   `https://garmin-cloud-mcp.triad.workers.dev/mcp`. Choose OAuth and **Client ID Metadata Document
   (CIMD)** if offered. [ChatGPT setup guide](https://help.openai.com/en/articles/12584461-developer-mode-and-custom-mcp-apps-in-chatgpt).
3. Request `garmin:read offline_access`. Add only the scopes you need from the table below. Sign in
   as the Worker owner, review consent, and refresh tool discovery.

| Scope                            | Access                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| `garmin:read`                    | Required for MCP. Read profile, activities, sleep, wellness and training metrics.    |
| `offline_access`                 | Refresh access without signing in again.                                             |
| `travel:read` / `travel:write`   | List trips / also create, replace and delete trips.                                  |
| `gear:read` / `gear:write`       | Read equipment / also assign or unassign it on activities.                           |
| `courses:read` / `courses:write` | Read saved tracks and activity types / also create private courses from coordinates. |

For example, to read equipment and courses, request
`garmin:read offline_access gear:read courses:read`. Reauthorize when changing scopes. If the
client cannot edit scopes, create a new connection with the full scope string.

The [tool reference](docs/tools.md) covers input formats and upstream evidence. Equipment and course
tools require a Worker version built from code that includes them.

## Develop or operate

Use Node.js 24 and pnpm 11.3.0. Run `pnpm install --frozen-lockfile`, then `pnpm test`.
[GitHub CI](.github/workflows/ci.yml) also checks formatting, lint, types, build, and the Wrangler dry
run. See the [operations guide](docs/operations.md) for local setup, account recovery, production
deployment, and rollback.
