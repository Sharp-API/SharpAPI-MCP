# How to Read the Price Tables (`get_odds`, `compare_odds`, and `get_closing_lines`)

With the default `detail="summary"` these tools answer with tables: `columns` names the values once, and every row in `rows` is one price with its values in that order. A value a row does not have is `null`.

```json
{"columns": ["market_type", "selection_type", "line", "sportsbook", "odds_american", "price_updated_at", "is_main_line", "deep_link_id"],
 "deep_link": "https://api.sharpapi.io/.../{deep_link_id}",
 "data": [{"event_id": "nba_celtics_heat_2026-12-26_b3", "home_team": "Boston Celtics", "away_team": "Miami Heat",
           "rows": [["point_spread", "home", -6.5, "draftkings", -110, "2026-12-26T17:30:00Z", true, "111795153064279"]]}]}
```

The row reads: Boston Celtics -6.5 at DraftKings, -110, its main spread.

Read `columns` in every answer. A column that says nothing about any price of the answer is left out, and what goes without saying is not repeated: see `selection`, `is_active`, `is_stale_pregame_price`, and `odds_after_kickoff` below.

## Above the Rows

`get_odds` has one table per game:

- `event_id` — SharpAPI event identifier
- `sport` — sport slug
- `league` — league slug
- `home_team` — home team display name
- `away_team` — away team display name
- `event_start_time` — scheduled ISO 8601 start time
- `is_live` — whether the event is currently in play

`get_closing_lines` has the game's fields once, under `data`, and one table per sportsbook under `data.books`. `compare_odds` has one table per side of a bet, with its `market_type`, `selection`, and `line` above the rows, and every sportsbook's price in them, best first.

## Market & Price

- `market_type` — canonical market type slug
- `market_segment` — period or segment; `null` when the market's name starts with it (`1st_half_moneyline`)
- `selection` — selection label; `null` when `selection_type` says it (`home` and `away` are the game's two teams, `over` and `under` the two sides of a total or of a player's line) or `player_name` does (a scorer)
- `selection_type` — side/outcome classification
- `player_name` — player display name (player props)
- `line` — point spread, total, or prop threshold (`null` on moneylines); a spread's is that team's own
- `sportsbook` — sportsbook slug
- `odds_american` — American odds integer; `calculate_bet_math` with `op="convert"` turns it into decimal odds

## Availability, Freshness & Execution

- `is_main_line` — `true` for the primary line, `false` for an alternate line
- `is_active` — `false` when the market is suspended (cannot be bet); without this column every price is active
- `is_stale_pregame_price` — `true` when a live row still shows its pre-game price; without this column none does
- `price_updated_at` — ISO 8601 time of the last actual price change (use this for freshness)
- `max_bet` — stake limit supplied by sharp books and exchanges
- `deep_link_id` — put it into `deep_link`, at the top of the answer, for the link to the bet

## Closing Lines Only

- `closing_probability` — the closing price's fair probability by power devig, what closing-line value is measured against
- `no_vig_probability` — the same by proportional devig
- `odds_after_kickoff` — `true` for a price saved after the start, which is not a close; without this column there is none

## Comparisons Only

- `hold` — that sportsbook's margin on the bet, in percent; `null` when it does not price both sides

## When to Request `detail="full"`

Pass `detail="full"` only when you explicitly need what the tables leave out: decimal odds, nested team/reference objects, native IDs (`market_id`, `selection_id`, `external_event_id`), `odds_probability`, `timestamp`, or exchange order-book depth (`best_bid`, `best_ask`, `market_width`, `liquidity`, `volume`). Its rows are REST's, one object per price and up to 15 times as long: narrow with `market` or `sportsbook` first.
