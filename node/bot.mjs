// Live static path controller for predicted-stocks-week-01 (Node 22+, stdlib only).
// Strategy: build a long position in TRADE_SYMBOL up to approximately
// TARGET_WEIGHT times current equity, then hold. No stop-loss, no rebalancing,
// no sells. Every order is a buy market, asset_class "stock", time_in_force
// "day", and carries client_order_id "mf1.<commit8>.<n>".

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';
const DEFAULT_SYMBOL = 'SOXL';
const TARGET_FRACTION = 0.96;

class ApiError extends Error {}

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

function numEnv(name, fallback) {
  const raw = optionalEnv([name], String(fallback));
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${name} must be a finite number, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRetryableError(err) {
  return Boolean(err) && /session closed/i.test(String(err?.message ?? err));
}

function retryAfterMs(res) {
  const header = res.headers?.get?.('retry-after');
  if (!header) return 1000;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return 1000;
}

async function apiCall(ctx, path, init = {}) {
  const url = `${ctx.baseUrl.replace(/\/+$/, '')}${path}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          authorization: `Bearer ${ctx.apiKey}`,
          ...(init.headers ?? {}),
        },
      });
    } catch (err) {
      if (isRetryableError(err)) {
        await sleep(5000);
        continue;
      }
      throw err;
    }
    if (res.status === 429 || res.status === 503) {
      await sleep(retryAfterMs(res));
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ApiError(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
    }
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  throw new ApiError(`giving up on ${path} after retries`);
}

function toNumber(v) {
  if (v === null || v === undefined) return NaN;
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function firstFinite(...vals) {
  for (const v of vals) {
    const n = toNumber(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function positionMarketValue(items, symbol) {
  let total = 0;
  for (const p of items ?? []) {
    if (!p || String(p.symbol) !== symbol) continue;
    const qty = toNumber(p.qty);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const marketValue = toNumber(p.market_value ?? p.marketValue);
    if (Number.isFinite(marketValue)) {
      total += marketValue;
      continue;
    }
    const markPrice = toNumber(p.mark_price ?? p.markPrice);
    if (Number.isFinite(markPrice) && markPrice > 0) {
      total += qty * markPrice;
      continue;
    }
    const avgCost = toNumber(p.avg_cost ?? p.avgCost);
    if (Number.isFinite(avgCost) && avgCost > 0) {
      total += qty * avgCost;
    }
  }
  return total;
}

async function safeGetJson(ctx, path) {
  try {
    return await apiCall(ctx, path);
  } catch {
    return null;
  }
}

async function fetchSnapshot(ctx) {
  const statusDoc = await safeGetJson(ctx, '/v1/status');
  const account = await apiCall(ctx, '/v1/account');
  const posDoc = await apiCall(ctx, '/v1/positions');
  const equity = toNumber(account?.equity);
  const items = Array.isArray(posDoc?.items) ? posDoc.items : [];
  const posValue = positionMarketValue(items, ctx.symbol);
  return { equity, posValue, statusDoc };
}

function stockSession(statusDoc) {
  const openStates = new Set(['open', 'continuous', 'regular', 'trading', 'open_session', 'market_open', 'session_open']);
  const classes = statusDoc?.classes;
  let stock = null;
  if (Array.isArray(classes)) {
    stock = classes.find((c) => {
      if (!c || typeof c !== 'object') return false;
      const name = String(c.asset_class ?? c.assetClass ?? c.class ?? c.name ?? '').toLowerCase();
      return name === 'stock';
    }) ?? null;
  } else if (classes && typeof classes === 'object') {
    stock = classes.stock ?? classes.STOCK ?? null;
    if (!stock) {
      for (const [k, v] of Object.entries(classes)) {
        if (k.toLowerCase() === 'stock' && v && typeof v === 'object') {
          stock = v;
          break;
        }
      }
    }
  }

  const health = statusDoc?.health ?? statusDoc?.status ?? null;
  if (stock && typeof stock === 'object') {
    const state = String(stock.state ?? stock.status ?? stock.session ?? '').toLowerCase();
    const open = stock.open === true || openStates.has(state);
    return { stockOpen: open, stockState: state || null, health };
  }

  const topState = String(statusDoc?.stock_state ?? statusDoc?.stockState ?? '').toLowerCase();
  const topOpen = statusDoc?.stock_open === true || openStates.has(topState);
  return { stockOpen: Boolean(topOpen), stockState: topState || null, health };
}

async function reconcileNextN(ctx, state) {
  try {
    const doc = await apiCall(ctx, '/v1/orders?limit=100');
    const items = Array.isArray(doc?.items)
      ? doc.items
      : Array.isArray(doc?.orders)
        ? doc.orders
        : Array.isArray(doc)
          ? doc
          : [];
    let maxN = state.next_n - 1;
    const tagPrefix = `mf1.${ctx.commit8}.`;
    for (const it of items) {
      const cid = String(it?.client_order_id ?? it?.order?.client_order_id ?? '').trim();
      if (!cid.startsWith(tagPrefix)) continue;
      const suffix = cid.slice(tagPrefix.length);
      if (!/^[0-9]+$/.test(suffix)) continue;
      const n = Number(suffix);
      if (Number.isInteger(n) && n >= 1 && n > maxN) maxN = n;
    }
    if (maxN + 1 > state.next_n) {
      state.next_n = maxN + 1;
      persistState(state);
      log({ event: 'reconciled', symbol: ctx.symbol, next_n: state.next_n });
    }
  } catch (err) {
    log({ event: 'reconcile_skipped', symbol: ctx.symbol, error: err.message });
  }
}

function extractFilledQty(order) {
  if (!order || typeof order !== 'object') return 0;
  for (const key of ['filled_qty', 'filledQty', 'filled_quantity', 'filled', 'filled_qty_str']) {
    if (order[key] !== undefined && order[key] !== null && order[key] !== '') {
      const n = toNumber(order[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return 0;
}

function log(obj) {
  const line = { time: new Date().toISOString(), ...obj };
  console.log(JSON.stringify(line));
}

function stateFilePath() {
  return resolve(process.env.STATE_FILE?.trim() || '.stockpath-state.json');
}

function freshState() {
  return { next_n: 1, slices: 0, placed: [] };
}

function loadState() {
  try {
    const raw = readFileSync(stateFilePath(), 'utf8');
    const doc = JSON.parse(raw);
    const state = {
      next_n: Number.isFinite(Number(doc.next_n)) ? Number(doc.next_n) : 1,
      slices: Number.isFinite(Number(doc.slices)) ? Number(doc.slices) : 0,
      placed: Array.isArray(doc.placed) ? doc.placed.filter((x) => typeof x === 'string') : [],
    };
    if (!Number.isInteger(state.next_n) || state.next_n < 1) state.next_n = 1;
    if (!Number.isInteger(state.slices) || state.slices < 0) state.slices = 0;
    let maxN = 0;
    for (const id of state.placed) {
      const m = /\.([0-9]+)$/.exec(id);
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
    if (maxN + 1 > state.next_n) state.next_n = maxN + 1;
    return state;
  } catch {
    return freshState();
  }
}

function persistState(state) {
  writeFileSync(stateFilePath(), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function buildContext() {
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  }
  const baseUrl = optionalEnv(['PREDICTED_API_URL', 'CT_API_URL'], 'https://api.predicted.gg');
  const apiKey = requiredEnv(['CT_API_KEY']);
  const symbol = optionalEnv(['TRADE_SYMBOL'], DEFAULT_SYMBOL);
  if (!symbol) throw new Error('TRADE_SYMBOL must not be empty');
  const targetWeight = numEnv('TARGET_WEIGHT', 1.8);
  const sliceFrac = numEnv('SLICE_FRAC', 0.12);
  const maxSlices = numEnv('MAX_SLICES', 16);
  const sliceIntervalSec = numEnv('SLICE_INTERVAL_SEC', 65);
  const pollIntervalSec = numEnv('POLL_INTERVAL_SEC', 60);
  if (!(targetWeight > 0)) throw new Error('TARGET_WEIGHT must be positive');
  if (!(sliceFrac > 0)) throw new Error('SLICE_FRAC must be positive');
  if (!Number.isInteger(maxSlices) || maxSlices < 1) throw new Error('MAX_SLICES must be a positive integer');
  if (!(sliceIntervalSec > 0)) throw new Error('SLICE_INTERVAL_SEC must be positive');
  if (!(pollIntervalSec > 0)) throw new Error('POLL_INTERVAL_SEC must be positive');
  return { baseUrl, apiKey, symbol, commit8, targetWeight, sliceFrac, maxSlices, sliceIntervalSec, pollIntervalSec };
}

async function placeOrder(ctx, state, sliceNotional) {
  const n = state.next_n;
  const clientOrderId = `mf1.${ctx.commit8}.${n}`;
  const order = {
    client_order_id: clientOrderId,
    symbol: ctx.symbol,
    asset_class: ASSET_CLASS,
    side: 'buy',
    type: 'market',
    notional: sliceNotional.toFixed(2),
    time_in_force: TIME_IN_FORCE,
  };
  let resp;
  try {
    resp = await apiCall(ctx, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  } catch (err) {
    log({ event: 'order_submit_error', symbol: ctx.symbol, error: err.message });
    return null;
  }

  let ord = null;
  let orderId = null;
  if (resp && typeof resp === 'object') {
    if (resp.order && typeof resp.order === 'object') ord = resp.order;
    if (resp.receipt && typeof resp.receipt === 'object') {
      if (!orderId && resp.receipt.order_id) orderId = resp.receipt.order_id;
    }
    if (!orderId && resp.id) orderId = resp.id;
    if (!orderId && ord && (ord.id || ord.order_id)) orderId = ord.id || ord.order_id;
  }
  if (!ord && orderId) {
    const fetched = await apiCall(ctx, `/v1/orders/${encodeURIComponent(orderId)}`);
    if (fetched && typeof fetched === 'object') {
      ord = fetched.order && typeof fetched.order === 'object' ? fetched.order : fetched;
    }
  }

  const status = ord && typeof ord === 'object' && ord.status ? String(ord.status) : 'accepted';
  const filledQty = extractFilledQty(ord);
  const hasFill = status === 'filled' || status === 'partially_filled' || filledQty > 0;

  // The client_order_id was used in the request, so consume it regardless of outcome.
  state.next_n = n + 1;
  if (!state.placed.includes(clientOrderId)) state.placed.push(clientOrderId);
  persistState(state);

  log({
    event: hasFill ? 'order_fill' : 'order_rejected_no_fill',
    symbol: ctx.symbol,
    order_id: orderId,
    client_order_id: clientOrderId,
    status,
    filled_qty: filledQty,
    requested_notional: order.notional,
  });

  if (hasFill) {
    state.slices += 1;
    persistState(state);
  }
  return { orderId, status, filledQty, hasFill };
}

async function cycle(ctx, state) {
  const snap = await fetchSnapshot(ctx);
  const equity = snap.equity;
  const posValue = snap.posValue;
  const target = (Number.isFinite(equity) && equity > 0 ? equity : 0) * ctx.targetWeight;
  const session = stockSession(snap.statusDoc);
  log({
    event: 'cycle',
    symbol: ctx.symbol,
    equity,
    positionMarketValue: posValue,
    target,
    stock_open: session.stockOpen,
    stock_state: session.stockState,
    health: session.health,
  });

  if (!Number.isFinite(equity) || equity <= 0 || !Number.isFinite(target) || target <= 0) {
    log({ event: 'cycle_error', symbol: ctx.symbol, error: 'account equity unavailable or non-positive' });
    return { targetReached: false };
  }
  if (posValue >= TARGET_FRACTION * target) {
    log({ event: 'target_reached', symbol: ctx.symbol, positionMarketValue: posValue, target });
    return { targetReached: true };
  }
  if (state.slices >= ctx.maxSlices) {
    log({ event: 'max_slices_reached', symbol: ctx.symbol, slices: state.slices, maxSlices: ctx.maxSlices });
    return { targetReached: true };
  }
  const remaining = target - posValue;
  if (!(remaining > 0)) {
    log({ event: 'target_reached', symbol: ctx.symbol, positionMarketValue: posValue, target });
    return { targetReached: true };
  }
  // REGULAR_SESSION_CLOCK_GATE: market day orders only fill in the regular session;
    // outside 14:30-21:00 UTC Mon-Fri treat as closed regardless of extended-hours status,
    // to avoid burning the shared order rate budget on rejections.
    {
      const nowD = new Date();
      const mins = nowD.getUTCHours() * 60 + nowD.getUTCMinutes();
      const dow = nowD.getUTCDay();
      const inRegular = dow >= 1 && dow <= 5 && mins >= 14 * 60 + 30 && mins < 21 * 60;
      if (!inRegular) {
        log({ event: 'session_closed', symbol: ctx.symbol, stock_state: 'clock_gate', health: session.health });
        return { targetReached: false, waitOpen: true };
      }
    }
    if (!session.stockOpen) {
    log({ event: 'session_closed', symbol: ctx.symbol, stock_state: session.stockState, health: session.health });
    return { targetReached: false, waitOpen: true };
  }
  const sliceNotional = Math.min(equity * ctx.sliceFrac, remaining);
  if (!(sliceNotional > 0)) {
    log({ event: 'cycle_error', symbol: ctx.symbol, error: 'slice notional must be positive' });
    return { targetReached: false };
  }
  const result = await placeOrder(ctx, state, sliceNotional);
  if (result && !result.hasFill) {
    // Rejected with no fill: back off before the retry (new client order id next cycle).
    return { targetReached: false, retryBackoff: true };
  }
  return { targetReached: false };
}

async function main() {
  const ctx = buildContext();
  const state = loadState();
  await reconcileNextN(ctx, state);
  const runOnce = process.env.ONCE === '1';
  log({ event: 'bot_start', symbol: ctx.symbol, commit8: ctx.commit8, stateFile: stateFilePath() });

  for (;;) {
    let info;
    try {
      info = await cycle(ctx, state);
    } catch (err) {
      log({ event: 'cycle_error', symbol: ctx.symbol, error: err.message });
      info = { targetReached: true };
    }
    if (runOnce) break;
    let delay;
    if (info && (info.retryBackoff || info.targetReached || info.waitOpen)) {
      delay = ctx.pollIntervalSec * 1000;
    } else {
      delay = ctx.sliceIntervalSec * 1000;
    }
    await sleep(delay);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
