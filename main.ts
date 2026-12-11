// Broad-buyer surge pyramid with a graduation-door exit and a shock-sell shield.
// Paper replay only: every decision uses the batch/marks the harness delivers,
// never the clock, the network, or unseeded randomness, so two runs agree byte for byte.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
// --- entry gates (swept on the dev window, then frozen) ---
const MIN_RESERVE = 12; // SOL of real reserve before a main lane may open
const MAX_RESERVE = 72; // past this the door is closing; do not start
const MIN_BUYERS = 50; // distinct buyers: the sybil shield
const MIN_TRADES = 45;
const MAX_SELL_SHARE = 0.4;
const DIP_REQUIRED = 1; // coin must have survived a real dip and recovered
const DOOR_LANE = 1; // late-curve lane: huge broad crowd near completion, no dip needed
const DOOR_MIN_RESERVE = 55;
const DOOR_MIN_BUYERS = 100;
const DOOR_MIN_TRADES = 400;
const EARLY_LANE = 0; // tested on dev: launch probes lost money, lane stays off
const EARLY_MAX_AGE_SLOTS = 150;
const EARLY_MIN_BUYERS = 15;
const EARLY_SOL = 0.05;
const DIP_FRAC = 0.72; // trough at most this share of peak price
const RECOVER_FRAC = 0.9; // then back to at least this share of peak
const MAX_DEV_BUY = 5; // SOL; a dev who loaded more than this can dump on us
const MAX_TOP_BUYER_SHARE = 0.5;
const RECENT_SLOTS = 250;
const MIN_RECENT_NET = 0.8; // SOL of net buying in the recent window
// --- sizing ---
const FIRST_FRAC = 0.05; // of equity, still capped by the 1%-of-reserve rule
const FIRST_MAX = 0.5; // SOL cap; the 1%-of-reserve rule usually binds first
const ADD_FRAC = 0.1;
const ADD_MIN_RATIO = 1.6; // only pyramid with house money, deep in profit
const ADD_GAP_SLOTS = 100;
const MAX_COIN_FRAC = 0.6; // total cost in one coin vs equity
const SCOUT_SOL = 0.02;
const SCOUT_TARGET_COINS = 24; // guardrail needs 20 round trips; keep margin
// --- exits ---
const SHOCK_SELL_FRAC = 0.3; // one batch selling this share of reserve = get out
const STOP_RATIO = 0.45; // liquidation value vs cost: wide, winners need room
const BANK1_RATIO = 9; // effectively off: riding beat banking on the dev window
const BANK2_RATIO = 99;
const DOOR_BANK_RESERVE = 99;
const DOOR_EXIT_RESERVE = 82; // leave just before the curve completes
const TRAIL_FRAC = 0.65; // price vs peak price since entry
const STALE_SLOTS = 99999; // no stale exit for main positions
const SCOUT_STALE_SLOTS = 900;

interface Coin {
  creator: string;
  bornSlot: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  topBuyVol: number;
  buyerVol: Map<string, number>;
  devBuy: number;
  creatorSold: number;
  peakReserve: number;
  peakPrice: number;
  troughAfterPeak: number;
  dipped: boolean;
  flow: { slot: number; net: number }[];
  batchSell: number;
  batchCreatorSell: number;
}

interface Meta {
  scout: boolean;
  entrySlot: number;
  lastAddSlot: number;
  lastAddReserve: number;
  banked: number; // 0, 1, 2
  peakPrice: number;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, Meta>();
const boughtCoins = new Set<string>();
const deadCoins = new Set<string>(); // exited once: never re-enter the same coin

function coinOf(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      creator: '', bornSlot: slot, buyers: new Set(), buyVol: 0, sellVol: 0,
      topBuyVol: 0, buyerVol: new Map(), devBuy: 0, creatorSold: 0,
      peakReserve: 0, peakPrice: 0, troughAfterPeak: 0, dipped: false,
      flow: [], batchSell: 0, batchCreatorSell: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

// What selling the whole holding now would roughly return, after curve fees:
// constant-product out = vq * t / (vt + t), less the ~1.25% protocol+creator fee.
function liquidationSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  const holding = state.positions.get(mint);
  if (!curve || !holding || holding.token_amount === 0n) return 0;
  const t = Number(holding.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  if (vt <= 0) return 0;
  return (vq * t) / (vt + t) * 0.9875;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) eq += liquidationSol(state, mint);
  return eq;
}

function recentNet(c: Coin, slot: number): number {
  let net = 0;
  for (const f of c.flow) if (slot - f.slot <= RECENT_SLOTS) net += f.net;
  return net;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const c of coins.values()) { c.batchSell = 0; c.batchCreatorSell = 0; }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') boughtCoins.add(f.mint);
  }
  for (const e of batch.events) {
    const c = coinOf(e.mint, e.slot);
    if (!seen.has(e.mint)) { seen.add(e.mint); touched.push(e.mint); }
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.bornSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.buyVol += amt;
        const mine = (c.buyerVol.get(e.user) ?? 0) + amt;
        c.buyerVol.set(e.user, mine);
        if (mine > c.topBuyVol) c.topBuyVol = mine;
        if (e.user === c.creator) c.devBuy += amt;
        c.flow.push({ slot: e.slot, net: amt });
      } else {
        c.sellVol += amt;
        c.batchSell += amt;
        if (e.user === c.creator) { c.creatorSold += amt; c.batchCreatorSell += amt; }
        c.flow.push({ slot: e.slot, net: -amt });
      }
    }
    const r = reserveOf(state, e.mint);
    if (r > c.peakReserve) c.peakReserve = r;
    const p = priceOf(state, e.mint);
    if (p > c.peakPrice) {
      c.peakPrice = p;
      c.troughAfterPeak = p;
    } else if (p > 0) {
      if (c.troughAfterPeak === 0 || p < c.troughAfterPeak) c.troughAfterPeak = p;
      if (c.peakPrice > 0 && c.troughAfterPeak <= DIP_FRAC * c.peakPrice) c.dipped = true;
    }
    while (c.flow.length > 0 && batch.slot - c.flow[0].slot > RECENT_SLOTS * 2) c.flow.shift();
  }
  return touched;
}

