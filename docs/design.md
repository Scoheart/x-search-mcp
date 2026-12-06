# X Search MCP architecture

## Request and authorization flow

All deployments register `x_search` on MCP 2026-07-28. Stdio and opted-in personal loopback HTTP offer Grok sign-in through form elicitation. A single-use server-minted continuation binds consent to the original tool arguments. Device authorization starts after explicit form consent. The tool returns a typed browser action and polls the grant in the background. After approval, the original search can be called again. The CLI also supports Grok sign-in with `auth login`.

Personal HTTP uses a service bearer token. The interactive flag is restricted to a direct loopback listener. A listener owns its continuation across independent HTTP requests. Hosted multi-user HTTP authenticates by issuer, audience, scope and invited subject. Each invited subject binds an xAI API key in Settings, and the search budget and logging policy are set by the deployment. [Multi-user deployment](./multi-user.md) · [MCP Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)

## Execution budget

`src/search.ts` selects credentials and starts one deadline for the search. The deadline covers credential lookup, an explicit HTTP 401 recovery, a bounded rate-limit wait and consumption of the result. A second search POST requires an explicit rejection of the first. An upstream disconnect, timeout or 5xx has an unknown execution outcome. `src/http.ts` enforces response byte limits while reading and keeps failures safe to display.

`src/auth.ts` validates the device grant, serializes refreshes with a cross-process file lock and writes rotated tokens atomically. Cancellation stops waiting for a lock and prevents a subsequent search. A refresh request already submitted may rotate the credential, so shutdown drains that operation and persists a valid rotation.

## Result contract and diagnostics

`src/search-response.ts` extracts the visible assistant answer and canonical sources from the Responses API. The stable fields are the outcome status, answer, sources, truncation flag, typed usage counts and elapsed time. Search call counts and retrieval counts describe distinct upstream signals and are independently nullable. `src/tool-contract.ts` defines the MCP schema and error actions.

Personal logging defaults to timing and count metadata. Debug logging is opt-in and bounded by per-record and retention sizes. Authentication files and newly written call logs use private permissions. The multi-user server omits local call logs.

[Apps and Events](./events-and-apps.md)
