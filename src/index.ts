import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";

import { createAuthorizedWorker } from "./oauth";
export type { AppEnv } from "./oauth";
export { GarminMfaCoordinator } from "./garmin-mfa-coordinator";

const SERVER_NAME = "garmin-cloud-mcp";
const SERVER_VERSION = "0.1.0";

function createServer(): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions:
        "Use this server to read the owner's Garmin data after account linking is available. This authorization slice exposes only the read-only ping availability check.",
    },
  );

  server.registerTool(
    "ping",
    {
      description: "Confirm that the Garmin Cloud MCP server is available",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () => ({
      content: [{ type: "text" as const, text: "pong" }],
    }),
  );

  return server;
}

const handleMcp = createMcpHandler(createServer, {
  responseMode: "json",
  route: "/mcp",
});

export default createAuthorizedWorker(handleMcp);
