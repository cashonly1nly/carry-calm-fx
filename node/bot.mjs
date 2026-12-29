// Carry Calm FX — live bot for predicted-forex-week-01 (Node 22+, stdlib only).
//
// Objective: annualized MPPM(gamma = 10), 260 periods/year. Gamma 10 punishes
// variance steeply ((gamma/2) * sigma^2) and scores a liquidation at -100, so
// this bot is deliberately boring: major pairs only, long-or-flat, gross
// notional capped near 60% of equity (no leverage), per-pair cap 15%,
// diversified over 5-6 pairs, volatility-scaled, staged entries, hard
// drawdown brakes. It would rather finish near cash par than blow up.
//
// Remaining race days (each scored at the 17:00 America/New_York cut):
//   2026-12-29  tranche 1: buy ~55% of target in each basket pair
//   2026-12-30  top up to 100% of target; rotate out pairs that stop qualifying
//   2026-12-31  trim every pair to ~65% of target before the New Year / weekend
//               closure (no orders 2026-12-31 17:00 ET to 2027-01-03 17:00 ET),
//               so the book carried over the gap is smaller
//   2027-01-04  morning rebalance to ~85% of target, then FLATTEN everything
//               between 15:00 and 16:30 ET, ahead of the 17:00 ET scoring cut.
//               Justification: with gamma = 10 the last half hour offers no
//               expected edge, only variance against an already-earned score;
//               flattening locks the result in cash, removes gap/mark risk at
//               the cut, and the closing sells are themselves tagged fills.
// Daily rollover pause 16:55-17:15 ET and illiquid hours (17:15-02:00 ET) are
// never traded. Planned tagged fills: ~6 entries + ~6 top-ups/rotations +
// ~6 trims + ~2 Jan-4 rebalances + ~6 closing sells = well over the >= 10
// gate, all asset_class "fx", all tagged mf1.<commit8>.<n> (>= 80% gate).
//
// Universe: read live from GET /v1/instruments?asset_class=fx every cycle and
// trade ONLY listed pairs, respecting each pair's min_qty / qty_increment
// (price_increment is moot: orders are market). One listing per pair is
// chosen by preference (KRAKEN for the four liquid majors, MASSIVE_FX for
// USD-CHF / USD-JPY / crosses, where Kraken spot is thin). USD-MXN is
// deliberately excluded: emerging-market volatility is exactly what gamma=10
// penalises. A position in a pair that leaves the list is reduce-only: it is
// sold down to flat and never added to.
//
// Signal: multi-day trend from Yahoo Finance daily FX closes (public, no key;
// verified live for all candidate pairs) — price above its 20-day mean and
// 20-day momentum positive, ranked by momentum per unit of 20-day realised
// volatility — plus a small static carry tilt (documented indicative policy
// rate differentials below, capped weight; review before running, they are
// not a live feed). Spot for sizing/stops is Yahoo's regularMarketPrice,
// falling back to Kraken's public ticker mid for KRAKEN majors. predicted.gg
// itself serves no market quotes.
//
// Orders: market, asset_class "fx", time_in_force "gtc" (per starter kit).
// Buys by USD notional; sells by qty in base currency, floored to the pair's
// qty_increment. Minimum trade ~$1,500 so spread/fees stay negligible.
// Per-pair stop-loss at -0.8% from tracked entry; equity < $97k halves
// targets and stops adds; equity < $94k flattens the book.
//
// State: STATE_FILE persists the order counter, per-phase attempts, entry
// prices and stop-loss blacklists. The counter is incremented and saved
// BEFORE each order is sent, so client_order_ids are never reused across
// restarts. Trading is target-based per phase, so a restart (or a partially
// filled market order, whose remainder is cancelled) simply re-derives the
// same target and tops up the shortfall, capped at 4 attempts per pair/phase.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (required live; dummy ok in DRY_RUN)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA
//   STATE_FILE        state path (default ./bot-state.json)
//   ONCE=1            run one cycle and exit
//   DRY_RUN=1         no predicted.gg calls, no orders: fetch public prices,
//                     print the ranked basket, targets and fill plan, exit
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg)
//   POLL_INTERVAL_SEC cycle seconds (default 300)
//   DRY_EQUITY        equity assumed in DRY_RUN (default 100000)

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'fx';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

