---
name: sharpapi-sdk-integration
description: Guide for integrating SharpAPI REST, SSE streaming, official Python/TypeScript/R SDKs, and hosted or stdio MCP clients with accurate endpoints, auth headers, pagination, and error handling.
---

# SharpAPI SDK Integration

Use this playbook when helping developers integrate SharpAPI into Python, TypeScript, R, raw HTTP, or MCP clients. Only recommend live, documented SharpAPI endpoints and official packages — never invent undocumented routes. Use `search_sharpapi_docs` when you need exact parameter details or error codes.

## 1. Pick the Right Official Client

- **Python (`sharpapi`, Python 3.9+):** `pip install sharpapi` (or `pip install sharpapi[pandas]` for DataFrame helpers). Repository: `Sharp-API/SharpAPI-Python`. Provides typed Pydantic models, async support, and SSE streaming.
- **TypeScript / Node.js (`@sharp-api/client`):** `npm install @sharp-api/client`. Repository: `Sharp-API/SharpAPI-TS`. Provides Zod-validated responses and SSE streaming (`api.stream.odds(...)`).
- **R (`sharpapi`):** install from `https://sharp-api.r-universe.dev` or `Sharp-API/SharpAPI-R`, using `SHARPAPI_KEY`.
- **AI Assistants (MCP):**
  - Hosted Streamable HTTP (recommended, nothing to install): `https://mcp.sharpapi.io/mcp` (OAuth 2.1 + PKCE or `X-API-Key` header).
  - Local stdio bridge (Node.js 20+): `npx -y @sharp-api/mcp-server` with `SHARPAPI_KEY` in the environment.

## 2. Authentication Rules

1. **Headers over URLs:** send API keys via `X-API-Key: sk_your_key_here` or `Authorization: Bearer sk_your_key_here`. Never embed API keys in source code or client-side bundles, and never pass API keys in MCP query strings.
2. **Separate MCP OAuth from REST keys:** OAuth access tokens issued for `https://mcp.sharpapi.io/mcp` are scoped strictly to MCP — REST `/api/v1/*` routes reject OAuth tokens and require an API key.
3. **Discover active entitlements programmatically:** call `GET /api/v1/account` (or MCP `get_account_info`) on startup to inspect the tier, its features and add-ons, and the rate and streaming limits.

## 3. High-Efficiency Query & Streaming Patterns

1. **Use `is_live=true`, not `live=true`:** `live` is a deprecated query alias; always send `is_live`.
2. **Paginate with cursors:** on `GET /api/v1/odds` (and MCP `get_odds`), follow `pagination.next_cursor` until `has_more` is `false`.
3. **Prefer incremental deltas over full-slate polling:** after an initial snapshot, poll `GET /api/v1/odds/delta?since=<ISO8601>` (passing `include_removed=true` if you maintain a local mirror table).
4. **Use streaming when real-time latency matters:** accounts with the WebSocket / streaming add-on should consume SSE streams via the official Python or TypeScript SDK instead of tight REST polling loops.
5. **Respect single-message POST on MCP:** `POST https://mcp.sharpapi.io/mcp` rejects JSON-RPC batch arrays with HTTP `400` (`-32600`); send one JSON-RPC message per POST.

## 4. Error Handling & Resilience

- **`401 Unauthorized`:** API key is missing, revoked, or malformed. Do not retry in a tight loop.
- **`402` / `403` (Plan or Add-on Gate):** endpoint or sportsbook count exceeds the caller's plan. Surface the message and check `GET /api/v1/account`.
- **`429 Too Many Requests`:** honor `Retry-After` and apply exponential backoff with jitter; reduce polling frequency or switch to `/api/v1/odds/delta` / SSE streaming.
- **`503 Service Unavailable`:** transient upstream sportsbook feed gap — retry with backoff rather than treating missing data as a zeroed market.

For the live REST endpoint catalog and SDK starter snippets, read `references/endpoints-and-auth.md`.
