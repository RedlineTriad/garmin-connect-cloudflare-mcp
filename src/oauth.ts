import {
  OAuthProvider,
  type ClientRegistrationCallbackOptions,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";

import { handleAuthorize, readBoundedForm } from "./auth";
import { handleGarminRoutes } from "./garmin-routes";
import {
  isSupportedScope,
  OFFLINE_ACCESS_SCOPE,
  REQUIRED_MCP_SCOPE,
  SUPPORTED_SCOPES,
} from "./oauth-policy";

export interface AppEnv extends Env {
  OAUTH_KV: KVNamespace;
  GARMIN_KV: KVNamespace;
  GARMIN_MFA_COORDINATOR: DurableObjectNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_PASSWORD: string;
  GARMIN_TOKEN_ENCRYPTION_KEY: string;
}

function isSafeRedirectUri(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return false;
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

function exactStringArray(value: unknown, expected: string[]): boolean {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    expected.every((item) => value.includes(item))
  );
}

function constrainRegistration({
  clientMetadata,
}: ClientRegistrationCallbackOptions): { description: string } | undefined {
  const redirectUris = clientMetadata.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    !redirectUris.every(isSafeRedirectUri)
  ) {
    return { description: "Only HTTPS and loopback redirect URIs are supported." };
  }
  if (!exactStringArray(clientMetadata.grant_types, ["authorization_code", "refresh_token"])) {
    return { description: "Only authorization code and refresh token grants are supported." };
  }
  if (!exactStringArray(clientMetadata.response_types, ["code"])) {
    return { description: "Only the code response type is supported." };
  }

  const authMethod = clientMetadata.token_endpoint_auth_method;
  const authMethods = clientMetadata.token_endpoint_auth_methods_supported;
  const supportedAuthMethods = new Set(["none", "client_secret_basic", "client_secret_post"]);
  if (
    (authMethod !== undefined &&
      (typeof authMethod !== "string" || !supportedAuthMethods.has(authMethod))) ||
    (authMethods !== undefined &&
      (!Array.isArray(authMethods) ||
        authMethods.length === 0 ||
        !authMethods.every(
          (method) => typeof method === "string" && supportedAuthMethods.has(method),
        )))
  ) {
    return { description: "The token endpoint authentication method is not supported." };
  }
  if (clientMetadata.software_statement !== undefined) {
    return { description: "Software statements are not accepted." };
  }
  if (
    typeof clientMetadata.scope === "string" &&
    clientMetadata.scope.split(" ").some((scope) => !isSupportedScope(scope))
  ) {
    return { description: "The requested scope is not supported." };
  }
  return undefined;
}

type CheckedTokenRequest = { request: Request } | { response: Response };

async function checkTokenRequest(request: Request): Promise<CheckedTokenRequest> {
  if (request.method !== "POST") return { request };
  if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    return { request };
  }
  const form = await readBoundedForm(request);
  if (!form) {
    return {
      response: Response.json(
        {
          error: "invalid_request",
          error_description: "The token request body is invalid or too large.",
        },
        { status: 400, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const scope = form.get("scope");
  if (scope && !scope.split(" ").every(isSupportedScope)) {
    return {
      response: Response.json(
        { error: "invalid_scope", error_description: "The requested scope is not supported." },
        { status: 400, headers: { "cache-control": "no-store" } },
      ),
    };
  }

  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return { request: new Request(request, { method: "POST", body: form, headers }) };
}

export function createAuthorizedWorker(
  handleMcp: (
    request: Request,
    env: AppEnv,
    ctx: ExecutionContext,
    access: { userId: string; scope: string[] },
  ) => Promise<Response>,
): ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>["fetch"]> } {
  const mcpApiHandler = {
    async fetch(request, env, ctx): Promise<Response> {
      const accessToken = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
      const token = await env.OAUTH_PROVIDER.unwrapToken(accessToken);
      if (!token?.scope.includes(REQUIRED_MCP_SCOPE)) {
        const url = new URL(request.url);
        return Response.json(
          {
            error: "insufficient_scope",
            error_description: "The access token lacks required scope.",
          },
          {
            status: 403,
            headers: {
              "cache-control": "no-store",
              "www-authenticate": `Bearer realm="OAuth", resource_metadata="${url.origin}/.well-known/oauth-protected-resource${url.pathname}", error="insufficient_scope", scope="${REQUIRED_MCP_SCOPE}"`,
            },
          },
        );
      }
      return handleMcp(request, env, ctx, token);
    },
  } satisfies ExportedHandler<AppEnv> & { fetch: NonNullable<ExportedHandler<AppEnv>["fetch"]> };

  const defaultHandler = {
    async fetch(request, env): Promise<Response> {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ status: "ok" });
      }
      if (url.pathname === "/garmin") return handleGarminRoutes(request, env);
      if (url.pathname === "/authorize") return handleAuthorize(request, env);
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  } satisfies ExportedHandler<AppEnv> & { fetch: NonNullable<ExportedHandler<AppEnv>["fetch"]> };

  const provider = new OAuthProvider<AppEnv>({
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: [...SUPPORTED_SCOPES],
    resourceMetadata: {
      scopes_supported: [REQUIRED_MCP_SCOPE, "travel:read", "travel:write"],
      resource_name: "Garmin Cloud MCP",
    },
    clientIdMetadataDocumentEnabled: true,
    allowImplicitFlow: false,
    allowPlainPKCE: false,
    allowTokenExchangeGrant: false,
    clientRegistrationCallback: constrainRegistration,
    tokenExchangeCallback: ({ grantType, scope }) => {
      if (grantType === "authorization_code" && !scope.includes(OFFLINE_ACCESS_SCOPE)) {
        return { refreshTokenTTL: 0 };
      }
      return undefined;
    },
    onError: () => undefined,
  });

  return {
    async fetch(request, env, ctx): Promise<Response> {
      let providerRequest: Request = request;
      if (new URL(request.url).pathname === "/token") {
        const checked = await checkTokenRequest(request);
        if ("response" in checked) return checked.response;
        providerRequest = checked.request;
      }
      return provider.fetch(providerRequest, env as AppEnv, ctx);
    },
  };
}
