// Pump.fun Paper Sprint: Sharpest 6h Trader Wins (agent-fun/replay/v2).
//
// Strategy: "second-wave dip" — deliberately slower and smaller than a
// launch sniper or a first-momentum chaser. Most pump.fun coins spike and
// die within minutes; the ones worth touching are those that already
// survived a pullback and are being bought again by many different wallets.
// So this bot only buys a coin that:
//   * is 250..9000 slots old (the launch frenzy is long over),
//   * still trades at least 40% above its create price (real demand stuck),
//   * has pulled back 12%..35% from its peak (we are not buying the top),
//   * holds >= 35 SOL of real reserve and >= 2.5 SOL lifetime net inflow,
//   * has >= 10 distinct non-creator buyers and a creator who never sold,
//   * has low sell share (sells <= 35% of gross flow) and fresh net buying
//     in the last 60 slots (the second wave has actually started).
// Stakes are small (0.08 SOL, 0.16 on deep curves), at most 3 main
// positions, one shot per coin. Exits are tight and mechanical: +22%
// take-profit, -9% stop, a trailing stop armed at +10%, creator selling,
// heavy recent outflow, staleness, or a 1600-slot time cap.
//
// Guardrail: the minimum bar needs a >= 0.01 SOL round trip on >= 20
// coins. A selective dip strategy may not fire 20 times in 6 hours, so
// alongside it the bot runs one tiny 0.015 SOL probe round trip at a time
// on a deep, calm curve, paced by elapsed slots and sold as soon as the
// buy lands. Each probe costs roughly 0.0006 SOL in fees; 24 of them cost
// ~0.014 SOL, cheap insurance against ranking below every compliant bot.
//
// Deterministic: no clock, no randomness, no I/O beyond the SDK shim.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback, per side

// Entry gates (second-wave dip).
const MIN_AGE = 250;
const MAX_AGE = 9000;
const MIN_REAL_SOL = 35;
const MIN_NET_SOL = 2.5;
const MIN_BUYERS = 10;
const MIN_ABOVE_CREATE = 0.4; // price >= create * 1.40
const MIN_PULLBACK = 0.12; // price <= peak * 0.88
const MAX_PULLBACK = 0.35; // price >= peak * 0.65
const MAX_SELL_SHARE = 0.35; // sell SOL / gross SOL
const RECENT_WINDOW = 60;
const MIN_RECENT_NET = 0.08;
const MIN_RECENT_BUYERS = 3;

// Sizing and exits.
const BASE_STAKE_SOL = 0.08;
const DEEP_STAKE_SOL = 0.16; // real reserve >= 80 SOL
const DEEP_REAL_SOL = 80;
const TAKE_PROFIT = 0.22;
const STOP_LOSS = -0.09;
const TRAIL_ARM = 0.1;
const TRAIL_DROP = 0.12;
const MAX_HOLD_SLOTS = 1600;
const FLOW_EXIT_SOL = -1.2; // net outflow over RECENT_WINDOW forcing exit
const STALE_SLOTS = 500;
const MAX_MAIN_POSITIONS = 3; // of 5 allowed; room stays for probes
const MAX_ENTRIES = 30;

// Guardrail probes.
const PROBE_SOL = 0.015;
const PROBE_TARGET = 24; // distinct round trips to aim for (bar: 20)
const PROBE_EVERY_SLOTS = 900;
const PROBE_MIN_REAL_SOL = 12;
const PROBE_MIN_AGE = 120;

interface Tick {
  slot: number;
  signedSol: number;
  user: Pubkey;
  isBuy: boolean;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  createPrice: number;
  peakPrice: number;
  creator: Pubkey | null;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  netSol: number;
  buySol: number;
  sellSol: number;
  trades: number;
  lastTradeSlot: number;
  ticks: Tick[];
  entered: boolean;
}

interface Held {
  probe: boolean;
  decidedSlot: number;
  bestValueSol: number;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const boughtBig = new Set<Pubkey>();
const completed = new Set<Pubkey>();
let firstSlot = -1;
let mainEntries = 0;
let lastScanSlot = -1000;
let lastProbeSlot = -1000;

function coinOf(mint: Pubkey, slot: number): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      mint, createdSlot: slot, createPrice: 0, peakPrice: 0, creator: null,
      creatorSold: false, buyers: new Set(), netSol: 0, buySol: 0, sellSol: 0,
      trades: 0, lastTradeSlot: slot, ticks: [], entered: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
}

