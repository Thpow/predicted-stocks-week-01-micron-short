// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22+, stdlib only).
// Computes the deterministic bind nonce, places one far-below-touch resting
// BTC-USD limit buy (qty 0.0001, limit_price 1, time_in_force gtc) with
// client_order_id equal to the nonce, and writes PREDICTED.json at the
// repository root.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const DEFAULT_SLUG = 'predicted-stocks-week-01';

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function optionalEnv(names, fallback) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  return fallback;
}

/** Lowercase, unpadded RFC 4648 base32 encoding of raw bytes. */
function toLowerBase32(bytes) {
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

/** Deterministic bind nonce: mf1: + first 40 base32 chars of the sha256 digest. */
function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  const b32 = toLowerBase32(digest).slice(0, 40);
  if (b32.length !== 40) {
    throw new Error('bind nonce base32 slice is not 40 chars');
  }
  return `mf1:${b32}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await fetch(url, {
      ...init,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    });
    if (res.status === 429 || res.status === 503) {
      const header = res.headers?.get?.('retry-after');
      let waitMs = 1000;
      if (header) {
        const seconds = Number(header);
        if (Number.isFinite(seconds)) {
          waitMs = seconds * 1000;
        } else {
          const date = Date.parse(header);
          if (!Number.isNaN(date)) waitMs = Math.max(0, date - Date.now());
        }
      }
      await sleep(waitMs);
      continue;
    }
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
    }
    const body = await res.text();
    return JSON.parse(body);
  }
  throw new Error(`giving up on ${path} after retries`);
}

function resolveOutPath() {
  const explicit = process.env.PREDICTED_OUT?.trim();
  if (explicit) return resolve(explicit);
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', 'PREDICTED.json');
}

async function main() {
  const baseUrl = optionalEnv(['PREDICTED_API_URL', 'CT_API_URL'], 'https://api.predicted.gg');
  const apiKey = requiredEnv(['CT_API_KEY']);
  const makefunAccountId = requiredEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requiredEnv(['PREDICTED_AGENT_ID']);
  const handle = requiredEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = optionalEnv(['COMPETITION_SLUG'], DEFAULT_SLUG);
  const outPath = resolveOutPath();

  const nonce = computeBindNonce(slug, makefunAccountId, agentId);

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

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