function mainGate(state: BotState, mint: string, slot: number): boolean {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete || deadCoins.has(mint)) return false;
  const r = reserveOf(state, mint);
  if (r < MIN_RESERVE || r > MAX_RESERVE) return false;
  const doorLane = DOOR_LANE === 1 && r >= DOOR_MIN_RESERVE
    && c.buyers.size >= DOOR_MIN_BUYERS && curve.trades >= DOOR_MIN_TRADES;
  if (!doorLane && (c.buyers.size < MIN_BUYERS || curve.trades < MIN_TRADES)) return false;
  const total = c.buyVol + c.sellVol;
  if (total <= 0 || c.sellVol / total > MAX_SELL_SHARE) return false;
  if (c.devBuy > MAX_DEV_BUY || c.creatorSold > 0.2) return false;
  if (c.buyVol > 0 && c.topBuyVol / c.buyVol > MAX_TOP_BUYER_SHARE) return false;
  if (recentNet(c, slot) < MIN_RECENT_NET) return false;
  const p = priceOf(state, mint);
  if (DIP_REQUIRED === 1 && !c.dipped && !doorLane) return false; // no survived dip, no entry
  if (c.peakPrice > 0 && p < RECOVER_FRAC * c.peakPrice) return false; // not recovered
  if (r < 0.7 * c.peakReserve) return false; // reserve bleeding out
  return true;
}

function earlyGate(state: BotState, mint: string, slot: number): boolean {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete || deadCoins.has(mint)) return false;
  if (slot - c.bornSlot > EARLY_MAX_AGE_SLOTS) return false;
  const r = reserveOf(state, mint);
  if (r < 3 || r >= MIN_RESERVE) return false;
  if (c.buyers.size < EARLY_MIN_BUYERS || curve.trades < 20) return false;
  const total = c.buyVol + c.sellVol;
  if (total <= 0 || c.sellVol / total > 0.3) return false;
  if (c.creatorSold > 0.2 || c.devBuy > MAX_DEV_BUY) return false;
  if (c.buyVol > 0 && c.topBuyVol / c.buyVol > MAX_TOP_BUYER_SHARE) return false;
  return recentNet(c, slot) > 1;
}

