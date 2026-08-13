import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2025-06-18";

interface JsonRpcResponse {
  id: number;
  jsonrpc: "2.0";
  result: Record<string, unknown>;
}

async function readJsonRpcResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type");

  if (contentType?.includes("application/json")) {
    return (await response.json()) as JsonRpcResponse;
  }

  expect(contentType).toContain("text/event-stream");

  const dataLine = (await response.text()).split("\n").find((line) => line.startsWith("data: "));

  if (!dataLine) {
    throw new Error("MCP SSE response did not contain a data event");
  }

  return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
}

async function postMcp(
  id: number,
  method: string,
  params: Record<string, unknown>,
): Promise<{ body: JsonRpcResponse; response: Response }> {
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );

  return {
    body: await readJsonRpcResponse(response),
    response,
  };
}

describe("Garmin Cloud MCP worker", () => {
  it("reports its health", async () => {
    const response = await exports.default.fetch("https://example.com/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("initializes the MCP server", async () => {
    const { body, response } = await postMcp(1, "initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "worker-test", version: "1.0.0" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: { name: "garmin-cloud-mcp", version: "0.1.0" },
      },
    });
  });

  it("lists and calls the harmless ping tool on independent requests", async () => {
    const list = await postMcp(2, "tools/list", {});

    expect(list.response.status).toBe(200);
    expect(list.response.headers.get("mcp-session-id")).toBeNull();
    expect(list.body.result).toMatchObject({
      tools: [
        {
          name: "ping",
          description: "Confirm that the Garmin Cloud MCP server is available",
          inputSchema: { type: "object" },
        },
      ],
    });

    const call = await postMcp(3, "tools/call", {
      name: "ping",
      arguments: {},
    });

    expect(call.response.status).toBe(200);
    expect(call.response.headers.get("mcp-session-id")).toBeNull();
    expect(call.body.result).toMatchObject({
      content: [{ type: "text", text: "pong" }],
    });

    const secondCall = await postMcp(4, "tools/call", {
      name: "ping",
      arguments: {},
    });

    expect(secondCall.response.status).toBe(200);
    expect(secondCall.response.headers.get("mcp-session-id")).toBeNull();
    expect(secondCall.body.result).toMatchObject({
      content: [{ type: "text", text: "pong" }],
    });
  });
});