// Candidate major pairs in preference order, with preferred venue suffix.
// The live instruments list decides what is actually tradable; the other
// venue's listing of the same pair is the fallback.
const CANDIDATES = [
  { pair: 'EUR-USD', venue: 'KRAKEN' },
  { pair: 'GBP-USD', venue: 'KRAKEN' },
  { pair: 'AUD-USD', venue: 'KRAKEN' },
  { pair: 'USD-CAD', venue: 'KRAKEN' },
  { pair: 'USD-CHF', venue: 'MASSIVE_FX' },
  { pair: 'USD-JPY', venue: 'MASSIVE_FX' },
  { pair: 'EUR-GBP', venue: 'MASSIVE_FX' },
  { pair: 'EUR-JPY', venue: 'MASSIVE_FX' },
];
// Kit-time listing, used ONLY to label the DRY_RUN plan when no live
// instruments call is made. Live trading never trades from this list.
const KIT_LISTED = [
  'EUR-USD.KRAKEN', 'GBP-USD.KRAKEN', 'AUD-USD.KRAKEN', 'USD-CAD.KRAKEN',
  'AUD-USD.MASSIVE_FX', 'EUR-USD.MASSIVE_FX', 'GBP-USD.MASSIVE_FX',
  'USD-CAD.MASSIVE_FX', 'USD-CHF.MASSIVE_FX', 'USD-JPY.MASSIVE_FX',
  'EUR-JPY.MASSIVE_FX', 'EUR-GBP.MASSIVE_FX', 'USD-MXN.MASSIVE_FX',
];

// Static indicative policy rates (%/yr) for the small carry tilt only.
// Approximate levels as documented at build time — NOT a live feed; the tilt
// weight is capped so a stale rate can only nudge ranking, never dominate it.
const CARRY_RATES = { USD: 3.75, EUR: 2.0, GBP: 3.75, AUD: 3.6, CAD: 2.25, CHF: 0.0, JPY: 0.75 };
const CARRY_WEIGHT = 0.06; // score points per 1%/yr of carry, capped below
const CARRY_CAP = 0.25;