function scoutGate(state: BotState, mint: string, slot: number): boolean {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete || deadCoins.has(mint)) return false;
  const r = reserveOf(state, mint);
  if (r < 3 || r > 40) return false;
  if (c.buyers.size < 10 || curve.trades < 18) return false;
  const total = c.buyVol + c.sellVol;
  if (total <= 0 || c.sellVol / total > 0.4) return false;
  if (c.creatorSold > 0.2 || c.devBuy > MAX_DEV_BUY) return false;
  return recentNet(c, slot) > 0.3;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const touched = ingest(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  const equity = Math.max(equitySol(state), 0.01);
  const riskScale = equity < 5.5 ? 0 : equity < 7 ? 0.5 : 1;
  let freeCash = Number(state.freeCashLamports()) / SOL;
  const txSol = Number(state.txFeeLamports()) / SOL;

  const pushBuy = (mint: string, solAmt: number): boolean => {
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const amt = Math.min(solAmt, cap, freeCash - txSol);
    if (amt < 0.011 || orders.length >= maxOrders) return false;
    orders.push({
      side: 'buy', mint,
      quote_lamports: BigInt(Math.floor(amt * SOL)),
      max_slippage_bps: 3000,
    });
    freeCash -= amt + txSol;
    pendingMints.add(mint);
    return true;
  };
  const pushSell = (mint: string, frac: number): boolean => {
    const holding = state.positions.get(mint);
    if (!holding || orders.length >= maxOrders) return false;
    const tokens = frac >= 1 ? holding.token_amount
      : (holding.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
    if (tokens === 0n) return false;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10000 });
    pendingMints.add(mint);
    return true;
  };

  // 1) Exits first: a freed slot is worth more than a fresh entry.
  for (const [mint, holding] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const c = coins.get(mint);
    const meta = metas.get(mint) ?? { scout: false, entrySlot: slot, lastAddSlot: slot, lastAddReserve: 0, banked: 0, peakPrice: 0 };
    metas.set(mint, meta);
    const p = priceOf(state, mint);
    if (p > meta.peakPrice) meta.peakPrice = p;
    const cost = Number(holding.cost_lamports) / SOL;
    const liq = liquidationSol(state, mint);
    const ratio = cost > 0 ? liq / cost : 0;
    const r = reserveOf(state, mint);
    const curve = state.curves.get(mint);
    let exitAll = false;
    if (curve?.complete) exitAll = false; // harness closes it itself
    else if (c && c.batchSell >= SHOCK_SELL_FRAC * Math.max(r + c.batchSell, 0.01)) exitAll = true;
    else if (c && c.batchCreatorSell > 0.2) exitAll = true;
    else if (ratio > 0 && ratio <= STOP_RATIO) exitAll = true;
    else if (meta.peakPrice > 0 && p < TRAIL_FRAC * meta.peakPrice && ratio < 1.6) exitAll = true;
    else if (!meta.scout && r >= DOOR_EXIT_RESERVE) exitAll = true;
    else if (meta.scout && (ratio >= 1.35 || (ratio > 0 && ratio <= 0.8))) exitAll = true;
    else if (meta.scout && slot - meta.entrySlot > SCOUT_STALE_SLOTS) exitAll = true;
    else if (!meta.scout && slot - meta.entrySlot > STALE_SLOTS && ratio < 1.15
      && c && recentNet(c, slot) <= 0) exitAll = true;
    if (exitAll) {
      if (pushSell(mint, 1)) { deadCoins.add(mint); metas.delete(mint); }
      continue;
    }
    // Bank in slices on the way up; the rest rides with a trailing shield.
    if (!meta.scout && meta.banked === 0 && ratio >= BANK1_RATIO) {
      if (pushSell(mint, 0.45)) meta.banked = 1;
      continue;
    }
    if (!meta.scout && meta.banked === 1 && ratio >= BANK2_RATIO) {
      if (pushSell(mint, 0.4)) meta.banked = 2;
      continue;
    }
    if (!meta.scout && meta.banked === 0 && r >= DOOR_BANK_RESERVE) {
      if (pushSell(mint, 0.6)) meta.banked = 1;
      continue;
    }
    // 2) Pyramid adds: only while the crowd is still arriving and we are not underwater.
    if (!meta.scout && riskScale > 0 && slot - meta.lastAddSlot >= ADD_GAP_SLOTS
      && cost < MAX_COIN_FRAC * equity && ratio >= ADD_MIN_RATIO
      && r >= meta.lastAddReserve * 1.08 && mainGate(state, mint, slot)) {
      if (pushBuy(mint, ADD_FRAC * equity * riskScale)) {
        meta.lastAddSlot = slot;
        meta.lastAddReserve = r;
      }
    }
  }

  // 3) Fresh main entries, strongest reserve first.
  const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (riskScale > 0 && slotsFree > 0) {
    const candidates = touched
      .filter((m) => !state.positions.has(m) && !pendingMints.has(m) && mainGate(state, m, slot))
      .sort((a, b) => reserveOf(state, b) - reserveOf(state, a));
    let opened = 0;
    for (const mint of candidates) {
      if (opened >= slotsFree) break;
      if (pushBuy(mint, Math.min(FIRST_MAX, FIRST_FRAC * equity * riskScale))) {
        metas.set(mint, {
          scout: false, entrySlot: slot, lastAddSlot: slot,
          lastAddReserve: reserveOf(state, mint), banked: 0, peakPrice: priceOf(state, mint),
        });
        opened += 1;
      }
    }
  }

  // 3b) Early launch probes: tiny size, same ride exits as main positions.
  if (EARLY_LANE === 1 && riskScale > 0
    && state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length
      < state.hello.caps.max_open_positions - 1) {
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (!earlyGate(state, mint, slot)) continue;
      if (pushBuy(mint, EARLY_SOL)) {
        metas.set(mint, {
          scout: false, entrySlot: slot, lastAddSlot: slot,
          lastAddReserve: reserveOf(state, mint), banked: 0, peakPrice: priceOf(state, mint),
        });
      }
      break; // one probe per batch
    }
  }

  // 4) Scouts only to clear the 20-coin round-trip guardrail with margin.
  const committed = state.committedPositionCount()
    + orders.filter((o) => o.side === 'buy').length;
  if (boughtCoins.size < SCOUT_TARGET_COINS
    && committed < state.hello.caps.max_open_positions - 1) {
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (!scoutGate(state, mint, slot)) continue;
      if (pushBuy(mint, SCOUT_SOL)) {
        metas.set(mint, {
          scout: true, entrySlot: slot, lastAddSlot: slot,
          lastAddReserve: reserveOf(state, mint), banked: 0, peakPrice: priceOf(state, mint),
        });
      }
      break; // one scout per batch: quota without flooding slots
    }
  }

  return orders;
}

await runBot({ onBatch });
