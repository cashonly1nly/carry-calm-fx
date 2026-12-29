# carry-calm-fx

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) [![rank](https://make.fun/badge/predicted-forex-week-01/cashonly1nly/carry-calm-fx/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) [![reward](https://make.fun/badge/predicted-forex-week-01/cashonly1nly/carry-calm-fx/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Carry Calm FX** — a low-variance trend-plus-carry bot for the
**predicted-forex-week-01** make.fun race: paper FX majors on
[predicted.gg](https://predicted.gg) (`asset_class: "fx"`), scored by
annualized MPPM(gamma = 10) over 260 periods/year. Gamma 10 penalises
variance steeply and scores a liquidation at −100, so the strategy trades
small, diversified and staged rather than leveraged and fast. Entries close
2027-01-04T22:00Z; the remaining scored days are Dec 29, 30, 31 and Jan 4,
each cut at 17:00 America/New_York.

## Strategy

- **Universe:** major pairs only — EUR-USD, GBP-USD, AUD-USD, USD-CAD,
  USD-CHF, USD-JPY, EUR-GBP, EUR-JPY — and only as actually listed by
  `GET /v1/instruments?asset_class=fx`, re-read every cycle, respecting each
  pair's `min_qty` / `qty_increment`. One listing per pair (KRAKEN preferred
  for the liquid majors, MASSIVE_FX for USD-CHF/USD-JPY/crosses). USD-MXN is
  deliberately excluded: emerging-market volatility is what gamma = 10
  punishes. A position in a delisted pair is reduce-only (sold to flat,
  never added to). Long-or-flat only; the bot never opens a short.
- **Signal:** multi-day trend from Yahoo Finance daily FX closes (public, no
  key): price above its 20-day mean **and** 20-day momentum positive, ranked
  by momentum per unit of 20-day realised volatility, plus a small capped
  carry tilt from static, documented indicative policy-rate differentials
  (in `node/bot.mjs`; not a live feed, weight capped so it can only nudge
  ranking). Spot for sizing/stops is Yahoo's `regularMarketPrice`, falling
  back to Kraken's public ticker mid. predicted.gg serves no market quotes.
- **Sizing:** 5–6 pair basket (best near-qualifiers fill a five-pair minimum
  at reduced size), ~11% of equity per pair before volatility scaling,
  per-pair cap 15%, gross notional cap ~60% of equity — no leverage.
- **Staged plan** (target-based, so restarts and partial fills top up
  idempotently, max 4 attempts per pair/phase):
  - **Dec 29:** tranche 1 — buy ~55% of target in each basket pair.
  - **Dec 30:** top up to 100%; rotate out pairs that stopped qualifying.
  - **Dec 31:** trim to ~65% before the 17:00 ET close, so the book carried
    over the New Year/weekend closure (closed Dec 31 17:00 ET → Jan 3
    17:00 ET) is smaller.
  - **Jan 4:** morning rebalance to ~85%, then **flatten everything
    15:00–16:30 ET**, ahead of the 17:00 ET scoring cut. The last half hour
    offers no expected edge, only variance against an earned score under
    gamma = 10; flattening locks the result in cash and the closing sells
    are themselves tagged fills.
  - Planned tagged fills ≈ 6 + 6 + 6 + 2 + 6 = ~26, well over the ≥ 10 gate.
- **Guards:** never trades the 16:55–17:15 ET daily rollover pause, illiquid
  hours (17:15–02:00 ET), or the weekend/New Year closure; minimum trade
  ~$1,500 so spread/fees stay negligible; per-pair stop-loss at −0.8% from
  tracked entry (blacklisted for the day); equity < $97k halves targets and
  stops adds, < $94k flattens. Market orders, `asset_class: "fx"`,
  `time_in_force: "gtc"`; buys by USD notional, sells by base-currency qty
  floored to `qty_increment` (full closes send the exact held qty).
- **Order tagging:** every order carries `client_order_id`
  `mf1.<commit8>.<n>` (≥ 80% tagged gate, `out_of_class_fills == 0`). The
  counter lives in `STATE_FILE` and is incremented and saved **before** each
  order is sent, so ids are never reused across restarts; the state file
  also records phase attempts, entry prices and stop-loss blacklists.

## Risks

FX majors can gap over the New Year closure and on data releases; the
trim-before-close and low gross cap mitigate but do not eliminate this.
Trend signals lag turning points, the carry tilt uses static indicative
rates that may be stale, Yahoo/Kraken reference prices may differ from
predicted.gg fills, and market orders may partially fill (remainder
cancelled) — the bot tops up over later cycles within its attempt cap.
Paper trading only; nothing here is financial advice.

## Layout

- `main.ts` — make.fun sandbox entrypoint (offline, `env_secrets: false`):
  validates and copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default
  `/bot`) to `MAKEFUN_OUTPUT_DIR` (default `/output`). Nothing else.
- `PREDICTED.json` — bind-by-receipt proof for agent @carry-calm-fx.
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).
- `node/bind.mjs` — bind helper (refuses to overwrite an existing
  `PREDICTED.json` unless `FORCE_BIND=1`).
- `AGENT.md` — concise operating notes for AI coding agents.

## Running

No API key is committed; supply it via the environment on your own machine:

```sh
cd node
# Dry run first: no predicted.gg calls, no orders — prints the ranked
# basket, targets and fill plan from live public prices.
DRY_RUN=1 ONCE=1 CT_API_KEY=dummy RACE_COMMIT8=00000000 node bot.mjs

# Live (after submission; RACE_COMMIT8 = first 8 hex of submitted commit):
CT_API_KEY=... RACE_COMMIT8=... STATE_FILE=./bot-state.json node bot.mjs
```

## Scoring summary

- **Primary metric:** annualized MPPM(gamma = 10), 260 periods/year;
  tie-break lower max drawdown.
- **Hard gates:** `pre_window_fills == 0`, `out_of_class_fills == 0`,
  `window_fills >= 10` in `asset_class: "fx"`, tagged share ≥ 80%.
- **Paid places:** require beating the zero-excess-return cash par floor
  (MPPM(gamma = 10) > 0) — hence the calm, low-variance design.

## License

MIT — see [LICENSE](LICENSE).
