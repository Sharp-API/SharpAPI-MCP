# Changelog

What changed in each release of `@sharp-api/mcp-server`, newest first.

## 0.4.1 (2026-12-13)

- A tool call whose connection to the hosted server dropped before any answer came back (the connection was refused, reset or closed) is now sent once more instead of failing. Every tool on the hosted server only reads data, so a second call changes nothing. A tool call that got any answer, including an error, is not sent again, nor is one that timed out, and none is sent more than twice.
- The README now matches the hosted server. Its tool tables list the 21 tools of local mode (`SHARPAPI_MCP_MODE=local`); the hosted server, which the package connects to by default, has those and the nine more named below the tables. The 0.4.0 README said the hosted server has the same 21 tools.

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
