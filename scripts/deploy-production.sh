#!/usr/bin/env bash
set -euo pipefail

worker=garmin-cloud-mcp
base=https://garmin-cloud-mcp.triad.workers.dev
commit="$(git rev-parse HEAD)"
test "$commit" = "$GITHUB_SHA"

if [[ -z "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  echo "::warning::Production deployment skipped because CLOUDFLARE_API_TOKEN is unset."
  exit 0
fi

check_main() {
  local latest
  latest="$(git ls-remote --exit-code origin refs/heads/main | cut -f1)"
  if [[ "$latest" != "$commit" ]]; then
    echo "Skipping outdated main commit $commit. Current main is $latest."
    exit 0
  fi
}

wrangler() {
  pnpm exec wrangler "$@" --name "$worker" --config wrangler.jsonc
}

check_main
output="$(mktemp)"
trap 'rm -f "$output"' EXIT
WRANGLER_OUTPUT_FILE_PATH="$output" wrangler versions upload --strict --keep-vars --tag "$commit"

version="$(jq -ers '[.[] | select(.type == "version-upload") | .version_id] | last | strings' "$output")"
[[ "$version" =~ ^[a-f0-9-]{36}$ ]]

check_main
wrangler versions deploy "$version@100%" --yes --message "GitHub Actions main $commit"
wrangler deployments list --json | jq -e --arg version "$version" '
  max_by(.created_on) | select(.versions == [{version_id: $version, percentage: 100}])
  | {deployment_id: .id, versions}
'

for route in /health /.well-known/oauth-authorization-server /.well-known/oauth-protected-resource/mcp; do
  curl --fail --silent --show-error --retry 5 --retry-all-errors --max-time 10 "$base$route" |
    jq -e --arg base "$base" --arg route "$route" '
      if $route == "/health" then .status == "ok"
      elif $route == "/.well-known/oauth-authorization-server" then
        .issuer == $base and (.scopes_supported | index("offline_access") != null)
      else .resource == ($base + "/mcp") and (.scopes_supported | index("garmin:read") != null)
      end
    ' >/dev/null
  echo "Verified $route"
done