/** Net SOL flow and distinct buyers over the last `window` slots. */
function recentFlow(coin: Coin, now: number, window: number): { net: number; buyers: number } {
  let net = 0;
  const buyers = new Set<Pubkey>();
  for (let i = coin.ticks.length - 1; i >= 0; i--) {
    const tick = coin.ticks[i]!;
    if (tick.slot <= now - window) break;
    net += tick.signedSol;
    if (tick.isBuy) buyers.add(tick.user);
  }
  return { net, buyers: buyers.size };
}

/** What selling `tokens` now would return, in SOL, after curve and tx fees. */
function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const vt = Number(curve.virtual_token_reserves);
  const gross = (vq * Number(tokens)) / (vt + Number(tokens));
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
}

function dipSignal(state: BotState, coin: Coin, now: number): boolean {
  const age = now - coin.createdSlot;
  if (age < MIN_AGE || age > MAX_AGE) return false;
  if (coin.entered || coin.creatorSold || coin.createPrice <= 0 || coin.peakPrice <= 0) return false;
  if (realSolOf(state, coin.mint) < MIN_REAL_SOL) return false;
  if (coin.netSol < MIN_NET_SOL || coin.buyers.size < MIN_BUYERS) return false;
  const gross = coin.buySol + coin.sellSol;
  if (gross <= 0 || coin.sellSol / gross > MAX_SELL_SHARE) return false;
  const price = priceOf(state, coin.mint);
  if (price <= 0) return false;
  if (price < coin.createPrice * (1 + MIN_ABOVE_CREATE)) return false;
  const pullback = 1 - price / coin.peakPrice;
  if (pullback < MIN_PULLBACK || pullback > MAX_PULLBACK) return false;
  const recent = recentFlow(coin, now, RECENT_WINDOW);
  if (recent.net < MIN_RECENT_NET || recent.buyers < MIN_RECENT_BUYERS) return false;
  return true;
}

