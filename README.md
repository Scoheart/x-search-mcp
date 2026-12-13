# X Search MCP

Search public X posts with Grok, review the original sources, and watch for new posts that match a query.

[中文指南](./TOOL.md) · [npm](https://www.npmjs.com/package/@scoheart/x-search-mcp)

## Install and choose credentials

Requires **Node.js 22.19 or later** and, by default, a client that supports **MCP 2026-07-28**. Use the official npm registry if your default mirror is behind.

```sh
npm install --global --registry=https://registry.npmjs.org/ @scoheart/x-search-mcp
```

- **Grok subscription.** Run `x-search-mcp auth login`, open the device verification link, and approve the code. Run `x-search-mcp auth status` to check the saved login. Set `X_SEARCH_AUTH_MODE=oauth` in the server environment to select subscription access explicitly. Search access depends on your subscription.
- **xAI API key.** Set `X_SEARCH_AUTH_MODE=api_key` and point `XAI_API_KEY_FILE` to a private file containing the key. You can also supply `XAI_API_KEY` through the server environment. API key calls use metered billing.

The default `auto` mode uses a configured API key first, then a saved Grok login. Run device login on the same machine and under the same OS account that starts the server.

## Connect Codex over loopback HTTP

### 1. Start the server

For Grok subscription access on macOS or Linux, run these commands in the terminal that will launch the server.

```sh
export X_SEARCH_AUTH_MODE=oauth
export X_SEARCH_HTTP_TOKEN="$(openssl rand -hex 32)"
x-search-mcp http --interactive-login
```

On Windows, run the equivalent commands in PowerShell 7.

```powershell
$env:X_SEARCH_AUTH_MODE = "oauth"
$env:X_SEARCH_HTTP_TOKEN = [Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
x-search-mcp http --interactive-login
```

For API key access, configure the API key environment variables described above, set the HTTP token, and run `x-search-mcp http`.

The listener defaults to `http://127.0.0.1:8000/mcp`. With `--interactive-login`, a compatible client can ask you to approve Grok device authorization during a search. The MCP bearer token controls access to the listener. Your xAI credentials stay on the server.

### 2. Configure Codex

Add these settings to `~/.codex/config.toml`. If `[features]` already exists, add the flag under the existing table. [Codex config example](./examples/codex.toml)

```toml
[features]
mcp_2026_07_28 = true

[mcp_servers.x-search]
url = "http://127.0.0.1:8000/mcp"
bearer_token_env_var = "X_SEARCH_HTTP_TOKEN"
tool_timeout_sec = 120
```

Start Codex with the same `X_SEARCH_HTTP_TOKEN` in its environment. If you use a second terminal, set it to the server's token there before launching Codex. You can also store a random token in a private file, start the server with `--token-file /absolute/path/to/mcp-token`, and load that file's contents into Codex's environment.

### 3. Test a search

Run `codex mcp list` to check the registration. In a new Codex terminal session, run `/mcp` to check that the server loaded, then try a search.

> Use `x_search` to find recent posts from @SpaceX about Starship. Include the original X post links.

If the MCP endpoint returns HTTP 401, check the bearer token in the Codex process. If `x_search` reports an xAI credential error, run `x-search-mcp auth status` with the server's environment or verify the API key file.

## Connect a stdio client

Use this example with a client that supports MCP 2026-07-28 over stdio and accepts `mcpServers` JSON. Merge the entry into its configuration and reload the client.

```json
{
  "mcpServers": {
    "x-search": {
      "command": "npx",
      "args": ["--yes", "--registry=https://registry.npmjs.org/", "@scoheart/x-search-mcp", "--stdio"],
      "env": {
        "X_SEARCH_AUTH_MODE": "oauth"
      }
    }
  }
}
```

For API key access, change `X_SEARCH_AUTH_MODE` to `api_key` and add `XAI_API_KEY_FILE` to the same environment block.

On Windows, set `command` to `cmd.exe` and use `["/d", "/c", "npx", "--yes", "--registry=https://registry.npmjs.org/", "@scoheart/x-search-mcp", "--stdio"]` for `args`.

## Personal gateway upstream

For a gateway using MCP 2025-11-25, start a separate listener with `x-search-mcp http --gateway --token-file /path/to/private-token --port 8750`. This opt-in mode accepts both 2025-11-25 and 2026-07-28 over stateless Streamable HTTP and exposes `x_search`, without UI resources, interactive login or Events. Keep the listener private, bind the bearer credential to its origin and restrict access to your personal workspace. All calls use the host account. Set the gateway timeout above `X_SEARCH_DEADLINE_MS` (90 seconds by default).

### Optional gateway-managed Grok sign-in

In `--gateway` mode with `X_SEARCH_AUTH_MODE=oauth`, set `X_SEARCH_DEVICE_TOKEN_FILE` to a private file containing an independent random management token (32–256 base64url characters). Leave it unset to disable account management. Never publish this endpoint or use the MCP search credential for it.

The gateway backend calls `<MCP path>/device-auth` on the private network, using the management bearer and no browser Origin. GET reads state, POST starts or resumes one sign-in, PATCH cancels a pending sign-in, and DELETE cancels and removes the local OAuth login. A pending response includes `verificationUrl`, `userCode` and `expiresAt`. Only show it to the authorized owner. The service polls xAI, stores the grant atomically and keeps the previous account until a replacement succeeds. Disconnect does not revoke the provider grant or affect other installations. No extra MCP tools are exposed.

## Shared HTTP

Use the separate `x-search-mcp-hosted` command to run a shared deployment with an MCP OAuth issuer and encrypted per-user xAI API key bindings. For a gateway using MCP 2025-11-25, add `--gateway` to the hosted command. The same MCP OAuth checks and per-user key bindings apply to both protocol versions. Add the operator's HTTPS MCP URL to your client and sign in. Open `/settings` with the same identity to bind your xAI API key. [Hosted installation and configuration](./docs/multi-user.md)

## Sources, Apps and Events

- `x_search` supports account and date filters and returns source links. An `unverified` result has insufficient evidence to confirm the search. [Tool reference](./TOOL.md)
- MCP Apps is off by default. To show post preview cards in compatible clients, set `X_SEARCH_APPS=on` in the stdio client's `env` block or in the personal or hosted HTTP server's environment. Restart the server after changing the setting.
- To watch for new evidence, add a bounded rule with `x-search-mcp watch add` and start a personal loopback listener with `http --events`. [Apps and Events guide](./docs/events-and-apps.md)

## Develop

```sh
npm ci
npm test
npm run verify:package -- ./artifacts
```

The package check installs and verifies the personal and hosted tarballs separately.

## Release

Run `npm run release:version -- patch` to bump all package and MCP metadata versions together. Use `minor`, `major`, or an explicit stable version for other releases. Commit the changes and push to `main`.

The [release workflow](./.github/workflows/npm-release.yml) verifies both packages on Node 22 and 24. It publishes the tested personal tarball under `latest-pending`, verifies the public download, then updates `latest` and creates the GitHub release. Both tarballs are available as workflow artifacts.

On npm, authorize `Scoheart/x-search-mcp`, workflow `npm-release.yml`, and environment `npm-release` in [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/). Enable both direct `npm publish` and `npm dist-tag`. The GitHub environment only allows deployments from `main`. Activate a new npm trust configuration with its first publish within two days. To resume an interrupted release, rerun the failed jobs from the original workflow run.

[MIT](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)