const MAX_GROSS_FRAC = 0.6; // gross notional cap vs equity (low leverage)
const MAX_PAIR_FRAC = 0.15; // per-pair cap vs equity
const BASE_PAIR_FRAC = 0.11;
const BASKET_MAX = 6;
const BASKET_MIN = 5; // five-pair floor: diversification + fill-gate margin
const STOP_LOSS = -0.008; // per-pair, vs tracked entry price
const BRAKE_HALVE_BELOW = 97_000;
const BRAKE_FLATTEN_BELOW = 94_000;
const MAX_ATTEMPTS_PER_PHASE = 4;

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const warn = (msg) => console.warn(`[${new Date().toISOString()}] ${msg}`);

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function fetchJson(url, init = {}, timeoutMs = 15_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', ...(init.headers ?? {}) },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function apiJson(cfg, path, init = {}) {
  return fetchJson(`${cfg.baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(init.headers ?? {}),
    },
  }, 30_000);
}

// ---------- time (America/New_York) ----------

function etNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '00';
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const minutes = (Number(get('hour')) % 24) * 60 + Number(get('minute'));
  return { date, minutes };
}

/**
 * Trading phase for an ET date/time, or null with a reason. Windows keep the
 * bot inside liquid London/New York hours, clear of the 16:55-17:15 ET daily
 * pause and the Dec 31 17:00 ET -> Jan 3 17:00 ET closure. A late start can
 * still catch up within the day's window (target-based, so it is idempotent).
 */
function phaseFor({ date, minutes }) {
  const inWindow = (from, to) => minutes >= from && minutes <= to;
  switch (date) {
    case '2026-12-29':
      return inWindow(120, 1005) ? { name: 'tranche1', scale: 0.55 } : null; // 02:00-16:45
    case '2026-12-30':
      return inWindow(120, 1005) ? { name: 'topup', scale: 1.0 } : null;
    case '2026-12-31':
      // Trim early; hard stop 16:40, ahead of the 17:00 closure.
      return inWindow(120, 1000) ? { name: 'pre-close-trim', scale: 0.65 } : null;
    case '2027-01-04':
      if (inWindow(120, 899)) return { name: 'final-rebalance', scale: 0.85 };
      if (inWindow(900, 990)) return { name: 'final-flatten', scale: 0 }; // 15:00-16:30
      return null; // after 16:30: scored at 17:00, do not churn
    default:
      return null; // Dec 28 (pre-entry), Jan 1-3 closure/weekend, after the race
  }
}

// ---------- public prices (no key) ----------

/** Yahoo Finance daily closes + spot for BASEQUOTE=X. Verified live at build. */
async function yahooPair(pair) {
  const sym = `${pair.replace('-', '')}=X`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=3mo&interval=1d`;
  const doc = await fetchJson(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
    (c) => Number.isFinite(c) && c > 0,
  );
  const spot = Number(result?.meta?.regularMarketPrice) || closes.at(-1);
  if (closes.length < 25 || !(spot > 0)) throw new Error(`Yahoo ${sym}: insufficient data`);
  return { closes, spot };
}

/** Kraken public ticker mids for the liquid majors (spot fallback only). */
async function krakenMids(pairs) {
  const query = pairs.map((p) => p.replace('-', '')).join(',');
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  const out = new Map();
  for (const pair of pairs) {
    const t = doc?.result?.[pair.replace('-', '/')];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) out.set(pair, (ask + bid) / 2);
  }
  return out;
}

// ---------- signal & sizing ----------