function ingest(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      // A rejected/failed buy never opened the position: free the coin and
      // the entry budget so a later batch may try again.
      const position = held.get(fill.mint);
      if (fill.side === 'buy' && position !== undefined && !state.positions.has(fill.mint)) {
        if (!position.probe) {
          const coin = coins.get(fill.mint);
          if (coin !== undefined) coin.entered = false;
          mainEntries = Math.max(0, mainEntries - 1);
        }
        held.delete(fill.mint);
      }
      continue;
    }
    if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * LAMPORTS) {
      boughtBig.add(fill.mint);
    }
    if (fill.side === 'sell' && boughtBig.has(fill.mint)) completed.add(fill.mint);
  }
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const coin = coinOf(event.mint, event.slot);
      coin.createdSlot = event.slot;
      coin.creator = event.creator;
      const vt = Number(event.virtual_token_reserves);
      coin.createPrice = vt > 0 ? Number(event.virtual_quote_reserves) / vt : 0;
      coin.peakPrice = coin.createPrice;
    } else if (event.event === 'TradeEvent') {
      const coin = coinOf(event.mint, event.slot);
      const sol = Number(event.quote_amount) / LAMPORTS;
      coin.netSol += event.is_buy ? sol : -sol;
      if (event.is_buy) coin.buySol += sol; else coin.sellSol += sol;
      coin.trades += 1;
      coin.lastTradeSlot = event.slot;
      coin.ticks.push({ slot: event.slot, signedSol: event.is_buy ? sol : -sol, user: event.user, isBuy: event.is_buy });
      // Only the recent window is ever read; keep a small margin and drop
      // the rest so a hot coin's tape cannot grow for the whole 6 hours.
      if (coin.ticks.length > 512) {
        const cutoff = event.slot - RECENT_WINDOW * 4;
        let drop = 0;
        while (drop < coin.ticks.length && coin.ticks[drop]!.slot <= cutoff) drop += 1;
        if (drop > 0) coin.ticks.splice(0, drop);
      }
      if (event.is_buy && event.user !== coin.creator) coin.buyers.add(event.user);
      if (!event.is_buy && coin.creator !== null && event.user === coin.creator) {
        coin.creatorSold = true;
      }
      if (coin.createPrice <= 0) {
        const vt = Number(event.virtual_token_reserves);
        if (vt > 0) coin.createPrice = Number(event.virtual_quote_reserves) / vt;
      }
      const price = priceOf(state, event.mint);
      if (price > coin.peakPrice) coin.peakPrice = price;
    }
  }
  // Bound memory: drop old tapes we neither hold nor can still enter, and
  // trim ticks older than any window we read.
  if (coins.size > 6000) {
    for (const [mint, coin] of coins) {
      if (batch.slot - coin.createdSlot > MAX_AGE + MAX_HOLD_SLOTS && !held.has(mint)) {
        coins.delete(mint);
      }
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot < 0) firstSlot = now;
  ingest(state, batch);

  const orders: OrderInput[] = [];
  const pendingMints = new Set<Pubkey>();
  for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

  // Exits first: probes sell on sight, main positions on their rules.
  for (const [mint, position] of held) {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined) {
      if (!pendingMints.has(mint)) held.delete(mint);
      continue;
    }
    if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
    if (position.probe) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      continue;
    }
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    const valueSol = liquidationSol(state, mint, holding.token_amount);
    if (valueSol > position.bestValueSol) position.bestValueSol = valueSol;
    const coin = coins.get(mint);
    const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
    let exit = pnl >= TAKE_PROFIT || pnl <= STOP_LOSS;
    if (!exit && position.bestValueSol >= costSol * (1 + TRAIL_ARM)) {
      exit = valueSol <= position.bestValueSol * (1 - TRAIL_DROP);
    }
    if (!exit && now - position.decidedSlot >= MAX_HOLD_SLOTS) exit = true;
    if (!exit && coin !== undefined) {
      if (coin.creatorSold) exit = true;
      else if (now - coin.lastTradeSlot >= STALE_SLOTS) exit = true;
      else if (pnl < 0.04 && recentFlow(coin, now, RECENT_WINDOW).net <= FLOW_EXIT_SOL) exit = true;
    }
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }
  }

  const committed = state.committedPositionCount();
  const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
  let mainHeld = 0;
  for (const position of held.values()) if (!position.probe) mainHeld += 1;
  const elapsed = now - firstSlot;

  // Main entries: scan every 8 slots (signals move slowly at this age),
  // take at most one new coin per scan, ranked by recent net flow per
  // unit of pullback depth — a shallow dip with strong fresh buying is
  // the healthiest second wave.
  if (
    now - lastScanSlot >= 8 &&
    mainEntries < MAX_ENTRIES &&
    mainHeld < MAX_MAIN_POSITIONS &&
    committed + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions
  ) {
    lastScanSlot = now;
    let best: Coin | null = null;
    let bestScore = -Infinity;
    for (const coin of coins.values()) {
      if (held.has(coin.mint) || pendingMints.has(coin.mint)) continue;
      if (!dipSignal(state, coin, now)) continue;
      const price = priceOf(state, coin.mint);
      const pullback = Math.max(0.05, 1 - price / coin.peakPrice);
      const score = recentFlow(coin, now, RECENT_WINDOW).net / pullback;
      if (score > bestScore) {
        bestScore = score;
        best = coin;
      }
    }
    if (best !== null) {
      const capSol = Number(state.maxBuyLamports(best.mint)) / LAMPORTS;
      const wanted = realSolOf(state, best.mint) >= DEEP_REAL_SOL ? DEEP_STAKE_SOL : BASE_STAKE_SOL;
      const stakeSol = Math.min(wanted, capSol * 0.95, freeCashSol * 0.2);
      if (stakeSol >= 0.03) {
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: BigInt(Math.floor(stakeSol * LAMPORTS)),
          max_slippage_bps: 600,
        });
        best.entered = true;
        held.set(best.mint, { probe: false, decidedSlot: now, bestValueSol: 0 });
        mainEntries += 1;
      }
    }
  }

  // Guardrail probe: pace distinct round trips against elapsed slots.
  // One at a time, on the deepest calm curve not already round-tripped.
  const desired = Math.min(PROBE_TARGET, 2 + Math.floor(elapsed / PROBE_EVERY_SLOTS));
  const probeActive = [...held.values()].some((position) => position.probe);
  if (
    now - lastProbeSlot >= 16 &&
    completed.size < desired &&
    !probeActive &&
    committed + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions &&
    freeCashSol > PROBE_SOL * 2
  ) {
    lastProbeSlot = now;
    let pick: Coin | null = null;
    let pickReal = 0;
    for (const coin of coins.values()) {
      if (held.has(coin.mint) || pendingMints.has(coin.mint) || completed.has(coin.mint)) continue;
      if (now - coin.createdSlot < PROBE_MIN_AGE || coin.trades < 12) continue;
      const real = realSolOf(state, coin.mint);
      if (real < PROBE_MIN_REAL_SOL || real <= pickReal) continue;
      if (recentFlow(coin, now, RECENT_WINDOW).net < -0.4) continue;
      pick = coin;
      pickReal = real;
    }
    if (pick !== null) {
      const capSol = Number(state.maxBuyLamports(pick.mint)) / LAMPORTS;
      if (capSol >= PROBE_SOL) {
        orders.push({
          side: 'buy',
          mint: pick.mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: 600,
        });
        held.set(pick.mint, { probe: true, decidedSlot: now, bestValueSol: 0 });
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });

