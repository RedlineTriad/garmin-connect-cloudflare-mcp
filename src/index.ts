import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";

const SERVER_NAME = "garmin-cloud-mcp";
const SERVER_VERSION = "0.1.0";

function createServer(): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    "ping",
    {
      description: "Confirm that the Garmin Cloud MCP server is available",
      inputSchema: {},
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

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ status: "ok" });
    }

    if (url.pathname === "/mcp") {
      return handleMcp(request, env, ctx);
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler;
