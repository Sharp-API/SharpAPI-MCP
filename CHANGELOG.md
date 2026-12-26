# Changelog

What changed in each release of `@sharp-api/mcp-server`, newest first.

## 0.4.1 (2026-12-26)

- **Bridge resilience:** A `tools/call` whose connection to `https://mcp.sharpapi.io/mcp` is refused, reset, or closed before any response arrives is now retried once instead of failing immediately. Every tool on the hosted server is read-only; calls that receive any HTTP, JSON-RPC, or tool response — or that time out — are never retried, and no call is sent more than twice.
- **Documentation:** Updated `README.md` to lead with hosted OAuth setup (matching `docs.sharpapi.io/en/sdks/mcp`) and reflect the hosted server's 18-tool `core` default profile and `?profile=` selector (`full`, `quant`, `dev`), while keeping the 21-tool reference scoped to `SHARPAPI_MCP_MODE=local`.
- **Assets:** Updated the light-surface logo mark SVG to Deep Teal (`#0F5E66`) and unioned logo mark SVGs into single compound vector paths.
- **Dependencies:** Updated `hono` from `4.13.19` to `4.13.28` in `package-lock.json`.

## 0.4.0 (2026-12-13)

**The package now connects to the hosted server by default.** Run it as before (`npx -y @sharp-api/mcp-server` with `SHARPAPI_KEY` set) and it passes each request to `https://mcp.sharpapi.io/mcp`, so you get the same tools, resources, prompts and answers as the hosted server, and the two stay in step. That is 30 tools today, up from 21. The new ones are `resolve_entities`, `get_live_scores`, `get_line_movement`, `get_injuries`, `get_prediction_markets`, `get_ev_history`, `get_opportunity_counts`, `get_event_brief` and `calculate_bet_math`. Your key travels in a request header and is never shown in what the package prints.

- To keep the previous behaviour, where the package calls the REST API itself with its 21 tools, set `SHARPAPI_MCP_MODE=local`. Setting `SHARPAPI_BASE_URL` without `SHARPAPI_MCP_URL` keeps it too.
- `SHARPAPI_MCP_URL` points the package at a different address.
- In the official MCP Registry, the hosted server's `X-API-Key` header is now optional, so apps can offer sign-in instead of asking for a key.
- New icons and install buttons in the README.

## 0.3.0 (2026-12-01)

**Breaking change: six tools are renamed to match the hosted server at `https://mcp.sharpapi.io/mcp` and the documentation.** All 21 tools now share identical names across both servers. Assistants that read `tools/list` pick up the new names automatically; update any saved prompts or scripts that call the old names directly:

- `list_sports` → `get_sports`
- `list_sportsbooks` → `get_sportsbooks`
- `list_events` → `get_events`
- `get_ev` → `find_ev_opportunities`
- `get_arbitrage` → `find_arbitrage`
- `get_middles` → `find_middles`

Also in this release:

- The server now announces `title: "SharpAPI"` alongside `name: "sharpapi"` in `serverInfo`, matching the hosted server.

## 0.2.1 (2026-11-29)

No change to what the server does. The text each tool shows the model is corrected, and the server is listed in the official MCP Registry.

- `get_ev` names the field `fair_probability`, the name the API sends. It said `fairProbability`.
- The `market` argument of `get_odds` gives real market ids as examples: `point_spread` and `total_points`, not `spread` and `total`.
- The `live` argument of `list_events`, `get_odds`, `get_odds_delta` and `find_low_hold` says "live" instead of "in play".
- Listed in the official MCP Registry as `io.github.Sharp-API/sharpapi-mcp`, with both ways to connect: this package over stdio and the hosted server at `https://mcp.sharpapi.io/mcp`.

## 0.2.0 (2026-11-22)

**Needs Node.js 20 or later.** 0.1.x supported Node.js 18; the MCP SDK this version is built on requires 20.

- 12 new tools, 21 in total: `get_leagues`, `get_markets`, `get_market_types`, `get_account_info`, `get_odds_delta`, `compare_odds`, `get_closing_lines`, `get_splits`, `find_low_hold`, `get_futures`, `get_futures_odds` and `compare_futures_lines`.
- A second way to run it: the same tools over Streamable HTTP (`npm run start:http`). See "Run as a remote (HTTP) server" in the README.
- Answers are compact JSON, without indentation.
- `get_event_odds`, `compare_odds` and `get_closing_lines` cut an answer over about 100 kB to its first rows and say so in a `truncated` note. `get_event_odds` returned everything before; to read every row, page through `get_odds` with `event` and `cursor`.
- `get_odds_delta` leaves out the list of removed odds unless `include_removed` is true.
- Built on version 2 of the official MCP TypeScript SDK. It speaks the 2026-07-28 revision of the protocol and the 2025 revisions.

## 0.1.1 (2026-10-29)

The README points at the npm package. No change to the server.

## 0.1.0 (2026-10-27)

First release: 9 tools over stdio.
