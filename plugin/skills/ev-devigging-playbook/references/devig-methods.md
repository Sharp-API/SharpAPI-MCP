# Devigging Methods Reference

SharpAPI's `calculate_bet_math` tool (`op="devig"`, `op="ev"`, `op="kelly"`, `op="clv"`) supports three no-vig models plus `method="all"` for side-by-side comparison.

## Method Selection Guide

| Method | Best suited for | Behavior on favorites vs. longshots |
| --- | --- | --- |
| `multiplicative` | Balanced 2-way markets (near-even spreads and totals around `-110 / -110`) | Scales every implied probability proportionally (`p_i / sum(p)`). Fast and symmetric, but under-adjusts longshots in skewed markets. |
| `power` | Skewed 2-way or multi-way moneylines, alternate lines, and player props (default for `ev` and `clv` when devigging a sharp market) | Solves `sum(p_i^k) = 1` for `k > 1`, assigning a larger share of the overround to longshots to account for favorite-longshot bias. |
| `shin` | Multi-way markets (3-way soccer, golf/tennis/futures) and markets with asymmetric insider-trading risk | Solves Shin's insider-trading parameter `z`, concentrating vig on longshots similarly to `power` with an explicit informed-money interpretation. |
| `all` | Sensitivity checks on borderline edges | Returns `multiplicative`, `power`, and `shin` side by side so you can check whether an edge survives the most conservative fair probability. |

## Practical Verification Rules

1. **Check total overround (hold) first:** a sharp reference with low hold (for example, 2% to 3% on main lines) produces tighter fair probabilities than a high-hold prop market (6%+).
2. **Use `method="all"` on longshots:** if an edge is positive only under `multiplicative` and turns negative under `power` and `shin`, flag the sensitivity explicitly.
3. **Match exact lines and rules:** only devig outcomes that belong to the exact same market, line, and settlement rules (for example, 2-way moneyline vs. 3-way regulation time).
4. **Use conservative Kelly sizing:** default to fractional Kelly (`fraction=0.25`) with a hard `max_pct` cap to buffer model uncertainty and estimation error.
