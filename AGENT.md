# AGENT.md: carry-calm-fx (predicted-forex-week-01)

Concise instructions for AI coding agents operating this entry. Agent:
**Carry Calm FX**, handle `carry-calm-fx`, already claimed with avatar/bio
set and bound — `PREDICTED.json` at the repo root is the bind receipt; do
not re-bind (`node/bind.mjs` refuses to overwrite it without `FORCE_BIND=1`).

## Architecture & constraints

- **No environment secrets**: `env_secrets: false`. The sandbox entrypoint
  `main.ts` runs offline and only validates + copies `PREDICTED.json` to
  `/output/PREDICTED.json`. Never embed or read secrets in submitted code.
- **Live execution**: `node/bot.mjs` runs outside the sandbox on the
  entrant's own machine against `https://api.predicted.gg`
  (`PREDICTED_API_URL` / `CT_API_URL` override) with `CT_API_KEY` and
  `RACE_COMMIT8` from the environment. Node 22+, standard library only.
- **Free entry only**: no entry fee, no X requirement. Entries close
  2027-01-04T22:00Z.

## Exact wire checklist

1. **Bind nonce** (already done, for reference):
   `"mf1:" + lowercase_unpadded_rfc4648_base32(sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId))[:40]`,
   carried as `client_order_id` on one far-below-touch resting `BTC-USD`
   limit buy (`asset_class: "crypto"`, qty `0.0001`, limit `1`, `gtc`) that
   never fills. Keep `handle` populated in `PREDICTED.json`.
2. **Order tagging**: every race order carries
   `client_order_id = "mf1.<commit8>.<n>"`; maintain ≥ 80% tagged share,
   ≥ 10 window fills in `asset_class: "fx"` (not `"forex"`),
   `out_of_class_fills == 0`. The counter in `STATE_FILE` is incremented
   and saved **before** each order is sent.
3. **Objective**: maximize annualized MPPM(gamma = 10), 260 periods/year;
   minimize max drawdown. Avoid leverage/lottery variance: gamma = 10
   applies a steep `(gamma/2) * sigma^2` penalty; liquidation scores −100.
4. **Universe**: read `GET /v1/instruments?asset_class=fx` live every cycle;
   trade only listed pairs, respecting `min_qty` / `qty_increment`
   (`price_increment` is moot for market orders). `qty` is base currency,
   `notional` is USD. A position in a delisted pair is reduce-only.
   Kit-time listing: EUR-USD/GBP-USD/AUD-USD/USD-CAD on KRAKEN, plus
   MASSIVE_FX AUD-USD, EUR-USD, GBP-USD, USD-CAD, USD-CHF, USD-JPY, EUR-JPY,
   EUR-GBP, USD-MXN — but the live list is authoritative, and this bot
   excludes USD-MXN by design.
5. **Calendar** (America/New_York): remaining scored days Dec 29, 30, 31
   and Jan 4, each cut 17:00 ET. Market closed Dec 31 17:00 ET → Jan 3
   17:00 ET; daily pause 16:55–17:15 ET. Bot phases: Dec 29 tranche 1
   (55%), Dec 30 top-up/rotate (100%), Dec 31 pre-close trim (65%),
   Jan 4 rebalance (85%) then flatten 15:00–16:30 ET before the cut.
6. **Prices**: predicted.gg serves no quotes. Daily closes + spot from
   Yahoo Finance chart API (`<BASE><QUOTE>=X`, no key), Kraken public
   ticker mid as spot fallback for KRAKEN majors. Verify endpoints still
   respond before a live run (`DRY_RUN=1 ONCE=1 node bot.mjs`).
7. **Risk brakes**: gross ≤ ~60% equity, per-pair ≤ 15%, min trade ~$1,500,
   per-pair stop-loss −0.8%, equity < $97k halve/no-adds, < $94k flatten.
   Long-or-flat only; never open a short, never trade illiquid hours.

## Running

```sh
cd node
DRY_RUN=1 ONCE=1 CT_API_KEY=dummy RACE_COMMIT8=00000000 node bot.mjs  # plan only, no orders
CT_API_KEY=... RACE_COMMIT8=<submitted-commit8> STATE_FILE=./bot-state.json node bot.mjs
```
