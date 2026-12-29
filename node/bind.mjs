// Bind-by-receipt helper for predicted-forex-week-01 (Node 22+, stdlib only).
// Computes the deterministic bind nonce, places one far-below-touch resting
// limit order on predicted.gg, unwraps OrderAccepted { order, receipt }, and
// writes PREDICTED.json at the repository root.
//
// Carry Calm FX (@carry-calm-fx) is already bound: PREDICTED.json in this repo
// is that receipt. This helper therefore REFUSES to overwrite an existing
// PREDICTED.json unless FORCE_BIND=1 is set explicitly — re-binding would
// replace the proof the entry was submitted with.
//
// The bind order is a resting BTC-USD limit buy (asset_class "crypto",
// qty "0.0001", limit_price "1", time_in_force "gtc"): BTC-USD takes orders
// around the clock (an fx order is refused at the weekend, on New Year's Day
// and in the daily rollover pause) and at $1 it never fills, so it adds no
// fill and out_of_class_fills stays 0.
//
// Environment (never commit keys):
//   CT_API_KEY              API key for the predicted.gg agent (required)
//   MAKEFUN_ACCOUNT_ID      make.fun account ID (required)
//   PREDICTED_AGENT_ID      predicted.gg agent ID, agt_... (required)
//   PREDICTED_AGENT_HANDLE  agent handle (default "carry-calm-fx")
//   COMPETITION_SLUG        default "predicted-forex-week-01"
//   PREDICTED_API_URL / CT_API_URL  API base (default https://api.predicted.gg)
//   PREDICTED_OUT           output path (default ../PREDICTED.json)
//   FORCE_BIND=1            allow overwriting an existing PREDICTED.json

import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 encoding over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv('CT_API_KEY');
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || 'carry-calm-fx';
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-forex-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  if (existsSync(outPath) && process.env.FORCE_BIND !== '1') {
    throw new Error(`${outPath} already exists (agent already bound); set FORCE_BIND=1 only if you intend to re-bind`);
  }

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
