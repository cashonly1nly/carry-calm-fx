// Sandbox entrypoint for predicted-forex-week-01 (program/v1, Node 22, standard library only).
// Offline, env_secrets: false, no network: copies PREDICTED.json from the repository
// root to /output/PREDICTED.json and nothing else. The live FX bot (node/bot.mjs)
// runs outside the sandbox on the entrant's own machine.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const source = join(BOT_DIR, 'PREDICTED.json');
if (!existsSync(source)) {
  console.error(`PREDICTED.json not found in ${BOT_DIR}`);
  process.exit(1);
}
// Validate shape before copying so a malformed bind receipt fails loudly in
// the sandbox instead of silently scoring zero: handle + order + receipt,
// with the receipt carrying the mf1: bind nonce as client_order_id.
let payload: { handle?: unknown; order?: { client_order_id?: unknown }; receipt?: { client_order_id?: unknown } };
try {
  payload = JSON.parse(readFileSync(source, 'utf8'));
} catch (err) {
  console.error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  process.exit(1);
}
const nonce = payload.receipt?.client_order_id;
if (
  typeof payload.handle !== 'string' ||
  !payload.handle ||
  !payload.order ||
  !payload.receipt ||
  typeof nonce !== 'string' ||
  !/^mf1:[a-z2-7]{40}$/.test(nonce) ||
  payload.order.client_order_id !== nonce
) {
  console.error('PREDICTED.json failed bind-receipt shape validation');
  process.exit(1);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(source, join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
console.log(`Copied PREDICTED.json for @${payload.handle} to ${OUTPUT_DIR}`);
