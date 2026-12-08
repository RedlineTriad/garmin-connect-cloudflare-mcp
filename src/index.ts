import { createMcpHandler } from "agents/mcp/server";

import { createGarminMcpServer } from "./mcp-tools";
import { createAuthorizedWorker } from "./oauth";
export type { AppEnv } from "./oauth";
export { GarminMfaCoordinator } from "./garmin-mfa-coordinator";

export { TravelStore } from "./travel";
export default createAuthorizedWorker((request, env, ctx, access) =>
  createMcpHandler(
    () =>
      createGarminMcpServer(
        env,
        access.scope.some((s) => s === "travel:read" || s === "travel:write")
          ? {
              store: env.TRAVEL_STORE.getByName(access.userId),
              write: access.scope.includes("travel:write"),
            }
          : undefined,
      ),
    {
      responseMode: "json",
      route: "/mcp",
    },
  )(request, env, ctx),
);