function analyse(pair, closes, spot) {
  const last = closes.at(-1);
  const ma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
  const mom20 = last / closes.at(-21) - 1;
  const rets = [];
  for (let i = closes.length - 20; i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const volDaily = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  const volAnn = Math.max(volDaily * Math.sqrt(260), 0.05); // floor: quiet tape must not invite oversizing
  const [base, quote] = pair.split('-');
  const carry = (CARRY_RATES[base] ?? 0) - (CARRY_RATES[quote] ?? 0); // %/yr, long the pair
  const trendScore = mom20 / Math.max(volDaily * Math.sqrt(20), 1e-6); // vol-normalised momentum
  const carryTilt = Math.max(-CARRY_CAP, Math.min(CARRY_CAP, carry * CARRY_WEIGHT));
  return {
    pair, spot, last, ma20, mom20, volAnn, carry,
    score: trendScore + carryTilt,
    qualifies: last > ma20 && mom20 > 0,
  };
}

/**
 * Rank analysed pairs, pick a 5-6 pair basket (best near-qualifiers fill the
 * minimum at reduced size so the book stays diversified and the fill gate is
 * cleared even in a trendless week), and size it under the gross/per-pair caps.
 * Returns Map pair -> target fraction of equity at scale 1.0.
 */
function buildBasket(analysed) {
  const ranked = [...analysed].sort((a, b) => b.score - a.score);
  const qualifiers = ranked.filter((a) => a.qualifies).slice(0, BASKET_MAX);
  const basket = [...qualifiers];
  if (basket.length < BASKET_MIN) {
    for (const a of ranked) {
      if (basket.length >= BASKET_MIN) break;
      if (!basket.includes(a)) basket.push(a);
    }
  }
  const targets = new Map();
  basket.forEach((a, i) => {
    const volScale = Math.max(0.55, Math.min(1.25, 0.07 / a.volAnn));
    const rankFactor = 1 - i * 0.05;
    const qualifierFactor = a.qualifies ? 1 : 0.6;
    const frac = Math.min(MAX_PAIR_FRAC, BASE_PAIR_FRAC * volScale * rankFactor * qualifierFactor);
    targets.set(a.pair, { ...a, frac });
  });
  const gross = [...targets.values()].reduce((s, t) => s + t.frac, 0);
  if (gross > MAX_GROSS_FRAC) {
    for (const t of targets.values()) t.frac *= MAX_GROSS_FRAC / gross;
  }
  return { ranked, targets };
}

/** USD value of one unit of base currency, using spot crosses where needed. */
function unitValueUsd(pair, spots) {
  const [base, quote] = pair.split('-');
  const price = spots.get(pair);
  if (!(price > 0)) return null;
  if (quote === 'USD') return price; // EUR-USD: 1 EUR = price USD
  if (base === 'USD') return 1; // USD-CAD / USD-CHF / USD-JPY: 1 USD = 1 USD
  if (pair === 'EUR-JPY' && spots.get('USD-JPY') > 0) return price / spots.get('USD-JPY');
  if (pair === 'EUR-GBP' && spots.get('GBP-USD') > 0) return price * spots.get('GBP-USD');
  return null;
}

// ---------- instruments / account / positions ----------

function parseInstruments(doc) {
  const items = Array.isArray(doc) ? doc : doc?.items ?? doc?.instruments ?? doc?.data ?? [];
  const out = new Map();
  for (const it of items) {
    const symbol = String(it?.symbol ?? it?.name ?? '');
    if (!/^[A-Z]{3}-[A-Z]{3}\.[A-Z_]+$/.test(symbol)) continue;
    if (it?.asset_class && it.asset_class !== ASSET_CLASS) continue;
    out.set(symbol, {
      symbol,
      pair: symbol.split('.')[0],
      minQty: Number(it?.min_qty ?? 0) || 0,
      qtyIncrement: Number(it?.qty_increment ?? 0) || 0,
      priceIncrement: Number(it?.price_increment ?? 0) || 0,
    });
  }
  return out;
}

/** One tradable listing per candidate pair, by venue preference. */
function chooseListings(instruments) {
  const chosen = new Map(); // pair -> instrument
  for (const { pair, venue } of CANDIDATES) {
    const preferred = instruments.get(`${pair}.${venue}`);
    const fallback = [...instruments.values()].find((i) => i.pair === pair);
    const pick = preferred ?? fallback;
    if (pick) chosen.set(pair, pick);
  }
  return chosen;
}

function parsePositions(doc) {
  const items = Array.isArray(doc) ? doc : doc?.items ?? doc?.positions ?? doc?.data ?? [];
  const out = new Map();
  for (const p of items) {
    const symbol = String(p?.symbol ?? '');
    if (!symbol) continue;
    out.set(symbol, {
      symbol,
      qty: Number(p?.qty ?? 0),
      qtyText: String(p?.qty ?? '0'),
      assetClass: p?.asset_class ?? null,
    });
  }
  return out;
}

// ---------- persistent state ----------

function loadState(path) {
  const fresh = { seq: 0, attempts: {}, entries: {}, blacklist: {} };
  if (!existsSync(path)) return fresh;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return { ...fresh, ...parsed };
  } catch {
    warn(`state file ${path} unreadable; starting fresh (counter may collide — check before trading)`);
    return fresh;
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path); // atomic: a crash never leaves a torn counter
}

// ---------- order helpers ----------

function decimalsOf(increment) {
  if (!(increment > 0)) return 2;
  const s = increment.toFixed(10).replace(/0+$/, '');
  return Math.min(8, (s.split('.')[1] ?? '').length);
}

function floorToIncrement(qty, increment) {
  if (!(increment > 0)) return Math.floor(qty * 100) / 100;
  return Math.floor(qty / increment + 1e-9) * increment;
}

async function placeOrder(cfg, state, orderRequest) {
  // Counter incremented and persisted BEFORE the order is sent: a crash or a
  // refused order burns the id rather than ever reusing it.
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  saveState(cfg.stateFile, state);
  const accepted = await apiJson(cfg, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, ...orderRequest }),
  });
  const status = accepted?.order?.status ?? 'accepted';
  const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
  log(`${orderRequest.side} ${orderRequest.symbol} ${orderRequest.notional ? `$${orderRequest.notional}` : `qty ${orderRequest.qty}`} id=${clientOrderId} order=${orderId} status=${status}`);
  return accepted;
}

