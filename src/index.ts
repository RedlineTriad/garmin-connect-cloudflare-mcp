import { createMcpHandler } from "agents/mcp/server";

import { createGarminMcpServer } from "./mcp-tools";
import { createAuthorizedWorker } from "./oauth";
export type { AppEnv } from "./oauth";
export { GarminMfaCoordinator } from "./garmin-mfa-coordinator";

export default createAuthorizedWorker((request, env, ctx, access) =>
  createMcpHandler(() => createGarminMcpServer(env, access.scope), {
    responseMode: "json",
    route: "/mcp",
  })(request, env, ctx),
);
