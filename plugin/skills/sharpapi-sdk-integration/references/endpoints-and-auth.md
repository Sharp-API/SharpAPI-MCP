# SharpAPI Live REST Endpoints & Auth Reference

Base URL: `https://api.sharpapi.io`
Hosted MCP URL: `https://mcp.sharpapi.io/mcp`
Authentication header (REST): `X-API-Key: sk_your_key_here` (or `Authorization: Bearer sk_your_key_here`)

## Live REST Endpoints

| Domain | Endpoint | Minimum Plan |
| --- | --- | --- |
| Account | `GET /api/v1/account`, `GET /api/v1/account/usage` | All |
| Discovery | `GET /api/v1/sports`, `GET /api/v1/leagues`, `GET /api/v1/sportsbooks`, `GET /api/v1/markets`, `GET /api/v1/market-types`, `GET /api/v1/teams` | All |
| Events | `GET /api/v1/events` | All |
| Odds & comparison | `GET /api/v1/odds`, `GET /api/v1/events/{id}/odds`, `GET /api/v1/odds/delta`, `GET /api/v1/odds/best`, `GET /api/v1/odds/comparison` | All (books filtered by plan) |
| Opportunities | `GET /api/v1/opportunities/counts` (All), `GET /api/v1/opportunities/arbitrage` (Hobby+), `GET /api/v1/opportunities/ev` (Pro+), `GET /api/v1/opportunities/middles` (Pro+), `GET /api/v1/opportunities/low_hold` (Pro+) | Varies by route |
| Analytics | `GET /api/v1/odds/closing`, `GET /api/v1/splits` | Pro+ |
| Live game state | `GET /api/v1/gamestate` | Game State add-on or Enterprise |
| Historical & injuries | `GET /api/v1/injuries`, `GET /api/v1/historical/odds/movements`, `GET /api/v1/ev/history` | Enterprise |
| Futures | `GET /api/v1/futures`, `GET /api/v1/futures/odds` | Enterprise |

Note: `resolve_entities`, `get_event_brief`, `get_slate_brief`, `calculate_bet_math`, `search_sharpapi_docs`, and `get_prediction_markets` (Hobby+) are available as MCP tools over `POST https://mcp.sharpapi.io/mcp`.

## Quick-Start Snippets

### Python (`pip install sharpapi`)

```python
import os
from sharpapi import SharpAPI

client = SharpAPI(os.environ["SHARPAPI_KEY"])
evs = client.ev.get(min_ev=2.5, sport="basketball")
for opp in evs.data:
    print(opp.sportsbook, opp.selection, opp.odds_american, opp.ev_percentage)
```

### TypeScript (`npm install @sharp-api/client`)

```typescript
import { SharpAPI } from '@sharp-api/client'

const api = new SharpAPI(process.env.SHARPAPI_KEY!)
const { data: odds } = await api.odds.get({ league: 'nba' })
const stream = api.stream.odds({ league: 'nba' })
stream.on('update', ({ data }) => console.log(data))
```

### MCP (`https://mcp.sharpapi.io/mcp`)

```bash
claude mcp add --transport http SharpAPI https://mcp.sharpapi.io/mcp --header "X-API-Key: $SHARPAPI_KEY"
```
