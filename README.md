# X Search MCP

Search public X posts with Grok, review sources, and watch for new evidence.

[中文指南](./TOOL.md) · [npm](https://www.npmjs.com/package/@scoheart/x-search-mcp)

## Install

Requires Node.js 22.19+ and an MCP 2026-07-28 client.

```sh
npm install -g @scoheart/x-search-mcp
```

Set `XAI_API_KEY_FILE` to a private key file, or run `x-search-mcp auth login` with an eligible Grok subscription.

## Connect

Launch `x-search-mcp` for [stdio clients](./examples/mcp.json). For Codex 0.172.0, use [loopback HTTP](./examples/codex.toml) with `mcp_2026_07_28` enabled.

```sh
export X_SEARCH_HTTP_TOKEN="$(openssl rand -hex 32)"
x-search-mcp http --interactive-login
```

Shared deployments use the separate `x-search-mcp-hosted` command. [Hosted install and configuration](./docs/multi-user.md)

## Apps and Events

- **Apps** previews public posts in square cards. Click a card to open the original.
- **Events** delivers new post evidence from bounded watches. Start a personal listener with `--events`.

[Apps and Events guide](./docs/events-and-apps.md)

## Develop

```sh
npm ci
npm test
npm run verify:package -- ./artifacts
```

The package check installs and verifies the personal and hosted tarballs separately.

The [release workflow](./.github/workflows/npm-release.yml) publishes the verified personal tarball from a matching version tag. Configure npm Trusted Publishing for `npm-release.yml` to enable that step. Both tarballs are available as workflow artifacts.

[MIT](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)