// ---------- main cycle ----------

async function gatherAnalysis(listings) {
  const pairs = [...listings.keys()];
  // Cross conversion needs USD-JPY / GBP-USD spots even if not in the basket.
  const wanted = [...new Set([...pairs, 'USD-JPY', 'GBP-USD'])];
  const data = new Map();
  const spots = new Map();
  await Promise.all(wanted.map(async (pair) => {
    try {
      const { closes, spot } = await yahooPair(pair);
      data.set(pair, closes);
      spots.set(pair, spot);
    } catch (err) {
      warn(`${pair}: Yahoo price fetch failed (${err.message})`);
    }
  }));
  const missingMajors = pairs.filter((p) => !spots.has(p) && CANDIDATES.find((c) => c.pair === p)?.venue === 'KRAKEN');
  if (missingMajors.length) {
    try {
      for (const [pair, mid] of await krakenMids(missingMajors)) spots.set(pair, mid);
    } catch (err) {
      warn(`Kraken spot fallback failed (${err.message})`);
    }
  }
  const analysed = pairs
    .filter((p) => data.has(p) && spots.has(p))
    .map((p) => analyse(p, data.get(p), spots.get(p)));
  return { analysed, spots };
}

async function cycle(cfg, state) {
  const now = etNow();
  const phase = phaseFor(now);
  if (!phase) {
    log(`outside trading window (${now.date} ${String(Math.floor(now.minutes / 60)).padStart(2, '0')}:${String(now.minutes % 60).padStart(2, '0')} ET); holding`);
    return;
  }

  const [account, posDoc, instDoc] = await Promise.all([
    apiJson(cfg, '/v1/account'),
    apiJson(cfg, '/v1/positions'),
    apiJson(cfg, `/v1/instruments?asset_class=${ASSET_CLASS}`),
  ]);
  const equity = Number(account?.equity ?? account?.nav ?? account?.balance ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');
  const positions = parsePositions(posDoc);
  const instruments = parseInstruments(instDoc);
  if (instruments.size === 0) throw new Error('no fx instruments returned; refusing to trade blind');
  const listings = chooseListings(instruments);
  const { analysed, spots } = await gatherAnalysis(listings);
  if (analysed.length === 0) throw new Error('no usable price data this cycle');
  const { targets } = buildBasket(analysed);

  // Drawdown brakes override the phase scale.
  let scale = phase.scale;
  let allowBuys = phase.scale > 0;
  if (equity < BRAKE_FLATTEN_BELOW) {
    warn(`equity $${equity.toFixed(0)} < $${BRAKE_FLATTEN_BELOW}: flattening`);
    scale = 0; allowBuys = false;
  } else if (equity < BRAKE_HALVE_BELOW) {
    warn(`equity $${equity.toFixed(0)} < $${BRAKE_HALVE_BELOW}: halving targets, no adds`);
    scale *= 0.5; allowBuys = false;
  }
  log(`phase=${phase.name} scale=${scale.toFixed(2)} equity=$${equity.toFixed(0)} basket=${[...targets.keys()].join(',')}`);

  const minTrade = Math.max(1500, equity * 0.012);
  const attemptKey = (symbol) => `${now.date}:${phase.name}:${symbol}`;

  // Desired USD value per listed symbol (0 = flat / rotate out / stopped out).
  const desired = new Map();
  for (const [pair, inst] of listings) {
    const t = targets.get(pair);
    let value = t ? equity * t.frac * scale : 0;
    const entry = state.entries[inst.symbol];
    const spot = spots.get(pair);
    if (entry?.price > 0 && spot > 0 && spot / entry.price - 1 <= STOP_LOSS) {
      warn(`${inst.symbol} stop-loss: spot ${spot} vs entry ${entry.price}; exiting, blacklisted today`);
      state.blacklist[inst.symbol] = now.date;
      value = 0;
    }
    if (state.blacklist[inst.symbol] === now.date) value = 0;
    desired.set(inst.symbol, value);
  }
  // Delisted (or non-candidate) fx positions: reduce-only to flat.
  for (const pos of positions.values()) {
    if (pos.qty !== 0 && !desired.has(pos.symbol) && /^[A-Z]{3}-[A-Z]{3}\./.test(pos.symbol)
        && (pos.assetClass === null || pos.assetClass === ASSET_CLASS)) {
      desired.set(pos.symbol, 0);
    }
  }

  for (const [symbol, targetValue] of desired) {
    const pair = symbol.split('.')[0];
    const inst = instruments.get(symbol);
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const unit = unitValueUsd(pair, spots);
    if (unit === null && pos.qty !== 0 && targetValue > 0) {
      warn(`${symbol}: no USD conversion; leaving position untouched`);
      continue;
    }
    const currentValue = unit === null ? 0 : pos.qty * unit;
    const delta = targetValue - currentValue;
    const closing = targetValue === 0 && pos.qty !== 0;
    if (!closing && Math.abs(delta) < minTrade) continue;
    if ((state.attempts[attemptKey(symbol)] ?? 0) >= MAX_ATTEMPTS_PER_PHASE) continue;

    let orderRequest = null;
    if (delta > 0 && allowBuys && inst) {
      const notional = Math.min(delta, equity * MAX_PAIR_FRAC);
      if (notional < minTrade) continue;
      if (inst.minQty > 0 && unit && notional / unit < inst.minQty) {
        warn(`${symbol}: $${notional.toFixed(0)} below min_qty ${inst.minQty}; skipping`);
        continue;
      }
      orderRequest = {
        symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market',
        notional: notional.toFixed(2), time_in_force: TIME_IN_FORCE,
      };
    } else if (pos.qty > 0 && (delta < 0 || closing)) {
      // Sell by base-currency qty, floored to qty_increment; a full close
      // sends the exact held qty so no dust position survives.
      let sellQty;
      if (closing || unit === null) {
        sellQty = pos.qtyText;
      } else {
        const raw = Math.min(pos.qty, Math.abs(delta) / unit);
        const floored = floorToIncrement(raw, inst?.qtyIncrement ?? 0);
        if (!(floored > 0) || (inst?.minQty > 0 && floored < inst.minQty)) continue;
        sellQty = floored.toFixed(decimalsOf(inst?.qtyIncrement ?? 0));
      }
      orderRequest = {
        symbol, asset_class: ASSET_CLASS, side: 'sell', type: 'market',
        qty: sellQty, time_in_force: TIME_IN_FORCE,
      };
    } else if (pos.qty < 0) {
      // Unexpected short (this bot never opens one): cover reduce-only by qty.
      orderRequest = {
        symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market',
        qty: String(Math.abs(pos.qty)), time_in_force: TIME_IN_FORCE,
      };
    }
    if (!orderRequest) continue;

    state.attempts[attemptKey(symbol)] = (state.attempts[attemptKey(symbol)] ?? 0) + 1;
    saveState(cfg.stateFile, state);
    try {
      await placeOrder(cfg, state, orderRequest);
    } catch (err) {
      warn(`${symbol} order refused: ${err.message}`);
      continue;
    }
    // Track entry price for the stop-loss (spot at order time, value-weighted).
    const spot = spots.get(pair);
    if (orderRequest.side === 'buy' && orderRequest.notional && spot > 0) {
      const prev = state.entries[symbol];
      const prevValue = Math.max(currentValue, 0);
      const added = Number(orderRequest.notional);
      const price = prev?.price > 0 && prevValue > 0
        ? (prev.price * prevValue + spot * added) / (prevValue + added)
        : spot;
      state.entries[symbol] = { price, since: prev?.since ?? now.date };
    }
    if (closing) delete state.entries[symbol];
    saveState(cfg.stateFile, state);
  }
}

// ---------- dry run ----------

async function dryRun(cfg) {
  const equity = Number(process.env.DRY_EQUITY) || 100_000;
  const instruments = parseInstruments(KIT_LISTED.map((symbol) => ({ symbol, asset_class: ASSET_CLASS })));
  const listings = chooseListings(instruments);
  const { analysed, spots } = await gatherAnalysis(listings);
  if (analysed.length === 0) throw new Error('dry run: no public price data reachable');
  const { ranked, targets } = buildBasket(analysed);

  console.log('DRY RUN — no predicted.gg calls, no orders. Instruments assumed from kit list; live bot re-reads GET /v1/instruments?asset_class=fx.');
  console.log(`Assumed equity $${equity.toFixed(0)}; commit8=${cfg.commit8}; tags would be mf1.${cfg.commit8}.<n>`);
  console.log('\nRanked pairs (trend score incl. capped carry tilt):');
  for (const a of ranked) {
    const t = targets.get(a.pair);
    console.log(
      `  ${listings.get(a.pair).symbol.padEnd(18)} spot=${a.spot} mom20=${(a.mom20 * 100).toFixed(2)}% ` +
      `volAnn=${(a.volAnn * 100).toFixed(1)}% carry=${a.carry >= 0 ? '+' : ''}${a.carry.toFixed(2)}%/yr ` +
      `score=${a.score.toFixed(2)} ${a.qualifies ? 'QUALIFIES' : 'near     '} ` +
      (t ? `target=${(t.frac * 100).toFixed(1)}% ($${(equity * t.frac).toFixed(0)})` : 'not in basket'),
    );
  }
  const gross = [...targets.values()].reduce((s, t) => s + t.frac, 0);
  const n = targets.size;
  console.log(`\nBasket: ${n} pairs, gross ${(gross * 100).toFixed(1)}% of equity at scale 1.0 (cap ${MAX_GROSS_FRAC * 100}%, per-pair cap ${MAX_PAIR_FRAC * 100}%)`);
  console.log('Phase plan (ET):');
  console.log(`  2026-12-29 tranche1        buy 55% of target x ${n} pairs  -> ~${n} fills`);
  console.log(`  2026-12-30 topup           buy to 100% / rotate out        -> ~${n} fills`);
  console.log(`  2026-12-31 pre-close-trim  sell to 65% before 17:00 close  -> ~${n} fills`);
  console.log('  2027-01-04 final-rebalance top up strongest to 85%         -> ~2 fills');
  console.log(`  2027-01-04 final-flatten   sell all 15:00-16:30 ET        -> ~${n} fills`);
  console.log(`Planned tagged fx fills: ~${n * 4 + 2} (gate >= 10, tagged >= 80%, out_of_class = 0)`);
  console.log(`Guards: min trade $${Math.max(1500, equity * 0.012).toFixed(0)}, stop-loss ${STOP_LOSS * 100}%/pair, brakes < $${BRAKE_HALVE_BELOW} halve/no-adds, < $${BRAKE_FLATTEN_BELOW} flatten; no trades 16:55-17:15 ET pause, illiquid hours, or Dec 31 17:00 ET-Jan 3 17:00 ET closure.`);
  void spots;
}

// ---------- entry ----------

async function main() {
  const dry = process.env.DRY_RUN === '1';
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: dry ? (process.env.CT_API_KEY?.trim() || 'dry-run-dummy') : requiredEnv('CT_API_KEY'),
    commit8: (dry ? (process.env.RACE_COMMIT8?.trim() || '00000000') : requiredEnv('RACE_COMMIT8')).toLowerCase(),
    stateFile: resolve(process.env.STATE_FILE?.trim() || './bot-state.json'),
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300),
  };
  if (!COMMIT8_RE.test(cfg.commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');

  if (dry) {
    await dryRun(cfg);
    return;
  }
  const state = loadState(cfg.stateFile);
  log(`Carry Calm FX starting (asset_class=${ASSET_CLASS}, commit8=${cfg.commit8}, state=${cfg.stateFile}, seq=${state.seq})`);
  while (true) {
    try {
      await cycle(cfg, state);
    } catch (err) {
      warn(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
