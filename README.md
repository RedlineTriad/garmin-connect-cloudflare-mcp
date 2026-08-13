# Garmin Cloud MCP

A minimal, stateless [Model Context Protocol](https://modelcontextprotocol.io/) server for
Cloudflare Workers. This first slice exposes a health check and a harmless `ping` tool; it does not
connect to Garmin or require credentials yet.

The MCP endpoint uses Cloudflare's `createMcpHandler()` with a fresh MCP server for every request.
There are no Durable Objects, protocol sessions, SSE endpoints, or retained MCP transport state.

## Requirements

- Node.js 24 or newer
- Corepack with pnpm 11.3.0

## Local setup

```sh
corepack enable
pnpm install
pnpm typegen
pnpm dev
```

Vite starts the Worker locally and prints its URL. Check the health endpoint with:

```sh
curl http://localhost:5173/health
```

Connect an MCP client or the MCP Inspector to `http://localhost:5173/mcp` to initialize the server,
list tools, and call `ping`.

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
independent initialize, list, and call requests and assert that no `Mcp-Session-Id` is returned.

This project does not include an automatic deploy command or workflow. Task 1 is intended to be
built and tested locally without deploying to Cloudflare.
