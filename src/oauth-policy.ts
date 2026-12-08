export const REQUIRED_MCP_SCOPE = "garmin:read";
export const OFFLINE_ACCESS_SCOPE = "offline_access";
export const SUPPORTED_SCOPES = [
  REQUIRED_MCP_SCOPE,
  OFFLINE_ACCESS_SCOPE,
  "travel:read",
  "travel:write",
  "gear:read",
  "gear:write",
  "courses:read",
  "courses:write",
] as const;

const supportedScopeSet = new Set<string>(SUPPORTED_SCOPES);

export function isSupportedScope(scope: string): boolean {
  return supportedScopeSet.has(scope);
}

export function mcpResource(origin: string): string {
  return `${origin}/mcp`;
}
